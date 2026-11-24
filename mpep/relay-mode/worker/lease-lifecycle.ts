import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fsyncDirectoryBestEffort } from "../storage-fs.ts";
import { liveLockPid, lockProcessFields, validLockPid, type LockRecord } from "./lock-process.ts";
import { isPidAlive } from "./types.ts";

interface LeaseRecord extends LockRecord {
	// Maintenance claims fence writers without superseding a shutdown intent.
	activity?: string | null;
	activityEpoch?: number;
}

interface LeaseHead {
	epoch: number;
	record?: LeaseRecord;
}

export interface LeaseGeneration {
	activity: string | null;
	activityEpoch: number;
}

type OwnershipCheck = { ok: true } | { ok: false; holderPid?: number };
type Acquisition = { ok: true; continuousOwnership: boolean } | { ok: false; holderPid?: number };
const EPOCH = /^[1-9]\d*$/;
const CLAIM = /^\.claim-([1-9]\d*)-[a-f0-9-]{36}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function generation(head: LeaseHead): LeaseGeneration {
	return {
		activity: head.record?.activity === undefined ? head.record?.ownerId ?? null : head.record.activity,
		activityEpoch: head.record?.activityEpoch ?? head.epoch,
	};
}

/** Numbered, nonempty directory publication is atomic without hard links. */
export class RelayLifecycleLock {
	private claim?: { epoch: number; ownerId: string };
	private readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	private recordPath(epoch: number): string {
		return path.join(this.dir, String(epoch), "owner.json");
	}

	private entries(): string[] {
		if (!fs.lstatSync(this.dir).isDirectory()) throw new Error(`Not a relay lease directory: ${this.dir}`);
		return fs.readdirSync(this.dir);
	}

	private head(): LeaseHead {
		// Pruning can remove a previously observed head after another claim has
		// won. Re-read in that case; never turn a missing owner file into idle.
		for (let attempt = 0; attempt < 4; attempt++) {
			let entries: string[];
			try {
				entries = this.entries();
			} catch (error) {
				if (missing(error)) return { epoch: 0 };
				throw error;
			}
			let epoch = 0;
			for (const entry of entries) {
				if (!EPOCH.test(entry)) continue;
				const number = Number(entry);
				if (!Number.isSafeInteger(number)) throw new Error(`Invalid relay lease epoch: ${entry}`);
				epoch = Math.max(epoch, number);
			}
			if (!epoch) return { epoch };
			try {
				const file = this.recordPath(epoch);
				if (!fs.lstatSync(path.dirname(file)).isDirectory() || !fs.lstatSync(file).isFile()) break;
				const record: LeaseRecord = JSON.parse(fs.readFileSync(file, "utf8"));
				if (!record || typeof record.ownerId !== "string" || !record.ownerId ||
					(!validLockPid(record.pid) && record.pid !== -1) ||
					(record.foregroundPid !== undefined && !validLockPid(record.foregroundPid)) ||
					(record.workerPid !== undefined && !validLockPid(record.workerPid)) ||
					(record.activity !== undefined && record.activity !== null && (typeof record.activity !== "string" || !record.activity)) ||
					(record.activityEpoch !== undefined && (!Number.isSafeInteger(record.activityEpoch) ||
						record.activityEpoch < 0 || record.activityEpoch > epoch))) break;
				return { epoch, record };
			} catch (error) {
				if (!missing(error)) throw error;
			}
		}
		throw new Error(`Unverified relay lease: ${this.dir}`);
	}

	/** Unknown ownership throws rather than reporting that a writer is gone. */
	activePid(): number | undefined {
		const { record } = this.head();
		return record && liveLockPid(record);
	}

	generation(): LeaseGeneration {
		return generation(this.head());
	}

	get ownsDirectory(): boolean {
		return this.claim !== undefined;
	}

	private isOwnHead(head: LeaseHead): boolean {
		return this.claim !== undefined && this.claim.epoch === head.epoch &&
			head.record?.ownerId === this.claim.ownerId && head.record.pid !== -1;
	}

	verifyCurrentOwnership(): OwnershipCheck {
		try {
			const head = this.head();
			if (this.isOwnHead(head)) return { ok: true };
			return { ok: false, holderPid: head.record && liveLockPid(head.record) };
		} catch {
			return { ok: false };
		}
	}

	private prune(epoch: number): void {
		// Never remove the numeric head, including after retirement. An older
		// client can publish a delayed lower claim but must verify against this
		// legacy-visible high-water mark before it can become a writer.
		try {
			for (const entry of this.entries()) {
				const staging = CLAIM.exec(entry);
				if (!(EPOCH.test(entry) && Number(entry) < epoch) &&
					!(staging && validLockPid(Number(staging[1])) && !isPidAlive(Number(staging[1])))) continue;
				try {
					const obsolete = path.join(this.dir, entry);
					if (fs.lstatSync(obsolete).isDirectory()) fs.rmSync(obsolete, { recursive: true, force: true });
				} catch { /* A sharing violation can be retried by a subsequent head. */ }
			}
		} catch { /* Pruning is housekeeping, not ownership. */ }
	}

