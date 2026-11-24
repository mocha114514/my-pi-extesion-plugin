/** Worker transcript identity, completeness checks, and exclusive-owner recovery. */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { copyBytes, fsyncDirectoryBestEffort, hashFileBytes, linkPrivateArchive } from "../storage-fs.ts";
import { activeBranchProof, recordedBranchProof } from "./archive-active-branch.ts";
import { linkedPrefixSource, recoverPrefix, recoverUnpublishedPrefixes } from "./prefix-recovery.ts";
import { canonicalizeFsPath, META_FILE, type WorkerMeta } from "./types.ts";

export { fsyncDirectoryBestEffort } from "../storage-fs.ts";

const BACKUP_SUFFIX = /\.rebased-\d+(?:-[a-f0-9-]+)?\.bak$/;
const MAX_HEADER_BYTES = 1024 * 1024;

type SessionHeader = { id?: string; cwd?: string; timestamp?: string; parentSession?: string; version?: number };
type SessionLookup = { file?: string; pendingRecovery?: boolean; recoveryBlocked?: boolean; reason?: string; warning?: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function readEntries(dir: string, allowMissing = false): fs.Dirent[] {
	if (allowMissing && !fileInfo(dir, true)) return [];
	return fs.readdirSync(dir, { withFileTypes: true });
}

function fileInfo(file: string, allowMissing = false): fs.Stats | undefined {
	try {
		return fs.lstatSync(file);
	} catch (error) {
		if (allowMissing && missing(error)) return undefined;
		throw error;
	}
}

function readHeaderLine(filePath: string, strict = false): { text: string; bytes: number } | undefined {
	try {
		const fd = fs.openSync(filePath, "r");
		try {
			const parts: Buffer[] = [];
			const buffer = Buffer.allocUnsafe(4096);
			let remaining = MAX_HEADER_BYTES;
			let newlineFound = false;
			while (remaining > 0) {
				const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
				if (!n) break;
				const line = buffer.subarray(0, n);
				const newline = line.indexOf(0x0a);
				parts.push(Buffer.from(newline === -1 ? line : line.subarray(0, newline)));
				if (newline !== -1) {
					newlineFound = true;
					break;
				}
				remaining -= n;
			}
			if (!remaining || !parts.length) return undefined;
			const line = Buffer.concat(parts);
			let text: string;
			try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line); }
			catch { return undefined; } // Bad bytes are not a filesystem read failure.
			return { text: text.replace(/\r$/, ""), bytes: line.length + Number(newlineFound) };
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		if (strict) throw error;
		return undefined;
	}
}

export function readFirstLine(filePath: string, strict = false): string | undefined {
	return readHeaderLine(filePath, strict)?.text;
}

function parseHeader(line: string): SessionHeader | undefined {
	try {
		const header = JSON.parse(line);
		if (header?.type !== "session") return undefined;
		return {
			id: typeof header.id === "string" && header.id.trim() ? header.id : undefined,
			cwd: typeof header.cwd === "string" && header.cwd ? header.cwd : undefined,
			timestamp: typeof header.timestamp === "string" ? header.timestamp : undefined,
			parentSession: typeof header.parentSession === "string" ? header.parentSession : undefined,
			version: typeof header.version === "number" ? header.version : undefined,
		};
	} catch {
		return undefined;
	}
}

/** Strict callers distinguish an unreadable file from a readable invalid header. */
export function readSessionHeader(filePath: string, strict = false): SessionHeader | undefined {
	const line = readFirstLine(filePath, strict);
	return line === undefined ? undefined : parseHeader(line);
}

export function fileMatchesSessionId(filePath: string, sessionId: string): boolean {
	const stat = fileInfo(filePath, true);
	return Boolean(stat?.isFile() && stat.nlink === 1 && readSessionHeader(filePath, true)?.id === sessionId);
}

export const REBASE_COMPLETE_FILE = ".complete";

export interface RebaseCompleteMarker {
	target: string;
	entries: number;
	backup?: string;
	sourceDigest?: string;
	stagedDigest?: string;
}

interface Artifact {
	kind: "live" | "backup" | "stage";
	file: string;
	base: string;
	header?: SessionHeader;
	stat: fs.Stats;
}

function inspectArtifact(kind: Artifact["kind"], file: string, base: string, stat: fs.Stats): Artifact {
	const header = stat.isFile() && stat.nlink === 1 ? readSessionHeader(file, true) : undefined;
	return { kind, file, base, header, stat };
}

