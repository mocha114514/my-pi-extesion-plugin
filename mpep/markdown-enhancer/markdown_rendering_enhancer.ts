// Standalone Markdown rendering enhancer, originally part of stylized-design (renamed turn-fold).
// Self-contained: only depends on Pi's public extension API and pi-tui, so it
// can be toggled independently via the markdown-enhancer plugin entry.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Marked,
	Markdown,
	type Token,
	type MarkdownTheme,
	renderLatex,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { installSelectionCopy } from "../shared/selection-copy.ts";
import {
	allocSelectionBlockId,
	decorateFrame,
	markTableLine,
	markWrapLines,
	type CellBox,
	type FramePiece,
} from "../shared/selection-markers.ts";
import {
	type InlineToken,
	isInlineHtmlBreak,
	isPlainTextLeaf,
	renderTableCell,
	UNORDERED_BULLETS,
} from "./table_cell_lists.ts";

const patchSlot = Symbol.for("mpep.markdown-enhancer.markdown-patches");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

/**
 * Base left margin (indent) for the first level of lists.
 */
const BASE_INDENT = "  ";

/** Trailing file extension in the fence info string, e.g. `.ts` in `notes src/app.ts`. */
const FENCE_EXTENSION_RE = /\.([A-Za-z][A-Za-z0-9]*)$/;

/**
 * Language id handed to theme.highlightCode.
 *
 * Models often put a file path — sometimes after extra words — in the fence
 * info instead of a language. The last trailing ".ext" on the whole string is
 * used; a bare path segment such as a folder named "py" is left unchanged.
 * highlightCode itself drops unknown extensions (e.g. png) back to plaintext.
 */
export function resolveCodeBlockHighlightLang(raw: string | undefined): string | undefined {
	const trimmed = (raw ?? "").trim();
	if (!trimmed) return undefined;
	const extension = FENCE_EXTENSION_RE.exec(trimmed)?.[1];
	return extension ? extension.toLowerCase() : trimmed;
}

/** Rounded code/math frame with the selection markers that a multi-line copy uses to drop the border. */
function boxedFrame(
	top: string,
	body: FramePiece[],
	bottom: string,
	frameWidth: number,
	sourceLines?: readonly string[],
): string[] {
	return decorateFrame(
		[
			{ role: "top", line: top, left: 0, right: 0, src: 0, part: 0, partCount: 1 },
			...body,
			{ role: "bottom", line: bottom, left: 0, right: 0, src: 0, part: 0, partCount: 1 },
		],
		frameWidth,
		sourceLines,
	);
}

/**
 * Patch Markdown.prototype.renderToken at runtime to enhance code blocks
 * with stylish full rounded borders, skipping mermaid diagrams.
 */
export function applyCodeBlockPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderToken = proto.renderToken;

	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		if (active && token?.type === "code") {
			const lang = (token.lang || "").trim().split(/\s+/, 1)[0].toLowerCase();
			// Skip mermaid diagrams: Pi natively captures and renders them
			if (lang === "mermaid") {
				return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
			}

			try {
				if (width < 10) {
					return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
				}

				const lines: string[] = [];
				const border = (text: string) => (this.theme.codeBlockBorder ? this.theme.codeBlockBorder(text) : text);
				const innerWidth = Math.max(1, width - 4);
				const displayLang = token.lang?.trim() ? ` ${token.lang.trim()} ` : "";
				const langWidth = visibleWidth(displayLang);
				const minHeaderWidth = 3 + langWidth;

				let topHeader: string;
				if (langWidth > 0 && width >= minHeaderWidth) {
					const fill = width - minHeaderWidth;
					const styledLang = this.theme.bold ? border(this.theme.bold(displayLang)) : border(displayLang);
					topHeader = border("╭─") + styledLang + border("─".repeat(fill) + "╮");
				} else {
					topHeader = border("╭" + "─".repeat(Math.max(0, width - 2)) + "╮");
				}
				const rawText = token.text ?? "";
				const sourceLines = rawText.split("\n");
				const highlightLang = resolveCodeBlockHighlightLang(token.lang);
				let highlightedLines: string[];
				if (this.theme.highlightCode) {
					// Pi supplies the current Markdown block's cache during renderBlock(). Use
					// the effective language so width-only reflows reuse the same highlighting.
					const cache: Map<string, string[]> | undefined = this.blockHighlightedCode;
					const key = `${highlightLang ?? ""}\0${rawText}`;
					let highlighted = cache?.get(key);
					if (!highlighted) {
						highlighted = this.theme.highlightCode(rawText, highlightLang) as string[];
						cache?.set(key, highlighted);
					}
					highlightedLines = highlighted;
				} else {
					highlightedLines = sourceLines.map((line: string) => (this.theme.codeBlock ? this.theme.codeBlock(line) : line));
				}
				const mapped = highlightedLines.length === sourceLines.length;
				const body: FramePiece[] = [];
				let visualIndex = 0;
				for (let index = 0; index < highlightedLines.length; index++) {
					const wrapped = wrapTextWithAnsi(highlightedLines[index] ?? "", innerWidth);
					const parts = wrapped.length === 0 ? [""] : wrapped;
					for (let part = 0; part < parts.length; part++) {
						const subLine = parts[part] ?? "";
						const padLen = Math.max(0, innerWidth - visibleWidth(subLine));
						body.push({
							role: "body",
							line: border("│ ") + subLine + " ".repeat(padLen) + border(" │"),
							left: 2,
							right: 2,
							src: mapped ? index : visualIndex,
							part: mapped ? part : 0,
							partCount: mapped ? parts.length : 1,
						});
						if (!mapped) visualIndex += 1;
					}
				}
				lines.push(
					...boxedFrame(
						topHeader,
						body,
						border("╰" + "─".repeat(Math.max(0, width - 2)) + "╯"),
						width,
						mapped ? sourceLines : undefined,
					),
				);

				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}

				return lines;
			} catch {
				return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
			}
		}

		return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
	};
	const installed = proto.renderToken;
	return () => {
		active = false;
		if (proto.renderToken === installed) proto.renderToken = originalRenderToken;
	};
}

