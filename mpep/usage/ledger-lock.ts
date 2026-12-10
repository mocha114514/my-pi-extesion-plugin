import { randomUUID } from "node:crypto";
import { mkdir, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { currentOwner, probeOwner } from "./process/index.ts";
import { errorCode, validOwner } from "./storage.ts";
import type { Owner } from "./types.ts";

const WAIT_MS = 60_000;
const PROBE_INTERVAL_MS = 1_000;
const CLAIM_NAME = /^[a-f0-9-]{36}\.([A-Za-z0-9_-]+)$/;
const TICKET_NAME = /^t([1-9]\d*)$/;

function readOwner(name: string): Owner | undefined {
	const encoded = CLAIM_NAME.exec(name)?.[1];
	if (!encoded) return undefined;
	try {
		const owner: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
		return validOwner(owner) ? owner : undefined;
	} catch {
		return undefined;
	}
}

async function retryDirectoryRace<T>(operation: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await operation();
		} catch (error) {
			const code = errorCode(error);
			// Concurrent directory enumeration or removal can briefly prevent deletion on Windows.
			if (process.platform !== "win32" || attempt >= 8 ||
				(code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EACCES")) throw error;
			await delay(15 * (attempt + 1));
		}
	}
}

// A claim without a ticket is still choosing. A missing directory is no longer a contender.
async function readTicket(path: string): Promise<number | undefined> {
	try {
		const names = await retryDirectoryRace(() => readdir(path));
		if (names.length === 0) return 0;
		const ticket = Number(TICKET_NAME.exec(names[0])?.[1]);
		if (names.length !== 1 || !Number.isSafeInteger(ticket)) throw new Error("Invalid usage ledger lock ticket");
		return ticket;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

async function removeDirectory(path: string): Promise<void> {
	try {
		await retryDirectoryRace(() => rmdir(path));
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
}

async function removeClaim(path: string): Promise<void> {
	const ticket = await readTicket(path);
	if (ticket === undefined) return;
	if (ticket !== 0) await removeDirectory(join(path, `t${ticket}`));
	await removeDirectory(path);
}

async function ownerIsGone(owner: Owner, local: Owner): Promise<boolean> {
	if (owner.host !== local.host || owner.platform !== local.platform) return false;
	try {
		// Signal 0 probes existence without sending a signal, including on Windows.
		process.kill(owner.pid, 0);
	} catch (error) {
		if (errorCode(error) === "ESRCH") return true;
	}
	// A reused PID is not the original owner. An inconclusive probe never permits eviction.
	if (owner.pid === local.pid) return owner.start !== null && local.start !== null && owner.start !== local.start;
	return owner.start !== null && await probeOwner(owner) === "gone";
}

/**
 * A filesystem bakery lock: each writer atomically publishes a unique claim, then a ticket.
 * The lowest (ticket, claim name) enters first. Later arrivals see its published ticket when
 * taking theirs; an earlier arrival still choosing must publish or leave before we enter.
 * No shared pathname is removed and reused during eviction, so two reapers cannot delete a
 * successor's lock. Never expire a live claim just because a scan or process took a long time.
 */
export async function withLedgerLock<T>(root: string, work: () => Promise<T>): Promise<T> {
	const local = await currentOwner();
	const directory = join(root, "ledger-lock");
	await mkdir(directory, { recursive: true });
	const name = `${randomUUID()}.${Buffer.from(JSON.stringify(local)).toString("base64url")}`;
	const claim = join(directory, name);
	await mkdir(claim);
	try {
		let highest = 0;
		for (const contender of await readdir(directory)) {
			if (contender === name || !readOwner(contender)) continue;
			highest = Math.max(highest, (await readTicket(join(directory, contender))) ?? 0);
		}
		const ticket = highest + 1;
		if (!Number.isSafeInteger(ticket)) throw new Error("Usage ledger lock ticket overflow");
		await mkdir(join(claim, `t${ticket}`));

		const deadline = performance.now() + WAIT_MS;
		const lastProbe = new Map<string, number>();
		for (;;) {
			let blocked = false;
			for (const contender of await readdir(directory)) {
				if (contender === name) continue;
				const owner = readOwner(contender);
				if (!owner) continue;
				const path = join(directory, contender);
				const other = await readTicket(path);
				if (other === undefined) continue;

				const now = performance.now();
				if (now - (lastProbe.get(contender) ?? -Infinity) >= PROBE_INTERVAL_MS) {
					lastProbe.set(contender, now);
					if (await ownerIsGone(owner, local)) {
						await removeClaim(path);
						continue;
					}
				}
				if (other === 0 || other < ticket || (other === ticket && contender < name)) blocked = true;
			}
			if (!blocked) return await work();
			if (performance.now() >= deadline) throw new Error("Timed out waiting for the usage ledger lock");
			await delay(50 + Math.floor(Math.random() * 50));
		}
	} finally {
		await removeClaim(claim);
	}
}
