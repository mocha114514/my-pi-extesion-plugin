// Absolute image chips reshape only the editor's visual rows, never its logical buffer.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Editor,
	getCapabilities,
	hyperlink,
	renderFakeCursor,
	type TuiMode,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type EditorVisualLineMap, setEditorVisualMapProvider } from "../shared/editor-visual-map.ts";
import { collapseLineVisual, encodePathHref, findCollapsibleTokens } from "./paths.ts";

type PathTheme = Pick<Theme, "fg">;

interface EditorState {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
}

interface LayoutLine {
	text: string;
	hasCursor: boolean;
	cursorPos?: number;
}

interface RowRange {
	logicalLine: number;
	startCol: number;
	length: number;
}

interface VisualRow extends RowRange, LayoutLine {}

interface EditorInternals {
	state: EditorState;
	tui: { mode?: TuiMode; terminal: { rows: number } };
	focused: boolean;
	paddingX: number;
	lastWidth: number;
	scrollOffset: number;
	renderedVisibleLineCount: number;
	lastAction: string | null;
	preferredVisualCol: number | null;
	autocompleteState: unknown;
	buildVisualLineMap(width: number): RowRange[];
	segment(text: string, mode: "grapheme"): Iterable<Intl.SegmentData>;
	setCursorCol(col: number): void;
	exitHistoryBrowsing(): void;
	updateAutocomplete(): void;
}

interface Chip {
	start: number;
	end: number;
	href: string;
}

interface VisualFrame {
	logicalLines: string[];
	maps: EditorVisualLineMap[];
	chips: Chip[][];
	rows: VisualRow[];
	cursorRow: number;
}

const EDITOR_MODE = "absolute-images" as const;
const patchSlot = Symbol.for("mpep.path-links.editor");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

function internals(editor: Editor): EditorInternals {
	return editor as unknown as EditorInternals;
}

function projectLine(line: string, cursor: number | undefined, mode: TuiMode | undefined) {
	// Only project tokens with an openable target. Keeping the same candidates for
	// the mapping and decoration leaves unsupported paths untouched in both modes.
	const candidates = findCollapsibleTokens(line, EDITOR_MODE).flatMap((token) => {
		if (cursor !== undefined && cursor >= token.start && cursor < token.end) return [];
		const href = encodePathHref(token.text, mode === "fullscreen" ? mode : "regular");
		return href ? [{ ...token, href }] : [];
	});
	const map = collapseLineVisual(line, cursor, EDITOR_MODE, candidates);
	const chips = candidates.map(({ start, end, href }): Chip => ({
		start: map.toVisual[start]!,
		end: map.toVisual[end]!,
		href,
	}));
	return { map, chips };
}

function makeFrame(editor: EditorInternals, width: number): VisualFrame | undefined {
	const { lines, cursorLine, cursorCol } = editor.state;
	const logicalLines = lines.length ? lines.slice() : [""];
	const projected = logicalLines.map((line, i) =>
		projectLine(line, i === cursorLine ? cursorCol : undefined, editor.tui.mode),
	);
	if (!projected.some(({ chips }) => chips.length > 0)) return undefined;
	const maps = projected.map(({ map }) => map);
	const cursorMap = maps[cursorLine];
	const visualCursor = cursorMap?.toVisual[Math.max(0, Math.min(cursorCol, cursorMap.toVisual.length - 1))] ?? 0;

	// Pi's wrapping routine only reads state and uses the editor's paste-aware segmenter.
	// Give it a separate receiver so even a re-entrant callback cannot observe shortened text.
	const layoutEditor: EditorInternals = Object.create(editor, {
		state: { value: { lines: maps.map(({ visual }) => visual), cursorLine, cursorCol: visualCursor } },
	});
	const ranges = layoutEditor.buildVisualLineMap(width);
	const rows = ranges.map((range, i): VisualRow => {
		const { logicalLine, startCol, length } = range;
		const end = startCol + length;
		const text = maps[logicalLine]!.visual.slice(startCol, end);
		const last = ranges[i + 1]?.logicalLine !== logicalLine;
		const hasCursor = logicalLine === cursorLine && visualCursor >= startCol && (last || visualCursor < end);
		return { ...range, text, hasCursor, cursorPos: hasCursor ? Math.min(text.length, visualCursor - startCol) : undefined };
	});
	return {
		logicalLines,
		maps,
		rows,
		chips: projected.map(({ chips }) => chips),
		cursorRow: Math.max(0, rows.findIndex(({ hasCursor }) => hasCursor)),
	};
}