/**
 * Patch Markdown.prototype.renderList at runtime to enhance unordered lists
 * with typographic bullet icons (•, ◦, ▪), base indentation, and proper wrapping.
 */
function applyListPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderList = proto.renderList;

	proto.renderList = function (token: any, depth: number, width: number, styleContext?: any): string[] {
		if (!active) return originalRenderList.call(this, token, depth, width, styleContext);
		try {
			const lines: string[] = [];
			const indent = BASE_INDENT + "    ".repeat(depth);
			const startNumber = typeof token.start === "number" ? token.start : 1;

			for (let i = 0; i < token.items.length; i++) {
				const item = token.items[i];
				const isLastItem = i === token.items.length - 1;

				let bullet: string;
				if (token.ordered) {
					bullet = this.options?.preserveOrderedListMarkers
						? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
						: `${startNumber + i}. `;
				} else if (this.options?.preserveOrderedListMarkers) {
					// Despite the name, Pi also uses this option to preserve unordered markers.
					bullet = this.getUnorderedListMarker(item) ?? "- ";
				} else if (item.task) {
					bullet = "";
				} else {
					bullet = UNORDERED_BULLETS[Math.min(depth, UNORDERED_BULLETS.length - 1)];
				}

				const taskMarker = item.task ? `[${item.checked ? "x" : " "}] ` : "";
				const marker = bullet + taskMarker;
				// Bullet styling can reset the enclosing quote color; restore it before the item text.
				const firstPrefix = indent + this.theme.listBullet(marker) + (styleContext?.stylePrefix ?? "");
				const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
				const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
				let renderedAnyLine = false;

				for (const itemToken of item.tokens) {
					if (itemToken.type === "list") {
						lines.push(...this.renderList(itemToken, depth + 1, width, styleContext));
						renderedAnyLine = true;
						continue;
					}

					const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
					for (const line of itemLines) {
						for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
							const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
							lines.push(linePrefix + wrappedLine);
							renderedAnyLine = true;
						}
					}
				}

				if (!renderedAnyLine) {
					lines.push(firstPrefix);
				}

				if (token.loose && !isLastItem) {
					lines.push("");
				}
			}

			return lines;
		} catch {
			return originalRenderList.call(this, token, depth, width, styleContext);
		}
	};
	const installed = proto.renderList;
	return () => {
		active = false;
		if (proto.renderList === installed) proto.renderList = originalRenderList;
	};
}

/**
 * Patch Markdown.prototype to enhance bold rendering with visual emphasis,
 * ensuring bold text is clearly distinguishable in terminal environments
 * regardless of terminal font fallback or weight limitations.
 */
function applyBoldPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;
	const themes = new WeakMap<MarkdownTheme, { original: MarkdownTheme["bold"]; installed: MarkdownTheme["bold"] }>();
	const themeRefs = new Set<WeakRef<MarkdownTheme>>();
	const enhanceThemeBold = (theme: MarkdownTheme) => {
		if (active && theme && !themes.has(theme)) {
			const original = theme.bold;
			const origBold = original ? original.bind(theme) : (s: string) => `\x1b[1m${s}\x1b[22m`;
			const installed = (text: string) => {
				if (!active) return origBold(text);
				const styled = text.includes("\x1b[39m") ? text.replaceAll("\x1b[39m", "\x1b[39m\x1b[97m") : text;
				return origBold(`\x1b[97m${styled}\x1b[39m`);
			};
			themes.set(theme, { original, installed });
			// Retain rollback information without keeping discarded message themes alive.
			themeRefs.add(new WeakRef(theme));
			theme.bold = installed;
		}
	};

	const originalRender = proto.render;
	proto.render = function (width: number): string[] {
		enhanceThemeBold(this.theme);
		return originalRender.call(this, width);
	};

	const originalRenderToken = proto.renderToken;
	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		enhanceThemeBold(this.theme);
		return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
	};
	const installedRender = proto.render;
	const installedRenderToken = proto.renderToken;
	return () => {
		active = false;
		if (proto.render === installedRender) proto.render = originalRender;
		if (proto.renderToken === installedRenderToken) proto.renderToken = originalRenderToken;
		for (const reference of themeRefs) {
			const theme = reference.deref();
			if (!theme) continue;
			const patch = themes.get(theme);
			if (patch && theme.bold === patch.installed) theme.bold = patch.original;
			themes.delete(theme);
		}
		themeRefs.clear();
	};
}

/**
 * Measure the widest logical line inside a rendered cell string.
 * `visibleWidth` sums across embedded `\n` breaks, which would inflate the
 * column width of multi-line cells (e.g. cells containing `<br>`).
 */
function maxLineVisibleWidth(text: string): number {
	if (!text.includes("\n")) return visibleWidth(text);
	let max = 0;
	for (const line of text.split("\n")) {
		max = Math.max(max, visibleWidth(line));
	}
	return max;
}

/**
 * Patch Markdown.prototype.renderTable at runtime to render tables as classic
 * "three-line" (booktabs-style) tables: a heavy top rule, a thin rule under
 * the header, a heavy bottom rule, no vertical lines, and a light theme-styled
 * separator between adjacent body rows. Each separator spans from the center
 * of the first column to the center of the last column, leaving breathing
 * room at both ends of the table.
 * Keep Pi's width allocation and narrow-table fallback. Prepare cells from
 * their inline tokens first, so measuring, wrapping, and copying use the same
 * rendered text, including table-local lists and explicit line breaks.
 */
