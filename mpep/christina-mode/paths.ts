/**
 * Directory layout for the christina-mode plugin.
 *
 * All persistent configuration and worker session data live under MPEP's
 * shared cache directory, outside the installed package:
 *
 *   mpep-cache/christina-mode/
 *   ├── christina-mode.md                     user-editable YAML config (prompts are built-in)
 *   └── sessions/
 *       └── <storage-key>/                one folder per foreground session
 *           ├── worker/                   legacy lock compatibility anchor
 *           └── workers/
 *               └── w1/                  stable worker slot (w2, w3, …)
 *                   ├── meta.json        worker metadata & error snapshot
 *                   └── <uuid>.jsonl     worker Pi session transcript
 */

import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getCacheDir } from "../shared/paths.ts";

const LAUNCH_CWD = process.cwd();

/**
 * Resolve a session file path into a stable filesystem-aware identity
 * (handles unflushed files via their real parent and preserves case-sensitive names).
 */
function canonicalizeSessionFilePath(sessionFile: string): string {
	const abs = resolve(sessionFile);
	let canonical = abs;
	try {
		canonical = realpathSync.native?.(abs) ?? realpathSync(abs);
	} catch {
		try {
			const realParent = realpathSync.native?.(dirname(abs)) ?? realpathSync(dirname(abs));
			canonical = join(realParent, basename(abs));
		} catch {
			canonical = abs;
		}
	}
	// Preserve directory/file casing (NTFS supports per-directory case sensitivity),
	// normalizing only Windows drive letter case.
	return process.platform === "win32"
		? canonical.replace(/^[A-Z]:/, (d) => d.toLowerCase())
		: canonical;
}

/**
 * Keep directory names filesystem-safe across platforms. Pure `[a-zA-Z0-9_-]`
 * IDs (such as UUIDs) stay unchanged; any sanitized ID adds a short hash
 * suffix to avoid collisions like `a.b` vs `a_b`.
 */
export function sanitizeId(id: string): string {
	const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (cleaned === id && id.length > 0) return id;
	const suffix = createHash("sha256").update(id).digest("hex").slice(0, 6);
	return `${cleaned || "session"}-${suffix}`;
}

function sessionPathKey(base: string, canonical: string): string {
	return `${base}-${createHash("sha256").update(canonical).digest("hex").slice(0, 8)}`;
}

/**
 * Derive an isolated cache directory key for the owning foreground session.
 * - Persistent sessions hash the canonical `.jsonl` path so two projects using
 *   the same custom `--session-id` never share or overwrite each other's worker,
 *   and filesystem aliases of an existing file map to the same worker.
 * - Ephemeral (`--no-session`) sessions receive a unique per-instance key so
 *   closing one ephemeral run can never delete another session's saved worker.
 */
export function buildWorkerSessionKey(
	sessionId: string,
	sessionFile: string | undefined,
	ephemeralToken?: string,
): string {
	const base = sanitizeId(sessionId);
	if (sessionFile) return sessionPathKey(base, canonicalizeSessionFilePath(sessionFile));
	const token = ephemeralToken ? sanitizeId(ephemeralToken) : String(process.pid);
	return `ephemeral-${base}-${token}`;
}

/**
 * Prior revisions on Windows lowercased the entire canonical session-file path
 * before hashing. Return that legacy key when it differs from the current
 * case-preserving key so existing Windows worker directories migrate seamlessly.
 */
export function buildLegacyWindowsWorkerSessionKey(
	sessionId: string,
	sessionFile: string | undefined,
): string | undefined {
	if (process.platform !== "win32" || !sessionFile) return undefined;
	const canonical = canonicalizeSessionFilePath(sessionFile);
	const legacy = canonical.toLowerCase();
	if (legacy === canonical) return undefined;
	return sessionPathKey(sanitizeId(sessionId), legacy);
}

function verifiedSessionKeyBase(storageKey: string, sessionFile: string): string | undefined {
	const base = /^([a-zA-Z0-9_-]+)-[a-f0-9]{8}$/.exec(storageKey)?.[1];
	return base && buildWorkerSessionKey(base, sessionFile) === storageKey ? base : undefined;
}

/** Find the pre-whitespace-fix POSIX key, without treating it as proof of ownership. */
export function legacyTrimmedPosixKey(storageKey: string, sessionFile: string | undefined): string | undefined {
	if (process.platform === "win32" || !sessionFile) return undefined;
	const trimmed = sessionFile.trim();
	if (!trimmed || trimmed === sessionFile) return undefined;
	const base = verifiedSessionKeyBase(storageKey, sessionFile);
	return base ? buildWorkerSessionKey(base, trimmed) : undefined;
}

/** Candidate predecessors, shared by foreground handoff and disk migration. */
export function legacyWorkerSessionKeys(
	storageKey: string,
	sessionFile: string | undefined,
	legacyWindowsKey?: string,
): string[] {
	const canonicalKey = sanitizeId(storageKey);
	const candidates = [legacyWindowsKey && sanitizeId(legacyWindowsKey)];
	if (sessionFile) {
		const base = verifiedSessionKeyBase(canonicalKey, sessionFile);
		if (base) {
			candidates.push(buildLegacyWindowsWorkerSessionKey(base, sessionFile));
			// Reproduce the old JavaScript trim before canonicalization, including
			// Unicode whitespace that may still be part of a real Windows filename.
			const historicalInput = sessionFile.trim();
			if (historicalInput && historicalInput !== sessionFile) {
				candidates.push(
					buildWorkerSessionKey(base, historicalInput),
					buildLegacyWindowsWorkerSessionKey(base, historicalInput),
				);
			}
		}
	}
	return [...new Set(candidates.filter((key): key is string => Boolean(key) && key !== canonicalKey))];
}

export function christinaModeRoot(launchCwd = LAUNCH_CWD): string {
	return resolve(launchCwd, getCacheDir(), "christina-mode");
}

export function configFilePath(): string {
	return join(christinaModeRoot(), "christina-mode.md");
}

export function preferencesFilePath(): string {
	return join(christinaModeRoot(), "preferences.json");
}

export function sessionsDir(launchCwd?: string): string {
	return join(christinaModeRoot(launchCwd), "sessions");
}

export function mainSessionDir(storageKey: string, launchCwd?: string): string {
	return join(sessionsDir(launchCwd), sanitizeId(storageKey));
}

export function legacyWorkerDir(storageKey: string, launchCwd?: string): string {
	return join(mainSessionDir(storageKey, launchCwd), "worker");
}

export function rosterLockDir(storageKey: string, launchCwd: string): string {
	// A roster lease must outlive an atomic rename of the corresponding session tree.
	return join(christinaModeRoot(launchCwd), "roster-locks", sanitizeId(storageKey));
}

export function workersDir(storageKey: string, launchCwd?: string): string {
	return join(mainSessionDir(storageKey, launchCwd), "workers");
}

export function workerOrdinal(id: string): number | undefined {
	if (!/^w[1-9]\d*$/.test(id)) return undefined;
	const ordinal = Number(id.slice(1));
	return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

export function workerDir(storageKey: string, workerId = "w1", launchCwd?: string): string {
	if (workerOrdinal(workerId) === undefined) throw new Error(`Invalid christina worker ID: ${workerId}`);
	return join(workersDir(storageKey, launchCwd), workerId);
}

export function ensureChristinaDirs(): void {
	mkdirSync(christinaModeRoot(), { recursive: true });
	mkdirSync(sessionsDir(), { recursive: true });
}
