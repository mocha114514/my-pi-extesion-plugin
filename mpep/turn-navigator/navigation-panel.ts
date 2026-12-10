import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	replaceControlCharacters,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	markerRows,
	navigationBand,
	navigationMarkers,
	type NavigationMarker,
	sameAnchors,
	type TurnAnchor,
} from "./turn-index.ts";

export type NavigatorTheme = Pick<Theme, "fg" | "bg" | "bold">;

export interface PanelActions {
	theme(): NavigatorTheme;
	jump(index: number): void;
	preview(index: number | undefined, row?: number): void;
	redraw(): void;
}

export class NavigationPanel implements Component {
	private readonly actions: PanelActions;
	private anchors: readonly TurnAnchor[] = [];
	private height = 0;
	private band = navigationBand(0);
	private active = -1;
	private start = 0;
	private hovered: number | undefined;
	private entries: readonly NavigationMarker[] = [];
	private markers = new Map<number, NavigationMarker>();

	constructor(actions: PanelActions) {
		this.actions = actions;
	}

	get markerBand(): Readonly<{ top: number; height: number }> {
		return this.band;
	}

	update(anchors: readonly TurnAnchor[], active: number, height: number): boolean {
		if (height === this.height && active === this.active && sameAnchors(this.anchors, anchors)) return false;
		const countChanged = anchors.length !== this.anchors.length;
		if (countChanged) this.entries = navigationMarkers(anchors.length);
		if (height !== this.height || countChanged) this.band = navigationBand(height, anchors.length);
		this.anchors = anchors;
		this.active = active;
		this.height = Math.max(0, height);
		const capacity = Math.max(0, this.band.height - 2);
		const activeRow = this.entries.indexOf(active);
		this.start = Math.max(0, Math.min(activeRow - Math.floor(capacity / 2), this.entries.length - capacity));
		this.markers = markerRows(this.entries, this.band.height, this.start);
		this.leave();
		return true;
	}

	leave(): void {
		if (this.hovered === undefined) return;
		this.hovered = undefined;
		this.actions.preview(undefined);
		this.actions.redraw();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.actions.theme();
		return Array.from({ length: this.height }, (_, screenRow) => {
			const row = screenRow - this.band.top;
			if (row < 0 || row >= this.band.height) return " ".repeat(width);
			const marker = this.markers.get(row);
			const index = typeof marker === "number" ? marker : undefined;
			let glyph = "";
			let enabled = false;
			if (this.band.height >= 3 && row === 0) {
				glyph = "\u25b2";
				enabled = this.active > 0;
			} else if (this.band.height >= 3 && row === this.band.height - 1) {
				glyph = "\u25bc";
				enabled = this.active >= 0 && this.active < this.anchors.length - 1;
			} else if (typeof marker === "string") {
				glyph = marker;
			} else if (index !== undefined) {
				glyph = index === this.active ? "\u2550" : "\u2500";
				enabled = true;
			}
			glyph = truncateToWidth(glyph, width, "");
			const pad = " ".repeat(Math.max(0, width - visibleWidth(glyph)));
			if (!glyph) return pad;
			const painted =
				this.hovered === row && enabled
					? theme.bg("selectedBg", theme.fg("accent", glyph))
					: theme.fg(index === this.active && index !== undefined ? "accent" : enabled ? "muted" : "dim", glyph);
			return pad + painted;
		});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const row = event.y - this.band.top;
		if (row < 0 || row >= this.band.height || this.band.height < 3) {
			this.leave();
			return undefined;
		}
		const marker = this.markers.get(row);
		const turnIndex = typeof marker === "number" ? marker : undefined;
		if (event.type === "move") {
			if (this.hovered !== row) {
				this.hovered = row;
				this.actions.preview(turnIndex, row);
				this.actions.redraw();
			}
		} else if (event.type === "wheel") {
			const capacity = this.band.height - 2;
			if (this.entries.length <= capacity) return undefined;
			const delta = Math.sign(event.wheelDelta ?? 0) * 3;
			const start = Math.max(0, Math.min(this.start + delta, this.entries.length - capacity));
			if (start !== this.start) {
				this.start = start;
				this.markers = markerRows(this.entries, this.band.height, this.start);
				this.leave();
				this.actions.redraw();
			}
		} else if (event.type === "press") {
			// Pi clears any transcript selection when a component claims the press.
			this.actions.redraw();
		} else if (event.type === "click" && event.button === "left") {
			const index =
				row === 0 ? this.active - 1 : row === this.band.height - 1 ? this.active + 1 : turnIndex;
			if (index !== undefined && index >= 0 && index < this.anchors.length) this.actions.jump(index);
		}
		// The adapter invalidates only the panel output, not the transcript render cache.
		return { handled: true, render: false };
	}
}

export class PromptPreview implements Component {
	private readonly text: string;
	private readonly label: string;
	private readonly maxHeight: number;
	private readonly theme: () => NavigatorTheme;

	constructor(anchor: TurnAnchor, index: number, maxHeight: number, theme: () => NavigatorTheme) {
		this.text = stripTerminalSequences(anchor.text)
			.replace(/\r\n?/g, "\n")
			.replace(/\t/g, "    ")
			.split("\n")
			.map(replaceControlCharacters)
			.join("\n");
		this.label = ` ${index + 1} `;
		this.maxHeight = Math.max(3, maxHeight);
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < 4) return [];
		const theme = this.theme();
		const inner = width - 4;
		const body = wrapTextWithAnsi(this.text, Math.max(1, inner));
		const limit = this.maxHeight - 2;
		const visible = body.slice(0, limit);
		if (body.length > limit) visible[limit - 1] = truncateToWidth(`${visible[limit - 1]}...`, inner, "...");
		const label = truncateToWidth(this.label, width - 2, "");
		const top = `\u250c${label}${"\u2500".repeat(Math.max(0, width - 2 - visibleWidth(label)))}\u2510`;
		return [
			theme.fg("border", top),
			...visible.map((line) => {
				const text = truncateToWidth(line, inner, "");
				return (
					theme.fg("border", "\u2502 ") +
					theme.fg("text", text + " ".repeat(Math.max(0, inner - visibleWidth(text)))) +
					theme.fg("border", " \u2502")
				);
			}),
			theme.fg("border", `\u2514${"\u2500".repeat(width - 2)}\u2518`),
		];
	}
}