export function applyTablePatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderTable = proto.renderTable;

	proto.renderTable = function (token: any, availableWidth: number, nextTokenType?: string, styleContext?: any): string[] {
		if (!active) {
			return originalRenderTable.call(this, token, availableWidth, nextTokenType, styleContext);
		}
		try {
			const numCols = token.header.length;
			if (numCols === 0) {
				return originalRenderTable.call(this, token, availableWidth, nextTokenType, styleContext);
			}

			// Layout: " cellA  cellB " -> 2 edge padding chars + 2 gap chars per column gap.
			// (Native uses "│ " / " │ " borders = 3n + 1; three-line tables only need 2n + 2.)
			const borderOverhead = 2 * numCols + 2;
			const availableForCells = availableWidth - borderOverhead;
			if (availableForCells < numCols) {
				// Too narrow to render a stable table. Fall back to Pi's native renderer.
				return originalRenderTable.call(this, token, availableWidth, nextTokenType, styleContext);
			}

			const stylePrefix = styleContext?.stylePrefix ?? "";
			const cellRenderer = {
				renderInline: (tokens: InlineToken[]) => this.renderInlineTokens(tokens, styleContext),
				wrapText: (text: string, width: number) => this.wrapCellText(text, width, stylePrefix),
				styleBullet: (marker: string) => this.theme.listBullet(marker),
				stylePrefix,
			};
			const prepareRow = (row: Array<{ tokens?: InlineToken[] }>) =>
				row.map((cell) => renderTableCell(cell.tokens ?? [], cellRenderer));
			const header = prepareRow(token.header);
			const body = (token.rows as Parameters<typeof prepareRow>[0][]).map(prepareRow);

			const maxUnbrokenWordWidth = 30;

			// --- Column width computation, using the displayed markers and indentation ---
			const naturalWidths: number[] = [];
			const minWordWidths: number[] = [];
			for (let i = 0; i < numCols; i++) {
				const headerText = header[i].text;
				naturalWidths[i] = maxLineVisibleWidth(headerText);
				minWordWidths[i] = Math.max(1, this.getLongestWordWidth(headerText, maxUnbrokenWordWidth));
			}
			for (const row of body) {
				for (let i = 0; i < row.length; i++) {
					const cellText = row[i].text;
					naturalWidths[i] = Math.max(naturalWidths[i] || 0, maxLineVisibleWidth(cellText));
					minWordWidths[i] = Math.max(
						minWordWidths[i] || 1,
						this.getLongestWordWidth(cellText, maxUnbrokenWordWidth),
					);
				}
			}

			let minColumnWidths = minWordWidths;
			let minCellsWidth = minColumnWidths.reduce((a: number, b: number) => a + b, 0);

			if (minCellsWidth > availableForCells) {
				minColumnWidths = new Array(numCols).fill(1);
				const remaining = availableForCells - numCols;

				if (remaining > 0) {
					const totalWeight = minWordWidths.reduce((total: number, width: number) => total + Math.max(0, width - 1), 0);
					const growth = minWordWidths.map((width: number) => {
						const weight = Math.max(0, width - 1);
						return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
					});

					for (let i = 0; i < numCols; i++) {
						minColumnWidths[i] += growth[i] ?? 0;
					}

					const allocated = growth.reduce((total: number, width: number) => total + width, 0);
					let leftover = remaining - allocated;
					for (let i = 0; leftover > 0 && i < numCols; i++) {
						minColumnWidths[i]++;
						leftover--;
					}
				}

				minCellsWidth = minColumnWidths.reduce((a: number, b: number) => a + b, 0);
			}

			const totalNaturalWidth = naturalWidths.reduce((a: number, b: number) => a + b, 0) + borderOverhead;
			let columnWidths: number[];

			if (totalNaturalWidth <= availableWidth) {
				// Everything fits naturally
				columnWidths = naturalWidths.map((width: number, index: number) => Math.max(width, minColumnWidths[index]));
			} else {
				// Need to shrink columns to fit
				const totalGrowPotential = naturalWidths.reduce((total: number, width: number, index: number) => {
					return total + Math.max(0, width - minColumnWidths[index]);
				}, 0);
				const extraWidth = Math.max(0, availableForCells - minCellsWidth);
				columnWidths = minColumnWidths.map((minWidth: number, index: number) => {
					const naturalWidth = naturalWidths[index];
					const minWidthDelta = Math.max(0, naturalWidth - minWidth);
					let grow = 0;
					if (totalGrowPotential > 0) {
						grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
					}
					return minWidth + grow;
				});

				// Adjust for rounding errors - distribute remaining space
				const allocated = columnWidths.reduce((a: number, b: number) => a + b, 0);
				let remaining = availableForCells - allocated;
				while (remaining > 0) {
					let grew = false;
					for (let i = 0; i < numCols && remaining > 0; i++) {
						if (columnWidths[i] < naturalWidths[i]) {
							columnWidths[i]++;
							remaining--;
							grew = true;
						}
					}
					if (!grew) {
						break;
					}
				}
			}

			// --- Three-line border output ---
			const columnGap = "  ";
			const ruleWidth = borderOverhead + columnWidths.reduce((a: number, b: number) => a + b, 0);
			const heavyRule = "━".repeat(ruleWidth);
			const thinRule = "─".repeat(ruleWidth);

			// Inter-row separator: a light rule between adjacent body rows, spanning
			// from the center of the first column to the center of the last column so
			// both ends of the table keep breathing room. Styled via theme.hr to
			// follow the active theme.
			// Positions are cell indices within a row line " cellA  cellB ": column i
			// starts at 1 + sum(widths before i) + 2 * i.
			const lastColStart = 1 + columnWidths.slice(0, -1).reduce((a: number, b: number) => a + b, 0) + 2 * (numCols - 1);
			const rowRuleStart = 1 + Math.floor(columnWidths[0] / 2);
			const rowRuleEnd = lastColStart + Math.floor(columnWidths[numCols - 1] / 2);
			const rowRuleStyle = (text: string) => (this.theme.hr ? this.theme.hr(text) : text);
			const rowRule = " ".repeat(rowRuleStart) + rowRuleStyle("─".repeat(rowRuleEnd - rowRuleStart + 1));

			const lines: string[] = [];
			const tableId = allocSelectionBlockId();
			const cellBoxes: CellBox[] = [];
			let cellCursor = 1;
			for (let index = 0; index < numCols; index++) {
				const width = columnWidths[index] ?? 1;
				cellBoxes.push({ start: cellCursor, end: cellCursor + width });
				cellCursor += width + columnGap.length;
			}

			// Emit one visual row (possibly multi-line after per-column wrapping).
			const pushRowLines = (cellLines: string[][], logicalRow: number, bold: boolean) => {
				const rowLineCount = Math.max(1, ...cellLines.map((cell) => cell.length));
				for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
					const parts = cellLines.map((cellColLines, colIdx) => {
						const text = cellColLines[lineIdx] || "";
						const padded = text + " ".repeat(Math.max(0, (columnWidths[colIdx] ?? 0) - visibleWidth(text)));
						return bold ? this.theme.bold(padded) : padded;
					});
					lines.push(markTableLine(` ${parts.join(columnGap)} `, tableId, logicalRow, cellBoxes));
				}
			};

			const wrapRow = (row: ReturnType<typeof prepareRow>) =>
				row.map((cell, index) => cell.wrap(columnWidths[index]));
			const tableRows = [header, ...body].map((row) => row.map((cell) => cell.text));
			// Only the top rule carries the payload: selection uses it as the start of
			// this occurrence even when Pi reuses the same cached table ID later.
			lines.push(markTableLine(heavyRule, tableId, -1, cellBoxes, tableRows));
			pushRowLines(wrapRow(header), 0, true);
			lines.push(markTableLine(thinRule, tableId, -1, cellBoxes));
			body.forEach((row, rowIndex) => {
				// The separator is inserted after the whole visual row, so multi-line
				// cells are crossed by at most one separator.
				if (rowIndex > 0) {
					lines.push(markTableLine(rowRule, tableId, -1, cellBoxes));
				}
				pushRowLines(wrapRow(row), rowIndex + 1, false);
			});
			lines.push(markTableLine(heavyRule, tableId, -1, cellBoxes));

			if (nextTokenType && nextTokenType !== "space") {
				lines.push(""); // Add spacing after table
			}
			return lines;
		} catch {
			return originalRenderTable.call(this, token, availableWidth, nextTokenType, styleContext);
		}
	};

	const installed = proto.renderTable;
	return () => {
		active = false;
		if (proto.renderTable === installed) proto.renderTable = originalRenderTable;
	};
}

