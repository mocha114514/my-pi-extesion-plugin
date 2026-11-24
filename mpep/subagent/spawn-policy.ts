import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import * as Pi from "@earendil-works/pi-coding-agent";
import { CURRENT_SESSION_VERSION, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { normalizeCliToolList, type AgentConfig } from "./agents.ts";
import { discardUnhandedExtensions, resolveAgentExtension, resolveSpawnExtensions } from "./extensions.ts";
import { MCP_DISCOVERY_EXTENSIONS, MCP_SERVERS_ENV, normalizeMcpNames } from "./mcp.ts";
import type { Instance } from "./pool.ts";
import { describeSchema } from "./schema.ts";
import { writeStartupPrompt } from "./startup-artifacts.ts";
import { compareStartupDirectories, matchesStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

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
		return compareStartupDirectories(identifyDirectory(a), identifyDirectory(b)) === true;
	} catch {
		return false;
	}
}

const DISCOVERY_HEADER_LIMIT = 1024 * 1024;
const HEADER_OVER_LIMIT = Symbol("session header over discovery limit");

// Like Pi, skip malformed lines and parsed falsy values, but never
// search past the first parsed truthy entry, even if it isn't a session header.
// Positional reads allow re-verification on the same retained reader.
function readFirstSessionEntry(fd: number, chunk: Buffer, limit: number): unknown {
	const decoder = new StringDecoder("utf8");
	let scanned = 0;
	let partial = "";
	const parse = (line: string): unknown => {
		if (!line.trim()) return undefined;
		try { return JSON.parse(line); } catch { return undefined; }
	};
	while (scanned < limit) {
		const size = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - scanned), scanned);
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
	return fs.readSync(fd, chunk, 0, 1, scanned) === 0 ? parse(partial + decoder.end()) : HEADER_OVER_LIMIT;
}

interface HistoryHeader {
	id: string;
	cwd?: string;
	version?: unknown;
	timestamp?: unknown;
	parentSession?: unknown;
}

type HeaderRead = HistoryHeader | typeof HEADER_OVER_LIMIT | undefined;

function readHistoryHeader(fd: number, chunk: Buffer, limit: number): HeaderRead {
	const entry = readFirstSessionEntry(fd, chunk, limit);
	if (entry === HEADER_OVER_LIMIT) return entry;
	if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "session" ||
		!("id" in entry) || typeof entry.id !== "string" || !entry.id) return undefined;
	return {
		id: entry.id,
		cwd: "cwd" in entry && typeof entry.cwd === "string" ? entry.cwd : undefined,
		version: "version" in entry ? entry.version : undefined,
		timestamp: "timestamp" in entry ? entry.timestamp : undefined,
		parentSession: "parentSession" in entry ? entry.parentSession : undefined,
	};
}

type FileIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "birthtimeNs">;
type HistoryPath = string | Buffer;

/** Compare a Pi string path without decoding an on-disk raw POSIX name. */
export function sameHistoryPath(a: HistoryPath, b: HistoryPath): boolean {
	if (typeof a === "string" && typeof b === "string") return a === b;
	const toBytes = (value: HistoryPath): Buffer | undefined => {
		if (Buffer.isBuffer(value)) return value;
		const bytes = Buffer.from(value);
		return bytes.toString("utf8") === value ? bytes : undefined;
	};
	const first = toBytes(a);
	const second = toBytes(b);
	return !!first && !!second && first.equals(second);
}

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

/** These descriptors never write. Durability comes from fsync, not close. */
export function releaseKeepReader(fd: number): void {
	try { fs.closeSync(fd); }
	catch (error) {
		// The OS may already have closed and reused the descriptor. Report the
		// diagnostic without retrying it or invalidating a proven storage receipt.
		try { process.emitWarning(`Could not confirm history reader close: ${String(error)}`, { code: "MPEP_HISTORY_CLOSE" }); }
		catch { /* A diagnostic hook must not interrupt pool retirement either. */ }
	}
}

/** Never read or flush a descriptor until it is verified as the expected regular file. */
function withHistoryFile<T>(
	file: HistoryPath,
	use: (fd: number, identity: FileIdentity, retain: () => void, entry: FileIdentity) => T,
	expected?: FileIdentity,
	flushing = false,
	close: (fd: number) => void = fs.closeSync,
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
		return use(fd, opened, () => { retained = true; }, entry);
	} finally {
		if (!retained) close(fd);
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
}

