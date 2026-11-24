/**
 * Pi runtime capability detection, catalog model resolution, and CLI flag
 * inheritance for spawning the symbiotic relay worker process.
 */

import { VERSION as HOST_PI_VERSION } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isPluginEnabled } from "../../manager/preferences.ts";
import { getPiInvocation } from "../rpc-client.ts";
import { resolveLaunchSettings } from "./launch-settings.ts";
export { splitThinkingSuffix } from "./launch-settings.ts";
import {
	isSamePath,
	normalizeWindowsShellPath,
	type ModelDescriptor,
} from "./types.ts";

export interface PiRuntimeCapabilities {
	hasSettleCredentialWrites: boolean;
	runsBeforeAgentStartOnCustomWakeup: boolean;
	supportsBuiltinResourcePrefix: boolean;
	supportsToolExposure: boolean;
	supportsOverlayHandleDone: boolean;
}

function findPiCoreFile(entryPath: string, fileName: string): string | undefined {
	let dir = path.dirname(entryPath);
	for (let depth = 0; depth < 5; depth++) {
		const candidates = [
			path.join(dir, "dist", "core", fileName),
			path.join(dir, "core", fileName),
		];
		for (const candidate of candidates) {
			if (fs.existsSync(candidate)) return candidate;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function isModernPiVersion(version: unknown): boolean {
	if (typeof version !== "string") return false;
	const match = version.trim().match(/^(\d+)\.(\d+)/);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 1 || (major === 1 && minor >= 5);
}

/**
 * Inspect the resolved Pi distribution (supporting both `dist/bundle/cli.js`
 * and `dist/cli.js` layouts) so relay-mode adapts cleanly to Pi 0.85.1 vs 1.5.2.
 * Falls back to the running host SDK's exported `VERSION` when bundled/standalone
 * distributions do not ship unpacked `core/agent-session*.js` files on disk.
 */
export function detectPiRuntimeCapabilities(): PiRuntimeCapabilities {
	const hostIsModern = isModernPiVersion(HOST_PI_VERSION);
	const fallbackCaps: PiRuntimeCapabilities = {
		hasSettleCredentialWrites: hostIsModern,
		runsBeforeAgentStartOnCustomWakeup: hostIsModern,
		supportsBuiltinResourcePrefix: hostIsModern,
		supportsToolExposure: hostIsModern,
		supportsOverlayHandleDone: hostIsModern,
	};
	try {
		const invocation = getPiInvocation([]);
		const entry = invocation.args[0];
		if (!entry || !fs.existsSync(entry)) {
			return fallbackCaps;
		}
		const realEntry = fs.realpathSync.native?.(entry) ?? fs.realpathSync(entry);
		const runtimePath = findPiCoreFile(realEntry, "agent-session-runtime.js");
		const sessionPath = findPiCoreFile(realEntry, "agent-session.js");
		const hasSettleCredentialWrites = runtimePath
			? fs.readFileSync(runtimePath, "utf-8").includes("settleCredentialWrites")
			: hostIsModern;
		const sessionContent = sessionPath ? fs.readFileSync(sessionPath, "utf-8") : undefined;
		const runsBeforeAgentStartOnCustomWakeup = sessionContent
			? sessionContent.includes('messageType: "custom"')
			: hostIsModern;
		const supportsToolExposure = sessionContent
			? sessionContent.includes("_getToolExposure")
			: hostIsModern;
		// Pi 1.5.2 introduced `builtin:` in `isLocalPath` and handle-owned custom overlay done().
		return {
			hasSettleCredentialWrites,
			runsBeforeAgentStartOnCustomWakeup,
			supportsBuiltinResourcePrefix: hasSettleCredentialWrites,
			supportsToolExposure,
			supportsOverlayHandleDone: hasSettleCredentialWrites,
		};
	} catch {
		return fallbackCaps;
	}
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
	supportsBuiltinPrefix = detectPiRuntimeCapabilities().supportsBuiltinResourcePrefix,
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
 * extension-registered flags, and verified provider-bound inline auth flags
 * while honoring `--` and skipping Pi startup-only flags cleanly.
 */
export function buildInheritedCliArgs(
	launchCwd: string,
	projectTrusted: boolean | undefined,
	configModel: string | undefined,
	inheritProvider: string | undefined,
	inheritModelId: string | undefined,
	availableModels: readonly ModelDescriptor[],
	verifiedApiKeyProvider?: string,
): {
	args: string[];
	trailingFlags: string[];
	modelPinnedByArgs: boolean;
	apiKeyCandidate?: { provider: string; apiKey: string };
} {
	const argv = process.argv.slice(2);
	const args: string[] = [];
	const trailingFlags: string[] = [];
	let cliTrust: "--approve" | "--no-approve" | undefined;
	let noExtensions = false;
	const extensions: string[] = [];
	let apiKey: string | undefined;
	let cliProvider: string | undefined;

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
		if (arg === "--") break;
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
			if (value) extensions.push(resolveCliExtensionSource(value, launchCwd));
		} else if (arg === "--skill" && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) args.push("--skill", resolveCliExtensionSource(value, launchCwd));
		} else if (arg === "--prompt-template" && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) args.push("--prompt-template", resolveCliExtensionSource(value, launchCwd));
		} else if (arg === "--api-key") {
			// Pi parses ONLY `--api-key <value>` (never `--api-key=value`) as its built-in
			// credential; `--api-key=...` belongs to extension-registered flags below.
			if (i + 1 < argv.length) {
				apiKey = argv[++i];
			}
		} else if (arg === "--provider" && i + 1 < argv.length) {
			const value = argv[++i];
			if (value) cliProvider = value;
		} else if ((arg === "--model" || arg === "--models") && i + 1 < argv.length) {
			// Foreground selection is already resolved in the slot snapshot. Its
			// cycling allowlist belongs to the UI, not to independent workers.
			i++;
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
	// `MPEP_RELAY_TRUSTED_CWD` + `project_trust` hook so switching sessions into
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
	const rmEntry = path.join(mpepRoot, "relay-mode", "index.ts");
	const rmDir = path.join(mpepRoot, "relay-mode");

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

	// A structured slot target is already resolved. Never split its ID or try
	// another provider when its credential is absent or rejected.
	const { provider, modelId } = resolveLaunchSettings({ model: configModel }, {
		provider: inheritProvider,
		modelId: inheritModelId,
	}, availableModels);
	const modelPinnedByArgs = Boolean(provider && modelId);
	let apiKeyCandidate: { provider: string; apiKey: string } | undefined;
	if (provider && modelId) {
		// Both supported Pi resolvers accept the qualified argument together
		// with --provider, including IDs that themselves start with a provider prefix.
		args.push("--provider", provider, "--model", `${provider}/${modelId}`);
		if (apiKey && (!cliProvider || cliProvider.toLowerCase() === provider.toLowerCase())) {
			apiKeyCandidate = { provider, apiKey };
			if (verifiedApiKeyProvider === provider) args.push("--api-key", apiKey);
		}
	}

	return { args, trailingFlags, modelPinnedByArgs, apiKeyCandidate };
}