// Use Pi's Marked export so balanced destinations, link titles, and GFM bare
// autolinks are protected by the Markdown grammar rather than a URL heuristic.
const sourceLexer = new Marked();
const INLINE_MATH_PATTERN = /\$(?:\\.|[^$\\\n])+\$|\\\([^\n]*?\\\)/g;
const PROTECTED_SOURCE_TYPES = new Set(["link", "image", "html", "codespan", "escape", "def", "code"]);

// Collect spans from the document lexer before transforming individual lines.
// Reference definitions and multiline destinations are not reliably recognized
// in isolation, and fenced code must use the lexer's actual closing boundary.
function getProtectedSourceLines(source: string, tokens: Token[]): Set<number> {
	const lineStarts = [0];
	for (const match of source.matchAll(/\n/g)) lineStarts.push(match.index + 1);
	const lines = new Set<number>();
	const protectLines = (start: number, end: number) => {
		let lo = 0;
		let hi = lineStarts.length;
		while (lo + 1 < hi) {
			const mid = (lo + hi) >>> 1;
			if (lineStarts[mid] <= start) lo = mid;
			else hi = mid;
		}
		for (let row = lo; row < lineStarts.length && lineStarts[row] < end; row++) lines.add(row);
	};

	const visit = (children: Token[], from: number, to: number) => {
		let cursor = from;
		for (const token of children) {
			const raw = token.raw;
			if (!raw) continue;
			let start = source.indexOf(raw, cursor);
			let end = start + raw.length;
			if (start < 0 || end > to) {
				if (!raw.includes("\n")) continue;
				// Container tokens can lose list indentation or quote markers
				// in Marked's raw text. Allow them within the parent range.
				const pattern = raw.split("\n")
					.map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
					.join("\n(?:[ \\t]*> ?)*[ \\t]*");
				const match = new RegExp(pattern).exec(source.slice(cursor, to));
				if (!match) continue;
				start = cursor + match.index;
				end = start + match[0].length;
			}
			cursor = end;
			if (PROTECTED_SOURCE_TYPES.has(token.type)) {
				const lastContent = source.slice(start, end).trimEnd().length;
				if (token.type === "code" || token.type === "def" || source.slice(start, start + lastContent).includes("\n")) {
					protectLines(start, start + lastContent);
				}
			} else if (token.type === "list" && "items" in token) {
				visit(token.items, start, end);
			} else if ("tokens" in token && Array.isArray(token.tokens)) {
				visit(token.tokens, start, end);
			}
		}
	};
	visit(tokens, 0, source.length);
	return lines;
}

interface SourceRange {
	start: number;
	end: number;
}

