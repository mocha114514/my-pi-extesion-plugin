import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { createEditorBorder, type EditorBorderHandle } from "../shared/editor-border.ts";
import { createChristinaRosterHover } from "./roster-hover.ts";
import type { ChristinaRosterRow } from "./roster-types.ts";

const BORDER_WIDGET_KEY = "mpep-christina-mode-border";
const LABEL_TEXT = "Christina Mode";
const BREATH_TICK_MS = 100;
const BREATH_STEPS_PER_CYCLE = 28; // ~2.8s per full dim -> bright -> dim cycle

type Rgb = readonly [number, number, number];

/** Soft dim baseline close to muted border text so color transitions at the trough feel seamless. */
const TROUGH_RGB: Rgb = [110, 118, 130];

/** Curated luminous palette cycled randomly after every full breathing cycle. */
export const BREATH_PALETTE: readonly Rgb[] = [
	[56, 189, 248], // sky cyan
	[52, 211, 153], // mint emerald
	[167, 139, 250], // soft violet
	[251, 113, 133], // coral rose
	[251, 191, 36], // warm amber
	[96, 165, 250], // azure blue
	[45, 212, 191], // teal
	[232, 121, 249], // orchid fuchsia
];

/**
 * Pure state machine driving smooth cosine breathing brightness and trough-only
 * random color rotation (exported for direct unit verification).
 */
export class BreathingColorController {
	private phase = 0;
	private colorIndex: number;
	private readonly rng: () => number;

	constructor(rng: () => number = Math.random) {
		this.rng = rng;
		this.colorIndex = this.pickInitialIndex();
	}

	private pickInitialIndex(): number {
		return Math.floor(this.rng() * BREATH_PALETTE.length) % BREATH_PALETTE.length;
	}

	private pickNextColorIndex(previous: number): number {
		if (BREATH_PALETTE.length <= 1) return 0;
		const offset = 1 + (Math.floor(this.rng() * (BREATH_PALETTE.length - 1)) % (BREATH_PALETTE.length - 1));
		return (previous + offset) % BREATH_PALETTE.length;
	}

	getColorIndex(): number {
		return this.colorIndex;
	}

	/** Advance one frame; rotate to a new random color whenever a full cycle returns to the dark trough. */
	step(): void {
		this.phase += (2 * Math.PI) / BREATH_STEPS_PER_CYCLE;
		if (this.phase >= 2 * Math.PI) {
			this.phase %= 2 * Math.PI;
			this.colorIndex = this.pickNextColorIndex(this.colorIndex);
		}
	}

	reset(): void {
		this.phase = 0;
		this.colorIndex = this.pickNextColorIndex(this.colorIndex);
	}

	currentRgb(): Rgb {
		// Smooth cosine wave: 0 at start trough -> 1 at peak -> 0 at end trough.
		const intensity = (1 - Math.cos(this.phase)) / 2;
		const peak = BREATH_PALETTE[this.colorIndex] ?? BREATH_PALETTE[0]!;
		return [
			Math.round(TROUGH_RGB[0] + (peak[0] - TROUGH_RGB[0]) * intensity),
			Math.round(TROUGH_RGB[1] + (peak[1] - TROUGH_RGB[1]) * intensity),
			Math.round(TROUGH_RGB[2] + (peak[2] - TROUGH_RGB[2]) * intensity),
		];
	}

	render(text: string): string {
		const [r, g, b] = this.currentRgb();
		return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
	}
}

export interface ChristinaBorderBadgeOptions {
	isActive(): boolean;
	isPanelOpen(): boolean;
	readRoster(): readonly ChristinaRosterRow[];
	onClick(): void;
}

export interface ChristinaBorderBadgeHandle {
	sync(): void;
	getTui(): TUI | undefined;
	dispose(): void;
}

/**
 * Mount the `Christina Mode` indicator on the right side of the editor's bottom
 * border. Inactive sessions render static muted text (zero timer overhead);
 * active sessions run the multi-color breathing glow and stop the timer
 * immediately upon deactivation or disposal.
 */
export function createChristinaBorderBadge(
	ctx: ExtensionContext,
	options: ChristinaBorderBadgeOptions,
): ChristinaBorderBadgeHandle | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;

	let tui: TUI | undefined;
	let border: EditorBorderHandle | undefined;
	let hover: ReturnType<typeof createChristinaRosterHover>;
	let hoverRenderer: TUI | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let disposed = false;
	const breather = new BreathingColorController();

	const stopTimer = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	};

	const syncTimer = () => {
		if (disposed || !options.isActive()) {
			stopTimer();
			return;
		}
		if (timer) return;
		breather.reset();
		timer = setInterval(() => {
			if (disposed || !options.isActive()) {
				stopTimer();
				return;
			}
			breather.step();
			tui?.requestRender();
		}, BREATH_TICK_MS);
		timer.unref?.();
	};

	const renderLabel = (): string => {
		if (options.isActive()) {
			return breather.render(LABEL_TEXT);
		}
		return ctx.ui.theme.fg(options.isPanelOpen() ? "accent" : "muted", LABEL_TEXT);
	};

	const syncHover = (host: TUI) => {
		if (disposed || tui !== host) return;
		// /settings can swap renderers behind the same widget TUI facade.
		// The mouse tap and any preview belong to the concrete renderer.
		const renderer = host.valueOf() as TUI;
		if (renderer !== hoverRenderer) {
			hover?.dispose(false);
			hoverRenderer = renderer;
			hover = createChristinaRosterHover(renderer, {
				label: LABEL_TEXT,
				isActive: () => options.isActive(),
				isPanelOpen: () => options.isPanelOpen(),
				isCurrentRenderer: () => tui === host && host.valueOf() === renderer,
				readRoster: () => options.readRoster(),
				theme: () => ctx.ui.theme,
			});
		}
		hover?.sync();
	};

	ctx.ui.setWidget(BORDER_WIDGET_KEY, (host) => {
		hover?.dispose(false);
		hover = undefined;
		hoverRenderer = undefined;
		border?.dispose();
		tui = host;
		const mountedBorder = createEditorBorder(host, {
			position: "bottom-right",
			label: renderLabel,
			onClick: () => {
				if (!disposed) options.onClick();
			},
		});
		border = mountedBorder;
		mountedBorder.sync();
		syncHover(host);
		syncTimer();
		return {
			render: () => {
				mountedBorder.sync();
				syncHover(host);
				return [];
			},
			invalidate() {},
		};
	});

	return {
		sync() {
			if (disposed) return;
			border?.sync();
			if (tui) syncHover(tui);
			syncTimer();
			tui?.requestRender();
		},
		getTui() {
			return disposed ? undefined : tui;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			stopTimer();
			border?.dispose();
			border = undefined;
			ctx.ui.setWidget(BORDER_WIDGET_KEY, undefined);
			// Clear a painted preview immediately on the renderer it belongs to.
			// If the facade switched, the old renderer must not touch the screen.
			hover?.dispose();
			hover = undefined;
			hoverRenderer = undefined;
			tui = undefined;
		},
	};
}
