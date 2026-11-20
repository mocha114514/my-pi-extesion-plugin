import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { getSelfStartId, readProcessStartId } from "./process-reaper.ts";

interface ProcessIdentity {
	pid: number;
	startId?: string;
}

interface Owner extends ProcessIdentity {
	host: string;
	token: string;
}

type Writer = { state: "starting" } | { state: "stopped" } | ({ state: "spawned" } & ProcessIdentity);

const localHost = hostname();

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

function readRecord<T>(file: string): T | null | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T | null;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function isProcessIdentity(value: Partial<ProcessIdentity>): value is ProcessIdentity {
	return typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 && value.pid <= 0x7fffffff &&
		(value.startId === undefined || (typeof value.startId === "string" && value.startId.length > 0));
}

function readOwner(slot: string): Owner | undefined {
	const owner = readRecord<Partial<Owner>>(slot);
	if (owner === undefined) return undefined;
	if (!owner || typeof owner.host !== "string" || !owner.host || typeof owner.token !== "string" ||
		!/^[a-f0-9-]{36}$/.test(owner.token) || !isProcessIdentity(owner)) {
		throw new Error(`Invalid subagent lease record: ${slot}`);
	}
	return owner as Owner;
}

function processProvenDead({ pid, startId }: ProcessIdentity, detached = false): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		// An inaccessible PID is not evidence that the old writer is gone.
		if (errorCode(error) !== "ESRCH") return false;
		if (!detached) return true;
		// On POSIX the RPC child leads its own group. Wait for group members too.
		try {
			process.kill(-pid, 0);
			return false;
		} catch (groupError) {
			return errorCode(groupError) === "ESRCH";
		}
	}
	if (!startId) return false;
	const runningStart = pid === process.pid ? getSelfStartId() : readProcessStartId(pid);
	if (!runningStart) return false;
	// A different OS probe format is not proof of PID reuse.
	if (process.platform !== "win32" && runningStart.split(":", 1)[0] !== startId.split(":", 1)[0]) return false;
	return runningStart !== startId;
}

function writerProvenGone(slot: string): boolean {
	const writer = readRecord<Writer>(`${slot}.writer`);
	// The old marker has no writer identity to verify. New launches never create it.
	if (writer === undefined) return !hasMarker(`${slot}.unconfirmed`);
	if (writer?.state === "stopped") return true;
	return writer?.state === "spawned" && isProcessIdentity(writer) && processProvenDead(writer, process.platform !== "win32");
}

function publishRecord(target: string, record: Owner | Writer): void {
	const privateFile = `${target}.${randomUUID()}.tmp`;
	const fd = fs.openSync(privateFile, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify(record), "utf8");
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(privateFile, target);
	} finally {
		try { fs.unlinkSync(privateFile); } catch { /* Only this writer's temporary name. */ }
	}
}

function hasMarker(file: string): boolean {
	try {
		if (!fs.lstatSync(file).isFile()) throw new Error(`Invalid subagent lease marker: ${file}`);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

function mark(file: string): void {
	try {
		fs.closeSync(fs.openSync(file, "wx", 0o600));
	} catch (error) {
		if (errorCode(error) !== "EEXIST" || !hasMarker(file)) throw error;
	}
}

export class InstanceLease {
	private readonly slot: string;
	private readonly owner: Owner;

	constructor(slot: string, owner: Owner) {
		this.slot = slot;
		this.owner = owner;
	}

	/** Bind this CAS winner to the actual instance directory before any metadata writes. */
	bindDirectory(dir: string): void {
		this.assertHeld();
		publishRecord(join(dir, "owner.lock"), this.owner);
	}

	assertDirectory(dir: string): void {
		this.assertHeld();
		if (readOwner(join(dir, "owner.lock"))?.token !== this.owner.token) {
			throw new Error(`Subagent instance directory no longer belongs to this lease: ${dir}`);
		}
	}

	assertHeld(): void {
		if (readOwner(this.slot)?.token !== this.owner.token || hasMarker(`${this.slot}.released`)) {
			throw new Error("Subagent instance lease is no longer held by this pool.");
		}
	}

	release(): void {
		this.assertHeld();
		mark(`${this.slot}.released`);
	}

	prepareWriter(): void {
		this.assertHeld();
		publishRecord(`${this.slot}.writer`, { state: "starting" });
	}

	/** Publish the PID before querying its start identity, which can block on some platforms. */
	recordWriter(pid: number | undefined): void {
		this.assertHeld();
		const target = `${this.slot}.writer`;
		if (pid === undefined) {
			publishRecord(target, { state: "stopped" });
			return;
		}
		publishRecord(target, { state: "spawned", pid });
		const startId = readProcessStartId(pid);
		if (startId) publishRecord(target, { state: "spawned", pid, startId });
	}
}

export type LeaseClaim = { lease: InstanceLease } | { foreignOwner: { pid: number; unconfirmedReap?: true } };

/**
 * Atomically rename a populated directory into the next generation. Neither Windows nor
 * POSIX can replace another populated directory by rename. This gives no-replace publication
 * without requiring hard links. The election slots outlive deletion of the in-instance
 * owner.lock: a stale contender can never unlink the winner, even after an ID is reused.
 */
export function claimInstanceLease(dir: string): LeaseClaim {
	fs.mkdirSync(dir, { recursive: true });
	let previous: { slot: string; owner: Owner } | undefined;
	for (let generation = 0; ; generation++) {
		const generationDir = join(dir, String(generation));
		const slot = join(generationDir, "owner.json");
		const owner = readOwner(slot);
		if (owner) {
			previous = { slot, owner };
			continue;
		}
		// Only the tip matters; a PID belonging to a superseded slot may be recycled.
		if (previous && !hasMarker(`${previous.slot}.released`)) {
			const { pid } = previous.owner;
			if (previous.owner.host !== localHost || !processProvenDead(previous.owner)) return { foreignOwner: { pid } };
			// Read the writer AFTER proving host death: it may have spawned just before exit.
			if (!hasMarker(`${previous.slot}.released`) && !writerProvenGone(previous.slot)) {
				return { foreignOwner: { pid, unconfirmedReap: true } };
			}
		}

		const candidate: Owner = { pid: process.pid, host: localHost, startId: getSelfStartId(), token: randomUUID() };
		const staging = fs.mkdtempSync(join(dir, ".claim-"));
		const record = join(staging, "owner.json");
		try {
			fs.writeFileSync(record, JSON.stringify(candidate), { flag: "wx", mode: 0o600 });
			try {
				fs.renameSync(staging, generationDir);
			} catch (error) {
				if (!readOwner(slot)) throw error;
				// A competitor published a complete slot. Inspect that winner before retrying.
				generation--;
				continue;
			}
			return { lease: new InstanceLease(slot, candidate) };
		} finally {
			// A successful rename moved both paths; on a lost election remove only our staging data.
			try { fs.unlinkSync(record); } catch { /* Already moved. */ }
			try { fs.rmdirSync(staging); } catch { /* Already moved. */ }
		}
	}
}