function listArtifacts(dir: string, allowMissing = true, exactBase?: string): Artifact[] {
	const artifacts: Artifact[] = [];
	for (const { name } of readEntries(dir, allowMissing)) {
		const file = path.join(dir, name);
		if (name.endsWith(".jsonl")) {
			if (!exactBase || name === exactBase) artifacts.push(inspectArtifact("live", file, name, fileInfo(file)!));
		} else if (name.replace(BACKUP_SUFFIX, "").endsWith(".jsonl") && BACKUP_SUFFIX.test(name)) {
			const base = name.replace(BACKUP_SUFFIX, "");
			if (!exactBase || base === exactBase) artifacts.push(inspectArtifact("backup", file, base, fileInfo(file)!));
		} else if (name.startsWith(".rebase-") && fileInfo(file)!.isDirectory()) {
			for (const child of readEntries(file)) {
				if (!child.name.endsWith(".jsonl") || (exactBase && child.name !== exactBase)) continue;
				const staged = path.join(file, child.name);
				artifacts.push(inspectArtifact("stage", staged, child.name, fileInfo(staged)!));
			}
		}
	}
	return artifacts;
}

function looksLikeSessionName(base: string, id: string): boolean {
	return base === `${id}.jsonl` || base.endsWith(`_${id}.jsonl`);
}

export function hasResumableRebaseArtifacts(dir: string, sessionId: string): boolean {
	return listArtifacts(dir).some((item) => item.kind !== "live" && item.header?.id === sessionId);
}

export function findMatchingTopLevelJsonls(dir: string, sessionId: string): string[] {
	return readEntries(dir, true).flatMap(({ name }) => {
		if (!name.endsWith(".jsonl")) return [];
		const file = path.join(dir, name);
		return fileMatchesSessionId(file, sessionId) ? [file] : [];
	});
}

/** Called only for an invalid unterminated final line; EOF must be the first grammar error. */
function isIncompleteRecord(text: string): boolean {
	const incomplete = Symbol();
	const invalid = Symbol();
	let at = 0;
	const space = () => { while (/[\t\r\n ]/.test(text[at] ?? "")) at++; };
	const take = (expected: string) => {
		if (at === text.length) throw incomplete;
		if (text[at++] !== expected) throw invalid;
	};
	const string = () => {
		take('"');
		while (at < text.length) {
			const char = text[at++]!;
			if (char === '"') return;
			if (char.charCodeAt(0) < 32) throw invalid;
			if (char !== "\\") continue;
			if (at === text.length) throw incomplete;
			const escape = text[at++]!;
			if (escape === "u") {
				for (let n = 0; n < 4; n++) {
					if (at === text.length) throw incomplete;
					if (!/[\da-f]/i.test(text[at++]!)) throw invalid;
				}
			} else if (!'"\\/bfnrt'.includes(escape)) throw invalid;
		}
		throw incomplete;
	};
	const digits = () => {
		if (at === text.length) throw incomplete;
		if (!/\d/.test(text[at]!)) throw invalid;
		while (/\d/.test(text[at] ?? "")) at++;
	};
	const value = (depth: number) => {
		if (depth > 256) throw invalid;
		space();
		const char = text[at];
		if (!char) throw incomplete;
		if (char === '{' || char === '[') {
			const end = char === '{' ? '}' : ']';
			at++;
			space();
			if (text[at] === end) { at++; return; }
			while (true) {
				space();
				if (char === '{') { string(); space(); take(':'); }
				value(depth + 1);
				space();
				if (text[at] === end) { at++; return; }
				take(',');
			}
		}
		if (char === '"') { string(); return; }
		const literal = char === 't' ? 'true' : char === 'f' ? 'false' : char === 'n' ? 'null' : undefined;
		if (literal) { for (const c of literal) take(c); return; }
		if (char === '-') at++;
		if (text[at] === '0') at++;
		else digits();
		if (text[at] === '.') { at++; digits(); }
		if (/[eE]/.test(text[at] ?? "")) {
			at++;
			if (/[+-]/.test(text[at] ?? "")) at++;
			digits();
		}
	};
	try {
		space();
		if (text[at] !== '{') return false;
		value(0);
		return false;
	} catch (error) {
		return error === incomplete;
	}
}

type Validation =
	| { state: "complete"; entryCount: number; needsNewline: boolean }
	| { state: "truncated"; prefixBytes: number }
	| { state: "damaged" };

