// Path / URL detection, markdown rewriting, and OSC 8 copy expansion.
// Tokens are split on whitespace and backticks.
// Let Pi tokenize expanded URLs, including Unicode and CJK punctuation.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PATH_HREF_PREFIX = "mpep-path:";

const IS_WINDOWS = process.platform === "win32";
// Pi's OSC 8 renderer does not link destinations longer than this.
const MAX_HREF_LENGTH = 8192;

const INLINE_MARKER = /`+|\$\$|\\(?:\(|\[)|\$/g;
const PENDING_MATH = /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/;
const MD_LINK = /!?\[(?:[^\[\]\\]|\\.)*\]\((?:<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
const ANGLE_AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*>/g;
const OSC8 = /\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const DATE_TOKEN = /^\d{1,4}(\/\d{1,2}){1,2}$/;

export type CollapseMode = "all" | "absolute-images";
export type PathMarkdownMode = "regular" | "fullscreen";

export interface CollapsibleToken {
	start: number;
	end: number;
	text: string;
	kind: "file" | "url";
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tif|tiff)$/i;

export function resolveOpenTarget(path: string): string {
	if (path.startsWith("~/") || path.startsWith("~\\")) return `${homedir()}${path.slice(1)}`;
	return path;
}

export function decodePathHref(href: string | undefined): string | undefined {
	if (!href) return undefined;
	if (href.startsWith(PATH_HREF_PREFIX)) {
		try {
			return decodeURIComponent(href.slice(PATH_HREF_PREFIX.length));
		} catch {
			return href.slice(PATH_HREF_PREFIX.length);
		}
	}
	if (/^file:/i.test(href)) {
		try {
			return fileURLToPath(href);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function isCompletePath(path: string): boolean {
	return (
		/^[A-Za-z]:[\\/]/.test(path) ||
		path.startsWith("\\\\") ||
		path.startsWith("~/") ||
		path.startsWith("~\\") ||
		// Unix-root paths are complete only on POSIX. On Windows `/d/...` is a
		// Git Bash spelling: pathToFileURL would resolve it against the current
		// drive (`D:\d\...`), inventing a path that does not exist.
		(!IS_WINDOWS && path.startsWith("/") && !path.startsWith("//"))
	);
}

export function isWebHref(href: string | undefined): boolean {
	return !!href && /^(?:https?:|mailto:|file:|ftp:)/i.test(href);
}

export function normalizeWebUrl(raw: string): string {
	return /^www\./i.test(raw) ? `https://${raw}` : raw;
}

export function displayName(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, "");
	const parts = trimmed.split(/[\\/]/);
	const last = parts.at(-1);
	return last && last.length > 0 ? last : path;
}

export function displayNameForUrl(raw: string): string {
	const href = normalizeWebUrl(raw);
	if (/^mailto:/i.test(href)) return href.slice("mailto:".length);
	try {
		const url = new URL(href);
		const last = url.pathname.split("/").filter(Boolean).at(-1);
		if (last) {
			try {
				return decodeURIComponent(last);
			} catch {
				return last;
			}
		}
		return url.hostname || raw;
	} catch {
		return displayName(raw);
	}
}

function markdownDestination(href: string): string {
	return href.includes("://") || /[\s()]/.test(href) ? `<${href}>` : href;
}

export function toMarkdownLink(path: string, mode: PathMarkdownMode = "fullscreen"): string {
	const href = encodePathHref(path, mode);
	if (!href) return path;
	const name = displayName(path).replace(/[\[\]]/g, "");
	return `[${name || path}](${markdownDestination(href)})`;
}

export function toWebMarkdownLink(url: string): string {
	const href = normalizeWebUrl(url);
	if (href.length > MAX_HREF_LENGTH || /[<>\x00-\x1f\x7f]/.test(href)) return url;
	const name = displayNameForUrl(href).replace(/[\[\]]/g, "");
	return `[${name || href}](<${href}>)`;
}

