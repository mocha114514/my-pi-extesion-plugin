import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getCacheDir } from "../shared/paths.ts";

export function sanitizeId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Use the same directory identity on both case-sensitive and insensitive filesystems. */
export function canonicalId(id: string): string {
	return sanitizeId(id).toLowerCase();
}

function canonicalPath(input: string): string {
	let current = resolve(input);
	const missing: string[] = [];
	for (;;) {
		try {
			// On Windows the native result already gives the existing entry's
			// spelling; folding case would merge distinct case-sensitive entries.
			return join(realpathSync.native(current), ...missing.reverse());
		} catch (error) {
			// Pi already knows the filename before the first turn materializes it.
			// Resolve the existing prefix so a symlinked session directory still aliases.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			missing.push(basename(current));
			current = parent;
		}
	}
}

export interface MainSessionIdentity {
	readonly kind: "file" | "memory";
	readonly sessionId: string;
	/** Canonical session-file path, or canonical cwd for an in-memory session. */
	readonly path: string;
}

export function mainSessionIdentity(sessionFile: string | undefined, cwd: string, sessionId: string): MainSessionIdentity {
	if (!sessionId || sessionId.includes("\0")) throw new Error("Invalid subagent main-session ID.");
	// Pi can return a relative file from a relative session directory. Its filesystem
	// writes resolve it from the host process, not the session header's runtime cwd.
	return sessionFile
		? { kind: "file", sessionId, path: canonicalPath(sessionFile) }
		: { kind: "memory", sessionId, path: canonicalPath(cwd) };
}

function hashIdentity(version: string, values: readonly string[]): string {
	return `${version}-${createHash("sha256").update(JSON.stringify(values)).digest("hex")}`;
}

export function mainSessionStorageKey(identity: MainSessionIdentity): string {
	return hashIdentity("v3", [identity.kind, identity.path, identity.sessionId]);
}

export function mainSessionKey(sessionFile: string | undefined, cwd: string, sessionId: string): string {
	return mainSessionStorageKey(mainSessionIdentity(sessionFile, cwd, sessionId));
}

/** A lookup hint only. The old file key did not encode the session ID. */
export function legacyV2MainSessionKey(identity: MainSessionIdentity): string {
	const oldPath = process.platform === "win32" ? identity.path.toLowerCase() : identity.path;
	return hashIdentity("v2", identity.kind === "file" ? [identity.kind, oldPath] : [identity.kind, oldPath, identity.sessionId]);
}

export function subagentRoot(): string {
	// getCacheDir delegates tilde expansion and PI_CODING_AGENT_DIR to Pi.
	return resolve(getCacheDir(), "subagent");
}

export function agentsDir(): string {
	return join(subagentRoot(), "agents");
}

export function sessionsDir(): string {
	return join(subagentRoot(), "sessions");
}

/** Pre-v2 stored the sanitized session ID verbatim. Never probe a versioned key as pre-v2. */
export function legacySessionIdDirectory(identity: MainSessionIdentity): string | undefined {
	const id = sanitizeId(identity.sessionId);
	return id && !/^v[23]-[a-f0-9]{64}$/i.test(id) ? join(sessionsDir(), id) : undefined;
}

function checkedSessionKey(key: string): string {
	if (!/^v[23]-[a-f0-9]{64}$/.test(key)) throw new Error("Invalid subagent main-session key.");
	return key;
}

function checkedInstanceKey(id: string): string {
	if (!id || id.includes("\0")) throw new Error("Invalid subagent instance ID.");
	return canonicalId(id);
}

export function mainSessionDir(key: string): string {
	return join(sessionsDir(), checkedSessionKey(key));
}

export function instanceDir(key: string, instanceId: string): string {
	return join(mainSessionDir(key), checkedInstanceKey(instanceId));
}

/** The lease history must outlive both instance deletion and empty session-folder cleanup. */
export function instanceLeaseDir(key: string, instanceId: string): string {
	return join(subagentRoot(), "leases", checkedSessionKey(key), checkedInstanceKey(instanceId));
}

export function ensureSubagentDirs(): void {
	mkdirSync(agentsDir(), { recursive: true });
	mkdirSync(sessionsDir(), { recursive: true });
}
