import { isUtf8 } from "node:buffer";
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

class MissingWorkingDirectoryError extends Error {}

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
		const code = (error as NodeJS.ErrnoException).code;
		const Failure = code === "ENOENT" || code === "ENOTDIR" ? MissingWorkingDirectoryError : Error;
		throw new Failure(`Cannot access subagent cwd "${normalized}": ${(error as Error).message}`, { cause: error });
	}
	if (!stat.isDirectory()) throw new MissingWorkingDirectoryError(`Subagent cwd is not a directory: "${normalized}".`);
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

type FileIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "birthtimeNs">;
type HistoryPath = string | Buffer;

function endsWithBytes(name: Buffer, suffix: Buffer): boolean {
	return name.subarray(-suffix.length).equals(suffix);
}

function describeHistoryPath(file: HistoryPath): string {
	if (typeof file === "string") return file;
	const decoded = file.toString("utf8");
	// Diagnostics must distinguish a raw filename from a literal U+FFFD lookalike.
	return isUtf8(file) ? decoded : `${decoded} (path bytes: ${file.toString("hex")})`;
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

/** Never read or flush a descriptor until it is verified as the expected regular file. */
function withHistoryFile<T>(
	file: HistoryPath,
	use: (fd: number, identity: FileIdentity) => T,
	expected?: FileIdentity,
	flushing = false,
): T | undefined {
	const entry = fs.lstatSync(file, { bigint: true });
	const regular = entry.isFile();
	if (!regular && !expected) return undefined;
	const changed = () => new Error(`Session history changed while opening: ${describeHistoryPath(file)}`);
	if (!regular || (expected && !sameFile(entry, expected))) throw changed();

	const { O_RDONLY, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
	// The entry can change after lstat. POSIX must neither follow a replacement
	// symlink nor block opening a replacement pipe before fstat can reject it.
	const flags = process.platform === "win32" ? (flushing ? O_RDWR : O_RDONLY) : O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
	const fd = fs.openSync(file, flags);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !sameFile(entry, opened)) throw changed();
		return use(fd, opened);
	} finally {
		fs.closeSync(fd);
	}
}

function matchesHistoryCwd(cwd: string | undefined, working: WorkingDirectory): cwd is string {
	if (cwd === undefined || !isAbsoluteCwd(cwd)) return false;
	try {
		return sameIdentity(identifyDirectory(cwd), working);
	} catch (error) {
		if (error instanceof MissingWorkingDirectoryError) return false;
		throw error;
	}
}

function isLexicalHistoryCwd(cwd: string, working: WorkingDirectory): boolean {
	const normalized = path.resolve(cwd);
	// Match Pi's Windows comparison for ranking only. Authorization still
	// requires the physical directory identity, even for a lexical match.
	return process.platform === "win32" ? normalized.toLowerCase() === working.cwd.toLowerCase() : normalized === working.cwd;
}

function unverifiedHistory(id: string, file: HistoryPath, cause?: unknown): Error {
	const reason = cause instanceof Error ? ` (${cause.message})` : "";
	return new Error(`Cannot verify the saved Pi session "${id}": ${describeHistoryPath(file)}${reason}`, { cause });
}

function matchingHistory(file: string, id: string, working: WorkingDirectory, chunk: Buffer, expected?: FileIdentity) {
	try {
		return withHistoryFile(file, (fd, identity) => {
			// An explicit --session accepts headers beyond Pi's discovery bound.
			const header = readHistoryHeader(fd, chunk, Infinity);
			if (header && header !== HEADER_OVER_LIMIT && header.id === id && matchesHistoryCwd(header.cwd, working)) {
				return { cwd: header.cwd, identity };
			}
			return undefined;
		}, expected);
	} catch (error) {
		throw unverifiedHistory(id, file, error);
	}
}

interface HistorySelection {
	file: HistoryPath;
	cwd?: string;
	limit: number;
	identity: FileIdentity;
	working?: WorkingDirectory;
}