function protectInlineTokens(tokens: Token[], start: number, ranges: SourceRange[]): void {
	for (const token of tokens) {
		const end = start + token.raw.length;
		if (PROTECTED_SOURCE_TYPES.has(token.type)) {
			ranges.push({ start, end });
		} else if ("tokens" in token && Array.isArray(token.tokens)) {
			// Emphasis and strikethrough wrap their inline children in delimiters.
			const content = token.tokens.map((child: Token) => child.raw).join("");
			const offset = token.raw.indexOf(content);
			if (offset >= 0 && content) {
				const contentStart = start + offset;
				const contentEnd = contentStart + content.length;
				if (token.type === "strong") {
					// A valid delimiter must not be reused as one half of a
					// whitespace repair on either side of a nested link or code span.
					ranges.push({ start, end: contentStart }, { start: contentEnd, end });
				}
				protectInlineTokens(token.tokens, contentStart, ranges);
			}
		}
		start = end;
	}
}

function enhanceInlineProse(line: string, tokens: Token[]): string {
	const protectedRanges: SourceRange[] = [];
	protectInlineTokens(tokens, 0, protectedRanges);
	for (const match of line.matchAll(INLINE_MATH_PATTERN)) {
		protectedRanges.push({ start: match.index, end: match.index + match[0].length });
	}
	protectedRanges.sort((a, b) => a.start - b.start);

	const enhanceText = (text: string): string => text
		// Pi already supports CJK-aware emphasis. Only repair whitespace inside
		// a pair of double-star delimiters; don't move punctuation or add spaces.
		.replace(/(?<!\*)\*\*(?!\*)([^*\n]+?)\*\*(?!\*)/g, (match, inner: string) => {
			const trimmed = inner.trim();
			return trimmed && trimmed !== inner ? `**${trimmed}**` : match;
		})
		.replaceAll("<=>", "⇔")
		.replaceAll("==>", "⇒")
		.replaceAll("-->", "→")
		.replaceAll("->", "→")
		.replaceAll("=>", "⇒")
		.replaceAll("<-", "←")
		.replaceAll("<=", "≤")
		.replaceAll(">=", "≥")
		.replaceAll("!=", "≠");

	let result = "";
	let cursor = 0;
	for (const { start, end } of protectedRanges) {
		if (end <= cursor) continue;
		if (start > cursor) result += enhanceText(line.slice(cursor, start));
		result += line.slice(Math.max(start, cursor), end);
		cursor = end;
	}
	return result + enhanceText(line.slice(cursor));
}

/**
 * Transform GitHub-style admonition callouts to clean badges.
 */
function enhanceCallouts(line: string): string {
	return line
		.replace(/^(\s*>\s*)\[!NOTE\]/i, "$1**[Note]**")
		.replace(/^(\s*>\s*)\[!TIP\]/i, "$1**[Tip]**")
		.replace(/^(\s*>\s*)\[!IMPORTANT\]/i, "$1**[Important]**")
		.replace(/^(\s*>\s*)\[!WARNING\]/i, "$1**[Warning]**")
		.replace(/^(\s*>\s*)\[!CAUTION\]/i, "$1**[Caution]**");
}

/**
 * Transform headings to attach a level-distinctive prefix symbol, so heading
 * levels stay distinguishable in the terminal without relying on raw '#'.
 *
 * Symbol shapes alternate solid/hollow to remain legible at small font sizes:
 *   H1 `◆` (solid diamond)
 *   H2 `◇` (hollow diamond)
 *   H3 `▸` (solid triangle)
 *   H4 `▷` (hollow triangle)
 *   H5 `▪` (small square)
 *   H6+ `·` (middot)
 *
 * H1/H2 keep their native level because Pi already strips the '#' marker and
 * applies heading styling for them; H3 and below are demoted to H2 so Pi's H2
 * styling (marker stripped, heading color + bold) applies to them too.
 */
export function enhanceHeadings(line: string): string {
	// Exact-count patterns are self-disambiguating: "#{n}\s" cannot match a
	// longer run of '#' because the next char must be whitespace.
	if (/^(\s*)#\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)#\s+(.*)$/, "$1# ◆ $2");
	}
	if (/^(\s*)##\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)##\s+(.*)$/, "$1## ◇ $2");
	}
	if (/^(\s*)###\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)###\s+(.*)$/, "$1## ▸ $2");
	}
	if (/^(\s*)####\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)####\s+(.*)$/, "$1## ▷ $2");
	}
	if (/^(\s*)#####\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)#####\s+(.*)$/, "$1## ▪ $2");
	}
	if (/^(\s*)#{6,}\s+(.*)$/.test(line)) {
		return line.replace(/^(\s*)#{6,}\s+(.*)$/, "$1## · $2");
	}
	return line;
}

/**
 * Patch Markdown.prototype.renderToken at runtime to render headings with the
 * theme's mdHeading color preserved. Pi's native heading style composes
 * `heading(bold(text))`, and the bold patch above wraps theme.bold with a
 * bright-white lift (\x1b[97m) that sits *inside* the heading color, so native
 * headings end up bright white and indistinguishable from bold body text.
 * This patch re-implements the heading branch with a pure ANSI bold, keeping
 * the heading color on the outside where it wins.
 * Layout logic (spacing after headings, raw '#' prefix for level >= 3) mirrors
 * Pi's native renderer 1:1; level >= 3 rarely occurs because enhanceHeadings
 * already demotes those to H2.
 */
export function applyHeadingPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderToken = proto.renderToken;

	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		if (!active || token?.type !== "heading") {
			return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
		}
		try {
			const headingLevel: number = token.depth;
			// Pure ANSI bold: deliberately bypasses theme.bold so the bold patch's
			// bright-white lift does not override the heading color. All levels share
			// one style (heading color + bold); levels are told apart by the prefix
			// symbols that enhanceHeadings injects, not by underline.
			const pureBold = (text: string) => `\x1b[1m${text}\x1b[22m`;
			const headingStyleFn = (text: string) => this.theme.heading(pureBold(text));

			// Heading-specific inline context so codespan/bold/etc. inside the
			// heading restore heading styling after their own ANSI resets.
			const headingStyleContext = {
				applyText: headingStyleFn,
				stylePrefix: this.getStylePrefix(headingStyleFn),
			};

			const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
			const headingPrefix = `${"#".repeat(headingLevel)} `;
			const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
			const lines = [styledHeading];
			if (nextTokenType && nextTokenType !== "space") {
				lines.push(""); // Add spacing after headings (unless space token follows)
			}
			return lines;
		} catch {
			return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
		}
	};
	const installed = proto.renderToken;
	return () => {
		active = false;
		if (proto.renderToken === installed) proto.renderToken = originalRenderToken;
	};
}

