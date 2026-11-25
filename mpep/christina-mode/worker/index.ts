/**
 * Public exports for the christina-mode worker subsystem.
 */

export {
	isSamePath,
	CHRISTINA_COMPACT_PREFIX,
	CHRISTINA_TRUSTED_CWD_ENV,
	CHRISTINA_WORKER_ENV,
	type ModelDescriptor,
	type PendingWorkerApproval,
	type ChristinaWorkerHooks,
	type WorkerActivityItem,
	type WorkerMeta,
	type WorkerSnapshot,
	type WorkerStatus,
} from "./types.ts";
export {
	buildInheritedCliArgs,
	detectPiRuntimeCapabilities,
	type PiRuntimeCapabilities,
} from "./cli.ts";
export { recoverStaleRebaseBackups } from "./session-files.ts";
export { cleanupPreservedEphemeralWorkerDir } from "./disposal.ts";
export type { WorkerLaunchOverrides } from "./launch-settings.ts";
export { ChristinaWorkerManager } from "./manager.ts";