function paddingFor(editor: EditorInternals, width: number): number {
	return Math.min(editor.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
}

function decorateRow(
	rendered: string,
	row: VisualRow,
	chips: Chip[],
	padding: number,
	editor: EditorInternals,
	theme: PathTheme,
): string {
	const rowEnd = row.startCol + row.text.length;
	const fragments = chips.filter(({ start, end }) => start < rowEnd && end > row.startCol);
	if (!fragments.length) return rendered;

	// Pi keeps the row's exact text and injects one cursor wrapper into it. Translate raw
	// offsets around that insertion, not by searching for chip labels or stripping ANSI.
	let opening = 0;
	let closing = 0;
	const cursor = row.cursorPos ?? row.text.length;
	let cursorEnd = cursor;
	if (row.hasCursor && cursor < row.text.length) {
		const after = editor.segment(row.text.slice(cursor), "grapheme");
		const grapheme = after[Symbol.iterator]().next().value?.segment ?? "";
		const wrapper = renderFakeCursor(grapheme);
		const marker = editor.focused ? CURSOR_MARKER : "";
		const before = renderFakeCursor("").indexOf("\x07") + 1;
		opening = marker.length + before;
		closing = wrapper.length - before - grapheme.length;
		cursorEnd += grapheme.length;
		if (!rendered.startsWith(marker + wrapper, padding + cursor)) return rendered;
	}

	function renderedOffset(index: number): number {
		const cursorControls = index > cursor ? opening + (index >= cursorEnd ? closing : 0) : 0;
		return padding + index + cursorControls;
	}

	let output = "";
	let offset = 0;
	for (const chip of fragments) {
		const start = Math.max(0, chip.start - row.startCol);
		const end = Math.min(row.text.length, chip.end - row.startCol);
		const from = renderedOffset(start);
		const to = renderedOffset(end);
		const text = rendered.slice(from, to);
		output += rendered.slice(offset, from) + hyperlink(theme.fg("mdLink", `\x1b[4m${text}\x1b[24m`), chip.href);
		offset = to;
	}
	return output + rendered.slice(offset);
}

function offsetAtColumn(editor: EditorInternals, row: VisualRow, column: number, lastOnLine: boolean): number {
	let cell = 0;
	let lastOffset = 0;
	for (const { index, segment } of editor.segment(row.text, "grapheme")) {
		cell += visibleWidth(segment);
		lastOffset = index;
		if (column < cell) return index;
	}
	return lastOnLine ? row.text.length : lastOffset;
}

function logicalColumn(frame: VisualFrame, row: VisualRow, offset: number): number {
	return frame.maps[row.logicalLine]!.toLogical[row.startCol + offset] ?? 0;
}

function segmentAt(editor: EditorInternals, line: string, col: number): Intl.SegmentData | undefined {
	for (const segment of editor.segment(line, "grapheme")) {
		if (segment.index > col) break;
		if (col < segment.index + segment.segment.length) return segment;
	}
	return undefined;
}

function moveVertically(editor: EditorInternals, frame: VisualFrame, target: number): void {
	const source = frame.rows[frame.cursorRow];
	if (!source || !frame.rows[target] || target === frame.cursorRow) return;
	const sourceColumn = visibleWidth(source.text.slice(0, source.cursorPos));
	const preferred = editor.preferredVisualCol ?? sourceColumn;
	const down = target > frame.cursorRow;

	while (true) {
		const row = frame.rows[target]!;
		const last = frame.rows[target + 1]?.logicalLine !== row.logicalLine;
		const offset = offsetAtColumn(editor, row, preferred, last);
		const col = logicalColumn(frame, row, offset);
		const segment = segmentAt(editor, frame.logicalLines[row.logicalLine]!, col);
		let targetCol = segment?.index ?? col;
		if (down && segment && segment.index < logicalColumn(frame, row, 0)) {
			// Pi treats a paste marker as atomic even if its label spans several rows.
			const end = segment.index + segment.segment.length;
			let next = target + 1;
			while (frame.rows[next]?.logicalLine === row.logicalLine && logicalColumn(frame, frame.rows[next]!, 0) < end) next++;
			if (next < frame.rows.length) {
				target = next;
				continue;
			}
			targetCol = end;
		}

		editor.state.cursorLine = row.logicalLine;
		editor.setCursorCol(targetCol);
		const actualColumn = visibleWidth(row.text.slice(0, offset));
		const visualCol = row.startCol + offset;
		const expandsChip = frame.chips[row.logicalLine]?.some(({ start, end }) => visualCol >= start && visualCol < end);
		if (actualColumn !== preferred || targetCol !== col || expandsChip) editor.preferredVisualCol = preferred;
		return;
	}
}

export function installEditorPathChips(theme: () => PathTheme): () => void {
	patches[patchSlot]?.();
	const pendingFrames = new WeakMap<Editor, VisualFrame>();
	const renderedFrames = new WeakMap<Editor, { frame: VisualFrame; scrollOffset: number }>();
	const disposeVisualMap = setEditorVisualMapProvider((editor) =>
		editor instanceof Editor && getCapabilities().hyperlinks ? renderedFrames.get(editor)?.frame.maps : undefined,
	);
	const proto = Editor.prototype as unknown as {
		layoutText(width: number): LayoutLine[];
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
		render(width: number): string[];
		isOnFirstVisualLine(): boolean;
		isOnLastVisualLine(): boolean;
		moveCursor(deltaLine: number, deltaCol: number): void;
		pageScroll(direction: -1 | 1): void;
	};
	const originals = {
		layoutText: proto.layoutText,
		handleMouse: proto.handleMouse,
		render: proto.render,
		isOnFirstVisualLine: proto.isOnFirstVisualLine,
		isOnLastVisualLine: proto.isOnLastVisualLine,
		moveCursor: proto.moveCursor,
		pageScroll: proto.pageScroll,
	};

	proto.layoutText = function (this: Editor, width: number): LayoutLine[] {
		if (!getCapabilities().hyperlinks) return originals.layoutText.call(this, width);
		const frame = makeFrame(internals(this), width);
		if (!frame) return originals.layoutText.call(this, width);
		pendingFrames.set(this, frame);
		return frame.rows;
	};

	proto.handleMouse = function (this: Editor, event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const editor = internals(this);
		// Only intercept text-row clicks. Pi's autocomplete branch may replace the buffer,
		// take undo snapshots, and notify listeners; it must run on the real, logical state.
		if (!getCapabilities().hyperlinks || event.type !== "click" || event.button !== "left"
			|| event.y <= 0 || event.y > editor.renderedVisibleLineCount) {
			return originals.handleMouse.call(this, event);
		}
		const rendered = renderedFrames.get(this);
		let frame = rendered?.frame;
		let scrollOffset = rendered?.scrollOffset ?? editor.scrollOffset;
		if (!frame || frame.logicalLines.length !== editor.state.lines.length
			|| frame.logicalLines.some((line, i) => line !== editor.state.lines[i])) {
			frame = makeFrame(editor, editor.lastWidth);
			scrollOffset = editor.scrollOffset;
		}
		if (!frame) return originals.handleMouse.call(this, event);
		const index = scrollOffset + event.y - 1;
		const row = frame.rows[index];
		if (!row) return { handled: true, focus: true };
		const last = frame.rows[index + 1]?.logicalLine !== row.logicalLine;
		const offset = offsetAtColumn(editor, row, Math.max(0, event.x - paddingFor(editor, event.width)), last);
		const col = logicalColumn(frame, row, offset);
		editor.state.cursorLine = row.logicalLine;
		editor.setCursorCol(segmentAt(editor, frame.logicalLines[row.logicalLine]!, col)?.index ?? col);
		editor.lastAction = null;
		editor.exitHistoryBrowsing();
		if (editor.autocompleteState) editor.updateAutocomplete();
		return { handled: true, focus: true };
	};

	proto.render = function (this: Editor, width: number): string[] {
		pendingFrames.delete(this);
		const lines = originals.render.call(this, width);
		const frame = pendingFrames.get(this);
		pendingFrames.delete(this);
		if (!frame) {
			renderedFrames.delete(this);
			return lines;
		}
		const editor = internals(this);
		renderedFrames.set(this, { frame, scrollOffset: editor.scrollOffset });
		const padding = paddingFor(editor, width);
		const colors = theme();
		for (let i = 0; i < editor.renderedVisibleLineCount; i++) {
			const row = frame.rows[editor.scrollOffset + i];
			if (row && lines[i + 1] !== undefined) {
				lines[i + 1] = decorateRow(lines[i + 1]!, row, frame.chips[row.logicalLine]!, padding, editor, colors);
			}
		}
		return lines;
	};

	proto.isOnFirstVisualLine = function (this: Editor): boolean {
		if (!getCapabilities().hyperlinks) return originals.isOnFirstVisualLine.call(this);
		const editor = internals(this);
		const frame = makeFrame(editor, editor.lastWidth);
		return frame ? frame.cursorRow === 0 : originals.isOnFirstVisualLine.call(this);
	};

	proto.isOnLastVisualLine = function (this: Editor): boolean {
		if (!getCapabilities().hyperlinks) return originals.isOnLastVisualLine.call(this);
		const editor = internals(this);
		const frame = makeFrame(editor, editor.lastWidth);
		return frame ? frame.cursorRow === frame.rows.length - 1 : originals.isOnLastVisualLine.call(this);
	};

	proto.moveCursor = function (this: Editor, deltaLine: number, deltaCol: number): void {
		if (!getCapabilities().hyperlinks) return originals.moveCursor.call(this, deltaLine, deltaCol);
		const editor = internals(this);
		if (!deltaLine) {
			const { cursorLine, cursorCol, lines } = editor.state;
			const atBufferEnd = deltaCol > 0 && cursorLine === lines.length - 1 && cursorCol === lines[cursorLine]?.length;
			originals.moveCursor.call(this, deltaLine, deltaCol);
			if (atBufferEnd) {
				const frame = makeFrame(editor, editor.lastWidth);
				const row = frame?.rows[frame.cursorRow];
				if (row) editor.preferredVisualCol = visibleWidth(row.text.slice(0, row.cursorPos));
			}
			return;
		}
		const frame = makeFrame(editor, editor.lastWidth);
		if (!frame) return originals.moveCursor.call(this, deltaLine, deltaCol);
		editor.lastAction = null;
		moveVertically(editor, frame, frame.cursorRow + deltaLine);
		if (deltaCol) originals.moveCursor.call(this, 0, deltaCol);
		else if (editor.autocompleteState) editor.updateAutocomplete();
	};

	proto.pageScroll = function (this: Editor, direction: -1 | 1): void {
		if (!getCapabilities().hyperlinks) return originals.pageScroll.call(this, direction);
		const editor = internals(this);
		const frame = makeFrame(editor, editor.lastWidth);
		if (!frame) return originals.pageScroll.call(this, direction);
		editor.lastAction = null;
		const pageSize = Math.max(5, Math.floor(editor.tui.terminal.rows * 0.3));
		const target = Math.max(0, Math.min(frame.rows.length - 1, frame.cursorRow + direction * pageSize));
		moveVertically(editor, frame, target);
	};

	const dispose = () => {
		Object.assign(proto, originals);
		disposeVisualMap();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