function allMatches(text: string, regex: RegExp): RegExpMatchArray[] {
	return [...text.matchAll(new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`))];
}

function overlaps(start: number, end: number, ranges: Array<{ start: number; end: number }>): boolean {
	return ranges.some((range) => start < range.end && end > range.start);
}

function existingLinkRanges(line: string): Array<{ start: number; end: number }> {
	return [...allMatches(line, MD_LINK), ...allMatches(line, ANGLE_AUTOLINK)].map((match) => ({
		start: match.index ?? 0,
		end: (match.index ?? 0) + match[0].length,
	}));
}

function isDelimiter(char: string | undefined): boolean {
	return char === undefined || isNeighborDelimiter(char);
}

/** Space or backtick. Line edges are not delimiters unless `allowEdge` is set. */
function isNeighborDelimiter(char: string | undefined): boolean {
	return char !== undefined && (/\s/.test(char) || char === "`");
}

function isTokenBoundary(char: string | undefined, allowEdge: boolean): boolean {
	return isNeighborDelimiter(char) || (allowEdge && char === undefined);
}

function lastPathSegment(token: string): string {
	const trimmed = token.replace(/[\\/]+$/, "");
	return trimmed.split(/[\\/]/).at(-1) ?? "";
}

/** Drive / UNC / home, or a unix root path with at least two separators, ending in an image extension. */
export function isAbsoluteImagePath(token: string): boolean {
	if (!isCompletePath(token)) return false;
	if (!IMAGE_EXT.test(lastPathSegment(token))) return false;
	// `/logo.png` is technically absolute; two separators are required so line-edge
	// chips stay filesystem paths (`/tmp/x.png`) instead of root-relative names.
	if (token.startsWith("/") && !token.startsWith("//")) return pathSeparatorCount(token) >= 2;
	return true;
}

/** `/` and `\\` both count; a token needs at least two before it is collapsed. */
function pathSeparatorCount(token: string): number {
	return (token.match(/[\\/]/g) ?? []).length;
}

/**
 * English-only collapse rule, judged on the literal token text only:
 * every character must be printable ASCII (A-Z, a-z, digits, English
 * symbols). Any CJK ideograph or full-width punctuation (，、（）～「」 etc.)
 * — as well as any non-Latin script — keeps the token expanded as plain
 * text. Decoded content is irrelevant: a percent-encoded URL stays
 * collapsible even if its short label renders as CJK.
 */
/** Printable ASCII: A-Z, a-z, digits, English symbols, spaces. */
function isPrintableAscii(char: string): boolean {
	const code = char.charCodeAt(0);
	return code >= 0x20 && code <= 0x7e;
}

function isEnglishText(text: string): boolean {
	for (const char of text) {
		if (!isPrintableAscii(char)) return false;
	}
	return true;
}

export function looksLikePathToken(token: string): boolean {
	if (token.length < 3) return false;
	// Hard gate before anything else: mixed chains like `项目/src/文件` no
	// longer collapse, even though they carry English letters.
	if (!isEnglishText(token)) return false;
	if (DATE_TOKEN.test(token)) return false;
	if (/^(?:https?:|mailto:|file:|ftp:)/i.test(token) || /^www\./i.test(token)) return true;
	const shaped =
		/^[A-Za-z]:[\\/]/.test(token) ||
		token.startsWith("\\\\") ||
		token.startsWith("~/") ||
		token.startsWith("~\\") ||
		/[\\/]/.test(token);
	if (!shaped) return false;
	// One `/` or `\` is not a path: `/reload`, `foo/bar.ts`, `C:\a` stay plain text.
	if (pathSeparatorCount(token) < 2) return false;
	return true;
}

function tokenKind(token: string): "file" | "url" {
	return /^(?:https?:|mailto:|file:|ftp:)/i.test(token) || /^www\./i.test(token) ? "url" : "file";
}

function displayForToken(token: CollapsibleToken): string {
	const name = token.kind === "url" ? displayNameForUrl(token.text) : displayName(token.text);
	return name.replace(/[\[\]]/g, "") || token.text;
}

export function findCollapsibleTokens(
	line: string,
	mode: CollapseMode = "all",
	allowEdges?: boolean,
): CollapsibleToken[] {
	if (!line) return [];
	// Codespan inners pass true so a lone path inside backticks still matches.
	// Absolute image paths also treat line edges as delimiters: Pi trims submitted
	// editor text, so a leading space added only to chip a clipboard image is gone
	// in the transcript. Other paths still need a real space or backtick on both sides.
	const edges = allowEdges === true;
	const blocked = existingLinkRanges(line);
	for (const segment of splitInline(line)) {
		if (segment.kind === "math") blocked.push({ start: segment.start, end: segment.start + segment.raw.length });
	}
	const tokens: CollapsibleToken[] = [];
	let index = 0;
	while (index < line.length) {
		const char = line[index] ?? "";
		if (isDelimiter(char)) {
			index++;
			continue;
		}
		let end = index;
		while (end < line.length && !isDelimiter(line[end])) end++;
		const text = line.slice(index, end);
		const kind = tokenKind(text);
		const token = { start: index, end, text, kind };
		const image = kind === "file" && isAbsoluteImagePath(text);
		const display = displayForToken(token);
		// Literal-only rule: the gate is the token text, never the decoded display
		// name. Percent-encoded URLs are ASCII on their face, so they still
		// collapse even though the short label renders as CJK. `all` mode already
		// enforces this inside looksLikePathToken; image chips need it explicitly.
		const allowed =
			mode === "absolute-images" ? image && isEnglishText(text) : looksLikePathToken(text);
		const bounded =
			edges || (isTokenBoundary(line[index - 1], image) && isTokenBoundary(line[end], image));
		if (allowed && bounded && display !== text && !overlaps(index, end, blocked)) {
			tokens.push(token);
		}
		index = end;
	}
	return tokens;
}

export function collapseLineVisual(
	line: string,
	cursor?: number,
	mode: CollapseMode = "all",
	tokens: readonly CollapsibleToken[] = findCollapsibleTokens(line, mode),
): { visual: string; toLogical: number[]; toVisual: number[] } {
	const skip = new Set(
		tokens
			.filter((token) => cursor === undefined || cursor < token.start || cursor >= token.end)
			.map((token) => token.start),
	);
	const byStart = new Map(tokens.map((token) => [token.start, token]));
	let visual = "";
	const toLogical: number[] = [];
	const toVisual: number[] = [];
	let logical = 0;
	while (logical < line.length) {
		const token = byStart.get(logical);
		if (token && skip.has(logical)) {
			const display = displayForToken(token);
			const span = Math.max(1, token.end - token.start);
			const visualStart = visual.length;
			visual += display;
			for (let offset = 0; offset < display.length; offset++) {
				toLogical.push(token.start + Math.min(span - 1, Math.floor((offset * span) / display.length)));
			}
			for (let index = 0; index < span; index++) {
				toVisual[token.start + index] =
					visualStart + Math.min(display.length - 1, Math.floor((index * display.length) / span));
			}
			toVisual[token.end] = visualStart + display.length;
			logical = token.end;
			continue;
		}
		toVisual[logical] = visual.length;
		toLogical.push(logical);
		visual += line[logical] ?? "";
		logical++;
	}
	toVisual[line.length] = visual.length;
	toLogical.push(line.length);
	return { visual, toLogical, toVisual };
}

function replacementFor(token: CollapsibleToken, mode: PathMarkdownMode): string {
	return token.kind === "url" ? toWebMarkdownLink(token.text) : toMarkdownLink(token.text, mode);
}

interface InlineSegment {
	kind: "code" | "math" | "text";
	start: number;
	raw: string;
}

function isEscaped(line: string, index: number): boolean {
	let start = index;
	while (start > 0 && line[start - 1] === "\\") start--;
	return (index - start) % 2 === 1;
}

function findMathClose(line: string, delimiter: string, from: number): number {
	let index = line.indexOf(delimiter, from);
	while (index >= 0 && isEscaped(line, index)) index = line.indexOf(delimiter, index + delimiter.length);
	return index;
}

/** Scan in source order so neither backticks inside math nor math inside code can steal a span. */
function splitInline(line: string): InlineSegment[] {
	const segments: InlineSegment[] = [];
	const markers = new RegExp(INLINE_MARKER, "g");
	let cursor = 0;
	for (let match = markers.exec(line); match; match = markers.exec(line)) {
		const start = match.index;
		if (isEscaped(line, start)) continue;
		const opening = match[0];
		const bodyStart = markers.lastIndex;
		const code = opening.startsWith("`");
		let end: number;
		if (code) {
			const closing = /`+/g;
			closing.lastIndex = bodyStart;
			let run = closing.exec(line);
			while (run && run[0].length !== opening.length) run = closing.exec(line);
			if (!run) continue;
			end = closing.lastIndex;
		} else {
			const closing = opening === "\\[" ? "\\]" : opening === "\\(" ? "\\)" : opening;
			if (opening === "$" && /^\s/.test(line.slice(bodyStart))) continue;
			const close = findMathClose(line, closing, bodyStart);
			const body = line.slice(bodyStart, close < 0 ? undefined : close);
			if (!body) continue;
			if (close < 0) {
				// Pi also treats plausible formulas without closing delimiters as pending while streaming.
				if (!opening.startsWith("\\") && (/^\d/.test(body) || !PENDING_MATH.test(body))) continue;
				end = line.length;
			} else {
				const tail = line.slice(close + closing.length);
				const joinsIdentifier = /^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(body) && /^[A-Za-z_]/.test(tail);
				if (opening === "$" && (/\s$|`/.test(body) || /^\d/.test(tail) || joinsIdentifier)) continue;
				end = close + closing.length;
			}
		}
		if (start > cursor) segments.push({ start: cursor, kind: "text", raw: line.slice(cursor, start) });
		segments.push({ start, kind: code ? "code" : "math", raw: line.slice(start, end) });
		cursor = end;
		markers.lastIndex = end;
	}
	if (cursor < line.length) segments.push({ start: cursor, kind: "text", raw: line.slice(cursor) });
	return segments;
}

