import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { childStatus } from "./release-children.ts";
import { workerReleaseVerifier, type ReleaseAdmission } from "./release-authority.ts";
import { workerReleaseRuntime, type ReleaseRuntime } from "./release-runtime.ts";
import { fsyncDirectoryBestEffort, linkPrivateArchive } from "../storage-fs.ts";
import { activeBranchProof } from "./archive-active-branch.ts";
import { verifyReopenableWorkerArchive, workerArchiveMatchesActiveBranch } from "./session-files.ts";
import { isPathInsideDir, isSamePath } from "./types.ts";

export const RELEASE_COMMAND = "mpep-christina-release-idle-v2";
export const LEGACY_RELEASE_COMMAND = "mpep-christina-release-idle";
export const RELEASE_PREFIX = "mpep-christina-release:v2:";
export const LEGACY_RELEASE_PREFIX = "mpep-christina-release:v1:";
export const RELEASE_CAPABILITY = "Internal christina-mode command: verify quiescence and request clean shutdown (signed admission v1, release proof v2).";
export const RELEASE_IDENTITY_FENCE = ".release-identity-unresolved";
export const RELEASE_IDENTITY_UNRESOLVED = "Worker session identity could not be verified after an idle release attempt. Keep the existing worker/session or explicitly reset; refusing to reopen an unverified archive.";

export const RELEASE_REFUSALS = {
	admission: "Worker did not receive a valid, fresh idle-release admission from its launching manager",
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
		? !verifyReopenableWorkerArchive(dir, sessionFile, sessionId)
		: base !== `${sessionId}.jsonl` && !base.endsWith(`_${sessionId}.jsonl`))) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	return { sessionId, sessionFile, empty: !info };
}

export function releaseCommand(nonce: string, identity: ReleaseIdentity, admission: ReleaseAdmission): string {
	return `/${RELEASE_COMMAND} ${Buffer.from(JSON.stringify({ nonce, ...identity, ...admission }), "utf8").toString("base64url")}`;
}

/** Both command tokens are protocol traffic, including the refusal-only legacy alias. */
export function isReservedReleaseCommand(command: string): boolean {
	return command === `/${RELEASE_COMMAND}` || command === `/${LEGACY_RELEASE_COMMAND}`;
}

function decodeReleaseRequest(args: string): (Partial<ReleaseIdentity & ReleaseAdmission> & { nonce: string }) | undefined {
	if (args.length > 16_384) return;
	try {
		const request = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
		if (typeof request?.nonce === "string" && /^[\da-f-]{36}$/.test(request.nonce)) return request;
	} catch { /* Malformed requests cannot authorize release. */ }
}

export const sameReleaseIdentity = (left: ReleaseIdentity, right: ReleaseIdentity): boolean =>
	left.sessionId === right.sessionId && isSamePath(left.sessionFile, right.sessionFile) && left.empty === right.empty;

export function releaseIdentityUnresolved(dir: string): boolean {
	try {
		return !!fs.lstatSync(path.join(dir, RELEASE_IDENTITY_FENCE), { throwIfNoEntry: false });
	} catch { return true; }
}

