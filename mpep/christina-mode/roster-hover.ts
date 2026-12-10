import {
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type OverlayHandle,
	type TUI,
} from "@earendil-works/pi-tui";
import { t } from "../shared/i18n/index.ts";
import { findChristinaEditorFrame, type LayoutBox, type Rect } from "./editor-layout.ts";
import { formatChristinaRosterRow, type ChristinaRosterTheme } from "./roster-format.ts";
import type { ChristinaRosterRow } from "./roster-types.ts";

interface FullscreenInternals {
	currentLayout?: { root: LayoutBox; width: number; height: number };
	previousScreen?: readonly string[];
	mouseEnabled?: boolean;
	isOverlayFocused?(): boolean;
	handleTerminalInput?(data: string): void;
}

interface InputMount {
	listeners: Set<(data: string) => void>;
	detachIfUnused(): void;
}

const INPUT_MOUNTS = Symbol.for("mpep.christina-roster.input-mounts.v1");
const shared = globalThis as typeof globalThis & { [INPUT_MOUNTS]?: WeakMap<TUI, InputMount> };
const inputMounts = shared[INPUT_MOUNTS] ??= new WeakMap<TUI, InputMount>();

function observeInput(tui: TUI, listener: (data: string) => void): (() => void) | undefined {
	let mount = inputMounts.get(tui);
	if (!mount) {
		// Pi registers its viewport listener first, before later addInputListener
		// callbacks can see mouse input. Pi dispatches through
		// `(data) => this.handleTerminalInput(data)`, looking up this tap on each
		// event even when attached after start().
		const host = tui as unknown as FullscreenInternals;
		const original = host.handleTerminalInput;
		if (typeof original !== "function") return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(host, "handleTerminalInput");
		const listeners = new Set<(data: string) => void>();
		const input = function (this: FullscreenInternals, data: string): void {
			try {
				for (const observe of listeners) observe(data);
			} finally {
				original.call(this, data);
			}
		};
		host.handleTerminalInput = input;
		mount = {
			listeners,
			detachIfUnused() {
				// A later wrapper may still delegate to us. Do not overwrite it or
				// nest another christina hook on reload; this tap is inert when unused.
				if (listeners.size > 0 || host.handleTerminalInput !== input) return;
				if (descriptor) Object.defineProperty(host, "handleTerminalInput", descriptor);
				else Reflect.deleteProperty(host, "handleTerminalInput");
				inputMounts.delete(tui);
			},
		};
		inputMounts.set(tui, mount);
	}
	const owned = mount;
	owned.listeners.add(listener);
	return () => {
		owned.listeners.delete(listener);
		owned.detachIfUnused();
	};
}

interface BadgeHit {
	row: number;
	start: number;
	end: number;
	columns: number;
	rows: number;
}

function locateBadge(tui: TUI, options: HoverOptions): BadgeHit | undefined {
	const host = tui as unknown as FullscreenInternals;
	const frame = host.currentLayout;
	const { columns, rows } = tui.terminal;
	if (!frame || frame.width !== columns || frame.height !== rows) return undefined;
	const editorFrame = findChristinaEditorFrame(frame.root);
	if (!editorFrame) return undefined;

	const { editor, x, y, width, clip } = editorFrame;
	const count = Reflect.get(editor, "renderedVisibleLineCount");
	if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return undefined;
	const row = y + count + 1; // content starts below the top border, before autocomplete
	const end = x + width - 3; // trailing " ──" in the shared border
	const start = end - visibleWidth(options.label);
	if (row < clip.y || row >= clip.y + clip.height || row < 0 || row >= rows ||
		start < clip.x || end > clip.x + clip.width || start < 1 || end + 3 > columns) return undefined;

	// The shared border can yield to Pi's hidden-line marker (or not fit at all).
	// Check exactly what was painted at that position, not a competing copy of
	// the width rules or a hit on matching text elsewhere on the screen.
	const line = host.previousScreen?.[row] ?? "";
	const suffix = stripTerminalSequences(sliceByColumn(line, start - 1, end - start + 4, true));
	if (suffix !== ` ${options.label} ──`) return undefined;
	return { row, start, end, columns, rows };
}

function sameHit(a: BadgeHit, b: BadgeHit): boolean {
	return a.row === b.row && a.start === b.start && a.end === b.end && a.columns === b.columns && a.rows === b.rows;
}

