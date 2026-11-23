import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { InstanceLease } from "./lease.ts";
import { releaseKeepReader, type KeptHistoryPin } from "./spawn-policy.ts";
import { nativeDropHistoryWitness, WITNESS_PROOF } from "./windows-drop-history-witness.ts";

interface Transaction {
	leaseDir: string;
	lease?: InstanceLease;
	root: Pick<fs.BigIntStats, "dev" | "ino" | "birthtimeNs">;
	nonce: string;
	mayHaveLinked: boolean;
}

const outstanding = new WeakMap<KeptHistoryPin, Transaction>();
const detached = new WeakSet<KeptHistoryPin>();

/** Discovery only: never infer deletion authority from an alias name. */
export function hasDropHistoryRecovery(leaseDir: string): boolean {
	return process.platform === "win32" &&
		fs.lstatSync(path.join(leaseDir, WITNESS_PROOF), { throwIfNoEntry: false }) !== undefined;
}

/** Resolve a previous owner's exact transaction only after winning its lease. */
export function recoverDropHistoryWitness(leaseDir: string, lease: InstanceLease): void {
	if (!hasDropHistoryRecovery(leaseDir)) return;
	const root = fs.openSync(leaseDir, "r");
	try {
		const owner = lease.assertDropHistoryDirectory(root);
		nativeDropHistoryWitness("clean", root, undefined, undefined, owner);
	} finally { fs.closeSync(root); }
}

export function hasDropHistoryAlias(pin: KeptHistoryPin): boolean {
	return outstanding.has(pin);
}

/** Reconcile a live attempt without touching a foreign witness or its target. */
export function clearDropHistoryAlias(pin: KeptHistoryPin): void {
	const transaction = outstanding.get(pin);
	if (!transaction) return;
	const root = fs.openSync(transaction.leaseDir, "r");
	try {
		transaction.lease?.assertDropHistoryDirectory(root);
		const current = fs.fstatSync(root, { bigint: true });
		if (!current.isDirectory() || current.dev !== transaction.root.dev || current.ino !== transaction.root.ino ||
			current.birthtimeNs !== transaction.root.birthtimeNs) {
			throw new Error("The drop history witness directory changed during cleanup.");
		}
		const result = nativeDropHistoryWitness("clean", root, transaction.nonce);
		if (result === "other" && transaction.mayHaveLinked) {
			throw new Error("The drop history witness lost its transaction proof.");
		}
		outstanding.delete(pin);
	} finally { fs.closeSync(root); }
}

/** Transfer the descendant reader, or let explicit drop durably hand off an untransferable pin. */
export function detachDropHistoryWitness(
	pin: KeptHistoryPin, leaseDir: string, lease?: InstanceLease, onLegacyPending?: () => void,
): void {
	const held = pin.held;
	if (process.platform !== "win32" || !held) return;
	const source = held.fd;
	if (source === undefined) throw new Error("The pending keep lost its live history pin before drop.");
	if (detached.has(pin)) return;
	clearDropHistoryAlias(pin);

	const root = fs.openSync(leaseDir, "r");
	let witness: number | undefined;
	try {
		const owner = lease?.assertDropHistoryDirectory(root) ?? randomUUID();
		const identity = fs.fstatSync(root, { bigint: true });
		if (!identity.isDirectory() || identity.ino === 0n) throw new Error("Unverifiable drop history witness directory.");
		const nonce = randomUUID();
		const transaction: Transaction = { leaseDir, lease, root: identity, nonce, mayHaveLinked: false };
		outstanding.set(pin, transaction);
		const prepared = nativeDropHistoryWitness("prepare", root, nonce, source, owner);
		if (prepared === "unnamed") {
			outstanding.delete(pin);
			return; // A truly unlinked descriptor has no descendant name to transfer.
		}
		if (prepared === "legacy-pending") {
			outstanding.delete(pin); // The helper did not create a proof or alias.
			if (!onLegacyPending) throw new Error("The history pin has a legacy delete-pending link.");
			// The explicit drop owns the lease checks and must persist the original
			// keep proof before closing this reader. An exception leaves drop fenced.
			onLegacyPending();
			if (held.fd !== undefined || pin.held !== undefined) {
				throw new Error("The legacy delete-pending history reader was not released after handoff.");
			}
			return;
		}
		if (prepared !== "prepared") throw new Error("No receipt for preparing the drop history witness.");
		transaction.mayHaveLinked = true;
		const linked = nativeDropHistoryWitness("link", root, nonce, source);
		if (!linked.startsWith("linked:")) {
			if (linked === "collision") outstanding.delete(pin);
			throw new Error("Could not reserve the drop history witness name without replacing an entry.");
		}
		const entry = linked.slice("linked:".length);
		if (!fs.lstatSync(entry).isFile()) throw new Error("The drop history witness is not a regular file.");
		witness = fs.openSync(entry, "r");
		if (nativeDropHistoryWitness("handover", root, nonce, witness) !== "unlinked") {
			throw new Error("The drop history witness changed before handover.");
		}
		outstanding.delete(pin);
		held.fd = witness;
		detached.add(pin);
		witness = undefined;
		releaseKeepReader(source);
	} catch (error) {
		try { clearDropHistoryAlias(pin); }
		catch (cleanup) { throw new AggregateError([error, cleanup], `Cannot clean the drop history witness: ${String(error)}`); }
		throw error;
	} finally {
		if (witness !== undefined) releaseKeepReader(witness);
		fs.closeSync(root);
	}
}
