import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../../shared/delete-approval.ts";
import type { ChristinaConfig } from "../config.ts";
import { buildInheritedCliArgs, detectPiRuntimeCapabilities } from "./cli.ts";
import { selectWorkerLaunchSettings, type LaunchDefaults } from "./launch-settings.ts";
import { CHRISTINA_TRUSTED_CWD_ENV, CHRISTINA_WORKER_ENV, type ModelDescriptor, type WorkerMeta } from "./types.ts";

interface WorkerLaunchInput {
	cwd: string;
	dir: string;
	launchCwd: string;
	config: ChristinaConfig;
	creationDefaults: LaunchDefaults;
	meta: WorkerMeta;
	existingFile: string;
	sessionMatchesCwd: boolean;
	projectTrusted?: boolean;
	availableModels: readonly ModelDescriptor[];
	// Retained for the manager/rebind API; a foreground check never grants worker auth.
	verifyApiKeyForProvider?: (provider: string, apiKey: string) => Promise<boolean>;
	workerStartupEnv: Record<string, string>;
	checkCurrent(): void;
}

/** Build a launch description without publishing a child or changing worker metadata. */
export async function planWorkerLaunch(input: WorkerLaunchInput) {
	// Never forward foreground project trust unless the worker session's actual cwd matches `input.cwd`.
	const effectiveProjectTrusted = input.sessionMatchesCwd ? input.projectTrusted : false;
	const { target, thinking, thinkingArg } = selectWorkerLaunchSettings(
		input.config, input.meta.launchDefaults ?? input.creationDefaults, input.availableModels,
	);
	const inherited = buildInheritedCliArgs(input.launchCwd, effectiveProjectTrusted, target);
	const absSessionDir = path.resolve(input.launchCwd, input.dir);
	const absExistingFile = path.resolve(input.launchCwd, input.existingFile);
	const args = [
		"--mode", "rpc",
		"--session-dir", absSessionDir,
		"--session", absExistingFile,
		...inherited.args,
	];

	input.checkCurrent();
	if (thinkingArg) args.push("--thinking", thinkingArg);
	if (inherited.trailingFlags.length > 0) args.push(...inherited.trailingFlags);

	const caps = detectPiRuntimeCapabilities();
	const env: Record<string, string> = {
		...input.workerStartupEnv,
		[CHRISTINA_WORKER_ENV]: "1",
		[DELETE_GUARD_CHILD_ENV]: "1",
		// Anchor user agent directory to foreground launchCwd so switching
		// worker cwd never changes the trusted user-extension root.
		PI_CODING_AGENT_DIR: path.resolve(input.launchCwd, getAgentDir()),
		// Scope interactive foreground trust strictly to this cwd instead of
		// passing a process-wide `--approve` flag.
		...(effectiveProjectTrusted === true && !inherited.args.includes("--approve")
			? { [CHRISTINA_TRUSTED_CWD_ENV]: path.resolve(input.cwd) }
			: {}),
		...(!caps.hasSettleCredentialWrites ? { PI_OFFLINE: "1" } : {}),
	};
	return { args, env, model: target?.model, thinking };
}
