import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import type { AgentConfig } from "./agents.ts";
import { resolveAgentExtension } from "./extensions.ts";
import { MCP_SERVERS_ENV, mcpToolNames } from "./mcp.ts";
import type { Instance } from "./pool.ts";
import { describeSchema } from "./schema.ts";

/** Absolute path of the child-side companion extension (this plugin ships it). */
const childExtensionPath = fileURLToPath(new URL("./child-output.ts", import.meta.url));
const childMcpPath = fileURLToPath(new URL("./child-mcp.ts", import.meta.url));
/** Sibling plugin loaded into every subagent by default: pre-compaction
 * forewarning matters just as much in a child's context window. Its own
 * isPluginEnabled guard still applies, so disabling it in the plugin
 * manager disables it for subagents too. */
const compactForewarnPath = fileURLToPath(new URL("../compact-forewarn/index.ts", import.meta.url));
/** Each child owns its WS pool; the sibling's manager/model guards still apply. */
const responsesWsPath = fileURLToPath(new URL("../responses-ws/index.ts", import.meta.url));
/** Hosted search and citation repair keep the same opt-in rules in each child. */
const responsesSearchPath = fileURLToPath(new URL("../responses-OpenAI-offical-search/index.ts", import.meta.url));
/** Additional model/session capabilities; each sibling keeps its own enable guard. */
const retryErrorNormalizerPath = fileURLToPath(new URL("../retry-error-normalizer/index.ts", import.meta.url));
const reasoningCleanupPath = fileURLToPath(new URL("../drop-useless-reasoning-item-before-compact/index.ts", import.meta.url));
const listExtensionPath = fileURLToPath(new URL("../list/index.ts", import.meta.url));
const tipsExtensionPath = fileURLToPath(new URL("../tips/index.ts", import.meta.url));
/** Passive guard hooks also cover scout; its own manager enable guard applies. */
const deleteGuardPath = fs.realpathSync.native(fileURLToPath(new URL("../delete-guard/index.ts", import.meta.url)));

/** Directory identity is a trust boundary. Never case-fold or strip POSIX backslashes. */
export function sameDirectory(a: string, b: string): boolean {
	try {
		const left = fs.realpathSync.native(a);
		const right = fs.realpathSync.native(b);
		const x = fs.statSync(left, { bigint: true });
		const y = fs.statSync(right, { bigint: true });
		return x.isDirectory() && y.isDirectory() &&
			(left === right || (x.ino !== 0n && x.dev === y.dev && x.ino === y.ino));
	} catch {
		return a === b && path.isAbsolute(a);
	}
}

/** Older Pi builds lack findById. Inspect only the bounded first line, never transcript bodies. */
export function findHistory(cwd: string, id: string, dir: string): string | undefined {
	const host = SessionManager as typeof SessionManager & {
		findById?: (cwd: string, id: string, dir: string) => string | undefined;
	};
	if (host.findById) return host.findById(cwd, id, dir);
	const header = Buffer.alloc(64 * 1024);
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		const file = path.join(dir, entry.name);
		let fd: number | undefined;
		try {
			fd = fs.openSync(file, "r");
			const n = fs.readSync(fd, header, 0, header.length, 0);
			const newline = header.subarray(0, n).indexOf(10);
			if (newline < 0 && n === header.length) continue;
			const first = JSON.parse(header.toString("utf8", 0, newline < 0 ? n : newline));
			if (first?.type === "session" && first.id === id && typeof first.cwd === "string" &&
				path.isAbsolute(first.cwd) && sameDirectory(first.cwd, cwd)) return file;
		} catch { /* An unreadable or invalid sibling is not a session. */ }
		finally { if (fd !== undefined) fs.closeSync(fd); }
	}
	return undefined;
}

