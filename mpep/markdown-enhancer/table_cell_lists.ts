import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const UNORDERED_BULLETS = ["• ", "◦ ", "▪ "] as const;

const INLINE_HTML_BR_RE = /^<br\s*\/?>$/i;
const LIST_PREFIX_RE = /^([ \t]*)([-*+]|\d+\.)[ \t]+/;

/** The token fields shared by Pi's native inline renderer and its patches. */
export interface InlineToken {
	type: string;
	raw: string;
	text?: string;
	tokens?: InlineToken[];
	escaped?: boolean;
}

export function isInlineHtmlBreak(token: InlineToken | undefined): boolean {
	return token?.type === "html" && typeof token.raw === "string" && INLINE_HTML_BR_RE.test(token.raw.trim());
}

export function isPlainTextLeaf(token: InlineToken | undefined): token is InlineToken & { text: string } {
	return (
		token?.type === "text" &&
		typeof token.text === "string" &&
		(!Array.isArray(token.tokens) || token.tokens.length === 0)
	);
}

interface CellRenderer {
	renderInline(tokens: InlineToken[]): string;
	wrapText(text: string, width: number): string[];
	styleBullet(marker: string): string;
	stylePrefix: string;
}

interface LogicalLine {
	tokens: InlineToken[];
	afterHtmlBreak?: boolean;
	beforeHtmlBreak?: boolean;
}

interface ListItem {
	indent: string;
	marker: string;
	body: string;
}

interface RenderedCell {
	/** Styled logical lines, not visual wraps. Selection copy uses this text. */
	text: string;
	wrap(width: number): string[];
}

function splitLogicalLines(tokens: InlineToken[]): LogicalLine[] {
	const lines: LogicalLine[] = [];
	let line: LogicalLine = { tokens: [] };
	for (const token of tokens) {
		const htmlBreak = isInlineHtmlBreak(token);
		if (htmlBreak || token.type === "br") {
			line.beforeHtmlBreak = htmlBreak;
			lines.push(line);
			line = { tokens: [], afterHtmlBreak: htmlBreak };
		} else {
			line.tokens.push(token);
		}
	}
	lines.push(line);
	return lines;
}

/** Match the HTML break patch's whitespace treatment without losing source indentation before list detection. */
function trimBreakPadding(line: LogicalLine, tokens: InlineToken[]): InlineToken[] {
	return tokens.flatMap((token, index) => {
		if (!isPlainTextLeaf(token)) return [token];
		let text = token.text;
		if (index === 0 && line.afterHtmlBreak) text = text.replace(/^[ \t]+/, "");
		if (index === tokens.length - 1 && line.beforeHtmlBreak) text = text.replace(/[ \t]+$/, "");
		if (text === token.text) return [token];
		return text ? [{ ...token, text }] : [];
	});
}

function renderListItem(line: LogicalLine, indents: number[], renderer: CellRenderer): ListItem | undefined {
	const [first, ...rest] = line.tokens;
	// Do not match across token boundaries: escaped markers and Markdown inside
	// code/emphasis tokens are not structural list markup. `escaped` is also set
	// on marked text in raw HTML contexts such as <code> and <pre>.
	if (!isPlainTextLeaf(first) || first.escaped) return undefined;
	const match = LIST_PREFIX_RE.exec(first.text);
	if (!match) return undefined;

	const [prefix, whitespace, marker] = match;
	const text = first.text.slice(prefix.length);
	const bodyTokens = text ? [{ ...first, raw: first.raw.slice(prefix.length), text }, ...rest] : rest;
	const body = renderer.renderInline(trimBreakPadding(line, bodyTokens));
	if (!stripTerminalSequences(body).trim()) return undefined;

	// Pi expands tabs to three spaces before lexing. One leading space is often
	// just padding after <br>, not nesting. Keep a permanent depth-zero entry.
	const indentWidth = whitespace.replace(/\t/g, "   ").length;
	const indent = indentWidth >= 2 ? indentWidth : 0;
	while (indents[indents.length - 1] > indent) indents.pop();
	if (indents[indents.length - 1] < indent) indents.push(indent);
	const depth = indents.length - 1;
	const styledMarker = renderer.styleBullet(
		marker.endsWith(".") ? `${marker} ` : UNORDERED_BULLETS[Math.min(depth, UNORDERED_BULLETS.length - 1)],
	);
	return { indent: "  ".repeat(depth), marker: styledMarker + renderer.stylePrefix, body };
}

function wrapBounded(text: string, width: number, renderer: CellRenderer): string[] {
	const lines = renderer.wrapText(text, width);
	if (lines.every((line) => visibleWidth(line) <= width)) return lines;

	// Pi can emit an overwide grapheme and empty fragments when there is less
	// than one glyph of room. Drop those empty soft wraps, but retain hard breaks.
	// The unclipped text remains available to selection copy.
	return text.split("\n").flatMap((part) => {
		const wrapped = renderer.wrapText(part, width).filter((line) => visibleWidth(line) > 0);
		return wrapped.length > 0
			? wrapped.map((line) =>
				visibleWidth(line) > width ? truncateToWidth(line, width, "…") + renderer.stylePrefix : line,
			)
			: [""];
	});
}

function wrapListItem(item: ListItem, width: number, renderer: CellRenderer): string[] {
	const prefix = item.indent + item.marker;
	const prefixWidth = visibleWidth(prefix);
	if (width > prefixWidth) {
		const bodyWidth = width - prefixWidth;
		const lines = renderer.wrapText(item.body, bodyWidth);
		if (lines.every((line) => visibleWidth(line) <= bodyWidth)) {
			const continuation = " ".repeat(prefixWidth);
			return lines.map((line, index) => (index === 0 ? prefix : continuation) + line);
		}
	}

	// When the remaining width cannot hold the body, drop the visual indent but
	// keep the marker. The native wrapper can break a long number like any word.
	return wrapBounded(item.marker + item.body, width, renderer);
}

export function renderTableCell(tokens: InlineToken[], renderer: CellRenderer): RenderedCell {
	const indents = [0];
	const lines = splitLogicalLines(tokens).map((line) => {
		const item = renderListItem(line, indents, renderer);
		if (!item) indents.length = 1;
		return { ...line, item };
	});

	if (!lines.some((line) => line.item)) {
		// Keep ordinary cells on the original rendering path, including recursive
		// inline styles and the original handling of HTML and native breaks.
		const text = renderer.renderInline(tokens);
		return { text, wrap: (width) => renderer.wrapText(text, width) };
	}

	const rendered = lines.map((line) => ({
		item: line.item,
		text: line.item
			? line.item.indent + line.item.marker + line.item.body
			: renderer.renderInline(trimBreakPadding(line, line.tokens)),
	}));
	return {
		text: rendered.map((line) => line.text).join("\n"),
		wrap: (width) => rendered.flatMap(({ item, text }) =>
			item ? wrapListItem(item, width, renderer) : wrapBounded(text, width, renderer),
		),
	};
}