	acquireOwnership(maintenance = false, existingOnly = false): Acquisition {
		try {
			if (this.claim) {
				// A transient read failure must not discard our local claim. Only a
				// successfully read different/closed head proves ownership was lost.
				const current = this.head();
				if (this.isOwnHead(current)) return { ok: true, continuousOwnership: true };
				this.claim = undefined;
			}
			if (!existingOnly) fs.mkdirSync(this.dir, { recursive: true });
			if (!fs.lstatSync(this.dir).isDirectory()) return { ok: false };
			const ownerId = randomUUID();
			const staged = path.join(this.dir, `.claim-${process.pid}-${ownerId}`);
			fs.mkdirSync(staged);
			try {
				// Stage *inside* the lease before observing its head. If cleanup
				// detaches this lease and its path is reused, our unique rename
				// source is no longer reachable through the successor's pathname.
				const head = this.head();
				const holderPid = head.record && liveLockPid(head.record);
				if (holderPid !== undefined) return { ok: false, holderPid };
				const epoch = head.epoch + 1;
				if (!Number.isSafeInteger(epoch)) return { ok: false };
				const activity = maintenance ? generation(head) : { activity: ownerId, activityEpoch: epoch };
				const payload = this.payload(ownerId, activity, process.pid);
				fs.writeFileSync(path.join(staged, "owner.json"), payload, { flag: "wx", flush: true });
				fs.renameSync(staged, path.join(this.dir, String(epoch)));
				this.claim = { epoch, ownerId };
				const verified = this.verifyCurrentOwnership();
				if (!verified.ok || !fsyncDirectoryBestEffort(path.join(this.dir, String(epoch))) ||
					!fsyncDirectoryBestEffort(this.dir) || !fsyncDirectoryBestEffort(path.dirname(this.dir))) return { ok: false };
				this.prune(epoch);
				return { ok: true, continuousOwnership: false };
			} finally {
				try { fs.rmSync(staged, { recursive: true, force: true }); } catch { /* Unpublished staging is inert. */ }
			}
		} catch {
			return { ok: false };
		}
	}

	private payload(ownerId: string, activity: LeaseGeneration, pid: number, workerPid?: number): string {
		return JSON.stringify({
			ownerId,
			...activity,
			...lockProcessFields(pid, workerPid === undefined ? undefined : process.pid, workerPid),
			createdAt: Date.now(),
		} satisfies LeaseRecord);
	}

	private publish(pid: number, workerPid?: number, retirement?: LeaseGeneration): boolean {
		if (!this.claim) return false;
		const recordPath = this.recordPath(this.claim.epoch);
		const tmp = `${recordPath}.${randomUUID()}.tmp`;
		try {
			const head = this.head();
			if (!this.isOwnHead(head)) return false;
			fs.writeFileSync(tmp, this.payload(this.claim.ownerId, retirement ?? generation(head), pid, workerPid), { flag: "wx", flush: true });
			fs.renameSync(tmp, recordPath);
			return fsyncDirectoryBestEffort(path.dirname(recordPath));
		} catch {
			return false;
		} finally {
			try { fs.rmSync(tmp, { force: true }); } catch { /* Leave the last published record intact. */ }
		}
	}

	updateLockWorkerPid(workerPid: number | undefined): boolean {
		return this.publish(workerPid ?? process.pid, workerPid);
	}

	releaseOwnership(): boolean {
		if (!this.claim) return true;
		if (!this.publish(-1)) {
			try {
				if (this.isOwnHead(this.head())) return false;
			} catch {
				return false;
			}
		}
		this.claim = undefined;
		return true;
	}

	/** Retire on the lease filesystem, without reopening its numeric namespace. */
	retire(): boolean {
		if (!this.publish(-1, undefined, { activity: null, activityEpoch: 0 })) return false;
		this.claim = undefined;
		return true;
	}

	/** The worker cannot enter Pi until its own PID is durably visible to a future owner. */
	workerStartupEnv(): Record<string, string> {
		if (!this.claim || !this.verifyCurrentOwnership().ok) throw new Error("Relay worker lease was lost before spawn.");
		const nodeOptions = process.env.NODE_OPTIONS;
		const gate = JSON.stringify({ file: this.recordPath(this.claim.epoch), owner: this.claim.ownerId, parent: process.pid, nodeOptions });
		return {
			MPEP_RELAY_START_GATE: gate,
			NODE_OPTIONS: `${nodeOptions ? `${nodeOptions} ` : ""}--import=data:text/javascript,${encodeURIComponent(WORKER_START_GATE)}`,
		};
	}
}

// A foreground crash between spawn() and PID publication must not leave an
// unrecorded writer running Pi. Restore NODE_OPTIONS before loading Pi so its
// own subprocesses never inherit this process-specific startup gate.
const WORKER_START_GATE = `
import { readFileSync } from "node:fs";
if (process.env.MPEP_RELAY_START_GATE) {
	const gate = JSON.parse(process.env.MPEP_RELAY_START_GATE);
	delete process.env.MPEP_RELAY_START_GATE;
	if (gate.nodeOptions === undefined) delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = gate.nodeOptions;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + 5000;
	for (;;) {
		let record;
		try { record = JSON.parse(readFileSync(gate.file, "utf8")); } catch { process.exit(1); }
		if (record.ownerId !== gate.owner || record.pid === -1) process.exit(1);
		if (record.workerPid === process.pid && record.foregroundPid === gate.parent) break;
		try { process.kill(gate.parent, 0); } catch (error) { if (error.code !== "EPERM") process.exit(1); }
		if (Date.now() >= deadline) process.exit(1);
		Atomics.wait(wait, 0, 0, 20);
	}
}
`;