function applyLineEdits(line: string, edits: Array<{ start: number; end: number; text: string }>): string {
	if (edits.length === 0) return line;
	let out = "";
	let cursor = 0;
	for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
		// Overlapping candidates keep the leftmost one.
		if (edit.start < cursor) continue;
		out += line.slice(cursor, edit.start) + edit.text;
		cursor = edit.end;
	}
	return out + line.slice(cursor);
}

/** Explicit markdown links, capturing image bang, label, destination, title. */
const EXPLICIT_LINK = /(!?)\[((?:[^\[\]\\]|\\.)*)\]\((<[^>]+>|[^)\s]+)((?:\s+"[^"]*")?)\)/g;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;
const GIT_BASH_DRIVE = /^\/[A-Za-z]:[\\/]/;
const LINE_SUFFIX = /:\d+(?::\d+)?$/;

/** Resolve a private href to a filesystem path, never a URL or a launcher option. */
export function resolvePrivatePathTarget(source: string): string | undefined {
	if (!source || /[\x00-\x1f\x7f]/.test(source)) return undefined;
	if (!IS_WINDOWS && (WIN_DRIVE.test(source) || source.startsWith("\\\\") || source.startsWith("~\\"))) {
		return undefined;
	}
	if (IS_WINDOWS && GIT_BASH_DRIVE.test(source)) source = source.slice(1);
	const path = source.replace(LINE_SUFFIX, "");
	if (!path || (!WIN_DRIVE.test(path) && URI_SCHEME.test(path))) return undefined;
	// A Windows root-relative spelling would silently pick the current drive.
	if (IS_WINDOWS && /^[\\/]/.test(path) && !/^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path)) return undefined;
	return resolve(resolveOpenTarget(path));
}

