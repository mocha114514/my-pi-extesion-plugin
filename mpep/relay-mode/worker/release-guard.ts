import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { childStatus } from "./release-children.ts";
import { workerReleaseRuntime, type ReleaseRuntime } from "./release-runtime.ts";
import { fsyncDirectoryBestEffort, verifyCompleteWorkerArchive } from "./session-files.ts";
import { isPathInsideDir, isSamePath } from "./types.ts";

export const RELEASE_COMMAND = "mpep-relay-release-idle";
export const RELEASE_PREFIX = "mpep-relay-release:v2:";
export const RELEASE_CAPABILITY = "Internal relay-mode command: verify quiescence and request clean shutdown (release proof v2).";
export const RELEASE_IDENTITY_FENCE = ".release-identity-unresolved";
export const RELEASE_IDENTITY_UNRESOLVED = "Worker session identity could not be verified after an idle release attempt. Keep the existing worker/session or explicitly reset; refusing to reopen an unverified archive.";

export const RELEASE_REFUSALS = {
	busy: "Worker became busy or has pending messages",
	next_turn: "Worker has pending extension messages for the next turn",
	next_turn_unverified: "Worker could not verify whether extension messages are queued for the next turn",
	leaf: "Worker's active session leaf would not be restored from its archive. Return to the last saved leaf or continue on the selected branch before retrying",
	children: "Worker still has live child processes (including possible resident subagents). Check the worker's subagents/background processes and let them finish or shut them down before retrying",
	unverified: "Worker could not verify that there are no live child processes. Leave it running until its process state can be verified",
	identity: "The worker's session changed or is not safely archived in its slot. Restore a saved in-slot session before retrying",
	checkpoint: "Worker could not save a checkpoint of its unsaved session. Check the worker archive before retrying release",
	shutdown_failed: "Worker could not initiate graceful shutdown. Check the worker's status before retrying release",
} as const;

export interface ReleaseIdentity {
	sessionId: string;
	sessionFile: string;
	empty: boolean;
}

/** Require the exact, unambiguous transcript the slot can reopen, not just a filename containing the ID. */
export function validateReleaseIdentity(dir: string, state: { sessionId?: unknown; sessionFile?: unknown }): ReleaseIdentity {
	const { sessionId, sessionFile } = state;
	if (typeof sessionId !== "string" || !/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(sessionId) ||
		typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) ||
		!isSamePath(path.dirname(sessionFile), dir) || !isPathInsideDir(sessionFile, dir)) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	const base = path.basename(sessionFile);
	const info = fs.lstatSync(sessionFile, { throwIfNoEntry: false });
	// Existing files are identified by the full archive and its header, not by
	// their names (recovered prefixes are intentionally named independently).
	// For a lazy session, require the intended Pi session filename instead.
	if (!base.endsWith(".jsonl") || (info
		? !info.isFile() || info.nlink !== 1 || !verifyCompleteWorkerArchive(sessionFile, sessionId)
		: base !== `${sessionId}.jsonl` && !base.endsWith(`_${sessionId}.jsonl`))) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	return { sessionId, sessionFile, empty: !info };
}

export function releaseCommand(nonce: string, identity: ReleaseIdentity): string {
	return `/${RELEASE_COMMAND} ${Buffer.from(JSON.stringify({ nonce, ...identity }), "utf8").toString("base64url")}`;
}

export const sameReleaseIdentity = (left: ReleaseIdentity, right: ReleaseIdentity): boolean =>
	left.sessionId === right.sessionId && isSamePath(left.sessionFile, right.sessionFile) && left.empty === right.empty;

export function releaseIdentityUnresolved(dir: string): boolean {
	try {
		return !!fs.lstatSync(path.join(dir, RELEASE_IDENTITY_FENCE), { throwIfNoEntry: false });
	} catch { return true; }
}