/**
 * Sanitize non-standard or unsupported LaTeX expressions that cause
 * Pi's native renderLatex parser to fail.
 */
export function cleanLatex(source: string): string {
	let text = source;
	// 1. Strip LaTeX comments (% to end of line), keeping escaped \% intact
	text = text.replace(/(^|[^\\])%.*$/gm, "$1");
	// 2. Strip \label{...} and \ref{...}
	text = text.replace(/\\(?:label|ref)\{[^}]*\}/g, "");
	// 3. Convert \tag{...} to parenthesized annotation
	text = text.replace(/\\tag\{([^}]*)\}/g, "\\quad ($1)");
	// 4. Unwrap \color{...}{content} and \textcolor{...}{content}
	text = text.replace(/\\(?:text)?color\{[^}]*\}\{([^}]*)\}/g, "$1");
	// 5. Convert \bm{...} to \mathbf{...}
	text = text.replace(/\\bm\{([^}]*)\}/g, "\\mathbf{$1}");
	// 6. Convert TeX 1.0 font switches: {\rm ...}, {\bf ...}, {\it ...}, {\sf ...}, {\tt ...}
	text = text.replace(/\{\\rm\s+([^}]*)\}/g, "\\mathrm{$1}");
	text = text.replace(/\{\\bf\s+([^}]*)\}/g, "\\mathbf{$1}");
	text = text.replace(/\{\\it\s+([^}]*)\}/g, "\\mathit{$1}");
	text = text.replace(/\{\\sf\s+([^}]*)\}/g, "\\mathsf{$1}");
	text = text.replace(/\{\\tt\s+([^}]*)\}/g, "\\mathtt{$1}");
	// 7. Convert eqnarray to aligned
	text = text
		.replace(/\\begin\{eqnarray\*?\}/g, "\\begin{aligned}")
		.replace(/\\end\{eqnarray\*?\}/g, "\\end{aligned}")
		.replace(/&=&/g, "&=");
	// 8. Normalize \newline to \\
	text = text.replace(/\\newline\b/g, "\\\\");
	// 9. Strip harmless unrendered directives
	text = text.replace(/\\(?:notag|nonumber|displaybreak)\b/g, "");
	return text.trim();
}

/**
 * Patch Markdown.prototype.renderToken and Markdown.prototype.renderInlineTokens
 * to render mathematical formulas with dedicated card borders, soft styling, and robust error recovery.
 */