/** Stream the transcript; filesystem failures must never become a corruption verdict. */
function validateJsonlFile(file: string, id: string, visit?: (entry: unknown) => void, requireCurrentVersion = false): Validation {
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(64 * 1024);
		const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		let parts: Buffer[] = [];
		let lines = 0;
		let bytesRead = 0;
		let prefixBytes = 0;
		const validateLine = (text: string) => {
			if (lines === 0) {
				const header = parseHeader(text);
				if (header?.id !== id || (requireCurrentVersion && header.version !== CURRENT_SESSION_VERSION)) return false;
			} else if (!text.trim()) {
				return true;
			} else {
				const entry = JSON.parse(text);
				if (typeof entry?.type !== "string" || entry.type === "session") return false;
				visit?.(entry);
			}
			lines++;
			return true;
		};
		for (;;) {
			const n = fs.readSync(fd, chunk, 0, chunk.length, null);
			if (n === 0) break;
			const data = chunk.subarray(0, n);
			let start = 0;
			for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
				const segment = data.subarray(start, end);
				if (!lines && bytesRead + end + 1 > MAX_HEADER_BYTES) return { state: "damaged" };
				const line = parts.length ? Buffer.concat([...parts, segment]) : segment;
				try {
					if (!validateLine(utf8.decode(line))) return { state: "damaged" };
				} catch {
					return { state: "damaged" };
				}
				parts = [];
				start = end + 1;
				prefixBytes = bytesRead + start;
			}
			if (start < n) parts.push(Buffer.from(data.subarray(start)));
			bytesRead += n;
			// A header must fit discovery including the newline wake may add.
			if (!lines && bytesRead >= MAX_HEADER_BYTES) return { state: "damaged" };
		}
		if (parts.length) {
			// A write may stop midway through a UTF-8 character. Streaming decode
			// tolerates only that trailing fragment, not invalid bytes elsewhere.
			let text: string;
			let utf8Complete = true;
			try {
				text = utf8.decode(Buffer.concat(parts), { stream: true });
				try { utf8.decode(); } catch { utf8Complete = false; }
			} catch {
				return { state: "damaged" };
			}
			let complete = false;
			try { complete = utf8Complete && validateLine(text); } catch { /* Check whether EOF tore the record. */ }
			if (!complete) {
				// A partial non-ASCII character is legal only where a complete
				// non-ASCII character could appear in the JSON grammar.
				const candidate = utf8Complete ? text : `${text}\ufffd`;
				if (lines && isIncompleteRecord(candidate)) return { state: "truncated", prefixBytes };
				return { state: "damaged" };
			}
		}
		return lines
			? { state: "complete", entryCount: lines - 1, needsNewline: parts.length !== 0 }
			: { state: "damaged" };
	} finally {
		fs.closeSync(fd);
	}
}

function isPrivateArchive(file: string): boolean {
	const stat = fileInfo(file, true);
	return !!stat?.isFile() && stat.nlink === 1;
}

/** Read-only form of wake's file check; do not recover or add a newline. */
export function verifyCompleteWorkerArchive(file: string, id: string): boolean {
	return isPrivateArchive(file) && validateJsonlFile(file, id).state === "complete";
}

export function workerArchiveMatchesActiveBranch(file: string, id: string, entries: readonly unknown[], leaf: string | null): boolean {
	const proof = activeBranchProof(entries, leaf);
	// A legacy header may cause Pi to migrate the graph or payload on reopen.
	return !!proof && isPrivateArchive(file) &&
		validateJsonlFile(file, id, proof.visit, true).state === "complete" && proof.matches();
}

type RebaseReceipt = RebaseCompleteMarker & { backup: string; sourceDigest: string; stagedDigest: string };

function readRebaseMarker(stageDir: string, base: string): RebaseCompleteMarker | undefined {
	const file = path.join(stageDir, REBASE_COMPLETE_FILE);
	if (!isPrivateArchive(file)) return undefined;
	const raw = fs.readFileSync(file, "utf8");
	try {
		const marker = JSON.parse(raw) as RebaseCompleteMarker;
		if (marker?.target !== base || !Number.isSafeInteger(marker.entries) || marker.entries < 0) return undefined;
		if (marker.backup !== undefined || marker.sourceDigest !== undefined || marker.stagedDigest !== undefined) {
			if (typeof marker.backup !== "string" || path.basename(marker.backup) !== marker.backup ||
				!BACKUP_SUFFIX.test(marker.backup) || marker.backup.replace(BACKUP_SUFFIX, "") !== base ||
				typeof marker.sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(marker.sourceDigest) ||
				typeof marker.stagedDigest !== "string" || !/^[a-f0-9]{64}$/.test(marker.stagedDigest)) return undefined;
		}
		return marker;
	} catch { return undefined; }
}

function rebaseReceipt(marker: RebaseCompleteMarker | undefined): RebaseReceipt | undefined {
	return marker?.backup ? marker as RebaseReceipt : undefined;
}

