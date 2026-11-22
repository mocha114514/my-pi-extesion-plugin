import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { normalizeCliToolList, type AgentConfig } from "./agents.ts";
import { resolveAgentExtension, resolveSpawnExtensions } from "./extensions.ts";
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
const deleteGuardPath = fileURLToPath(new URL("../delete-guard/index.ts", import.meta.url));

interface WorkingDirectory {
	cwd: string;
	dev: bigint;
	ino: bigint;
}

function identifyDirectory(input: string): WorkingDirectory {
	// Like Pi, collapse dot segments before following links. Drive-relative roots
	// are not an absolute location on Windows, even though node:path accepts them.
	const driveRelativeRoot = process.platform === "win32" && /^[\\/]+$/.test(path.parse(input).root);
	if (!path.isAbsolute(input) || driveRelativeRoot) {
		throw new Error(`Subagent cwd must be an absolute path: "${input}".`);
	}
	const normalized = path.resolve(input);
	let cwd: string;
	let stat: fs.BigIntStats;
	try {
		cwd = fs.realpathSync.native(normalized);
		stat = fs.statSync(cwd, { bigint: true });
	} catch (error) {
		throw new Error(`Cannot access subagent cwd "${normalized}": ${(error as Error).message}`, { cause: error });
	}
	if (!stat.isDirectory()) throw new Error(`Subagent cwd is not a directory: "${normalized}".`);
	return { cwd, dev: stat.dev, ino: stat.ino };
}

/** Validate without creating a directory, then return the actual path used to launch Pi. */
export function resolveWorkingDirectory(cwd: string): string {
	return identifyDirectory(cwd).cwd;
}

function sameIdentity(a: WorkingDirectory, b: WorkingDirectory): boolean {
	return a.dev === b.dev && (a.ino !== 0n ? a.ino === b.ino : b.ino === 0n && a.cwd === b.cwd);
}

/** Directory identity is a trust boundary. Never compare unverified paths or fold case. */
export function sameDirectory(a: string, b: string): boolean {
	try {
		return sameIdentity(identifyDirectory(a), identifyDirectory(b));
	} catch {
		return false;
	}
}

const DISCOVERY_HEADER_LIMIT = 1024 * 1024;

// Like Pi 0.85.1, skip malformed lines and parsed falsy values, but never
// search past the first parsed truthy entry, even if it isn't a session header.
function readFirstSessionEntry(fd: number, chunk: Buffer, limit: number): unknown {
	const decoder = new StringDecoder("utf8");
	let scanned = 0;
	let partial = "";
	const parse = (line: string): unknown => {
		if (!line.trim()) return undefined;
		try { return JSON.parse(line); } catch { return undefined; }
	};
	while (scanned < limit) {
		const size = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - scanned), null);
		if (!size) return parse(partial + decoder.end());
		scanned += size;
		const lines = decoder.write(chunk.subarray(0, size)).split("\n");
		for (let i = 0; i < lines.length - 1; i++) {
			const entry = parse(partial + lines[i]);
			if (entry) return entry;
			partial = "";
		}
		partial += lines[lines.length - 1];
	}
	return fs.readSync(fd, chunk, 0, 1, null) === 0 ? parse(partial + decoder.end()) : undefined;
}