/** Keep and cold resume use the same filtered enumeration before explicitly opening a transcript. */
function selectHistory(
	resolveWorking: () => WorkingDirectory | undefined,
	id: string,
	sessionDir: string,
	coldResume: boolean,
	keeping: boolean,
): HistorySelection | undefined {
	let names: string[] | Buffer[];
	try {
		// Dirent enumeration can stat entries on filesystems that don't report
		// types. Filter names before metadata I/O, and preserve raw POSIX names.
		names = process.platform === "win32"
			? fs.readdirSync(sessionDir)
			: fs.readdirSync(sessionDir, { encoding: "buffer" });
	} catch (error) {
		throw unverifiedHistory(id, sessionDir, error);
	}

	const chunk = Buffer.allocUnsafe(4096);
	const host = SessionManager as typeof SessionManager & { findById?: unknown };
	// Pi 1.6.0 prefers lexical cwd in enumeration order, then we fall back to
	// physical identity. Pi 0.85.1 has only our physical-order scan.
	const preferLexical = typeof host.findById === "function";
	const namedSuffix = `_${id}.jsonl`;
	const jsonlBytes = Buffer.from(".jsonl");
	const encodedSuffix = Buffer.from(namedSuffix);
	// A lone surrogate in an ID cannot name a POSIX file without substitution.
	const namedBytes = encodedSuffix.toString("utf8") === namedSuffix ? encodedSuffix : undefined;
	const dirBytes = Buffer.from(sessionDir.endsWith("/") ? sessionDir : `${sessionDir}/`);
	const oversized: { file: HistoryPath; identity: FileIdentity }[] = [];
	let binding: { working?: WorkingDirectory } | undefined;
	let invalid: Error | undefined;
	let fallback: HistorySelection | Error | undefined;
	let archived: HistorySelection | undefined;
	const inspect = (file: HistoryPath, named: boolean, limit: number, expected?: FileIdentity): HistorySelection | undefined => {
		let read: { header: HeaderRead; identity: FileIdentity } | undefined;
		try {
			read = withHistoryFile(file, (fd, identity) => ({ header: readHistoryHeader(fd, chunk, limit), identity }), expected);
		} catch (error) {
			// A basename cannot rule out this ID. An unreadable bounded entry
			// might be the next lexical match (or first physical match on 0.85.1);
			// an unreadable explicit entry ranks ahead of later explicit entries.
			throw unverifiedHistory(id, file, error);
		}
		if (!read) return undefined;
		const { header, identity } = read;
		if (header === HEADER_OVER_LIMIT) {
			if (named && coldResume) oversized.push({ file, identity });
			return undefined;
		}
		if (!header) {
			if (named) invalid ??= unverifiedHistory(id, file);
			return undefined;
		}
		if (header.id !== id) return undefined;

		// Keep need not touch the recorded cwd before finding a same-ID header.
		const { working } = binding ??= { working: resolveWorking() };
		const candidate = { file, cwd: header.cwd, limit, identity, working };
		if (!working) {
			// The old cwd is gone (or legacy metadata has none). A unique header
			// can be pinned, but two same-ID copies cannot be safely ordered.
			if (archived) {
				throw new Error(
					`Cannot choose the saved Pi session "${id}" without a verified cwd: ${describeHistoryPath(archived.file)}, ${describeHistoryPath(file)}`,
				);
			}
			archived = candidate;
			return undefined;
		}
		if (header.cwd === undefined || !isAbsoluteCwd(header.cwd)) {
			invalid ??= unverifiedHistory(id, file);
			return undefined;
		}

		const deferAlias = preferLexical && limit === DISCOVERY_HEADER_LIMIT && !isLexicalHistoryCwd(header.cwd, working);
		if (deferAlias && fallback) return undefined;
		let result: HistorySelection | Error;
		try {
			if (!matchesHistoryCwd(header.cwd, working)) return undefined;
			result = candidate;
		} catch (error) {
			// This cwd is known, so an unresolved alias can block lower-ranked
			// physical matches without blocking a later verified lexical match.
			result = unverifiedHistory(id, file, error);
		}
		if (deferAlias) {
			fallback = result;
			return undefined;
		}
		if (result instanceof Error) throw result;
		return result;
	};
	for (const name of names) {
		let selected: HistorySelection | undefined;
		if (typeof name === "string") {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(sessionDir, name);
			selected = inspect(file, file.endsWith(namedSuffix), DISCOVERY_HEADER_LIMIT);
		} else {
			if (!endsWithBytes(name, jsonlBytes)) continue;
			const file = Buffer.concat([dirBytes, name]);
			const named = namedBytes !== undefined && endsWithBytes(name, namedBytes);
			selected = inspect(file, named, DISCOVERY_HEADER_LIMIT);
		}
		if (selected) return selected;
	}
	if (fallback instanceof Error) throw fallback;
	if (fallback) return fallback;
	// Only a named, over-limit file may fall back to the explicit full read,
	// after bounded discovery has exhausted both lexical and physical matches.
	for (const { file, identity } of oversized) {
		const selected = inspect(file, true, Infinity, identity);
		if (selected) return selected;
	}
	if (keeping && invalid) throw invalid;
	return archived;
}

export function findHistory(cwd: string, id: string, dir: string, options?: { coldResume: boolean }): string | undefined {
	const working = identifyDirectory(cwd);
	const file = selectHistory(() => working, id, path.resolve(dir), options?.coldResume === true, false)?.file;
	if (!Buffer.isBuffer(file)) return file;
	// Keep can fsync raw paths, but Pi's --session takes a JS string. Decoding
	// an invalid path would select a different name containing literal U+FFFD.
	if (!isUtf8(file)) {
		throw new Error(
			`Cannot resume the saved Pi session "${id}" with --session: the selected history path contains non-UTF-8 bytes: ${describeHistoryPath(file)}`,
		);
	}
	return file.toString("utf8");
}