/** Pi's CLI treats only '*' as a wildcard; every other character is literal. */
function excludesSubmission(pattern: string): boolean {
	if (!pattern.includes("*")) return false;
	const segments = pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${segments.join(".*")}$`).test("submit_result");
}

export function buildSpawn(
	agent: AgentConfig,
	instance: Instance,
	cwd: string,
	parentContext: ExtensionContext,
	history?: string,
): { args: string[]; env?: Record<string, string>; model?: string; thinking: string } {
	const inheritThinking = parentContext.thinkingLevel ?? "off";
	const inheritModel = parentContext.model ? `${parentContext.model.provider}/${parentContext.model.id}` : undefined;
	const trustedCtx = parentContext as ExtensionContext & { isProjectTrusted?: () => boolean };
	const inheritTrust = sameDirectory(cwd, parentContext.cwd) && trustedCtx.isProjectTrusted?.() === true;
	const args = [
		"--mode", "rpc",
		"--no-extensions", // no plugin discovery: prevents recursive subagent loading
		inheritTrust ? "--approve" : "--no-approve",
		"--session-dir", instance.dir,
		...(history ? ["--session", history] : ["--session-id", instance.meta.sessionId]),
	];
	// Omitted in the .md means "inherit the dispatching session", for both
	// model and thinking level; without --model the child would fall back to
	// pi's global default instead of the session's current model.
	const model = agent.model ?? inheritModel;
	const thinking = agent.thinking ?? inheritThinking;
	if (model) args.push("--model", model);
	args.push("--thinking", thinking);
	if (agent.tools) {
		// The allowlist applies to extension tools too: list_read/list_write/tips
		// stay unavailable unless explicitly named, while event hooks and passive
		// reminders still run. Keep the channels the child needs: submit_result
		// (structured delivery) and request_compaction (compact-forewarn).
		const usesModifiers = agent.tools.some((entry) => entry.startsWith("+") || entry.startsWith("-"));
		const addMandatory = (set: Set<string>, name: string) => {
			if (!usesModifiers) {
				set.add(name);
				return;
			}
			if (!set.has(`-${name}`) && !set.has(name)) set.add(`+${name}`);
		};
		const tools = new Set(agent.tools);
		// Modifier mode leaves extension registration open; namespace patterns belong only in allowlists.
		for (const name of mcpToolNames(agent.mcp)) {
			if (!usesModifiers || !name.includes("*")) addMandatory(tools, name);
		}
		if (agent.output) {
			tools.delete("-submit_result");
			addMandatory(tools, "submit_result");
		}
		addMandatory(tools, "request_compaction");
		args.push("--tools", [...tools].join(","));
	}
	if (agent.excludeTools) {
		const exclusions = agent.output ? agent.excludeTools.filter(t => t !== "submit_result") : agent.excludeTools;
		// Pi treats only '*' specially. Preserve deny rules rather than widening unrelated access.
		if (agent.output && exclusions.some(excludesSubmission)) {
			throw new Error('exclude_tools conflicts with required structured-output tool "submit_result".');
		}
		if (exclusions.length) args.push("--exclude-tools", exclusions.join(","));
	}
	// Shared defaults stay internal so bundled paths remain portable across installs.
	const extensionPaths = new Set<string>([
		compactForewarnPath,
		responsesWsPath,
		responsesSearchPath,
		retryErrorNormalizerPath,
		reasoningCleanupPath,
	]);
	// Scout stays a lean researcher: List has no practical value under its tool
	// allowlist, and Tips would still inject passive reminders if loaded.
	if (agent.name !== "scout") {
		extensionPaths.add(listExtensionPath);
		extensionPaths.add(tipsExtensionPath);
	}
	for (const extension of agent.extensions) {
		const source = resolveAgentExtension(extension, cwd);
		// An alias of the bundled guard must not load it before later handlers.
		if (path.isAbsolute(source)) {
			try {
				if (fs.realpathSync.native(source) === deleteGuardPath) continue;
			} catch { /* Let Pi report an invalid source. */ }
		}
		extensionPaths.add(source);
	}
	if (agent.mcp.length > 0) {
		// --no-extensions also disables built-ins. Explicitly restore the MCP
		// discovery helpers, but use our filtered bridge instead of builtin:mcp.
		extensionPaths.add("builtin:tool-search");
		extensionPaths.add("builtin:codemode");
		extensionPaths.add(childMcpPath);
	}
	if (agent.output) {
		extensionPaths.add(childExtensionPath);
	}
	// Load delete-guard LAST so its tool_call hook inspects final arguments
	// after any earlier extension rewrites.
	extensionPaths.delete(deleteGuardPath);
	extensionPaths.add(deleteGuardPath);
	for (const extensionPath of extensionPaths) {
		args.push("--extension", extensionPath);
	}

	// Always reset the selection, including an empty one, rather than inheriting
	// an ancestor process's selection. Only names, never config secrets, travel.
	const env: Record<string, string> = {
		[MCP_SERVERS_ENV]: JSON.stringify(agent.mcp),
		[DELETE_GUARD_CHILD_ENV]: "1",
	};
	// Structured output: pass schema + output path through the environment.
	if (agent.output) {
		env.MPEP_SUBAGENT_SCHEMA = JSON.stringify(agent.output);
		env.MPEP_SUBAGENT_OUTPUT = path.join(instance.dir, "output.json");
	}

	const promptBody = agent.output
		? `${agent.systemPrompt}\n\n<structured-output>\nWhen the task is complete you MUST call the submit_result tool exactly once. ` +
			`Its parameters are your deliverable; do not also repeat them in prose. Required format:\n${describeSchema(agent.output)}\n</structured-output>`
		: agent.systemPrompt;
	if (promptBody.trim()) {
		const promptFile = path.join(instance.dir, "prompt.md");
		fs.writeFileSync(promptFile, promptBody, "utf-8");
		args.push("--append-system-prompt", promptFile);
	}
	return { args, env, model, thinking };
}
