/**
 * Pi runtime capability detection and CLI flag inheritance for spawning the
 * symbiotic christina worker process.
 */

import * as piSdk from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isPluginEnabled } from "../../manager/preferences.ts";
import { foregroundPiArgs, inspectPiRuntime } from "./pi-runtime.ts";
import type { LaunchModelTarget } from "./launch-settings.ts";
export { splitThinkingSuffix } from "./launch-settings.ts";
import { isSamePath, normalizeWindowsShellPath } from "./types.ts";

export interface PiRuntimeCapabilities {
	hasSettleCredentialWrites: boolean;
	runsBeforeAgentStartOnCustomWakeup: boolean;
	supportsBuiltinResourcePrefix: boolean;
	supportsToolExposure: boolean;
	supportsOverlayHandleDone: boolean;
}

function implementation(prototype: object | undefined, method: string): string {
	const member = prototype && Object.getOwnPropertyDescriptor(prototype, method)?.value;
	return typeof member === "function" ? Function.prototype.toString.call(member) : "";
}

/** Use the live SDK rather than stale sibling build files or a guessed version threshold. */
export function detectPiRuntimeCapabilities(): PiRuntimeCapabilities {
	const dispose = implementation(piSdk.AgentSessionRuntime?.prototype, "dispose");
	const wakeup = implementation(piSdk.AgentSession?.prototype, "sendCustomMessage");
	const resolveExtensions = implementation(piSdk.DefaultResourceLoader?.prototype, "loadExtensionPaths");
	const showCustom = implementation(piSdk.InteractiveMode?.prototype, "showExtensionCustom");
	return {
		hasSettleCredentialWrites: /\.settleCredentialWrites\s*\(/.test(dispose),
		runsBeforeAgentStartOnCustomWakeup: /messageType\s*:\s*["']custom["']/.test(wakeup),
		supportsBuiltinResourcePrefix: resolveExtensions.includes("Unknown built-in extension:"),
		supportsToolExposure: typeof Object.getOwnPropertyDescriptor(piSdk.AgentSession?.prototype ?? {}, "_getToolExposure")?.value === "function",
		supportsOverlayHandleDone: showCustom.includes("extensionOverlays") && /\.hide\s*\(/.test(showCustom),
	};
}

function isCliLocalResourcePath(value: string, supportsBuiltinPrefix: boolean): boolean {
	// Mirror Pi's `isLocalPath` (`utils/paths.ts`, case-sensitive scheme prefixes).
	const trimmed = value.trim();
	if (
		trimmed.startsWith("npm:") ||
		trimmed.startsWith("git:") ||
		trimmed.startsWith("github:") ||
		trimmed.startsWith("http:") ||
		trimmed.startsWith("https:") ||
		trimmed.startsWith("ssh:") ||
		(supportsBuiltinPrefix && trimmed.startsWith("builtin:"))
	) {
		return false;
	}
	return true;
}

function resolveCliExtensionSource(
	source: string,
	launchCwd: string,
	supportsBuiltinPrefix: boolean,
): string {
	// Mirror Pi's `resolveCliPaths` -> `resolvePath(value, cwd)` in `main.ts`
	// (no Unicode-space normalization, case-sensitive `file://` and package
	// prefixes, and child-side resource loaders keep their own normalization).
	if (!isCliLocalResourcePath(source, supportsBuiltinPrefix)) return source;
	const normalized = normalizeWindowsShellPath(source);
	const home = homedir();
	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return path.join(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) {
		try {
			return fileURLToPath(normalized);
		} catch {
			return source;
		}
	}
	return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(launchCwd, normalized);
}

/**
 * Forward relevant foreground CLI security, tool, extension, MCP, discovery,
 * and extension-registered flags from a verified Pi CLI, never from an SDK host,
 * while honoring `--` and skipping Pi startup-only flags cleanly.
 */
export function buildInheritedCliArgs(
	launchCwd: string,
	projectTrusted: boolean | undefined,
	modelTarget: LaunchModelTarget | undefined,
): {
	args: string[];
	trailingFlags: string[];
} {
	const foregroundArgs = foregroundPiArgs(inspectPiRuntime());
	const argv: string[] = [];
	// Pi consumes --agent-dir before its normal parser and stores the absolute
	// result in PI_CODING_AGENT_DIR. The launch plan already carries that value;
	// forwarding a relative flag could override it from the worker's cwd.
	for (let i = 0; i < foregroundArgs.length; i++) {
		const arg = foregroundArgs[i]!;
		if (arg === "--") break;
		if (arg === "--agent-dir") i++;
		else if (!arg.startsWith("--agent-dir=")) argv.push(arg);
	}
	const supportsBuiltinPrefix = detectPiRuntimeCapabilities().supportsBuiltinResourcePrefix;
	const args: string[] = [];
	const trailingFlags: string[] = [];
	let cliTrust: "--approve" | "--no-approve" | undefined;
	let noExtensions = false;
	const extensions: string[] = [];

	const BUILTIN_NO_ARG_FLAGS = new Set([
		"--help",
		"-h",
		"--version",
		"-v",
		"--no-session",
		"--continue",
		"-c",
		"--resume",
		"-r",
	]);

	const BUILTIN_VALUE_SKIP_FLAGS = new Set([
		"--mode",
		"--system-prompt",
		"--append-system-prompt",
		"--name",
		"-n",
		"--session",
		"--session-id",
		"--fork",
		"--session-dir",
		"--thinking",
		"--export",
		"--theme",
		"--use-theme",
		"--tui-mode",
	]);

	// Built-in value-taking long flags that fall through to Pi's `unknownFlags`
	// ONLY when they appear bare at the very end of `argv`. Keep them in
	// `trailingFlags` so appended worker flags (`--model`, `--thinking`, `-e`)
	// never get consumed as their value.
	const BUILTIN_VALUE_LONG_FLAGS = new Set([
		"--tools",
		"--exclude-tools",
		"--extension",
		"--skill",
		"--prompt-template",
		"--api-key",
		"--provider",
		"--model",
		"--models",
		"--mode",
		"--system-prompt",
		"--append-system-prompt",
		"--name",
		"--session",
		"--session-id",
		"--fork",
		"--session-dir",
		"--thinking",
		"--export",
		"--theme",
		"--use-theme",
		"--tui-mode",
	]);

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--approve" || arg === "-a") {
			cliTrust = "--approve";
		} else if (arg === "--no-approve" || arg === "-na") {
			cliTrust = "--no-approve";
		} else if (arg === "--no-extensions" || arg === "-ne") {
			noExtensions = true;
		} else if (arg === "--no-tools" || arg === "-nt") {
			args.push("--no-tools");
		} else if (arg === "--no-builtin-tools" || arg === "-nbt") {
			args.push("--no-builtin-tools");
		} else if (arg === "--no-mcp") {
			args.push("--no-mcp");
		} else if (arg === "--no-skills" || arg === "-ns") {
			args.push("--no-skills");
		} else if (arg === "--no-prompt-templates" || arg === "-np") {
			args.push("--no-prompt-templates");
		} else if (arg === "--no-themes") {
			args.push("--no-themes");
		} else if (arg === "--no-context-files" || arg === "-nc") {
			args.push("--no-context-files");
		} else if (arg === "--offline" || arg === "--verbose") {
			args.push(arg);
		} else if ((arg === "--tools" || arg === "-t") && i + 1 < argv.length) {
			args.push("--tools", argv[++i]!);
		} else if ((arg === "--exclude-tools" || arg === "-xt") && i + 1 < argv.length) {
			args.push("--exclude-tools", argv[++i]!);
		} else if ((arg === "--extension" || arg === "-e") && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) extensions.push(resolveCliExtensionSource(value, launchCwd, supportsBuiltinPrefix));
		} else if (arg === "--skill" && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) args.push("--skill", resolveCliExtensionSource(value, launchCwd, supportsBuiltinPrefix));
		} else if (arg === "--prompt-template" && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) args.push("--prompt-template", resolveCliExtensionSource(value, launchCwd, supportsBuiltinPrefix));
		} else if (arg === "--api-key" || arg.startsWith("--api-key=")) {
			// Pi binds this generic key to its own startup selection. Even an exact
			// foreground provider match cannot prove the child's catalog or fallback.
			// Keep the worker on its own configured Pi credentials instead.
			if (arg === "--api-key" && i + 1 < argv.length) i++;
		} else if (arg === "--provider" || arg === "--model" || arg === "--models") {
			// The slot owns the selection, and the foreground cycling list is UI-only.
			if (i + 1 < argv.length) i++;
		} else if (/^--(?:provider|model|models)=/.test(arg)) {
			continue;
		} else if (arg === "--print" || arg === "-p" || arg === "--list-models") {
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) {
				i++;
			}
		} else if (BUILTIN_NO_ARG_FLAGS.has(arg)) {
			continue;
		} else if (BUILTIN_VALUE_SKIP_FLAGS.has(arg)) {
			if (i + 1 < argv.length) {
				i++;
			} else if (arg.startsWith("--") && BUILTIN_VALUE_LONG_FLAGS.has(arg)) {
				trailingFlags.push(arg);
			}
		} else if (arg.startsWith("--")) {
			// Forward extension-registered flags (including `--extension=...`, `--skill=...`,
			// `--ssh`, `--plan`) identically to Pi's parseArgs.
			if (arg.includes("=")) {
				args.push(arg);
			} else if (BUILTIN_VALUE_LONG_FLAGS.has(arg) && i === argv.length - 1) {
				trailingFlags.push(arg);
			} else {
				args.push(arg);
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) {
					args.push(next);
					i++;
				}
			}
		}
	}

	// Only forward a process-wide `--approve` when the user explicitly passed
	// `--approve`/`-a` on the foreground CLI (and the worker cwd is trusted).
	// Interactive session-only trust for the foreground cwd is scoped via
	// `MPEP_CHRISTINA_TRUSTED_CWD` + `project_trust` hook so switching sessions into
	// an untrusted project inside the worker still honors its trust decision.
	if (projectTrusted === false) args.push("--no-approve");
	else if (cliTrust) args.push(cliTrust);

	if (noExtensions) args.push("--no-extensions");
	for (const ext of extensions) {
		args.push("-e", ext);
	}

	// Always include the worker helper: idle release and tree navigation use
	// private RPC commands, even when no project extensions were discovered.
	const mpepRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
	const rmEntry = path.join(mpepRoot, "christina-mode", "index.ts");
	const rmDir = path.join(mpepRoot, "christina-mode");

	if (noExtensions || extensions.length > 0) {
		if (isPluginEnabled("delete-guard")) {
			const dgEntry = path.join(mpepRoot, "delete-guard", "index.ts");
			const dgDir = path.join(mpepRoot, "delete-guard");
			if (!extensions.some((ext) => path.isAbsolute(ext) && (isSamePath(ext, dgEntry) || isSamePath(ext, dgDir)))) {
				args.push("-e", dgEntry);
			}
		}
		if (isPluginEnabled("turn-notify")) {
			const tnEntry = path.join(mpepRoot, "turn-notify", "index.ts");
			const tnDir = path.join(mpepRoot, "turn-notify");
			if (!extensions.some((ext) => path.isAbsolute(ext) && (isSamePath(ext, tnEntry) || isSamePath(ext, tnDir)))) {
				args.push("-e", tnEntry);
			}
		}
	}
	if (!extensions.some((ext) => path.isAbsolute(ext) && (isSamePath(ext, rmEntry) || isSamePath(ext, rmDir)))) {
		args.push("-e", rmEntry);
	}

	if (modelTarget?.kind === "structured") {
		const { provider, modelId } = modelTarget;
		// Both Pi resolvers accept a qualified ID with --provider, including
		// IDs that themselves begin with that provider's prefix.
		args.push("--provider", provider, "--model", `${provider}/${modelId}`);
	} else if (modelTarget) {
		// Pi resolves the original reference against the child's catalog and auth.
		// No foreground-derived provider constraint or inline key is safe here.
		args.push("--model", modelTarget.model);
	}

	return { args, trailingFlags };
}