function completedStage(item: Artifact, entries: number): RebaseCompleteMarker | undefined {
	const marker = readRebaseMarker(path.dirname(item.file), item.base);
	if (marker?.entries !== entries) return undefined;
	return marker.stagedDigest && hashFileBytes(item.file) !== marker.stagedDigest ? undefined : marker;
}

/** Compare unchanged JSONL body bytes; counts alone never establish a rebase generation. */
function containsHistory(file: string, prior: string, exact = false): boolean {
	const current = readHeaderLine(file, true);
	const source = readHeaderLine(prior, true);
	if (!current || !source) return false;
	const length = fs.statSync(prior).size - source.bytes;
	const currentLength = fs.statSync(file).size - current.bytes;
	return (exact ? currentLength === length : currentLength >= length) &&
		hashFileBytes(file, current.bytes, length) === hashFileBytes(prior, source.bytes, length);
}

function sameRebaseLineage(file: string, prior: string, exact = false): boolean {
	const identity = (name: string) => {
		const line = readHeaderLine(name, true);
		if (!line) return undefined;
		const { cwd: _cwd, ...header } = JSON.parse(line.text);
		return JSON.stringify(header);
	};
	return identity(file) === identity(prior) && containsHistory(file, prior, exact);
}

function blocked(reason: string): SessionLookup {
	return { recoveryBlocked: true, reason };
}

function safeSessionId(id: string): boolean {
	return Boolean(id.trim() && id !== "." && id !== ".." && !/[\\/:*?"<>|\x00-\x1f]/.test(id));
}

function restorePrefix(dir: string, file: string, id: string, length: number): SessionLookup {
	const recovered = recoverPrefix(dir, file, id, length);
	return {
		file: recovered,
		warning: `Incomplete final record in ${file}; preserved the original unchanged and will resume its valid prefix at ${recovered}.`,
	};
}

/** Create a private Pi header for an exact-path launch; never let Pi scan by ID. */
export function createWorkerSessionFile(dir: string, id: string, cwd: string): string {
	if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(id) || !safeSessionId(id)) {
		throw new Error("Invalid worker session ID; cannot create an exact transcript path.");
	}
	const file = path.join(dir, `${id}.jsonl`);
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: new Date().toISOString(), cwd: path.resolve(cwd) };
	const discard = linkPrivateArchive(file, `${JSON.stringify(header)}\n`, ".session-header-");
	try {
		if (!verifyCompleteWorkerArchive(file, id) || !fsyncDirectoryBestEffort(dir)) {
			throw new Error("Could not verify the new worker transcript.");
		}
		return file;
	} catch (error) {
		discard();
		throw error;
	}
}

