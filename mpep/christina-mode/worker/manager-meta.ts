import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ChristinaConfig } from "../config.ts";
import { readLaunchDefaults, type LaunchDefaults } from "./launch-settings.ts";
import { checkExistingSessionIdentityConflict, discoverOrphanSession, findExistingSessionFile, fsyncDirectoryBestEffort } from "./session-files.ts";
import { RELEASE_IDENTITY_UNRESOLVED, type ReleaseIdentity } from "./release-guard.ts";
import { META_FILE, type WorkerMeta } from "./types.ts";

interface SlotMetaOptions {
	dir: string;
	ephemeral: boolean;
	cwd: string;
	mainSessionFile?: string;
	creationDefaults: LaunchDefaults;
	config: ChristinaConfig;
	inheritModel?: string;
	inheritThinking: string;
}

/** Inspect the raw on-disk record before filling modern defaults during hydration or import. */
export function legacyPinCwdFromMetadata(parsed: Partial<WorkerMeta> | null | undefined): string | undefined {
	// 5477dec's forkFrom could leave the pin at A. 3608556 still wrote unversioned
	// exact pins, but every such record included launchDefaults.
	return typeof parsed?.sessionFile === "string" && path.isAbsolute(parsed.sessionFile) &&
		typeof parsed.sessionId === "string" && !!parsed.sessionId.trim() &&
		!Object.hasOwn(parsed, "pinFormat") && !Object.hasOwn(parsed, "launchDefaults") &&
		Number.isFinite(parsed.createdAt) && Number.isFinite(parsed.updatedAt) &&
		typeof parsed.cwd === "string" && path.isAbsolute(parsed.cwd) ? parsed.cwd : undefined;
}

export function loadWorkerMeta(options: SlotMetaOptions): { meta: WorkerMeta; resumed: boolean; conflict?: string; legacyPinCwd?: string } {
	let conflict = checkExistingSessionIdentityConflict(options.dir, options.ephemeral, options.cwd, options.mainSessionFile);
	const metaPath = path.join(options.dir, META_FILE);
	try {
		const parsed = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as Partial<WorkerMeta> | null;
		if (parsed?.sessionFile !== undefined && (typeof parsed.sessionFile !== "string" ||
			typeof parsed.sessionId !== "string" || !parsed.sessionId.trim())) {
			conflict ??= "Saved worker transcript metadata has no verifiable file and session ID pair.";
		}
		if (typeof parsed?.sessionId === "string" && parsed.sessionId.trim()) {
			const savedFile = typeof parsed.sessionFile === "string" ? parsed.sessionFile : undefined;
			const legacyPinCwd = legacyPinCwdFromMetadata(parsed);
			// The constructor only inspects. The owner re-verifies the archive before wake.
			const lookup = findExistingSessionFile(options.dir, parsed.sessionId, false, savedFile, legacyPinCwd);
			const sessionExists = Boolean(lookup.file || lookup.pendingRecovery);
			const parsedMainFile = typeof parsed.mainSessionFile === "string" && parsed.mainSessionFile
				? parsed.mainSessionFile
				: undefined;
			const savedCwd = typeof parsed.cwd === "string" ? parsed.cwd : options.cwd;
			// Follow foreground cwd if Pi resumed into a replacement directory after the old one vanished.
			const effectiveCwd = savedCwd !== options.cwd ? options.cwd : savedCwd;
			const launchDefaults = readLaunchDefaults(parsed.launchDefaults, {
				...(parsed.model ? { model: parsed.model } : options.creationDefaults),
				thinking: parsed.thinking ?? options.creationDefaults.thinking,
			});
			const meta: WorkerMeta = {
				sessionId: parsed.sessionId,
				launchDefaults,
				sessionFile: savedFile,
				pinFormat: parsed.pinFormat,
				cwd: effectiveCwd,
				mainSessionFile: parsedMainFile ?? options.mainSessionFile,
				model: launchDefaults.modelOverride ?? options.config.model ?? parsed.model ?? options.inheritModel,
				thinking: launchDefaults.thinkingOverride ?? options.config.thinking ?? parsed.thinking ?? options.inheritThinking,
				createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
				updatedAt: Date.now(),
				lastError: typeof parsed.lastError === "string" ? parsed.lastError : undefined,
			};
			return { meta, conflict, resumed: sessionExists && !conflict, legacyPinCwd };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
			conflict ??= `Could not read worker metadata or archive: ${String(error)}`;
		}
	}
	const orphan = conflict ? undefined : discoverOrphanSession(options.dir);
	conflict ??= orphan?.reason;
	if (orphan?.sessionId) {
		const meta: WorkerMeta = {
			sessionId: orphan.sessionId,
			launchDefaults: options.creationDefaults,
			cwd: options.cwd,
			mainSessionFile: conflict ? undefined : options.mainSessionFile,
			model: options.creationDefaults.modelOverride ?? options.config.model ?? options.inheritModel,
			thinking: options.creationDefaults.thinkingOverride ?? options.config.thinking ?? options.inheritThinking,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		return { meta, conflict, resumed: !conflict };
	}
	const meta: WorkerMeta = {
		sessionId: randomUUID(),
		launchDefaults: options.creationDefaults,
		cwd: options.cwd,
		mainSessionFile: options.mainSessionFile,
		model: options.creationDefaults.modelOverride ?? options.config.model ?? options.inheritModel,
		thinking: options.creationDefaults.thinkingOverride ?? options.config.thinking ?? options.inheritThinking,
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
	return { meta, conflict, resumed: false };
}

export function writeWorkerMeta(dir: string, meta: WorkerMeta, flush = false): boolean {
	meta.updatedAt = Date.now();
	try {
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, META_FILE);
		const tmp = `${target}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { encoding: "utf-8", flush });
		fs.renameSync(tmp, target);
		return !flush || fsyncDirectoryBestEffort(dir);
	} catch {
		return false; // Best-effort except when committing an idle release.
	}
}

export function withReleaseIdentity(dir: string, meta: WorkerMeta, identity: ReleaseIdentity): WorkerMeta {
	if (identity.empty) {
		// A lazily allocated filename has never been pinned. The disappearance of
		// a previously verified transcript must not erase its recovery pointer.
		if (meta.sessionId === identity.sessionId && meta.sessionFile) {
			throw new Error("The verified worker transcript is missing; its saved path was preserved.");
		}
		const lookup = findExistingSessionFile(dir, identity.sessionId);
		if (lookup.file || lookup.pendingRecovery || lookup.recoveryBlocked) throw new Error(RELEASE_IDENTITY_UNRESOLVED);
	}
	return { ...meta, sessionId: identity.sessionId, sessionFile: identity.empty ? undefined : identity.sessionFile, pinFormat: "exact-v1" };
}