function* historyEntries(sessionDir: string, id: string): Generator<{ file: HistoryPath; name: string; named: boolean }> {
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

	const namedSuffix = `_${id}.jsonl`;
	const jsonlBytes = Buffer.from(".jsonl");
	const encodedSuffix = Buffer.from(namedSuffix);
	// A lone surrogate in an ID cannot name a POSIX file without substitution.
	const namedBytes = encodedSuffix.toString("utf8") === namedSuffix ? encodedSuffix : undefined;
	const dirBytes = Buffer.from(sessionDir.endsWith("/") ? sessionDir : `${sessionDir}/`);
	for (const name of names) {
		if (typeof name === "string") {
			if (!name.endsWith(".jsonl")) continue;
			yield { file: path.join(sessionDir, name), name, named: name.endsWith(namedSuffix) };
		} else {
			if (!endsWithBytes(name, jsonlBytes)) continue;
			yield {
				file: Buffer.concat([dirBytes, name]),
				name: name.toString("utf8"),
				named: namedBytes !== undefined && endsWithBytes(name, namedBytes),
			};
		}
	}
}

/** Cold resume intentionally follows Pi's preferred match, unlike keep. */
function selectHistory(working: WorkingDirectory, id: string, sessionDir: string, coldResume: boolean): HistorySelection | undefined {
	const chunk = Buffer.allocUnsafe(4096);
	const host = SessionManager as typeof SessionManager & { findById?: unknown };
	// Pi 1.6.0 prefers lexical cwd in enumeration order, then we fall back to
	// physical identity. Pi 0.85.1 has only our physical-order scan.
	const preferLexical = typeof host.findById === "function";
	const namedOversized: { file: HistoryPath; identity: FileIdentity }[] = [];
	const unnamedOversized: typeof namedOversized = [];
	let fallback: HistorySelection | Error | undefined;
	const rank = (file: HistoryPath, named: boolean, limit: number, header: HeaderRead, identity: FileIdentity) => {
		if (header === HEADER_OVER_LIMIT) {
			if (coldResume) (named ? namedOversized : unnamedOversized).push({ file, identity });
			return undefined;
		}
		if (!header || header.id !== id || header.cwd === undefined || !isAbsoluteCwd(header.cwd)) return undefined;
		const candidate = { file, cwd: header.cwd, limit, identity };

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
	const inspect = (file: HistoryPath, named: boolean, limit: number, expected?: FileIdentity) => {
		let ranking = false;
		try {
			return withHistoryFile(file, (fd, identity) => {
				const header = readHistoryHeader(fd, chunk, limit);
				ranking = true;
				return rank(file, named, limit, header, identity);
			}, expected);
		} catch (error) {
			if (ranking) throw error;
			// A basename cannot rule out this ID. An unreadable bounded entry
			// might be the next lexical match (or first physical match on 0.85.1);
			// an unreadable explicit entry ranks ahead of later explicit entries.
			throw unverifiedHistory(id, file, error);
		}
	};
	for (const { file, named } of historyEntries(sessionDir, id)) {
		const selected = inspect(file, named, DISCOVERY_HEADER_LIMIT);
		if (selected) return selected;
	}
	if (fallback instanceof Error) throw fallback;
	if (fallback) return fallback;
	// Preserve the original explicit fallback for files named for this ID.
	for (const { file, identity } of namedOversized) {
		const selected = inspect(file, true, Infinity, identity);
		if (selected) return selected;
	}
	// Without the filename or a bounded match, use only a unique, verified
	// same-cwd session. This must never change Pi's ranking of normal matches.
	let extended: { selection: HistorySelection; trusted: boolean } | undefined;
	for (const { file, identity } of unnamedOversized) {
		try {
			withHistoryFile(file, (fd, opened) => {
				const header = readHistoryHeader(fd, chunk, Infinity);
				if (!header || header === HEADER_OVER_LIMIT || header.id !== id || !historyUsesCwd(header.cwd, working)) return;
				if (extended) throw new Error(`Conflicts with same-ID history at ${describeHistoryPath(extended.selection.file)}.`);
				if (!sameKeptFile(identity, opened)) throw new Error("The history file has no reliable identity or changed while opening.");
				assertKeptHistoryEntry(file, opened);
				extended = { selection: { file, cwd: header.cwd, identity: opened, limit: Infinity }, trusted: isTrustedHistoryHeader(header) };
			}, identity);
		} catch (error) {
			throw unverifiedHistory(id, file, error);
		}
	}
	return extended?.trusted ? extended.selection : undefined;
}

export function findHistory(cwd: string, id: string, dir: string, options?: { coldResume: boolean }): string | undefined {
	const working = identifyDirectory(cwd);
	const file = selectHistory(working, id, path.resolve(dir), options?.coldResume === true)?.file;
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

export type KeptHistory = "none" | "resumable" | "archive-only-cwd" | "archive-only-non-utf8" | "archive-only-header";

interface KeptHistorySelection extends HistorySelection {
	readonly header: HistoryHeader;
	readonly requiresExtendedDiscovery: boolean;
}

interface HeldHistory {
	readonly selection: KeptHistorySelection;
	fd?: number;
}

/** Retain the original transcript (or its launch cwd evidence) across live retries. */
export interface KeptHistoryPin {
	held?: HeldHistory;
	readonly working?: WorkingDirectory;
	readonly startupCwd?: string;
	readonly startupDirectory?: StartupDirectoryStamp;
}

function detachHistoryReader(held?: HeldHistory): number | undefined {
	if (!held) return undefined;
	const fd = held.fd;
	held.fd = undefined;
	return fd;
}

/** Disposing a pin is not part of confirming or retiring the transaction. */
export function releaseKeptHistoryPin(pin: KeptHistoryPin): void {
	const fd = detachHistoryReader(pin.held);
	if (fd !== undefined) releaseKeepReader(fd);
}

const PI_HISTORY_NAME = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.*)\.jsonl$/;
// This is the identifier grammar used by Pi's --session-id, not a UUID-only check.
const PI_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function isTrustedHistoryHeader(header: HistoryHeader): boolean {
	const { id, cwd, version, timestamp, parentSession } = header;
	if (!PI_SESSION_ID.test(id) || !cwd || cwd.includes("\0") || !isAbsoluteCwd(cwd) ||
		typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > CURRENT_SESSION_VERSION ||
		typeof timestamp !== "string" || (parentSession !== undefined && typeof parentSession !== "string")) return false;
	const time = Date.parse(timestamp);
	return Number.isFinite(time) && new Date(time).toISOString() === timestamp;
}

/** Enumerate every candidate: Pi's resume ranking is not evidence of uniqueness. */
function selectKeptHistory(dir: string, id: string, pin: KeptHistoryPin, capture: boolean): HeldHistory | undefined {
	const chunk = Buffer.allocUnsafe(4096);
	let selected: HeldHistory | undefined;
	try {
		for (const { file, name, named } of historyEntries(path.resolve(dir), id)) {
			// A canonical Pi filename names the full ID, even if it contains underscores.
			const piName = PI_HISTORY_NAME.exec(name);
			const claimsId = piName ? piName[1] === id : named;
			let inspected = false;
			try {
				withHistoryFile(file, (fd, identity, retain, entry) => {
					inspected = true;
					let limit = claimsId ? Infinity : DISCOVERY_HEADER_LIMIT;
					let header = readHistoryHeader(fd, chunk, limit);
					if (header === HEADER_OVER_LIMIT) {
						// Pi's discovery bound is not evidence about the ID. Finish
						// inspecting this same open file rather than trusting its name.
						limit = Infinity;
						header = readHistoryHeader(fd, chunk, limit);
						if (!header || header === HEADER_OVER_LIMIT) throw new Error("Cannot verify the over-limit session header.");
						assertKeptHistoryEntry(file, identity);
						if (!sameKeptFile(entry, identity)) throw new Error("The history file has no reliable identity or changed while opening.");
					}
					if (!header || header.id !== id) {
						if (claimsId) throw new Error("The named history has a missing, malformed, or conflicting session header.");
						// An arbitrary filename is not evidence of a different Pi session.
						if (!header && !piName) throw new Error("Cannot identify the unrecognized history entry.");
						return;
					}
					if (!sameKeptFile(entry, identity)) throw new Error("The history file has no reliable identity or changed while opening.");
					if (isForeignHistoryCwd(header.cwd, pin)) {
						assertKeptHistoryEntry(file, identity);
						return;
					}
					if (selected) throw new Error(`Conflicts with same-ID history at ${describeHistoryPath(selected.selection.file)}.`);
					selected = {
						selection: { file, cwd: header.cwd, identity, limit, header, requiresExtendedDiscovery: !named && limit === Infinity },
						fd: capture ? fd : undefined,
					};
					if (capture) retain();
				}, undefined, false, releaseKeepReader);
				if (!inspected && claimsId) throw new Error("The named history is not a regular file.");
			} catch (error) {
				throw unverifiedHistory(id, file, error);
			}
		}
		return selected;
	} catch (error) {
		if (selected) releaseKeptHistoryPin({ held: selected });
		throw error;
	}
}

function sameKeptFile(a: FileIdentity, b: FileIdentity): boolean {
	// The open descriptor prevents POSIX inode reuse even without birth time.
	// Windows file indices have filesystem-specific semantics; also require a
	// usable creation time there rather than authorizing on an index alone.
	return a.ino !== 0n && sameFile(a, b) && (process.platform !== "win32" ||
		(typeof a.birthtimeNs === "bigint" && a.birthtimeNs > 0n && a.birthtimeNs === b.birthtimeNs));
}

function sameKeptDirectory(a: WorkingDirectory, b: WorkingDirectory): boolean {
	return compareStartupDirectories(a, b) === true;
}

function assertKeptHistoryEntry(file: HistoryPath, expected: FileIdentity): void {
	const entry = fs.lstatSync(file, { bigint: true });
	if (!entry.isFile() || !sameKeptFile(expected, entry)) throw new Error("The history file is no longer at its verified path.");
}

function observeKeepCwd(cwd?: string, fallback = false): WorkingDirectory | undefined {
	if (cwd === undefined) return undefined;
	try { return identifyDirectory(cwd); }
	catch (error) {
		if (!fallback && !(error instanceof MissingWorkingDirectoryError)) throw error;
		return undefined;
	}
}

function isUsableHistoryCwd(cwd: string | undefined): cwd is string {
	return !!cwd && !cwd.includes("\0") && isAbsoluteCwd(cwd);
}

function historyUsesCwd(cwd: string | undefined, working: WorkingDirectory, fallback = false): boolean {
	if (!isUsableHistoryCwd(cwd)) return false;
	const observed = observeKeepCwd(cwd, fallback);
	return observed !== undefined && sameKeptDirectory(working, observed);
}

function isForeignHistoryCwd(cwd: string | undefined, pin: KeptHistoryPin): boolean {
	const { startupCwd, startupDirectory, working } = pin;
	// Neither a fallback cwd nor an unresolved path proves a different origin.
	if (!startupCwd || (!working && !startupDirectory) || !isUsableHistoryCwd(cwd) ||
		path.resolve(cwd) === path.resolve(startupCwd)) return false;
	const candidate = observeKeepCwd(cwd, true);
	if (!candidate) return false;
	// Recheck the launch path before excluding anything. Two observations of
	// the same canonical name with different identities can mean replacement.
	const current = observeKeepCwd(startupCwd, true);
	if (!current || (working && !sameKeptDirectory(working, current)) ||
		(startupDirectory && !matchesStartupDirectory(startupDirectory, current)) ||
		candidate.cwd === current.cwd) return false;
	return compareStartupDirectories(current, candidate) === false;
}

function continuableHistory(selected: KeptHistorySelection, pin: KeptHistoryPin, fallbackCwd?: string): KeptHistory {
	if (Buffer.isBuffer(selected.file) && !isUtf8(selected.file)) return "archive-only-non-utf8";
	const legacy = pin.startupCwd === undefined;
	const working = observeKeepCwd(pin.startupCwd ?? fallbackCwd, legacy);
	if (!working || (pin.startupDirectory && !matchesStartupDirectory(pin.startupDirectory, working)) ||
		(pin.working && !sameKeptDirectory(pin.working, working)) || !historyUsesCwd(selected.cwd, working, legacy)) {
		return "archive-only-cwd";
	}
	return selected.requiresExtendedDiscovery && !isTrustedHistoryHeader(selected.header) ? "archive-only-header" : "resumable";
}

function pinnedHistoryChanged(cause?: unknown): Error {
	const reason = cause instanceof Error ? ` ${cause.message}` : "";
	return new Error(`The pinned session history or its header changed.${reason} Restore the original, or choose explicit drop to discard the instance.`, { cause });
}

function checkPinnedHistory(
	held: HeldHistory, id: string, flush: boolean, selected?: KeptHistorySelection, onVerified?: () => void,
): KeptHistorySelection {
	const original = held.selection;
	const { file } = original;
	const headerProof = JSON.stringify(original.header);
	let flushing = false;
	try {
		if (!selected || !sameHistoryPath(file, selected.file) || headerProof !== JSON.stringify(selected.header) || held.fd === undefined) {
			throw new Error();
		}
		const pinned = fs.fstatSync(held.fd, { bigint: true });
		if (!pinned.isFile() || !sameKeptFile(original.identity, pinned) || !sameKeptFile(pinned, selected.identity)) throw new Error();
		const chunk = Buffer.allocUnsafe(4096);
		const assertHeader = (fd: number) => {
			if (headerProof !== JSON.stringify(readHistoryHeader(fd, chunk, selected.limit))) throw new Error();
		};
		assertHeader(held.fd);
		assertKeptHistoryEntry(file, pinned);
		// The reader already proves the selected file. Publish the late pin
		// before attempting anything that can fail solely for durability.
		onVerified?.();
		if (flush) {
			const barrier = (fd: number) => {
				flushing = true;
				fs.fsyncSync(fd);
				flushing = false;
				assertKeptHistoryEntry(file, pinned);
			};
			if (process.platform === "win32") {
				withHistoryFile(file, (fd, opened, _retain, entry) => {
					if (!sameKeptFile(pinned, opened) || !sameKeptFile(pinned, entry)) throw new Error();
					assertHeader(fd);
					assertKeptHistoryEntry(file, pinned);
					barrier(fd);
				}, pinned, true, releaseKeepReader);
			} else {
				barrier(held.fd);
			}
		}
		return selected;
	} catch (error) {
		// A failed fsync or writable-open denial needs another barrier, not
		// advice to restore a transcript that may already be the original.
		const code = (error as NodeJS.ErrnoException).code;
		const unavailable = code === "EACCES" || code === "EPERM" || code === "EROFS";
		throw unverifiedHistory(id, file, flushing || unavailable ? error : pinnedHistoryChanged(error));
	}
}

export function pinKeptHistory(
	dir: string, id: string, cwd?: string, fallbackCwd?: string, startupDirectory?: StartupDirectoryStamp,
): KeptHistoryPin {
	// Capture the pre-barrier identity, but never let an already replaced path
	// become the baseline when the original launch recorded stronger evidence.
	let working: WorkingDirectory | undefined;
	let accessError: unknown;
	try {
		working = observeKeepCwd(cwd ?? fallbackCwd, cwd === undefined);
	} catch (error) {
		const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
		if (code !== "EACCES" && code !== "EPERM") throw error;
		// A cwd that cannot be observed does not prevent keeping an empty
		// mailbox, but it cannot authorize a transcript either.
		accessError = error;
	}
	if (working && startupDirectory && !matchesStartupDirectory(startupDirectory, working)) {
		throw new Error(`The original subagent working directory was replaced: "${cwd}".`);
	}
	const pin: KeptHistoryPin = { held: undefined, working, startupCwd: cwd, startupDirectory };
	const held = selectKeptHistory(dir, id, pin, true);
	if (!held) return pin;
	pin.held = held;
	try {
		const { selection } = held;
		if (accessError) throw unverifiedHistory(id, selection.file, accessError);
		if (cwd !== undefined && working && !historyUsesCwd(selection.cwd, working)) {
			throw unverifiedHistory(id, selection.file, new Error("The history cwd does not match the recorded startup cwd."));
		}
		checkPinnedHistory(held, id, true, selection);
		return pin;
	} catch (error) {
		releaseKeptHistoryPin(pin);
		throw error;
	}
}

/** An empty pin may claim only a unique, legitimate late file for the original launch cwd. */
export function verifyKeptHistory(
	dir: string,
	id: string,
	{ fallbackCwd, pin, flush, onClaim, allowClaim = true }: {
		cwd?: string;
		fallbackCwd?: string;
		pin: KeptHistoryPin;
		flush: boolean;
		onClaim?: () => void;
		allowClaim?: boolean;
	},
): KeptHistory {
	if (pin.held) {
		let selected: KeptHistorySelection | undefined;
		try { selected = selectKeptHistory(dir, id, pin, false)?.selection; }
		catch (error) { throw unverifiedHistory(id, pin.held.selection.file, pinnedHistoryChanged(error)); }
		return continuableHistory(checkPinnedHistory(pin.held, id, flush, selected), pin, fallbackCwd);
	}
	const held = selectKeptHistory(dir, id, pin, true);
	if (!held) return "none";
	try {
		if (!allowClaim) throw new Error("The prior keep cannot prove this history was its original file; refusing to select a replacement. Choose explicit drop to discard it.");
		const { selection } = held;
		if (!isTrustedHistoryHeader(selection.header)) {
			throw unverifiedHistory(id, selection.file, new Error("The late history does not have a valid Pi session header."));
		}
		const { startupCwd, startupDirectory } = pin;
		// A temporarily missing cwd can return before retry. In that case only
		// a persisted physical launch identity can substitute for the first observation.
		const working = pin.working ?? (startupDirectory ? observeKeepCwd(startupCwd, false) : undefined);
		if (!startupCwd || !working || (startupDirectory && !matchesStartupDirectory(startupDirectory, working)) ||
			!historyUsesCwd(startupCwd, working) || !historyUsesCwd(selection.cwd, working)) {
			throw unverifiedHistory(id, selection.file, new Error("The late history cannot be bound to the original startup cwd."));
		}
		// Once verified, retain the original even if the writable open or
		// fsync fails. A retry must never claim a replacement.
		checkPinnedHistory(held, id, true, selection, () => {
			pin.held = held;
			// A previously empty journal must bind A before the first operation
			// that can leave its flush outstanding across a process exit.
			onClaim?.();
		});
		return continuableHistory(selection, pin, fallbackCwd);
	} finally {
		if (pin.held !== held) releaseKeptHistoryPin({ held });
	}
}

/** Reopen a handed-off reader without treating a new directory scan as a new
 * choice. The caller authenticates the selected file against the durable receipt;
 * only then can its descriptor become the transaction's live pin again. */
export function restoreKeptHistoryReader(
	dir: string, id: string, pin: KeptHistoryPin,
	accept: (candidate: NonNullable<KeptHistoryPin["held"]>) => boolean,
): void {
	const candidate = selectKeptHistory(dir, id, pin, true);
	try {
		if (!candidate || !accept(candidate)) throw pinnedHistoryChanged();
		checkPinnedHistory(candidate, id, false, candidate.selection);
		pin.held = candidate;
	} finally {
		if (candidate && pin.held !== candidate) releaseKeptHistoryPin({ held: candidate });
	}
}

/** One-shot keep for callers that do not need to retain a pin for retries. */
export function syncKeptHistory(dir: string, id: string, cwd?: string, fallbackCwd?: string): KeptHistory {
	const pin = pinKeptHistory(dir, id, cwd, fallbackCwd);
	try { return verifyKeptHistory(dir, id, { cwd, fallbackCwd, pin, flush: false }); }
	finally { releaseKeptHistoryPin(pin); }
}

/** Pi's CLI treats only '*' as a wildcard; every other character is literal. */
function excludesSubmission(pattern: string): boolean {
	if (!pattern.includes("*")) return false;
	const segments = pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${segments.join(".*")}$`).test("submit_result");
}

export interface SpawnPlan {
	cwd: string;
	startupDirectory?: StartupDirectoryStamp;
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
	signal?: AbortSignal,
): Promise<SpawnPlan> {
	signal?.throwIfAborted();
	const mcpNames = normalizeMcpNames(agent.mcp);
	if (mcpNames.length && typeof (Pi as { createMcpExtension?: unknown }).createMcpExtension !== "function") {
		throw new Error("Subagent MCP requires a Pi host with native MCP support.");
	}
	const working = identifyDirectory(cwd);
	const startupDirectory = instance.meta.startupDirectory ?? stampStartupDirectory(working);
	if (startupDirectory && !matchesStartupDirectory(startupDirectory, working)) {
		throw new Error(`The original subagent working directory was replaced: "${cwd}".`);
	}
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
		if (current.cwd !== working.cwd || !sameIdentity(current, working) ||
			(startupDirectory && !matchesStartupDirectory(startupDirectory, current))) {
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
	const supportsToolSelectors = /^\d+\./.test(Pi.VERSION) && Number.parseInt(Pi.VERSION, 10) >= 1;
	if (agent.tools) {
		// The allowlist applies to extension tools too: list_read/list_write/tips
		// stay unavailable unless explicitly named, while event hooks and passive
		// reminders still run. Keep the channels the child needs: submit_result
		// (structured delivery) and request_compaction (compact-forewarn).
		const tools = normalizeCliToolList(agent.tools);
		const isModifier = (entry: string) => entry.startsWith("+") || entry.startsWith("-");
		const usesModifiers = tools.some(isModifier);
		const usesPatterns = tools.some(entry => entry.includes("*"));
		if (!supportsToolSelectors && (usesModifiers || usesPatterns)) {
			// Pi 0.85 passes these through as literal names. Besides changing the
			// selection, emitting +submit_result would disable structured delivery.
			throw new Error(`Pi ${Pi.VERSION} does not support tools modifiers or patterns for subagents; use an explicit tool allowlist.`);
		}
		if (usesModifiers && (usesPatterns || tools.some(entry => !isModifier(entry)))) {
			throw new Error("Subagent tools must use either a plain allowlist or only +name/-name modifiers with exact names.");
		}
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
		// MCP authorization is applied to native registrations inside the child, not to name patterns here.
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
		if (!supportsToolSelectors && exclusions.some(name => name.includes("*"))) {
			throw new Error(`Pi ${Pi.VERSION} does not support exclude_tools patterns for subagents; list exact tool names.`);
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
	if (mcpNames.length > 0) {
		// Pi may load these built-ins after filesystem extensions, but neither
		// registers a tool_call hook. MCP calls still reach the filtered bridge.
		for (const extension of Object.values(MCP_DISCOVERY_EXTENSIONS)) args.push("--extension", extension);
		extensionSources.push(childMcpPath);
	}
	if (agent.output) extensionSources.push(childExtensionPath);
	const verifyDispatch = () => {
		signal?.throwIfAborted();
		verify?.();
		assertCwd();
	};
	const preflightIdentity = stampStartupDirectory(working);
	const extensions = await resolveSpawnExtensions(extensionSources, {
		cwd: historyCwd ?? working.cwd,
		projectTrusted: inheritTrust,
		instanceDir: instance.dir,
		role: agent.name,
		mailbox: instance,
		guard: deleteGuardPath,
		beforeWrite: verifyDispatch,
		beforePreflight: () => {
			verifyDispatch();
			if (inheritTrust && (trustedCtx.isProjectTrusted?.() !== true || !sameDirectory(working.cwd, parentContext.cwd))) {
				throw new Error("Project trust changed before package preflight.");
			}
		},
		preflightDirectory: preflightIdentity && { path: working.cwd, identity: preflightIdentity },
		preparePreflight: instance.preparePreflight,
		signal,
		deferHandoff: true,
	});
	try {
		for (const extensionPath of extensions.paths) args.push("--extension", extensionPath);
		let assertPrompt: (() => void) | undefined;
		const assertSpawnInputs = () => {
			signal?.throwIfAborted();
			assertCwd();
			extensions.assertUnchanged();
			assertPrompt?.();
		};
		// The package resolver can yield. Don't write a stale prompt or start in a
		// replaced directory if this dispatch was superseded during resolution.
		verify?.();
		assertSpawnInputs();

		// Always reset the selection, including an empty one, rather than inheriting
		// an ancestor process's selection. Only names, never config secrets, travel.
		const env: Record<string, string> = {
			[MCP_SERVERS_ENV]: JSON.stringify(mcpNames),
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
			assertPrompt = writeStartupPrompt(instance, promptFile, promptBody);
			args.push("--append-system-prompt", promptFile);
		}
		extensions.handoff();
		return { cwd: working.cwd, startupDirectory, assertCwd: assertSpawnInputs, args, env, model, thinking };
	} catch (failure) {
		return discardUnhandedExtensions(failure, extensions.discard);
	}
}