function ensureFinalNewline(file: string): void {
	// JSONL allows a complete final value without a terminator, but Pi may
	// append directly. Add only the separator, without recreating a missing file.
	const fd = fs.openSync(file, "r+");
	try {
		if (fs.writeSync(fd, "\n", fs.fstatSync(fd).size, "utf8") !== 1) {
			throw new Error("Could not terminate the final worker transcript record.");
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function syncRebasePublication(dir: string, stageDir: string): void {
	if (!fsyncDirectoryBestEffort(dir) || !fsyncDirectoryBestEffort(stageDir)) {
		throw new Error("Could not sync the recovered rebase publication.");
	}
}

function retireRebase(dir: string, stageDir: string, backup?: string, staged?: string): void {
	// The durable receipt remains until the publication and removal of its own backup are synced.
	syncRebasePublication(dir, stageDir);
	if (backup) {
		fs.unlinkSync(backup);
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync the retired rebase backup.");
	}
	if (staged) fs.unlinkSync(staged);
	fs.unlinkSync(path.join(stageDir, REBASE_COMPLETE_FILE));
	if (!readEntries(stageDir).length) fs.rmdirSync(stageDir);
}

/** A live path does not outrank complete competitors merely because it parses. */
function rebaseConflict(dir: string, file: string, id: string, check: Validation, recover: boolean): string | undefined {
	const base = path.basename(file);
	const artifacts = listArtifacts(dir, false, base);
	const competing = artifacts.filter(item => item.kind !== "live" && item.header?.id === id);
	const receipts = new Map<string, RebaseReceipt>();
	const complete = competing.flatMap(item => {
		const state = validateJsonlFile(item.file, id);
		if (state.state !== "complete") return [];
		if (item.kind === "stage") {
			const marker = completedStage(item, state.entryCount);
			if (!marker) return [];
			const receipt = rebaseReceipt(marker);
			if (receipt) receipts.set(path.dirname(item.file), receipt);
		}
		return [item];
	});
	const conflict = `Worker transcript conflicts with a complete rebase generation at ${file}; archives were left intact.`;
	if (check.state !== "complete") return complete.length ? conflict : undefined;

	// Each rebase stages one transcript. After publication its receipt can still
	// own a same-name backup, but a receipt without either candidate cannot compete.
	if (artifacts.some(item => item.kind === "backup")) {
		for (const entry of readEntries(dir)) {
			if (!entry.name.startsWith(".rebase-") || !entry.isDirectory()) continue;
			const stageDir = path.join(dir, entry.name);
			if (readEntries(stageDir).some(child => child.name.endsWith(".jsonl"))) continue;
			const receipt = rebaseReceipt(readRebaseMarker(stageDir, base));
			if (receipt) receipts.set(stageDir, receipt);
		}
	}
	const retired = new Set<string>();
	const actions: Array<() => void> = [];
	for (const [stageDir, receipt] of receipts) {
		const staged = path.join(stageDir, base);
		const backup = path.join(dir, receipt.backup);
		if (!fileInfo(staged, true) && fileInfo(backup, true) && hashFileBytes(file) === receipt.stagedDigest) {
			if (retired.has(backup) || !complete.some(item => item.file === backup) ||
				hashFileBytes(backup) !== receipt.sourceDigest || !sameRebaseLineage(file, backup, true)) return conflict;
			retired.add(backup);
			actions.push(() => retireRebase(dir, stageDir, backup));
		} else if (!fileInfo(backup, true) && complete.some(item => item.file === staged) &&
			hashFileBytes(file) === receipt.sourceDigest) {
			if (!sameRebaseLineage(staged, file, true)) return conflict;
			retired.add(staged);
			actions.push(() => retireRebase(dir, stageDir, undefined, staged));
		}
	}
	if (complete.some(item => !retired.has(item.file) && !sameRebaseLineage(file, item.file))) return conflict;
	if (recover) for (const action of actions) action();
	return undefined;
}

function checkLiveFile(dir: string, file: string, id: string): SessionLookup {
	if (!isPrivateArchive(file)) return blocked(`Saved worker transcript could not be verified: ${file}.`);
	const check = validateJsonlFile(file, id);
	const conflict = rebaseConflict(dir, file, id, check, true);
	if (conflict) return blocked(conflict);
	if (check.state === "truncated") {
		recoverUnpublishedPrefixes(dir, id, file);
		return restorePrefix(dir, file, id, check.prefixBytes);
	}
	if (check.state === "damaged") return blocked(`Worker transcript is damaged; preserved it at ${file}.`);
	if (check.needsNewline) ensureFinalNewline(file);
	return { file };
}

function pinnedPath(dir: string, file: string): string | undefined {
	if (!path.isAbsolute(file) || !file.endsWith(".jsonl")) return undefined;
	if (canonicalizeFsPath(path.dirname(file)) !== canonicalizeFsPath(dir)) return undefined;
	return path.join(dir, path.basename(file));
}

/** Verify the exact live path without rolling forward transactions or repairing bytes. */
export function verifyReopenableWorkerArchive(dir: string, file: string, id: string): boolean {
	const exact = pinnedPath(dir, file);
	if (!exact || !isPrivateArchive(exact)) return false;
	const check = validateJsonlFile(exact, id);
	return check.state === "complete" && !rebaseConflict(dir, exact, id, check, false);
}

const LEGACY_FORK_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Pi forkFrom reserializes JSON; compare ordered records rather than source whitespace. */
function legacySourceProof(item: Artifact, id: string): { cwd: string; entries: number; digest: string } | undefined {
	const cwd = item.header?.cwd;
	if (item.header?.id !== id || !cwd || !path.isAbsolute(cwd)) return undefined;
	const hash = createHash("sha256");
	const check = validateJsonlFile(item.file, id, entry => hash.update(`${JSON.stringify(entry)}\n`));
	return check.state === "complete" ? { cwd, entries: check.entryCount, digest: hash.digest("hex") } : undefined;
}

/** Old forkFrom removed its source backup after a successful relocation. This evidence is
 * usable only for metadata from the fork-era writer, not for unversioned exact pins. */
function legacyRelocations(dir: string, exact: string, id: string, backups: Artifact[], savedCwd: string): string[] {
	const sources = backups.map(item => legacySourceProof(item, id));
	if (!path.isAbsolute(savedCwd) || sources.some(source => !source)) return [];
	const verified = sources.filter(source => source !== undefined);
	const suffix = `_${id}.jsonl`;
	return readEntries(dir, true).flatMap(({ name }) => {
		if (name === path.basename(exact) || !name.endsWith(suffix)) return [];
		const stamp = name.slice(0, -suffix.length);
		if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(stamp)) return [];
		const file = path.join(dir, name);
		if (!isPrivateArchive(file)) return [];
		const header = readSessionHeader(file, true);
		if (header?.id !== id || header.version !== CURRENT_SESSION_VERSION || !header.timestamp ||
			!LEGACY_FORK_TIME.test(header.timestamp) || header.timestamp.replace(/[:.]/g, "-") !== stamp ||
			!Number.isFinite(Date.parse(header.timestamp)) || new Date(header.timestamp).toISOString() !== header.timestamp ||
			!header.cwd || !path.isAbsolute(header.cwd) || !header.parentSession ||
			!path.isAbsolute(header.parentSession) || canonicalizeFsPath(header.parentSession) !== canonicalizeFsPath(exact)) return [];
		const cwd = canonicalizeFsPath(header.cwd);
		if (cwd !== canonicalizeFsPath(savedCwd) || verified.some(source => canonicalizeFsPath(source.cwd) === cwd)) return [];
		const proof = recordedBranchProof();
		const digests = new Map(verified.map(source => [source.entries, ""]));
		const hash = createHash("sha256");
		if (digests.has(0)) digests.set(0, hash.copy().digest("hex"));
		let count = 0;
		const check = validateJsonlFile(file, id, entry => {
			proof.visit(entry);
			hash.update(`${JSON.stringify(entry)}\n`);
			if (digests.has(++count)) digests.set(count, hash.copy().digest("hex"));
		});
		return check.state === "complete" && proof.complete() &&
			verified.every(source => digests.get(source.entries) === source.digest) &&
			!rebaseConflict(dir, file, id, check, false) ? [file] : [];
	});
}

/** Resolve the saved exact file first; only a verified legacy cwd rebase can move its pin. */
export function findExistingSessionFile(dir: string, id: string, allowRecovery = false, savedFile?: string, legacyPinCwd?: string): SessionLookup {
	try {
		const exact = savedFile === undefined ? undefined : pinnedPath(dir, savedFile);
		if (savedFile !== undefined && !exact) return blocked(`Saved worker transcript is not a top-level archive in this slot: ${savedFile}.`);
		if (exact) {
			const stat = fileInfo(exact, true);
			if (stat) {
				const item = inspectArtifact("live", exact, path.basename(exact), stat);
				if (item.header?.id !== id) return blocked(`Saved worker transcript could not be verified: ${exact}.`);
				return allowRecovery ? checkLiveFile(dir, exact, id) : { file: exact };
			}
		}

		const artifacts = listArtifacts(dir, !allowRecovery, exact ? path.basename(exact) : undefined);
		const target = (item: Artifact) => item.header?.id === id;
		const live = exact ? [] : artifacts.filter((item) => item.kind === "live" && target(item));
		if (live.length > 1) {
			const source = linkedPrefixSource(dir, id, live.map(({ file }) => file));
			if (source) return allowRecovery ? checkLiveFile(dir, source, id) : { pendingRecovery: true };
			return blocked(`Multiple worker transcripts have session ID ${id}; no exact saved path disambiguates them.`);
		}
		if (live[0]) return allowRecovery ? checkLiveFile(dir, live[0].file, id) : { file: live[0].file };

		const known = artifacts.filter((item) => item.kind !== "live" && target(item));
		if (exact && legacyPinCwd && artifacts.every(item => item.kind === "backup" && /\.rebased-\d+\.bak$/.test(item.file))) {
			// An unidentified backup of the exact path is not equivalent to no backup.
			const relocated = legacyRelocations(dir, exact, id, artifacts, legacyPinCwd);
			if (relocated.length > 1) return blocked(`Multiple legacy cwd relocations match the saved worker transcript at ${exact}.`);
			if (relocated.length === 1) {
				const file = relocated[0]!;
				if (!allowRecovery) return { pendingRecovery: true };
				const result = checkLiveFile(dir, file, id);
				return result.file ? { ...result, warning: `Recovered legacy cwd relocation of ${exact} at ${file}.` } : result;
			}
		}
		if (!allowRecovery) {
			if (known.length) return { pendingRecovery: true };
			return exact ? blocked(`Saved worker transcript is missing: ${exact}.`) : {};
		}
		const complete = known.flatMap(item => {
			const check = validateJsonlFile(item.file, id);
			if (check.state !== "complete") return [];
			const marker = item.kind === "stage" ? completedStage(item, check.entryCount) : undefined;
			return item.kind === "stage" && !marker ? [] : [{ item, marker, needsNewline: check.needsNewline }];
		});
		const stages = complete.filter(({ item }) => item.kind === "stage");
		const backups = complete.filter(({ item }) => item.kind === "backup");
		const stage = stages[0];
		const receipt = rebaseReceipt(stage?.marker);
		if (stages.length > 1 || (!receipt && backups.length > 1)) {
			return blocked(`Multiple recovery artifacts match worker session ${id}; archives were left intact.`);
		}
		const linkedBackup = receipt && stage && backups.find(({ item }) =>
			receipt.backup === path.basename(item.file) && hashFileBytes(item.file) === receipt.sourceDigest &&
			sameRebaseLineage(stage.item.file, item.file, true))?.item.file;
		if (receipt && !linkedBackup) {
			return blocked(`The rebase stage has no verified source backup for worker session ${id}; archives were left intact.`);
		}
		if (stage && backups.some(({ item }) => item.file !== linkedBackup && !sameRebaseLineage(stage.item.file, item.file))) {
			return blocked(`Recovery artifacts disagree about the rebase generation for worker session ${id}; archives were left intact.`);
		}
		const choice = stage ?? backups[0];
		if (choice) {
			const dest = path.join(dir, choice.item.base);
			if (fileInfo(dest, true)) return blocked(`Recovery would overwrite an existing worker transcript at ${dest}; archives were left intact.`);
			// For a receipt-backed stage, keep its verified bytes until the swap is durable.
			if (choice.needsNewline && !receipt) ensureFinalNewline(choice.item.file);
			fs.renameSync(choice.item.file, dest);
			if (stage) {
				const stageDir = path.dirname(stage.item.file);
				if (receipt) retireRebase(dir, stageDir, linkedBackup);
				else syncRebasePublication(dir, stageDir);
			} else if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync the restored rebase backup.");
			if (choice.needsNewline && receipt) ensureFinalNewline(dest);
			return { file: dest };
		}
		if (exact) return blocked(`Saved worker transcript is missing and no verified recovery can restore that exact path: ${exact}.`);
		if (known.length || artifacts.some((item) => !item.header?.id && looksLikeSessionName(item.base, id))) {
			return blocked(`Worker session ${id} has incomplete or unidentified artifacts; archives were left intact.`);
		}
		if (artifacts.some((item) => item.kind === "live" && item.base === `${id}.jsonl`)) {
			return blocked(`The default transcript path for worker session ${id} is occupied by another archive.`);
		}
		return safeSessionId(id) ? {} : blocked("Invalid worker session ID; refused to start a new transcript with it.");
	} catch (error) {
		return blocked(`Could not inspect or recover the worker archive: ${errorMessage(error)}`);
	}
}

export function recoverStaleRebaseBackups(dir: string, id: string): SessionLookup {
	return findExistingSessionFile(dir, id, true);
}

export function discoverOrphanSession(dir: string): { sessionId?: string; cwd?: string; reason?: string } | undefined {
	try {
		const artifacts = listArtifacts(dir);
		const identities = new Set(artifacts.flatMap(({ header }) => header?.id ? [header.id] : []));
		if (identities.size > 1 || artifacts.some(({ header, stat }) => !header?.id && stat.size > 0)) {
			return { reason: "Worker metadata is missing or invalid and the archive identity is ambiguous; archives were left intact." };
		}
		const sessionId = [...identities][0];
		if (!sessionId) return undefined;
		return { sessionId, cwd: artifacts.find(({ header }) => header?.id === sessionId)?.header?.cwd };
	} catch (error) {
		return { reason: `Could not inspect worker archives without metadata: ${errorMessage(error)}` };
	}
}

/** Walk every ancestor up to the drive/UNC root to detect Windows case-distinct siblings. */
export function hasWindowsCaseCollision(targetPath: string | undefined): boolean {
	if (process.platform !== "win32" || !targetPath) return false;
	let cur = path.resolve(targetPath);
	for (;;) {
		const parent = path.dirname(cur);
		const base = path.basename(cur);
		if (!parent || parent === cur || !base) break;
		try {
			const matches = fs.readdirSync(parent).filter((name) => name.toLowerCase() === base.toLowerCase());
			if (matches.length > 1) return true;
		} catch (error) {
			if (!missing(error)) throw error;
		}
		cur = parent;
	}
	return false;
}

/** Read-only check verifying existing worker directory does not belong to another foreground session. */
export function checkExistingSessionIdentityConflict(
	dir: string,
	ephemeral: boolean,
	cwd: string,
	mainSessionFile: string | undefined,
): string | undefined {
	try {
		const metaPath = path.join(dir, META_FILE);
		const stat = fileInfo(metaPath, true);
		let parsed: Partial<WorkerMeta> | undefined;
		if (stat) {
			if (!stat.isFile() || stat.nlink !== 1) return "Existing worker metadata is not a private regular file.";
			const raw = fs.readFileSync(metaPath, "utf8");
			try { parsed = JSON.parse(raw) ?? undefined; } catch { /* Orphan recovery verifies the archive separately. */ }
		}
		const saved = typeof parsed?.mainSessionFile === "string" ? parsed.mainSessionFile : undefined;
		if (saved && (!mainSessionFile || canonicalizeFsPath(saved) !== canonicalizeFsPath(mainSessionFile))) {
			return `Existing worker directory belongs to a different foreground session file (${saved}); refusing to overwrite its history.`;
		}
		if (!saved && !ephemeral && mainSessionFile && (stat || discoverOrphanSession(dir)) &&
			(hasWindowsCaseCollision(mainSessionFile) || hasWindowsCaseCollision(cwd))) {
			return "Existing worker directory lacks foreground session file identity while case-distinct Windows paths exist; refusing ambiguous reuse.";
		}
	} catch (error) {
		return `Could not verify the worker archive's foreground identity: ${errorMessage(error)}`;
	}
	return undefined;
}

/** Rebase in the worker slot, preserving the verified filename across the transaction. */
export function ensureSessionMatchesCwd(
	dir: string,
	existingFile: string,
	targetCwd: string,
	meta: WorkerMeta,
): { file: string; cwdMatches: boolean } {
	if (!pinnedPath(dir, existingFile) || !isPrivateArchive(existingFile)) throw new Error("Worker transcript path changed before cwd alignment.");
	const originalHeader = readHeaderLine(existingFile, true);
	const header = originalHeader && parseHeader(originalHeader.text);
	if (!originalHeader || header?.id !== meta.sessionId) throw new Error("Worker transcript identity changed before cwd alignment.");
	const targetCanonical = canonicalizeFsPath(targetCwd);
	if (header.cwd && path.isAbsolute(header.cwd) && canonicalizeFsPath(header.cwd) === targetCanonical) {
		return { file: existingFile, cwdMatches: true };
	}

	const source = validateJsonlFile(existingFile, meta.sessionId);
	if (source.state !== "complete") throw new Error("Refusing to rebase an incomplete worker transcript.");
	const rebaseDir = fs.mkdtempSync(path.join(dir, ".rebase-"));
	let keepStage = false;
	try {
		const base = path.basename(existingFile);
		const stagedFile = path.join(rebaseDir, base);
		// This is the same session, not a fork. Preserve the real parent (or
		// its absence), header fields and all history bytes; change only cwd.
		const input = fs.openSync(existingFile, "r");
		try {
			const output = fs.openSync(stagedFile, "wx", 0o600);
			try {
				fs.writeFileSync(output, `${JSON.stringify({ ...JSON.parse(originalHeader.text), cwd: targetCanonical })}\n`);
				copyBytes(input, output, originalHeader.bytes);
				fs.fsyncSync(output);
			} finally { fs.closeSync(output); }
		} finally { fs.closeSync(input); }
		const stagedHeader = readSessionHeader(stagedFile, true);
		if (stagedHeader?.id !== meta.sessionId || stagedHeader.cwd !== targetCanonical) {
			throw new Error("Staged rebased session identity or cwd did not verify.");
		}
		const staged = validateJsonlFile(stagedFile, meta.sessionId);
		if (staged.state !== "complete" || staged.entryCount !== source.entryCount || !sameRebaseLineage(stagedFile, existingFile, true)) {
			throw new Error("Staged rebased session did not preserve the source history.");
		}
		const backup = `${existingFile}.rebased-${Date.now()}-${randomUUID()}.bak`;
		const receipt: RebaseReceipt = {
			target: base,
			entries: staged.entryCount,
			backup: path.basename(backup),
			sourceDigest: hashFileBytes(existingFile),
			stagedDigest: hashFileBytes(stagedFile),
		};
		fs.writeFileSync(path.join(rebaseDir, REBASE_COMPLETE_FILE), JSON.stringify(receipt), { flag: "wx", flush: true });
		if (!fsyncDirectoryBestEffort(rebaseDir) || !fsyncDirectoryBestEffort(dir)) {
			throw new Error("Could not sync the staged worker transcript.");
		}

		fs.renameSync(existingFile, backup);
		// If either publication or retirement is interrupted, preserve its receipt.
		keepStage = true;
		try {
			fs.renameSync(stagedFile, existingFile);
		} catch (error) {
			try {
				fs.renameSync(backup, existingFile);
				keepStage = !fsyncDirectoryBestEffort(dir);
			} catch { /* Preserve the verified stage and backup for the next owner. */ }
			throw error;
		}
		retireRebase(dir, rebaseDir, backup);
		return { file: existingFile, cwdMatches: true };
	} finally {
		if (!keepStage) fs.rmSync(rebaseDir, { recursive: true, force: true });
	}
}