export function applyMathPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderToken = proto.renderToken;

	// 1. Intercept block-level LaTeX math: token.type === "latexBlock"
	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		if (active && token?.type === "latexBlock") {
			if (this.options?.renderLatex === false || token.pending || width < 10) {
				return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
			}

			try {
				const rawMath = token.text ?? "";
				const cleaned = cleanLatex(rawMath);
				let rendered = renderLatex(cleaned, { display: true });
				if (!rendered && cleaned !== rawMath) {
					rendered = renderLatex(rawMath, { display: true });
				}

				const formulaLines = rendered?.split("\n");
				const innerWidth = width - 4;
				if (!formulaLines || formulaLines.some((line) => visibleWidth(line) > innerWidth)) {
					// If only the border would cause an overflow, omit it. Like Pi, fall
					// back to the original source (with delimiters) if the formula itself
					// cannot fit; wrapping its rows independently breaks the 2D layout.
					const unboxed = formulaLines && formulaLines.every((line) => visibleWidth(line) <= width)
						? formulaLines
						: (token.raw ?? rawMath).trim().split("\n") as string[];
					const lines = unboxed.map((line) => this.applyBlockTextStyle(line, styleContext));
					if (nextTokenType && nextTokenType !== "space") lines.push("");
					return lines;
				}

				const lines: string[] = [];
				const border = (text: string) => (this.theme.codeBlockBorder ? this.theme.codeBlockBorder(text) : text);
				const displayTitle = " ∑ math ";
				const titleWidth = visibleWidth(displayTitle);
				const minHeaderWidth = 3 + titleWidth;

				let topHeader: string;
				if (titleWidth > 0 && width >= minHeaderWidth) {
					const fill = width - minHeaderWidth;
					const styledTitle = border(`\x1b[38;5;117m${displayTitle}\x1b[0m`);
					topHeader = border("╭─") + styledTitle + border("─".repeat(fill) + "╮");
				} else {
					topHeader = border("╭" + "─".repeat(Math.max(0, width - 2)) + "╮");
				}
				const mathTextColor = (line: string) => `\x1b[38;5;153m${line}\x1b[0m`;
				const body: FramePiece[] = formulaLines.map((line, index) => ({
					role: "body",
					line: border("│ ") + mathTextColor(line) + " ".repeat(innerWidth - visibleWidth(line)) + border(" │"),
					left: 2,
					right: 2,
					src: index,
					part: 0,
					partCount: 1,
				}));
				lines.push(
					...boxedFrame(
						topHeader,
						body,
						border("╰" + "─".repeat(Math.max(0, width - 2)) + "╯"),
						width,
						formulaLines,
					),
				);

				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}

				return lines;
			} catch {
				return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
			}
		}

		return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
	};

	// 2. Intercept inline LaTeX math: token.type === "latex"
	const disposeInline = wrapMethod<typeof proto, [tokens: any[], styleContext?: any], string>(
		proto,
		"renderInlineTokens",
		function (next, tokens, styleContext) {
			if (this.options?.renderLatex === false || !tokens || !tokens.some((t: any) => t.type === "latex")) {
				return next(tokens, styleContext);
			}

			try {
				const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
				const { stylePrefix } = resolvedStyleContext;

				let result = "";
				let nonLatexRun: any[] = [];

				const flush = () => {
					if (nonLatexRun.length > 0) {
						result += next(nonLatexRun, styleContext);
						nonLatexRun = [];
					}
				};

				for (const token of tokens) {
					if (token.type !== "latex") {
						nonLatexRun.push(token);
						continue;
					}

					if (token.pending) {
						nonLatexRun.push(token); // Pi already renders pending LaTeX as styled raw text.
						continue;
					}

					const rawMath = token.text ?? "";
					let rendered: string | null | undefined;
					try {
						const cleaned = cleanLatex(rawMath);
						rendered = renderLatex(cleaned, { display: false });
						if (!rendered && cleaned !== rawMath) rendered = renderLatex(rawMath, { display: false });
					} catch {
						// Treat renderer errors like unsupported formulas.
					}

					if (!rendered) {
						// Use Pi's styled raw-LaTeX branch without retrying the failed render.
						nonLatexRun.push({ ...token, raw: token.raw ?? rawMath, pending: true });
						continue;
					}

					flush();
					result += `\x1b[3m\x1b[38;5;153m${rendered}\x1b[0m` + stylePrefix;
				}

				flush();
				return result;
			} catch {
				return next(tokens, styleContext);
			}
		},
	);

	const installedRenderToken = proto.renderToken;
	return () => {
		active = false;
		disposeInline();
		if (proto.renderToken === installedRenderToken) proto.renderToken = originalRenderToken;
	};
}

const BLOCK_HTML_BR_RE = /^(?:[ \t]*<br\s*\/?>[ \t]*\r?\n?)+$/i;
const HTML_BR_GLOBAL_RE = /<br\s*\/?>/gi;

/**
 * Convert inline HTML `<br>` / `<br/>` / `<br />` tokens into native `br`
 * tokens without mutating the lexer's original token array. Horizontal spaces
 * directly flanking a `<br>` in plain text leaves are trimmed so lines after a
 * break align cleanly on the left edge (e.g. `foo <br> bar` -> `foo\nbar`).
 */
function normalizeInlineHtmlBreaks(tokens: any[]): any[] {
	const out: any[] = [];
	let trimLeadingAfterBreak = false;

	for (const token of tokens) {
		if (isInlineHtmlBreak(token)) {
			// Trim trailing horizontal spaces on the preceding plain-text leaf.
			const prev = out[out.length - 1];
			if (isPlainTextLeaf(prev)) {
				const trimmedPrev = prev.text.replace(/[ \t]+$/, "");
				if (trimmedPrev.length === 0) {
					out.pop();
				} else if (trimmedPrev !== prev.text) {
					out[out.length - 1] = { ...prev, text: trimmedPrev };
				}
			}
			out.push({ type: "br", raw: token.raw });
			trimLeadingAfterBreak = true;
			continue;
		}

		if (trimLeadingAfterBreak) {
			trimLeadingAfterBreak = false;
			if (isPlainTextLeaf(token)) {
				const trimmedNext = token.text.replace(/^[ \t]+/, "");
				if (trimmedNext.length === 0) {
					continue;
				}
				out.push(trimmedNext === token.text ? token : { ...token, text: trimmedNext });
				continue;
			}
		}

		out.push(token);
	}

	return out;
}

/**
 * Patch Markdown.prototype.renderInlineTokens and Markdown.prototype.renderToken
 * so HTML `<br>` tags render as real line breaks instead of literal `<br>` text
 * (especially inside Markdown table cells where physical newlines are invalid).
 * Code spans (`<br>`), fenced code blocks, and escaped `\<br\>` are untouched
 * because the lexer does not emit `html` tokens for them.
 */
export function applyHtmlBreakPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderToken = proto.renderToken;

	const disposeInline = wrapMethod<Markdown, [tokens: any[], styleContext?: any], string>(
		proto,
		"renderInlineTokens",
		function (next, tokens, styleContext) {
			if (!Array.isArray(tokens) || !tokens.some(isInlineHtmlBreak)) {
				return next(tokens, styleContext);
			}
			try {
				return next(normalizeInlineHtmlBreaks(tokens), styleContext);
			} catch {
				return next(tokens, styleContext);
			}
		},
	);

	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		if (
			active &&
			token?.type === "html" &&
			typeof token.raw === "string" &&
			BLOCK_HTML_BR_RE.test(token.raw)
		) {
			const count = (token.raw.match(HTML_BR_GLOBAL_RE) ?? []).length;
			return new Array(Math.max(1, count)).fill("");
		}
		return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
	};

	const installedRenderToken = proto.renderToken;

	return () => {
		active = false;
		disposeInline();
		if (proto.renderToken === installedRenderToken) {
			proto.renderToken = originalRenderToken;
		}
	};
}