/** Use a native file target where possible, or a private link for lossless fullscreen copy. */
export function encodePathHref(source: string, mode: PathMarkdownMode): string | undefined {
	const target = resolvePrivatePathTarget(source);
	if (!target) return undefined;
	let nativeHref: string | undefined;
	// Do not silently turn a relative spelling into an absolute file link in regular mode.
	if (isCompletePath(source) || (IS_WINDOWS && GIT_BASH_DRIVE.test(source))) {
		try {
			nativeHref = pathToFileURL(target).href;
		} catch {
			// An unrepresentable file URL can still use the fullscreen local opener.
		}
	}
	let href = nativeHref;
	if (mode === "fullscreen" && decodePathHref(nativeHref) !== source) {
		// Keep file: whenever it round-trips. Only use a private URL to preserve a
		// spelling that file: cannot carry (relative paths, aliases, line suffixes).
		try {
			href = `${PATH_HREF_PREFIX}${encodeURIComponent(source)}`;
		} catch {
			return undefined;
		}
	}
	return href && href.length <= MAX_HREF_LENGTH ? href : undefined;
}

/** Repaired destination for an explicit link, or undefined to leave it as-is. */
function normalizeLinkDestination(raw: string, mode: PathMarkdownMode): string | undefined {
	const dest = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
	if (!dest || /^[#?]/.test(dest)) return undefined;
	// `[x](www.example.com)` is a web link missing its scheme, not a path.
	if (/^www\./i.test(dest)) {
		const href = normalizeWebUrl(dest);
		return href.length <= MAX_HREF_LENGTH ? markdownDestination(href) : undefined;
	}
	// Drive checks precede scheme checks: `D:\x` is a path even though it begins with `D:`.
	if (!WIN_DRIVE.test(dest) && URI_SCHEME.test(dest)) return undefined;
	if (!dest.startsWith("~") && !/[\\/]/.test(dest)) return undefined;
	const href = encodePathHref(dest, mode);
	return href && markdownDestination(href);
}

/** Normalize local-path destinations of explicit markdown links, in place. */
export function normalizeExplicitLinks(line: string, mode: PathMarkdownMode = "fullscreen"): string {
	if (!line || !line.includes("](")) return line;
	const edits: Array<{ start: number; end: number; text: string }> = [];
	for (const segment of splitInline(line)) {
		if (segment.kind !== "text") continue;
		for (const match of segment.raw.matchAll(EXPLICIT_LINK)) {
			const start = segment.start + (match.index ?? 0);
			if (match[1] === "!" || isEscaped(line, start)) continue;
			const dest = normalizeLinkDestination(match[3] ?? "", mode);
			if (dest === undefined) continue;
			edits.push({
				start,
				end: start + match[0].length,
				text: `[${match[2] ?? ""}](${dest}${match[4] ?? ""})`,
			});
		}
	}
	return applyLineEdits(line, edits);
}

function transformLine(line: string, mode: PathMarkdownMode): string {
	if (!line) return line;
	const links = existingLinkRanges(line);
	let out = "";
	for (const segment of splitInline(line)) {
		if (segment.kind === "math" || (segment.kind === "code" && overlaps(segment.start, segment.start + segment.raw.length, links))) {
			out += segment.raw;
			continue;
		}
		if (segment.kind === "code") {
			const fence = /^(`+)([\s\S]*)\1$/.exec(segment.raw);
			const inner = fence?.[2] ?? "";
			const innerTokens = findCollapsibleTokens(inner, "all", true);
			const token = innerTokens[0];
			const replacement =
				innerTokens.length === 1 && token.start === 0 && token.end === inner.length
					? replacementFor(token, mode)
					: inner;
			out += replacement === inner ? segment.raw : replacement;
			continue;
		}
		const tokens = findCollapsibleTokens(segment.raw);
		if (tokens.length === 0) {
			out += segment.raw;
			continue;
		}
		let cursor = 0;
		for (const token of tokens) {
			if (overlaps(segment.start + token.start, segment.start + token.end, links)) continue;
			out += segment.raw.slice(cursor, token.start);
			out += replacementFor(token, mode);
			cursor = token.end;
		}
		out += segment.raw.slice(cursor);
	}
	return out;
}

/** Rewrite path and URL tokens. The live transformer always supplies its renderer mode. */
export function transformPathMarkdown(markdown: string, mode: PathMarkdownMode = "fullscreen"): string {
	let fence = "";
	let mathDelimiter = "";
	return markdown.split("\n").map((line) => {
		if (mathDelimiter) {
			const closing = line.trimEnd().length - mathDelimiter.length;
			if (closing >= 0 && line.startsWith(mathDelimiter, closing) && !isEscaped(line, closing)) mathDelimiter = "";
			return line;
		}
		if (fence) {
			const closing = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line)?.[1];
			if (closing?.[0] === fence[0] && closing.length >= fence.length) fence = "";
			return line;
		}
		const opening = /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(line)?.[1];
		if (opening) {
			fence = opening;
			return line;
		}
		// On the same line, display delimiters can instead enclose inline math.
		const display = /^( {0,3})(\$\$|\\\[)/.exec(line);
		if (display) {
			const delimiter = display[2] === "$$" ? "$$" : "\\]";
			if (findMathClose(line, delimiter, display[0].length) < 0) {
				mathDelimiter = delimiter;
				return line;
			}
		}
		return normalizeExplicitLinks(transformLine(line, mode), mode);
	}).join("\n");
}

function emitChunk(chunk: string, active: string | undefined, strip: (value: string) => string): string {
	const visible = strip(chunk);
	if (!visible) return "";
	return decodePathHref(active) ?? (isWebHref(active) ? (active as string) : visible);
}

/** Replace visible short names of OSC 8 links with the original href/path. */
export function expandPathLinks(ansi: string, strip: (value: string) => string): string {
	if (!ansi.includes("\x1b]8;")) return strip(ansi);
	let result = "";
	// Track the active target of each visible chunk, including links reopened by
	// Pi when it slices or wraps an ANSI-bearing line.
	const stack: string[] = [];
	let last = 0;
	for (const match of allMatches(ansi, OSC8)) {
		result += emitChunk(ansi.slice(last, match.index ?? 0), stack.at(-1), strip);
		if (match[1]) stack.push(match[1]);
		else stack.pop();
		last = (match.index ?? 0) + match[0].length;
	}
	result += emitChunk(ansi.slice(last), stack.at(-1), strip);
	return result;
}
