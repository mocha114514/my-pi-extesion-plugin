import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readSessionHeader } from "./session-files.ts";
import { isPathInsideDir, isSamePath } from "./types.ts";

export const RELEASE_COMMAND = "mpep-relay-release-idle";
export const RELEASE_PREFIX = "mpep-relay-release:v1:";

export const RELEASE_REFUSALS = {
	busy: "Worker became busy or has pending messages",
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
export function validateReleaseIdentity(dir: string, state: Record<string, unknown>): ReleaseIdentity {
	const { sessionId, sessionFile } = state;
	if (typeof sessionId !== "string" || !/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(sessionId) ||
		typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) ||
		!isSamePath(path.dirname(sessionFile), dir) || !isPathInsideDir(sessionFile, dir)) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	const base = path.basename(sessionFile);
	if (base !== `${sessionId}.jsonl` && !base.endsWith(`_${sessionId}.jsonl`)) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	if (fs.readdirSync(dir).some(name => name !== base && name.endsWith(".jsonl") && name.includes(sessionId))) {
		throw new Error("Multiple session files match the worker identity; cannot determine which archive would wake");
	}
	const info = fs.lstatSync(sessionFile, { throwIfNoEntry: false });
	if (info && (!info.isFile() || info.nlink !== 1 || readSessionHeader(sessionFile)?.id !== sessionId)) {
		throw new Error(RELEASE_REFUSALS.identity);
	}
	return { sessionId, sessionFile, empty: !info };
}

export function releaseCommand(nonce: string, identity: ReleaseIdentity): string {
	return `/${RELEASE_COMMAND} ${Buffer.from(JSON.stringify({ nonce, ...identity }), "utf8").toString("base64url")}`;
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

/**
 * No public subagent API can fence its pool. At the final check, look for ANY
 * direct child (a resident or detached subagent still has this parent). Do not
 * guess which children are safe to stop. Verify the scanner sees itself so a
 * restricted or malformed process listing cannot be mistaken for an empty one.
 */
function childStatus(): "clear" | "children" | "unverified" {
	const options = { encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 } as const;
	if (process.platform === "win32") {
		const systemRoot = process.env.SystemRoot;
		if (!systemRoot || !path.isAbsolute(systemRoot)) return "unverified";
		const ps = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const scan = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command",
			`$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${process.pid}' | ForEach-Object { $_.ProcessId }`,
		], options);
		if (scan.error || scan.status !== 0 || !scan.pid) return "unverified";
		const pids = scan.stdout.trim().split(/\s+/);
		if (!pids.every(pid => /^\d+$/.test(pid)) || !pids.includes(String(scan.pid))) return "unverified";
		return pids.some(pid => Number(pid) !== scan.pid) ? "children" : "clear";
	}

	const ps = ["/bin/ps", "/usr/bin/ps"].find(file => fs.existsSync(file));
	if (!ps) return "unverified";
	const scan = spawnSync(ps, ["-axo", "pid=,ppid="], options);
	if (scan.error || scan.status !== 0 || !scan.pid) return "unverified";
	let verified = false;
	let child = false;
	for (const line of scan.stdout.trim().split(/\r?\n/)) {
		const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
		if (!match) return "unverified";
		if (Number(match[2]) !== process.pid) continue;
		if (Number(match[1]) === scan.pid) verified = true;
		else child = true;
	}
	return !verified ? "unverified" : child ? "children" : "clear";
}

/** Register only in the relay RPC worker. A release asks Pi to shut itself down, never sends EOF on a stale sample. */
export function registerWorkerReleaseGuard(pi: ExtensionAPI): void {
	let committed: string | undefined;
	pi.on("session_shutdown", (event, ctx) => {
		if (committed && event.reason === "quit") ctx.ui.notify(`${RELEASE_PREFIX}${committed}:shutdown`, "info");
	});
	pi.on("tool_call", () => {
		if (committed) return { block: true, reason: "Relay worker is shutting down after idle release." };
	});
	pi.registerCommand(RELEASE_COMMAND, {
		description: "Internal relay-mode command: verify quiescence and request clean shutdown.",
		handler: async (args, ctx) => {
			let request: ReleaseIdentity & { nonce: string };
			try {
				if (args.length > 16_384) return;
				request = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
				if (typeof request.nonce !== "string" || !/^[\da-f-]{36}$/.test(request.nonce)) return;
			} catch {
				return;
			}
			const refuse = (reason: keyof typeof RELEASE_REFUSALS) => ctx.ui.notify(`${RELEASE_PREFIX}${request.nonce}:${reason}`, "info");
			if (committed || !ctx.isIdle() || ctx.hasPendingMessages()) return refuse("busy");
			const session = ctx.sessionManager;
			let identity: ReleaseIdentity;
			try {
				const file = session.getSessionFile();
				if (session.getSessionId() !== request.sessionId || !file || file !== request.sessionFile) return refuse("identity");
				identity = validateReleaseIdentity(session.getSessionDir(), { sessionId: request.sessionId, sessionFile: file });
				if (identity.empty !== request.empty) return refuse("identity");
			} catch {
				return refuse("identity");
			}
			const children = childStatus();
			if (children !== "clear") return refuse(children);
			// No await between the last checks and handing off to Pi's graceful
			// shutdown. The manager has fenced RPC work and does not close stdin.
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return refuse("busy");
			let discard: (() => boolean) | undefined;
			try {
				// Even before the first turn, Pi may have unflushed model, thinking,
				// or extension entries. Copy its public header and entire entry tree.
				if (identity.empty) discard = checkpointLazySession(session, identity);
			} catch {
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