function containsCell(rect: Rect | undefined, x: number, y: number): boolean {
	return rect !== undefined && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

interface HoverOptions {
	label: string;
	isActive(): boolean;
	isPanelOpen(): boolean;
	isCurrentRenderer?(): boolean;
	readRoster(): readonly ChristinaRosterRow[];
	theme(): ChristinaRosterTheme;
}

const MAX_HOVER_WIDTH = 58;

export function createChristinaRosterHover(tui: TUI, options: HoverOptions): { sync(): void; dispose(redraw?: boolean): void } | undefined {
	if (tui.mode !== "fullscreen") return undefined;
	const host = tui as unknown as FullscreenInternals;
	if (host.mouseEnabled === false) return undefined;

	let preview: OverlayHandle | undefined;
	let previewBounds: Rect | undefined;
	let previewRendered = false;
	let shownAt: BadgeHit | undefined;
	let scheduled = false;
	let disposed = false;
	const readActiveRoster = () => options.readRoster().filter((row) => row.state !== "released");
	const isCurrent = () => options.isCurrentRenderer?.() ?? true;
	const allowed = () => !disposed && isCurrent() && options.isActive() && !options.isPanelOpen() && !host.isOverlayFocused?.();
	const hide = (repaint: boolean) => {
		const painted = previewRendered;
		preview?.hide();
		preview = undefined;
		previewBounds = undefined;
		previewRendered = false;
		shownAt = undefined;
		// On Pi, even a removed nonCapturing overlay remains in the last mouse
		// hit-test frame. Repaint before forwarding input so a click/scroll over
		// the former preview reaches the component beneath it in the same event.
		if (painted && repaint && isCurrent()) tui.renderNow();
	};

	const detach = observeInput(tui, (data) => {
		const motion = /^\x1b\[<35;(\d+);(\d+)M$/.exec(data);
		const hit = motion && allowed() ? locateBadge(tui, options) : undefined;
		if (!motion || !hit || hit.row < 1) {
			hide(true);
			return;
		}
		const x = Number(motion[1]) - 1;
		const y = Number(motion[2]) - 1;
		const onBadge = y === hit.row && x >= hit.start && x < hit.end;
		if (shownAt && sameHit(shownAt, hit) && (onBadge || containsCell(previewBounds, x, y))) return;
		hide(true);
		if (!onBadge) return;

		const width = Math.min(MAX_HOVER_WIDTH, hit.end);
		const maxHeight = hit.row; // use every terminal row above the badge
		const setPreviewBounds = (height: number) => {
			previewBounds = { x: hit.end - width, y: hit.row - height, width, height };
		};
		// Motion may reach the preview before Pi paints it. Compute the same
		// rectangle up front, then refresh its height as the roster changes.
		setPreviewBounds(Math.max(1, Math.min(maxHeight, readActiveRoster().length)));
		preview = tui.showOverlay({
			invalidate() {},
			render(width) {
				previewRendered = true;
				const roster = readActiveRoster();
				const theme = options.theme();
				const now = Date.now();
				const overflow = roster.length > maxHeight;
				const shown = overflow && maxHeight > 1 ? maxHeight - 1 : maxHeight;
				const lines = roster.length === 0
					? [theme.fg("dim", t("christina.roster.hoverEmpty"))]
					: roster.slice(0, shown).map((row) => formatChristinaRosterRow(row, theme, now));
				if (overflow && maxHeight > 1) lines.push(theme.fg("dim", t("christina.roster.more", { count: roster.length - shown })));
				setPreviewBounds(lines.length);
				return lines.map((line) => truncateToWidth(` ${line} `, width, "…"));
			},
		}, {
			anchor: "bottom-right",
			width,
			maxHeight,
			margin: { bottom: hit.rows - hit.row, right: hit.columns - hit.end },
			nonCapturing: true,
			visible: (columns, rows) => allowed() && columns === hit.columns && rows === hit.rows,
		});
		shownAt = hit;
	});
	if (!detach) return undefined;

	return {
		sync() {
			if (!shownAt || scheduled) return;
			scheduled = true;
			// Widget measurement builds the next frame; its final positions are
			// only available after that render. Drop stale anchors on resize/reflow.
			queueMicrotask(() => {
				scheduled = false;
				if (!shownAt) return;
				const hit = allowed() && locateBadge(tui, options);
				if (!hit || !sameHit(shownAt, hit)) hide(true);
			});
		},
		dispose(redraw = true) {
			disposed = true;
			detach();
			hide(redraw);
		},
	};
}
