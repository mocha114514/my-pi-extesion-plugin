import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../../shared/delete-approval.ts";
import type { RelayConfig } from "../config.ts";
import { buildInheritedCliArgs, detectPiRuntimeCapabilities } from "./cli.ts";
import { resolveLaunchSettings, type LaunchDefaults } from "./launch-settings.ts";
import { RELAY_TRUSTED_CWD_ENV, RELAY_WORKER_ENV, type ModelDescriptor, type WorkerMeta } from "./types.ts";

interface WorkerLaunchInput {
	cwd: string;
	dir: string;
	launchCwd: string;
	config: RelayConfig;
	creationDefaults: LaunchDefaults;
	meta: WorkerMeta;
	existingFile: string;
	sessionMatchesCwd: boolean;
	projectTrusted?: boolean;
	availableModels: readonly ModelDescriptor[];
	verifyApiKeyForProvider?: (provider: string, apiKey: string) => Promise<boolean>;
	workerStartupEnv: Record<string, string>;
	checkCurrent(): void;
}

/** Build a launch description without publishing a child or changing worker metadata. */
export async function planWorkerLaunch(input: WorkerLaunchInput) {
	// Never forward foreground project trust unless the worker session's actual cwd matches `input.cwd`.
	const effectiveProjectTrusted = input.sessionMatchesCwd ? input.projectTrusted : false;
	const { model, provider, modelId, thinking } = resolveLaunchSettings(input.config, input.meta.launchDefaults ?? input.creationDefaults, input.availableModels);
	// Derive all three CLI values from the same slot, never from a later foreground model.
	const configModel = provider && modelId ? undefined : model;

	const inherited = buildInheritedCliArgs(
		input.launchCwd,
		effectiveProjectTrusted,
		configModel,
		provider,
		modelId,
		input.availableModels,
	);
	if (inherited.apiKeyCandidate && input.verifyApiKeyForProvider) {
		const candidate = inherited.apiKeyCandidate;
		const ok = await input.verifyApiKeyForProvider(candidate.provider, candidate.apiKey).catch(() => false);
		input.checkCurrent();
		// Use exactly the candidate that was verified; don't resample process.argv
		// across an asynchronous credential check or change the resolved provider.
		if (ok) inherited.args.push("--api-key", candidate.apiKey);
	}
	const absSessionDir = path.resolve(input.launchCwd, input.dir);
	const absExistingFile = path.resolve(input.launchCwd, input.existingFile);
	const args = [
		"--mode", "rpc",
		"--session-dir", absSessionDir,
		"--session", absExistingFile,
		...inherited.args,
	];

	input.checkCurrent();
	if (model && !inherited.modelPinnedByArgs) args.push("--model", model);
	if (thinking) args.push("--thinking", thinking);
	if (inherited.trailingFlags.length > 0) args.push(...inherited.trailingFlags);

	const caps = detectPiRuntimeCapabilities();
	const env: Record<string, string> = {
		...input.workerStartupEnv,
		[RELAY_WORKER_ENV]: "1",
		[DELETE_GUARD_CHILD_ENV]: "1",
		// Anchor user agent directory to foreground launchCwd so switching
		// worker cwd never changes the trusted user-extension root.
		PI_CODING_AGENT_DIR: path.resolve(input.launchCwd, getAgentDir()),
		// Scope interactive foreground trust strictly to this cwd instead of
		// passing a process-wide `--approve` flag.
		...(effectiveProjectTrusted === true && !inherited.args.includes("--approve")
			? { [RELAY_TRUSTED_CWD_ENV]: path.resolve(input.cwd) }
			: {}),
		...(!caps.hasSettleCredentialWrites ? { PI_OFFLINE: "1" } : {}),
	};
	return { args, env, model, thinking };
}
