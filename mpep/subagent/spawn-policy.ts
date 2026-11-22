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

function isAbsoluteCwd(input: string): boolean {
	// Drive-relative roots are not an absolute location on Windows, even though node:path accepts them.
	const driveRelativeRoot = process.platform === "win32" && /^[\\/]+$/.test(path.parse(input).root);
	return path.isAbsolute(input) && !driveRelativeRoot;
}

function identifyDirectory(input: string): WorkingDirectory {
	if (!isAbsoluteCwd(input)) {
		throw new Error(`Subagent cwd must be an absolute path: "${input}".`);
	}
	// Like Pi, collapse dot segments before following links.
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
const HEADER_OVER_LIMIT = Symbol("session header over discovery limit");

// Like Pi, skip malformed lines and parsed falsy values, but never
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
	return fs.readSync(fd, chunk, 0, 1, null) === 0 ? parse(partial + decoder.end()) : HEADER_OVER_LIMIT;
}

interface HistoryHeader {
	id: string;
	cwd?: string;
}

type HeaderRead = HistoryHeader | typeof HEADER_OVER_LIMIT | undefined;

function readHistoryHeader(fd: number, chunk: Buffer, limit: number): HeaderRead {
	const entry = readFirstSessionEntry(fd, chunk, limit);
	if (entry === HEADER_OVER_LIMIT) return entry;
	if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "session" ||
		!("id" in entry) || typeof entry.id !== "string" || !entry.id) return undefined;
	return { id: entry.id, cwd: "cwd" in entry && typeof entry.cwd === "string" ? entry.cwd : undefined };
}

function readFileHistoryHeader(file: string, chunk: Buffer, limit: number): HeaderRead {
	const fd = fs.openSync(file, "r");
	try {
		return readHistoryHeader(fd, chunk, limit);
	} finally {
		fs.closeSync(fd);
	}
}

function matchesHistoryCwd(cwd: string | undefined, working: WorkingDirectory): cwd is string {
	if (cwd === undefined) return false;
	try {
		return sameIdentity(identifyDirectory(cwd), working);
	} catch {
		return false;
	}
}

function matchingHistoryCwd(file: string, id: string, working: WorkingDirectory, chunk: Buffer): string | undefined {
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		const header = readFileHistoryHeader(file, chunk, Infinity);
		if (header && header !== HEADER_OVER_LIMIT && header.id === id && matchesHistoryCwd(header.cwd, working)) {
			return header.cwd;
		}
	} catch { /* An unreadable or changed file cannot authorize startup. */ }
	return undefined;
}

interface HistorySelection {
	file: string;
	cwd?: string;
	limit: number;
}

function unverifiedHistory(id: string, file: string, cause?: unknown): Error {
	return new Error(`Cannot verify the saved Pi session "${id}": ${file}`, { cause });
}

/** Keep and cold resume must agree on the file before keep requests a writable handle. */
function selectHistory(
	working: WorkingDirectory | undefined,
	id: string,
	sessionDir: string,
	coldResume: boolean,
	keeping: boolean,
): HistorySelection | undefined {
	const chunk = Buffer.allocUnsafe(4096);
	const host = SessionManager as typeof SessionManager & {
		findById?: (cwd: string, id: string, dir: string) => string | undefined;
	};
	let native: string | undefined;
	try {
		if (working) native = host.findById?.(working.cwd, id, sessionDir);
	} catch { /* Pi 0.85.1 and hosts without native discovery use the local scan. */ }
	if (working && native && path.dirname(path.resolve(native)) === sessionDir) {
		let header: HeaderRead;
		let regular = false;
		try {
			regular = fs.lstatSync(native).isFile();
			if (regular) header = readFileHistoryHeader(native, chunk, DISCOVERY_HEADER_LIMIT);
		} catch (error) {
			if (keeping) throw unverifiedHistory(id, native, error);
		}
		if (header && header !== HEADER_OVER_LIMIT && header.id === id) {
			if (matchesHistoryCwd(header.cwd, working)) return { file: native, cwd: header.cwd, limit: DISCOVERY_HEADER_LIMIT };
		} else if (keeping && regular) {
			throw unverifiedHistory(id, native);
		}
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(sessionDir, { withFileTypes: true });
	} catch (error) {
		if (keeping) throw unverifiedHistory(id, sessionDir, error);
		return undefined;
	}

	// Use enumeration order, not mtime. The bounded identity scan also finds
	// aliases that Pi's native (lexical cwd) lookup misses. Only after that scan
	// can a timestamp_ID.jsonl over the discovery bound win explicit --session.
	// A named file whose header cannot be verified is evidence that the
	// history may be unavailable, not proof that history is absent.
	const namedSuffix = `_${id}.jsonl`;
	let unverified: string | undefined;
	const oversized: string[] = [];
	let selected: HistorySelection | undefined;
	const inspect = (file: string, named: boolean, limit: number): boolean => {
		let header: HeaderRead;
		try {
			if (!fs.lstatSync(file).isFile()) return false;
			header = readFileHistoryHeader(file, chunk, limit);
		} catch {
			if (named) unverified ??= file;
			return false;
		}
		if (header === HEADER_OVER_LIMIT) {
			if (named && coldResume) oversized.push(file);
			return false;
		}
		if (!header) {
			if (named) unverified ??= file;
			return false;
		}
		if (header.id !== id) return false;
		if (working && !matchesHistoryCwd(header.cwd, working)) {
			if (!header.cwd || !isAbsoluteCwd(header.cwd)) unverified ??= file;
			return false;
		}
		// Without a live cwd identity we can still pin a unique transcript. Two
		// copies cannot be resolved safely until the original cwd is available.
		if (selected) throw new Error(`Cannot choose the saved Pi session "${id}" without a verified cwd: ${selected.file}, ${file}`);
		selected = { file, cwd: header.cwd, limit };
		return working !== undefined;
	};
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		if (inspect(path.join(sessionDir, entry.name), entry.name.endsWith(namedSuffix), DISCOVERY_HEADER_LIMIT)) return selected;
	}
	for (const file of oversized) {
		if (inspect(file, true, Infinity)) return selected;
	}
	if (keeping && unverified) throw unverifiedHistory(id, unverified);
	return selected;
}

export function findHistory(cwd: string, id: string, dir: string, options?: { coldResume: boolean }): string | undefined {
	return selectHistory(identifyDirectory(cwd), id, path.resolve(dir), options?.coldResume === true, false)?.file;
}

/** Pin only the selected transcript; archival keep does not require the old cwd to exist. */
export function syncKeptHistory(dir: string, id: string, cwd?: string): boolean {
	let working: WorkingDirectory | undefined;
	try {
		if (cwd !== undefined) working = identifyDirectory(cwd);
	} catch { /* Do not touch or recreate an unavailable launch cwd. */ }
	const selected = selectHistory(working, id, path.resolve(dir), true, true);
	if (!selected) return false;

	const { file, limit } = selected;
	const entry = fs.lstatSync(file, { bigint: true });
	if (!entry.isFile()) throw unverifiedHistory(id, file);
	const fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r");
	try {
		// Revalidate on the descriptor we flush, not a separate read handle.
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || entry.dev !== opened.dev || entry.ino !== opened.ino) throw unverifiedHistory(id, file);
		const header = readHistoryHeader(fd, Buffer.allocUnsafe(4096), limit);
		if (!header || header === HEADER_OVER_LIMIT || header.id !== id || header.cwd !== selected.cwd) {
			throw unverifiedHistory(id, file);
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return true;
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
	const readHistoryCwd = () => history && header ? matchingHistoryCwd(history, sessionId, working, header) : undefined;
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