function matchingHistoryCwd(
	file: string,
	id: string,
	working: WorkingDirectory,
	header: Buffer,
	limit = DISCOVERY_HEADER_LIMIT,
): string | undefined {
	let fd: number | undefined;
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		fd = fs.openSync(file, "r");
		const entry = readFirstSessionEntry(fd, header, limit);
		if (entry && typeof entry === "object" && "type" in entry && entry.type === "session" &&
			"id" in entry && entry.id === id && "cwd" in entry && typeof entry.cwd === "string" &&
			sameIdentity(identifyDirectory(entry.cwd), working)) return entry.cwd;
		return undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

export function findHistory(cwd: string, id: string, dir: string, options?: { coldResume: boolean }): string | undefined {
	const working = identifyDirectory(cwd);
	const sessionDir = path.resolve(dir);
	const header = Buffer.allocUnsafe(4096);
	const host = SessionManager as typeof SessionManager & {
		findById?: (cwd: string, id: string, dir: string) => string | undefined;
	};
	try {
		const native = host.findById?.(working.cwd, id, sessionDir);
		if (native && path.dirname(path.resolve(native)) === sessionDir && matchingHistoryCwd(native, id, working, header)) {
			return native;
		}
	} catch { /* Search locally if native discovery is unavailable. */ }

	// Even current Pi can miss histories written through a different spelling of
	// the same directory. Validate the first parsed entry under Pi's discovery bound.
	const coldCandidates: string[] = [];
	try {
		for (const entry of fs.readdirSync(sessionDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			const file = path.join(sessionDir, entry.name);
			if (matchingHistoryCwd(file, id, working, header)) return file;
			if (options?.coldResume && entry.name.endsWith(`_${id}.jsonl`)) coldCandidates.push(file);
		}
	} catch { /* No accessible session directory. */ }
	// A named continuation already has its stored Pi session ID. Only extend the
	// scan for its timestamp_ID.jsonl candidates, never for unrelated transcripts.
	return coldCandidates.find((file) => matchingHistoryCwd(file, id, working, header, Infinity) !== undefined);
}

/** Pin Pi's transcript in a leased instance directory, independently of its launch cwd. */
export function syncKeptHistory(dir: string, id: string): boolean {
	const header = Buffer.allocUnsafe(4096);
	let verified = false;
	let unverified: string | undefined;
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		const file = path.join(dir, name);
		let fd: number | undefined;
		let sessionId: string | undefined;
		try {
			if (fs.lstatSync(file).isFile()) {
				// Read and flush the same file. The filename is not proof of Pi's ID,
				// and the original working directory need not exist to keep its bytes.
				fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r");
				// Only Pi's filename for this exact session justifies an unbounded
				// header read. Keep discovery of other JSONL files bounded as on resume.
				const limit = name.endsWith(`_${id}.jsonl`) ? Infinity : DISCOVERY_HEADER_LIMIT;
				const entry = readFirstSessionEntry(fd, header, limit);
				if (entry && typeof entry === "object" && "type" in entry && entry.type === "session" &&
					"id" in entry && typeof entry.id === "string" && entry.id) {
					sessionId = entry.id;
					if (sessionId === id) fs.fsyncSync(fd);
				}
			}
		} catch (error) {
			if (sessionId === id) throw error; // Do not acknowledge a failed payload flush.
			// Track the unverified entry below, rather than treating it as absent.
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
		if (sessionId === id) verified = true;
		else if (!sessionId || name.endsWith(`_${id}.jsonl`)) unverified ??= file;
	}
	if (!verified && unverified) throw new Error(`Cannot verify the saved Pi session "${id}": ${unverified}`);
	return verified;
}

/** Pi's CLI treats only '*' as a wildcard; every other character is literal. */
function excludesSubmission(pattern: string): boolean {
	if (!pattern.includes("*")) return false;
	const segments = pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${segments.join(".*")}$`).test("submit_result");
}

export interface SpawnPlan {
	cwd: string;
	/** Call synchronously immediately before spawning with the bound cwd. */
	assertCwd(): void;
	args: string[];
	env: Record<string, string>;
	model?: string;
	thinking: string;
}

export async function buildSpawn(
	agent: AgentConfig,
	instance: Instance,
	cwd: string,
	parentContext: ExtensionContext,
	history?: string,
	verify?: () => void,
): Promise<SpawnPlan> {
	const working = identifyDirectory(cwd);
	const sessionId = instance.meta.sessionId;
	const header = history ? Buffer.allocUnsafe(4096) : undefined;
	// Pi opens this selected file explicitly with --session, not via discovery.
	const readHistoryCwd = () => history && header ? matchingHistoryCwd(history, sessionId, working, header, Infinity) : undefined;
	const historyCwd = readHistoryCwd();
	if (history && !historyCwd) throw new Error(`Session history does not match the bound subagent cwd: "${history}".`);
	const assertCwd = () => {
		const current = identifyDirectory(working.cwd);
		if (current.cwd !== working.cwd || !sameIdentity(current, working)) {
			throw new Error(`Subagent cwd changed before startup: "${working.cwd}".`);
		}
		if (history && readHistoryCwd() !== historyCwd) {
			throw new Error(`Subagent history cwd changed before startup: "${history}".`);
		}
	};

	const inheritThinking = parentContext.thinkingLevel ?? "off";
	const inheritModel = parentContext.model ? `${parentContext.model.provider}/${parentContext.model.id}` : undefined;
	const trustedCtx = parentContext as ExtensionContext & { isProjectTrusted?: () => boolean };
	// On resume, Pi uses the header's cwd for runtime services. A legacy alias may
	// resume, but cannot carry an approval override for that independently resolved path.
	const inheritTrust = working.ino !== 0n && (!historyCwd || path.resolve(historyCwd) === working.cwd) &&
		sameDirectory(working.cwd, parentContext.cwd) && trustedCtx.isProjectTrusted?.() === true;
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
		const tools = normalizeCliToolList(agent.tools);
		const usesModifiers = tools.some((entry) => entry.startsWith("+") || entry.startsWith("-"));
		const addDefault = (name: string, required = false) => {
			if (!usesModifiers) {
				if (!tools.includes(name)) tools.push(name);
				return;
			}
			// Pi applies modifiers in order, including repeated entries. Respect the
			// final explicit choice except when structured delivery requires the tool.
			const enabled = tools.lastIndexOf(`+${name}`);
			const disabled = tools.lastIndexOf(`-${name}`);
			if ((enabled < 0 && disabled < 0) || (required && disabled > enabled)) tools.push(`+${name}`);
		};
		// Modifier mode leaves extension registration open; namespace patterns belong only in allowlists.
		for (const name of mcpToolNames(agent.mcp)) {
			if (!usesModifiers || !name.includes("*")) addDefault(name);
		}
		if (agent.output) addDefault("submit_result", true);
		addDefault("request_compaction");
		args.push("--tools", tools.join(","));
	}
	if (agent.excludeTools) {
		const exclusions = normalizeCliToolList(agent.excludeTools).filter((name) => !agent.output || name !== "submit_result");
		// Pi treats only '*' specially. Preserve deny rules rather than widening unrelated access.
		if (agent.output && exclusions.some(excludesSubmission)) {
			throw new Error('exclude_tools conflicts with required structured-output tool "submit_result".');
		}
		if (exclusions.length) args.push("--exclude-tools", exclusions.join(","));
	}
	// Shared defaults stay internal so bundled paths remain portable across installs.
	const extensionSources = [
		compactForewarnPath,
		responsesWsPath,
		responsesSearchPath,
		retryErrorNormalizerPath,
		reasoningCleanupPath,
	];
	// Scout stays a lean researcher: List has no practical value under its tool
	// allowlist, and Tips would still inject passive reminders if loaded.
	if (agent.name !== "scout") extensionSources.push(listExtensionPath, tipsExtensionPath);
	for (const extension of agent.extensions) {
		extensionSources.push(resolveAgentExtension(extension, working.cwd));
	}
	if (agent.mcp.length > 0) {
		// Pi may load these built-ins after filesystem extensions, but neither
		// registers a tool_call hook. MCP calls still reach the filtered bridge.
		args.push("--extension", "builtin:tool-search", "--extension", "builtin:codemode");
		extensionSources.push(childMcpPath);
	}
	if (agent.output) extensionSources.push(childExtensionPath);
	const verifyDispatch = () => {
		verify?.();
		assertCwd();
	};
	const extensions = await resolveSpawnExtensions(extensionSources, {
		cwd: historyCwd ?? working.cwd,
		projectTrusted: inheritTrust,
		instanceDir: instance.dir,
		guard: deleteGuardPath,
		beforeWrite: verifyDispatch,
	});
	for (const extensionPath of extensions.paths) args.push("--extension", extensionPath);
	const assertSpawnInputs = () => {
		assertCwd();
		extensions.assertUnchanged();
	};
	// The package resolver can yield. Don't write a stale prompt or start in a
	// replaced directory if this dispatch was superseded during resolution.
	verify?.();
	assertSpawnInputs();

	// Always reset the selection, including an empty one, rather than inheriting
	// an ancestor process's selection. Only names, never config secrets, travel.
	const env: Record<string, string> = {
		[MCP_SERVERS_ENV]: JSON.stringify(agent.mcp),
		[DELETE_GUARD_CHILD_ENV]: extensions.finalGuard,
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
	return { cwd: working.cwd, assertCwd: assertSpawnInputs, args, env, model, thinking };
}