export type KeptHistory = "none" | "resumable" | "archive-only-cwd" | "archive-only-non-utf8";

/** The original keep pins a file (or no file), not a cwd or a continuation claim. */
export interface KeptHistoryPin {
	readonly selected?: Readonly<Pick<HistorySelection, "file" | "cwd" | "identity">>;
}

function sameHistoryPin(original: KeptHistoryPin["selected"], current: HistorySelection | undefined): boolean {
	if (!original || !current) return original === current;
	const samePath = Buffer.isBuffer(original.file)
		? Buffer.isBuffer(current.file) && original.file.equals(current.file)
		: original.file === current.file;
	// Where available, birth time distinguishes replacements that reuse an inode.
	return samePath && original.cwd === current.cwd && original.identity.ino !== 0n &&
		sameFile(original.identity, current.identity) && original.identity.birthtimeNs === current.identity.birthtimeNs;
}

/** Re-select for the current cwd, but never let a retry flush a different transcript. */
export function verifyKeptHistory(
	dir: string,
	id: string,
	{ cwd, fallbackCwd, pin, flush }: { cwd?: string; fallbackCwd?: string; pin?: KeptHistoryPin; flush: boolean },
): { pin: KeptHistoryPin; history: KeptHistory } {
	const selected = selectHistory(() => {
		try {
			return cwd === undefined ? undefined : identifyDirectory(cwd);
		} catch (error) {
			if (!(error instanceof MissingWorkingDirectoryError)) throw error;
			return undefined;
		}
	}, id, path.resolve(dir), true, true);
	if (pin && !sameHistoryPin(pin.selected, selected)) {
		const describe = (candidate: KeptHistoryPin["selected"]) => candidate ? describeHistoryPath(candidate.file) : "none";
		throw new Error(`Cannot confirm the original saved Pi session "${id}": history changed ` +
			`(pinned: ${describe(pin.selected)}; currently selected: ${describe(selected)}).`);
	}
	if (!selected) return { pin: {}, history: "none" };

	const { file, limit, identity, working, cwd: headerCwd } = selected;
	try {
		withHistoryFile(file, (fd, opened) => {
			// Verify the descriptor that supplies the receipt and, if needed, the flush.
			if (opened.birthtimeNs !== identity.birthtimeNs) throw new Error("Session history file was replaced before keep.");
			const header = readHistoryHeader(fd, Buffer.allocUnsafe(4096), limit);
			if (!header || header === HEADER_OVER_LIMIT || header.id !== id || header.cwd !== headerCwd ||
				(working && !matchesHistoryCwd(header.cwd, working))) {
				throw new Error("Session header or cwd changed before keep.");
			}
			if (flush) fs.fsyncSync(fd);
		}, identity, flush);
	} catch (error) {
		throw unverifiedHistory(id, file, error);
	}
	// Classify the verified raw path, not its potentially lossy display name.
	// Only legacy metadata gets the caller's cwd at dispatch; it cannot break a tie.
	const resumesFromFallback = () => cwd === undefined && fallbackCwd !== undefined && headerCwd !== undefined &&
		sameDirectory(headerCwd, fallbackCwd);
	const history = Buffer.isBuffer(file) && !isUtf8(file)
		? "archive-only-non-utf8"
		: (working || resumesFromFallback() ? "resumable" : "archive-only-cwd");
	return { pin: { selected: { file, cwd: headerCwd, identity } }, history };
}

/** One-shot keep for callers that do not need to retain a pin for retries. */
export function syncKeptHistory(dir: string, id: string, cwd?: string, fallbackCwd?: string): KeptHistory {
	return verifyKeptHistory(dir, id, { cwd, fallbackCwd, flush: true }).history;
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
	const chunk = history ? Buffer.allocUnsafe(4096) : undefined;
	// Pi opens this selected file explicitly with --session, not via discovery.
	const readHistory = (expected?: FileIdentity) =>
		history && chunk ? matchingHistory(history, sessionId, working, chunk, expected) : undefined;
	const boundHistory = readHistory();
	const historyCwd = boundHistory?.cwd;
	if (history && !boundHistory) throw new Error(`Session history does not match the bound subagent cwd: "${history}".`);
	const assertCwd = () => {
		const current = identifyDirectory(working.cwd);
		if (current.cwd !== working.cwd || !sameIdentity(current, working)) {
			throw new Error(`Subagent cwd changed before startup: "${working.cwd}".`);
		}
		if (boundHistory && readHistory(boundHistory.identity)?.cwd !== boundHistory.cwd) {
			throw new Error(`Subagent history changed before startup: "${history}".`);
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