function publishReleaseFence(marker: string): void {
	try { fs.writeFileSync(marker, "", { flag: "wx", flush: true, mode: 0o600 }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export function setReleaseIdentityUnresolved(dir: string, unresolved: boolean): void {
	const marker = path.join(dir, RELEASE_IDENTITY_FENCE);
	if (unresolved) {
		publishReleaseFence(marker);
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not durably fence the provisional worker archive identity.");
		return;
	}
	try { fs.unlinkSync(marker); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	// Sync even after ENOENT. If removal is not durable, put back the marker
	// so readers still fail closed; the caller must also keep the slot lease.
	if (!fsyncDirectoryBestEffort(dir)) {
		try {
			publishReleaseFence(marker);
			fsyncDirectoryBestEffort(dir);
		} catch { /* Surface the failure to the lease owner either way. */ }
		throw new Error("Could not durably clear the provisional worker archive identity fence.");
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

type ReleaseSession = Pick<ExtensionContext["sessionManager"], "getSessionDir" | "getHeader" | "getEntries" | "getLeafId">;

/** Finish a verified idle release synchronously; a refusal means no lazy checkpoint was left at Pi's path. */
export function finishReleaseArchive(
	session: ReleaseSession, identity: ReleaseIdentity, shutdown: () => void,
	finalCheck?: () => ReleaseRefusal["reason"] | undefined,
): ReleaseRefusal["reason"] | undefined {
	const { sessionFile, sessionId, empty } = identity;
	let entries: ReturnType<ReleaseSession["getEntries"]>;
	let leaf: ReturnType<ReleaseSession["getLeafId"]>;
	const matches = () => workerArchiveMatchesActiveBranch(sessionFile, sessionId, entries, leaf);
	try {
		entries = session.getEntries();
		leaf = session.getLeafId();
		if (empty ? !activeBranchProof(entries, leaf) : !matches()) return "leaf";
	} catch { return "leaf"; }

	let discard: (() => boolean) | undefined;
	if (empty) {
		try {
			// Pi may have unflushed model, thinking or extension entries even before the first turn.
			const header = session.getHeader();
			if (header?.id !== sessionId) return "checkpoint";
			const jsonl = [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n";
			discard = linkPrivateArchive(sessionFile, jsonl, ".release-");
			if (!verifyReopenableWorkerArchive(session.getSessionDir(), sessionFile, sessionId) || !matches() ||
				!fsyncDirectoryBestEffort(path.dirname(sessionFile))) {
				throw new Error("The published checkpoint did not verify.");
			}
		} catch (error) {
			if (discard && !discard()) throw error; // No ordinary refusal when rollback is unproved.
			return "checkpoint";
		}
	}
	// Archive work can outlast a process snapshot. External transports run independently
	// of this JS thread. Roll back our checkpoint if the last admission check refuses.
	let refusal: ReleaseRefusal["reason"] | undefined;
	try { refusal = finalCheck?.(); } catch { refusal = "unverified"; }
	if (refusal) {
		if (discard && !discard()) throw new Error("Could not roll back the idle-release checkpoint.");
		return refusal;
	}
	try {
		shutdown();
	} catch (error) {
		// Pi still considers its lazy file unflushed. Remove only our checkpoint before Pi can append again.
		if (discard && !discard()) throw error;
		return "shutdown_failed";
	}
}

/** Register only in the christina RPC worker. A release asks Pi to shut itself down, never sends EOF on a stale sample. */
export function registerWorkerReleaseGuard(pi: ExtensionAPI, runtime: ReleaseRuntime = workerReleaseRuntime()): void {
	const admitted = workerReleaseVerifier();
	let committed: string | undefined;
	pi.on("session_shutdown", (event, ctx) => {
		if (committed && event.reason === "quit") ctx.ui.notify(`${RELEASE_PREFIX}${committed}:shutdown`, "info");
	});
	pi.on("tool_call", () => {
		if (committed) return { block: true, reason: "Christina worker is shutting down after idle release." };
	});
	// The v1 manager discovers commands by name/source alone. Consume its RPC
	// prompt and let Pi ACK it as handled, but speak only the old refusal wire
	// format. Do not advertise the current capability under the legacy name.
	pi.registerCommand(LEGACY_RELEASE_COMMAND, {
		description: "Internal christina-mode command: refuse obsolete idle release requests.",
		handler: async (args, ctx) => {
			const request = decodeReleaseRequest(args);
			if (request) ctx.ui.notify(`${LEGACY_RELEASE_PREFIX}${request.nonce}:unverified`, "info");
		},
	});
	pi.registerCommand(RELEASE_COMMAND, {
		description: RELEASE_CAPABILITY,
		handler: async (args, ctx) => {
			const request = decodeReleaseRequest(args);
			if (!request) return;
			const { nonce, sessionId, sessionFile, empty } = request;
			const refuse = (reason: keyof typeof RELEASE_REFUSALS, actualIdentity?: ReleaseIdentity) => {
				const evidence = actualIdentity ? `:${Buffer.from(JSON.stringify(actualIdentity), "utf8").toString("base64url")}` : "";
				ctx.ui.notify(`${RELEASE_PREFIX}${nonce}:${reason}${evidence}`, "info");
			};
			if (committed) return refuse("busy");
			if (typeof sessionId !== "string" || typeof sessionFile !== "string" || typeof empty !== "boolean") return;
			if (!admitted?.(nonce, { sessionId, sessionFile, empty }, request)) return refuse("admission");
			const session = ctx.sessionManager;
			let identity: ReleaseIdentity;
			try {
				identity = validateReleaseIdentity(session.getSessionDir(), {
					sessionId: session.getSessionId(), sessionFile: session.getSessionFile(),
				});
				if (!sameReleaseIdentity(identity, { sessionId, sessionFile, empty })) return refuse("identity", identity);
			} catch {
				return refuse("identity");
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return refuse("busy");
			const failure = finishReleaseArchive(session, identity, () => {
				committed = nonce;
				ctx.shutdown();
			}, () => {
				if (!ctx.isIdle() || ctx.hasPendingMessages()) return "busy";
				const pending = runtime.pendingNextTurn(ctx);
				if (pending !== false) return pending ? "next_turn" : "next_turn_unverified";
				const children = childStatus(runtime.ownsMcpChild);
				return children === "clear" ? undefined : children;
			});
			if (failure) {
				committed = undefined;
				return refuse(failure);
			}
		},
	});
}