export function setReleaseIdentityUnresolved(dir: string, unresolved: boolean): void {
	const marker = path.join(dir, RELEASE_IDENTITY_FENCE);
	if (unresolved) {
		try { fs.writeFileSync(marker, "", { flag: "wx", flush: true }); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not durably fence the provisional worker archive identity.");
	} else {
		try { fs.unlinkSync(marker); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
}

export type ReleaseRefusal = { reason: keyof typeof RELEASE_REFUSALS; actualIdentity?: ReleaseIdentity };

export function decodeReleaseRefusal(receipt: string): ReleaseRefusal | undefined {
	const [reason, evidence, extra] = receipt.split(":");
	if (!reason || !Object.hasOwn(RELEASE_REFUSALS, reason) || extra !== undefined) return;
	if (!evidence) return { reason: reason as ReleaseRefusal["reason"] };
	if (reason !== "identity" || evidence.length > 16_384) return;
	try {
		const value = JSON.parse(Buffer.from(evidence, "base64url").toString("utf8"));
		if (typeof value.sessionId === "string" && typeof value.sessionFile === "string" && typeof value.empty === "boolean") {
			return { reason, actualIdentity: value };
		}
	} catch { /* Malformed evidence cannot authorize a metadata update. */ }
}

/** Pi's loader sets its cursor to the last non-header entry, or null for a header-only file. */
function persistedLeaf(file: string): string | null | undefined {
	const fd = fs.openSync(file, "r");
	try {
		const size = fs.fstatSync(fd).size;
		// Read only the final record, not the whole conversation. The cap is a
		// refusal boundary for an unusually large record, not a partial parse.
		for (let span = 16 * 1024; span <= 8 * 1024 * 1024; span *= 2) {
			const start = Math.max(0, size - span);
			const tail = Buffer.allocUnsafe(size - start);
			if (fs.readSync(fd, tail, 0, tail.length, start) !== tail.length) return;
			let last = tail.length - 1;
			while (last >= 0 && (tail[last] === 10 || tail[last] === 13 || tail[last] === 32 || tail[last] === 9)) last--;
			if (last >= 0) {
				const split = tail.lastIndexOf(10, last);
				if (split >= 0 || start === 0) {
					const entry = JSON.parse(tail.toString("utf8", split + 1, last + 1));
					if (entry?.type === "session" && split < 0 && start === 0) return null;
					if (entry?.type !== "session" && typeof entry?.id === "string" && entry.id) return entry.id;
					return;
				}
			}
			if (start === 0) return;
		}
	} finally {
		fs.closeSync(fd);
	}
}

/** Publish a complete Pi JSONL archive without ever overwriting the live transcript. */
function checkpointLazySession(session: ExtensionContext["sessionManager"], identity: ReleaseIdentity): () => boolean {
	const header = session.getHeader();
	const entries = session.getEntries();
	if (header?.id !== identity.sessionId || session.getLeafId() !== (entries.at(-1)?.id ?? null)) {
		throw new Error("Cannot represent the lazy session's identity or active branch in a checkpoint");
	}
	const jsonl = [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n";
	const file = identity.sessionFile;
	const staged = path.join(path.dirname(file), `.release-${randomUUID()}.tmp`);
	let fd: number | undefined;
	let created = false;
	try {
		fd = fs.openSync(staged, "wx", 0o600);
		created = true;
		fs.writeFileSync(fd, jsonl, "utf8");
		fs.fsyncSync(fd);
		const info = fs.fstatSync(fd, { bigint: true });
		const opened = fd;
		fd = undefined;
		fs.closeSync(opened);
		fs.linkSync(staged, file); // Atomic publication; EEXIST leaves Pi's file untouched.
		return () => {
			try {
				const current = fs.lstatSync(file, { bigint: true });
				if (!current.isFile() || !info.ino || current.ino !== info.ino || current.dev !== info.dev) return false;
				fs.unlinkSync(file);
				return true;
			} catch {
				return false;
			}
		};
	} finally {
		try {
			if (fd !== undefined) fs.closeSync(fd);
		} finally {
			if (created) {
				try { fs.unlinkSync(staged); } catch { /* Best-effort staging cleanup. */ }
			}
		}
	}
}

/** Register only in the relay RPC worker. A release asks Pi to shut itself down, never sends EOF on a stale sample. */
export function registerWorkerReleaseGuard(pi: ExtensionAPI, runtime: ReleaseRuntime = workerReleaseRuntime()): void {
	let committed: string | undefined;
	pi.on("session_shutdown", (event, ctx) => {
		if (committed && event.reason === "quit") ctx.ui.notify(`${RELEASE_PREFIX}${committed}:shutdown`, "info");
	});
	pi.on("tool_call", () => {
		if (committed) return { block: true, reason: "Relay worker is shutting down after idle release." };
	});
	pi.registerCommand(RELEASE_COMMAND, {
		description: RELEASE_CAPABILITY,
		handler: async (args, ctx) => {
			let request: ReleaseIdentity & { nonce: string };
			try {
				if (args.length > 16_384) return;
				request = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
				if (typeof request.nonce !== "string" || !/^[\da-f-]{36}$/.test(request.nonce)) return;
			} catch {
				return;
			}
			const refuse = (reason: keyof typeof RELEASE_REFUSALS, actualIdentity?: ReleaseIdentity) => {
				const evidence = actualIdentity ? `:${Buffer.from(JSON.stringify(actualIdentity), "utf8").toString("base64url")}` : "";
				ctx.ui.notify(`${RELEASE_PREFIX}${request.nonce}:${reason}${evidence}`, "info");
			};
			if (committed) return refuse("busy");
			if (typeof request.sessionId !== "string" || typeof request.sessionFile !== "string" || typeof request.empty !== "boolean") return;
			const session = ctx.sessionManager;
			let identity: ReleaseIdentity;
			try {
				identity = validateReleaseIdentity(session.getSessionDir(), {
					sessionId: session.getSessionId(), sessionFile: session.getSessionFile(),
				});
				if (!sameReleaseIdentity(identity, request)) return refuse("identity", identity);
			} catch {
				return refuse("identity");
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return refuse("busy");
			const children = childStatus(runtime.ownsMcpChild);
			if (children !== "clear") return refuse(children);
			// No await between the last checks and handing off to Pi's graceful
			// shutdown. The manager has fenced RPC work and does not close stdin.
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return refuse("busy");
			let pendingNextTurn: boolean | undefined;
			try { pendingNextTurn = runtime.pendingNextTurn(ctx); } catch { /* No queue proof. */ }
			if (pendingNextTurn !== false) return refuse(pendingNextTurn ? "next_turn" : "next_turn_unverified");
			try {
				const leaf = session.getLeafId();
				if (leaf !== (session.getEntries().at(-1)?.id ?? null) ||
					(!identity.empty && leaf !== persistedLeaf(identity.sessionFile))) return refuse("leaf");
			} catch { return refuse("leaf"); }
			let discard: (() => boolean) | undefined;
			try {
				// Even before the first turn, Pi may have unflushed model, thinking,
				// or extension entries. Copy its public header and entire entry tree.
				if (identity.empty) {
					discard = checkpointLazySession(session, identity);
					if (!verifyCompleteWorkerArchive(identity.sessionFile, identity.sessionId) ||
						!fsyncDirectoryBestEffort(path.dirname(identity.sessionFile))) {
						throw new Error("The published checkpoint did not verify.");
					}
				}
			} catch (error) {
				if (discard && !discard()) throw error; // Unverified checkpoint could not be rolled back.
				return refuse("checkpoint");
			}
			committed = request.nonce;
			try {
				ctx.shutdown();
			} catch (error) {
				// Pi still considers its lazy file unflushed. Undo ONLY our own
				// checkpoint on a failed shutdown so later appends remain safe.
				if (discard && !discard()) throw error; // Outcome unknown; keep the worker fenced.
				committed = undefined;
				return refuse("shutdown_failed");
			}
		},
	});
}
