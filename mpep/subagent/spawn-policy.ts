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
	birthtimeNs: bigint;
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
	return { cwd, dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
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
	use: (fd: number, identity: FileIdentity, retain: () => void) => T,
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
	let retained = false;
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !sameFile(entry, opened)) throw changed();
		return use(fd, opened, () => { retained = true; });
	} finally {
		if (!retained) fs.closeSync(fd);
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
	hold?: (candidate: HistorySelection, fd: number, retain: () => void) => void,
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
	const rank = (
		file: HistoryPath, named: boolean, limit: number, header: HeaderRead, identity: FileIdentity,
		accept: (candidate: HistorySelection) => HistorySelection,
	): HistorySelection | undefined => {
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
			archived = accept(candidate);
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
			fallback = result instanceof Error ? result : accept(result);
			return undefined;
		}
		if (result instanceof Error) throw result;
		return accept(result);
	};
	const inspect = (file: HistoryPath, named: boolean, limit: number, expected?: FileIdentity) => {
		let ranking = false;
		try {
			return withHistoryFile(file, (fd, identity, retain) => {
				const header = readHistoryHeader(fd, chunk, limit);
				ranking = true;
				return rank(file, named, limit, header, identity, candidate => {
					hold?.(candidate, fd, retain);
					return candidate;
				});
			}, expected);
		} catch (error) {
			if (ranking) throw error;
			// A basename cannot rule out this ID. An unreadable bounded entry
			// might be the next lexical match (or first physical match on 0.85.1);
			// an unreadable explicit entry ranks ahead of later explicit entries.
			throw unverifiedHistory(id, file, error);
		}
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

interface HeldHistory {
	readonly selection: HistorySelection;
	fd?: number;
}

/** Retain the original transcript across the metadata barrier and any live retries. */
export interface KeptHistoryPin {
	readonly held?: HeldHistory;
	readonly working?: WorkingDirectory;
}

export function closeKeptHistoryPin(pin: KeptHistoryPin): void {
	const held = pin.held;
	if (held?.fd === undefined) return;
	const fd = held.fd;
	held.fd = undefined;
	fs.closeSync(fd);
}

/** Only lstat of the exact pinned entry can establish the explicit-drop exception. */
export function assertKeptHistoryAbsent(pin: KeptHistoryPin): void {
	if (!pin.held) throw new Error("The unresolved keep did not pin a session history path.");
	const { file } = pin.held.selection;
	try {
		fs.lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	throw new Error(`The original keep path is not absent: ${describeHistoryPath(file)}.`);
}

function selectKeptHistory(dir: string, id: string, cwd?: string, hold?: Parameters<typeof selectHistory>[5]) {
	return selectHistory(() => {
		try {
			return cwd === undefined ? undefined : identifyDirectory(cwd);
		} catch (error) {
			if (!(error instanceof MissingWorkingDirectoryError)) throw error;
			return undefined;
		}
	}, id, path.resolve(dir), true, true, hold);
}

function sameKeptFile(a: FileIdentity, b: FileIdentity): boolean {
	// The open descriptor prevents POSIX inode reuse even without birth time.
	// Windows file indices have filesystem-specific semantics; also require a
	// usable creation time there rather than authorizing on an index alone.
	return a.ino > 0n && sameFile(a, b) && (process.platform !== "win32" ||
		(typeof a.birthtimeNs === "bigint" && a.birthtimeNs > 0n && a.birthtimeNs === b.birthtimeNs));
}

function sameKeptDirectory(a: WorkingDirectory, b: WorkingDirectory): boolean {
	// Use the same verified directory identity as dispatch. Birth time, when
	// available on both observations, additionally detects directory replacement.
	return sameIdentity(a, b) && (!(a.birthtimeNs > 0n && b.birthtimeNs > 0n) || a.birthtimeNs === b.birthtimeNs);
}

function keptWorkingDirectory(selected: HistorySelection, cwd?: string, fallbackCwd?: string): WorkingDirectory | undefined {
	const expected = cwd ?? fallbackCwd;
	if (expected === undefined || (cwd !== undefined && !selected.working) ||
		selected.cwd === undefined || !isAbsoluteCwd(selected.cwd)) return undefined;
	try {
		const working = identifyDirectory(expected);
		if ((!selected.working || sameKeptDirectory(working, selected.working)) &&
			sameKeptDirectory(working, identifyDirectory(selected.cwd))) return working;
	} catch (error) {
		if (cwd !== undefined && !(error instanceof MissingWorkingDirectoryError)) throw error;
	}
	return undefined;
}

function checkPinnedHistory(held: HeldHistory, id: string, flush: boolean, selected?: HistorySelection): HistorySelection {
	const original = held.selection;
	const { file } = original;
	try {
		const samePath = selected && (Buffer.isBuffer(file)
			? Buffer.isBuffer(selected.file) && file.equals(selected.file)
			: file === selected.file);
		const changed = () => new Error("The pinned session history or its header changed.");
		if (!samePath || !selected || original.cwd !== selected.cwd || held.fd === undefined) throw changed();
		const pinned = fs.fstatSync(held.fd, { bigint: true });
		if (!pinned.isFile() || !sameKeptFile(original.identity, pinned) || !sameKeptFile(pinned, selected.identity)) throw changed();
		withHistoryFile(file, (fd, opened) => {
			if (!sameKeptFile(pinned, opened)) throw changed();
			const header = readHistoryHeader(fd, Buffer.allocUnsafe(4096), selected.limit);
			if (!header || header === HEADER_OVER_LIMIT || header.id !== id || header.cwd !== original.cwd) throw changed();
			if (flush) fs.fsyncSync(fd);
			const entry = fs.lstatSync(file, { bigint: true });
			if (!entry.isFile() || !sameKeptFile(pinned, entry)) throw changed();
		}, pinned, flush);
		return selected;
	} catch (error) {
		throw unverifiedHistory(id, file, error);
	}
}

export function pinKeptHistory(dir: string, id: string, cwd?: string, fallbackCwd?: string): KeptHistoryPin {
	const opened = new Map<HistorySelection, HeldHistory>();
	try {
		const selected = selectKeptHistory(dir, id, cwd, (selection, fd, retain) => {
			opened.set(selection, { selection, fd });
			retain();
		});
		if (!selected) return {};
		const held = opened.get(selected)!;
		checkPinnedHistory(held, id, true, selected);
		const working = keptWorkingDirectory(selected, cwd, fallbackCwd);
		opened.delete(selected);
		return { held, working };
	} finally {
		for (const held of opened.values()) closeKeptHistoryPin({ held });
	}
}

/** Re-select against current cwd, but never verify or flush a different transcript. */
export function verifyKeptHistory(
	dir: string,
	id: string,
	{ cwd, fallbackCwd, pin, flush }: { cwd?: string; fallbackCwd?: string; pin: KeptHistoryPin; flush: boolean },
): KeptHistory {
	const selected = selectKeptHistory(dir, id, cwd);
	if (!pin.held) {
		if (selected) throw unverifiedHistory(id, selected.file, new Error("History appeared after keep began."));
		return "none";
	}
	const verified = checkPinnedHistory(pin.held, id, flush, selected);
	if (Buffer.isBuffer(verified.file) && !isUtf8(verified.file)) return "archive-only-non-utf8";
	const working = keptWorkingDirectory(verified, cwd, fallbackCwd);
	// The transcript, not an earlier lack of cwd, is pinned. If the cwd has
	// returned, the current selection and its header can establish continuation.
	return working && (!pin.working || sameKeptDirectory(pin.working, working)) ? "resumable" : "archive-only-cwd";
}

/** One-shot keep for callers that do not need to retain a pin for retries. */
export function syncKeptHistory(dir: string, id: string, cwd?: string, fallbackCwd?: string): KeptHistory {
	const pin = pinKeptHistory(dir, id, cwd, fallbackCwd);
	try { return verifyKeptHistory(dir, id, { cwd, fallbackCwd, pin, flush: false }); }
	finally { closeKeptHistoryPin(pin); }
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