/**
 * Kitty / iTerm2 image sequences must never be wrapped or marked: the outer
 * Markdown.render loop skips them too (isImageLine is not exported publicly).
 */
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

function isImageContentLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

/**
 * Patch Markdown.prototype.renderToken so prose (paragraph / text tokens) is wrapped
 * here instead of in the outer render() loop, tagging every soft-wrapped visual part
 * with a wrap marker. The ANSI unwrapped line rides on part 0, letting selection copy
 * rejoin visual rows that only broke because the terminal ran out of width.
 *
 * The width passed in matches every later wrap exactly (content width at top level,
 * item width in lists, quote content width in blockquotes), so the downstream wraps
 * become no-ops and the rendered frame is pixel-identical to the unpatched output.
 */
export function applyProseWrapPatch(): () => void {
	const proto = Markdown.prototype as any;
	let active = true;

	const originalRenderToken = proto.renderToken;
	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		// Delegate through the patch chain first so bold/heading/math enhancements keep working.
		const rendered = originalRenderToken.call(this, token, width, nextTokenType, styleContext);
		if (!active || (token?.type !== "paragraph" && token?.type !== "text" && token?.type !== "heading")) {
			return rendered;
		}
		try {
			const wrapWidth = Math.max(1, width);
			const marked: string[] = [];
			for (const line of rendered) {
				if (!line || !line.trim() || isImageContentLine(line)) {
					// Spacing lines and images carry no prose; leave them untouched.
					marked.push(line);
					continue;
				}
				// First split hard lines without wrapping, letting Pi reopen any SGR
				// and OSC 8 state. Then wrap each logical line independently for copy.
				const hardLines = /[\r\n]/.test(line) ? wrapTextWithAnsi(line, Infinity) : [line];
				for (const piece of hardLines) {
					if (!piece.trim()) {
						marked.push(piece);
						continue;
					}
					const parts = wrapTextWithAnsi(piece, wrapWidth);
					marked.push(...markWrapLines(parts, piece));
				}
			}
			return marked;
		} catch {
			return rendered;
		}
	};
	const installed = proto.renderToken;
	return () => {
		active = false;
		if (proto.renderToken === installed) proto.renderToken = originalRenderToken;
	};
}

/**
 * Setup Markdown enhancements:
 * - Prototype patches on Markdown component (lists, code blocks, tables, headings, bold text, math formulas)
 * - Markdown transformer registration (callouts, headings, bold syntax, inline symbols, math protection)
 */
export function setupMarkdownEnhancements(pi: ExtensionAPI): () => void {
	patches[patchSlot]?.();
	const disposeList = applyListPatch();
	const disposeCodeBlock = applyCodeBlockPatch();
	const disposeTable = applyTablePatch();
	const disposeBold = applyBoldPatch();
	const disposeHeading = applyHeadingPatch();
	const disposeMath = applyMathPatch();
	const disposeHtmlBreak = applyHtmlBreakPatch();
	const disposeProseWrap = applyProseWrapPatch();
	const releaseSelection = installSelectionCopy();
	let active = true;
	const dispose = () => {
		if (!active) return;
		active = false;
		// Each patch wraps renderToken after the previous one, so unwind in reverse order.
		releaseSelection();
		disposeProseWrap();
		disposeHtmlBreak();
		disposeMath();
		disposeHeading();
		disposeBold();
		disposeTable();
		disposeCodeBlock();
		disposeList();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;

	pi.registerMarkdownTransformer((markdown, context) => {
		// Only transform assistant and user messages (avoid interfering with internal thinking blocks)
		if (!active || context.messageType === "assistant-thinking") {
			return markdown;
		}

		const lexer = new sourceLexer.Lexer(sourceLexer.defaults);
		const normalized = markdown.replace(/\r\n?/g, "\n");
		const protectedLines = getProtectedSourceLines(normalized, lexer.lex(normalized));
		const lines = markdown.split(/(?<=\n)|(?<=\r)(?!\n)/);
		const transformed: string[] = [];
		let inMathBlock = false;
		let mathBlockDelimiter = "";

		for (let index = 0; index < lines.length; index++) {
			const original = lines[index];
			const line = original.replace(/\r\n?$|\n$/, "");
			const ending = original.slice(line.length);
			if (protectedLines.has(index)) {
				transformed.push(original);
				continue;
			}
			// Preserve block-level math ($$ ... $$ or \[ ... \])
			const trimmed = line.trim();
			if (!inMathBlock) {
				// Single-line block math
				if (/^\$\$(.*)\$\$$/.test(trimmed) && trimmed.length > 2) {
					transformed.push(original);
					continue;
				}
				if (/^\\\[(.*)\\\]$/.test(trimmed) && trimmed.length > 4) {
					transformed.push(original);
					continue;
				}
				if (trimmed.startsWith("$$")) {
					inMathBlock = true;
					mathBlockDelimiter = "$$";
					transformed.push(original);
					continue;
				}
				if (trimmed.startsWith("\\[")) {
					inMathBlock = true;
					mathBlockDelimiter = "\\]";
					transformed.push(original);
					continue;
				}
			} else {
				if (
					(mathBlockDelimiter === "$$" && (trimmed === "$$" || trimmed.endsWith("$$"))) ||
					(mathBlockDelimiter === "\\]" && (trimmed === "\\]" || trimmed.endsWith("\\]")))
				) {
					inMathBlock = false;
					mathBlockDelimiter = "";
				}
				transformed.push(original);
				continue;
			}

			// Reuse the document's reference links while classifying inline source.
			const processed = enhanceInlineProse(line, lexer.inlineTokens(line));
			transformed.push(enhanceHeadings(enhanceCallouts(processed)) + ending);
		}

		return transformed.join("");
	});
	return dispose;
}
