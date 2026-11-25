/**
 * Centered interactive modal panel for controlling christina-mode.
 *
 * Triggered by clicking the `Christina Mode` indicator on the right side of the
 * editor bottom border. Supports both keyboard and mouse interaction and keeps
 * two controls:
 *   1. Current session christina mode (one-way latch: once enabled in a session,
 *      it stays locked on and cannot be turned off to preserve prompt cache
 *      stability and context continuity).
 *   2. Long-term default for new sessions (persisted to preferences.json;
 *      never alters the currently open window's christina mode state).
 * The roster scrolls independently so it cannot push those controls offscreen.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getLocale, t } from "../shared/i18n/index.ts";
import { formatChristinaRosterRow } from "./roster-format.ts";
import type { ChristinaRosterRow } from "./roster-types.ts";

// This order governs both dispatch and which action gets to advertise a key.
const PANEL_ACTIONS = ["cancel", "up", "down", "confirm", "pageUp", "pageDown"] as const;
type PanelAction = (typeof PANEL_ACTIONS)[number];
export type PanelKey = `tui.select.${PanelAction}`;

export interface ChristinaModePanelOptions {
	theme: Pick<Theme, "fg" | "bold">;
	rows(): number;
	matches?(data: string, action: PanelKey): boolean;
	getKeys?(action: PanelKey): readonly KeyId[];
	/** Read the current renderer state, including after a terminal-mode change. */
	getInputHost?(): Pick<TUI, "mode" | "onDebug">;
	getSessionEnabled(): boolean;
	getDefaultEnabled(): boolean;
	isBusy(): boolean;
	readRoster?(): readonly ChristinaRosterRow[];
	onToggleSession(next: boolean): void;
	onToggleDefault(next: boolean): void;
	close(): void;
}

const OPTION_COUNT = 3; // 0: current session, 1: long-term default, 2: done
const DEFAULT_KEYS = {
	"tui.select.up": Key.up,
	"tui.select.down": Key.down,
	"tui.select.pageUp": Key.pageUp,
	"tui.select.pageDown": Key.pageDown,
	"tui.select.confirm": Key.enter,
	"tui.select.cancel": Key.escape,
} satisfies Record<PanelKey, KeyId>;
const CLOSE_KEYS = [Key.alt("r"), Key.ctrl("c")] as const;
const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
const SHORT_KEYS: Record<string, string> = { up: "↑", down: "↓", pageup: "PgUp", pagedown: "PgDn", escape: "Esc" };

function panelKeyIdentity(key: KeyId): { id: string; label: string } | undefined {
	// Pi's matchesKey ignores case and modifier order, but a literal plus is
	// also a valid base key. Consume modifier prefixes, not every plus sign.
	let base = key.toLowerCase();
	const modifiers = new Set<(typeof MODIFIERS)[number]>();
	for (;;) {
		const modifier = MODIFIERS.find(part => base.startsWith(`${part}+`));
		if (!modifier) break;
		if (modifiers.has(modifier)) return undefined;
		modifiers.add(modifier);
		base = base.slice(modifier.length + 1);
	}
	if (!base || (base.includes("+") && base !== "+")) return undefined;
	if (base === "return") base = "enter";
	if (base === "esc") base = "escape";
	const parts = [...MODIFIERS.filter(modifier => modifiers.has(modifier)), base];
	return {
		id: parts.join("+"),
		label: parts.map(part => SHORT_KEYS[part] ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+"),
	};
}

export class ChristinaModePanel implements Component {
	private selectedIndex = 0;
	private hitRows = new Map<number, number>();
	private contentLeft = 0;
	private contentRight = 0;
	private rosterOffset = 0;
	private rosterMaxOffset = 0;
	private rosterPage = 1;
	private closed = false;
	private readonly options: ChristinaModePanelOptions;

	constructor(options: ChristinaModePanelOptions) {
		this.options = options;
		// When christina mode is already locked on for this session, focus the
		// long-term default toggle initially while still allowing navigation to
		// row 0 to read its locked status note.
		if (options.getSessionEnabled()) {
			this.selectedIndex = 1;
		}
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (this.closed) return;
		const matches = (action: PanelKey): boolean => {
			if (this.options.matches) return this.options.matches(data, action);
			try {
				return getKeybindings().matches(data, action);
			} catch {
				return matchesKey(data, DEFAULT_KEYS[action]);
			}
		};
		// Dispatch configured host keybindings and dedicated close shortcuts
		// BEFORE optional literal aliases (`j`, `k`, `q`) so remapping e.g.
		// Up->`j` / Down->`k` or Cancel works as configured.
		const action = CLOSE_KEYS.some(key => matchesKey(data, key))
			? "cancel"
			: PANEL_ACTIONS.find(key => matches(`tui.select.${key}`));
		switch (action) {
			case "cancel":
				this.close();
				return;
			case "up":
				this.selectedIndex = (this.selectedIndex + OPTION_COUNT - 1) % OPTION_COUNT;
				return;
			case "down":
				this.selectedIndex = (this.selectedIndex + 1) % OPTION_COUNT;
				return;
			case "confirm":
				this.activate();
				return;
			case "pageUp":
				this.scrollRoster(-this.rosterPage);
				return;
			case "pageDown":
				this.scrollRoster(this.rosterPage);
				return;
		}
		if (matchesKey(data, Key.space) || data === "\n") {
			this.activate();
		} else if (matchesKey(data, Key.home)) {
			this.selectedIndex = 0;
		} else if (matchesKey(data, Key.end)) {
			this.selectedIndex = OPTION_COUNT - 1;
		} else if (data === "q" || data === "Q") {
			this.close();
		} else if (data === "k") {
			this.selectedIndex = (this.selectedIndex + OPTION_COUNT - 1) % OPTION_COUNT;
		} else if (data === "j") {
			this.selectedIndex = (this.selectedIndex + 1) % OPTION_COUNT;
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return { handled: true, render: false };
		if (event.type === "wheel" && this.rosterMaxOffset > 0 && !event.shift && !event.alt && !event.ctrl) {
			return { handled: true, render: this.scrollRoster(event.wheelDelta ?? 0) };
		}
		if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
		const index =
			event.x >= this.contentLeft && event.x < this.contentRight
				? this.hitRows.get(event.y)
				: undefined;
		if (index === undefined) return undefined;
		if (event.type === "press") {
			return { handled: true, focus: true, render: false };
		}
		if (event.type === "click") {
			// Suppress multi-click continuations (`clickCount > 1`) unconditionally
			// so a double-click cannot activate a different row that shifted under
			// the pointer after the first click reflowed the modal.
			if ((event.clickCount ?? 1) > 1) {
				return { handled: true, render: false };
			}
			this.selectedIndex = index;
			this.activate();
			// If activate() closed the panel (e.g. clicking Done), do not reclaim
			// focus back to the just-hidden panel component.
			return { handled: true, focus: !this.closed, render: !this.closed };
		}
		return undefined;
	}

	render(width: number): string[] {
		this.hitRows.clear();
		if (width <= 0) return [];

		const { theme } = this.options;
		const roster = this.options.readRoster?.();
		const terminalRows = Math.max(1, Math.trunc(this.options.rows()));
		// Match Pi's 80% overlay cap. On extremely short displays, move the
		// highlighted control into view instead of letting Pi clip actions.
		const maxLines = Math.max(1, Math.floor(terminalRows * 80 / 100));
		const actionRows = maxLines >= (roster === undefined ? 3 : 4) ? OPTION_COUNT : 1;
		const rosterReserve = roster === undefined ? 0 : Math.min(
			maxLines - actionRows,
			maxLines >= 12 ? 4 : maxLines >= 5 ? 2 : 1,
		);
		// If only the title and controls fit, reclaim the empty roster's
		// spare line so the one-way warning can have its own row.
		const emptyRosterSpare = roster?.length === 0 && rosterReserve > 1 && maxLines - rosterReserve === actionRows + 1;
		const controlBudget = maxLines - rosterReserve + Number(emptyRosterSpare);
		const framed = width >= 12 && actionRows === OPTION_COUNT && controlBudget >= 7;
		const showTitle = framed || controlBudget > actionRows;
		const innerWidth = Math.max(1, width - (framed ? 4 : 0));
		this.contentLeft = framed ? 1 : 0;
		this.contentRight = width - (framed ? 1 : 0);

		const border = (text: string) => theme.fg("border", text);
		const frame = (text: string) => {
			const clipped = truncateToWidth(text, innerWidth, "…");
			return framed
				? `${border("│")} ${clipped}${" ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)))} ${border("│")}`
				: clipped;
		};
		// Compact frame without the 1-cell horizontal padding, used only when a
		// standalone warning tag fits inside the box interior (`width - 2`) but
		// would otherwise be clipped by `innerWidth` (`width - 4`).
		const compactInteriorWidth = framed ? Math.max(1, width - 2) : innerWidth;
		const frameCompact = (text: string) => {
			const clipped = truncateToWidth(text, compactInteriorWidth, "…");
			return framed
				? `${border("│")}${clipped}${" ".repeat(Math.max(0, compactInteriorWidth - visibleWidth(clipped)))}${border("│")}`
				: clipped;
		};

		const on = t("manager.on");
		const off = t("manager.off");
		const stateWidth = Math.max(visibleWidth(on), visibleWidth(off));
		const busy = this.options.isBusy();

		const sessionEnabled = this.options.getSessionEnabled();
		const sessionTag = busy
			? t("christina.panel.updating")
			: sessionEnabled
				? t("christina.panel.sessionLocked")
				: t("christina.panel.sessionOneWayTag");
		const toggles = [
			{
				index: 0,
				enabled: sessionEnabled,
				locked: sessionEnabled,
				baseLabel: t(innerWidth < 22 ? "christina.panel.sessionShort" : "christina.panel.sessionToggle"),
				priorityTag: sessionTag,
				desc: sessionEnabled
					? t("christina.panel.sessionDescLocked")
					: t("christina.panel.sessionDesc"),
			},
			{
				index: 1,
				enabled: this.options.getDefaultEnabled(),
				locked: false,
				baseLabel: t(innerWidth < 22 ? "christina.panel.defaultShort" : "christina.panel.defaultToggle"),
				priorityTag: undefined as string | undefined,
				desc: t("christina.panel.defaultDesc"),
			},
		];

		const minimalBaseLines = actionRows + Number(showTitle) + (framed ? 2 : 0);
		const spareRows = Math.max(0, controlBudget - minimalBaseLines);

		// Format a toggle heading so both the session label and critical trailing
		// tags (such as the irreversible-enable warning) remain readable on narrow
		// terminals. When the combined heading does not fit on one line, prefer a
		// dedicated tag row whenever a spare row is available instead of severely
		// abbreviating the session label; reclaim frame padding or wrap within
		// available rows if the terminal is narrower than the tag itself.
		const formatHeading = (
			prefix: string,
			badge: string,
			baseLabel: string,
			tag?: string,
		): { heading: string; extraTagLines: Array<{ text: string; compact?: boolean }> } => {
			const head = `${prefix}${badge} `;
			const label = `${head}${baseLabel}`;
			if (!tag) return { heading: label, extraTagLines: [] };
			const full = `${label} (${tag})`;
			if (visibleWidth(full) <= innerWidth) {
				return { heading: full, extraTagLines: [] };
			}
			if (spareRows >= 1) {
				const tagText = `(${tag})`;
				if (visibleWidth(tagText) + 2 <= innerWidth) {
					return { heading: label, extraTagLines: [{ text: `  ${tagText}` }] };
				}
				if (visibleWidth(tagText) <= innerWidth) {
					return { heading: label, extraTagLines: [{ text: tagText }] };
				}
				if (framed && visibleWidth(tagText) <= compactInteriorWidth) {
					return { heading: label, extraTagLines: [{ text: tagText, compact: true }] };
				}
				// Drop outer parentheses when the bare warning text fits cleanly on one
				// compact row (e.g. 20×9 where `cannot turn off` is 15 cells <= 16).
				if (visibleWidth(tag) <= compactInteriorWidth) {
					return {
						heading: label,
						extraTagLines: [{ text: tag, compact: framed && visibleWidth(tag) > innerWidth }],
					};
				}
				const wrapped = wrapTextWithAnsi(tag, compactInteriorWidth);
				if (wrapped.length <= spareRows) {
					return {
						heading: label,
						extraTagLines: wrapped.map((line) => ({ text: line, compact: framed })),
					};
				}
				const kept = wrapped.slice(0, spareRows);
				const overflow = wrapped.slice(spareRows).join(" ");
				kept[kept.length - 1] = truncateToWidth(
					`${kept[kept.length - 1]!} ${overflow}`,
					compactInteriorWidth,
					"…",
				);
				return {
					heading: label,
					extraTagLines: kept.map((line) => ({ text: line, compact: framed })),
				};
			}
			if (innerWidth < 22) return { heading: full, extraTagLines: [] };
			const suffix = ` (${tag})`;
			const labelBudget = innerWidth - visibleWidth(head) - visibleWidth(suffix);
			if (labelBudget >= 4) {
				return { heading: `${head}${truncateToWidth(baseLabel, labelBudget, "…")}${suffix}`, extraTagLines: [] };
			}
			const compactSuffix = `(${tag})`;
			const compactBudget = innerWidth - visibleWidth(head) - visibleWidth(compactSuffix);
			if (compactBudget >= 2) {
				return { heading: `${head}${truncateToWidth(baseLabel, compactBudget, "…")}${compactSuffix}`, extraTagLines: [] };
			}
			return { heading: `${head}${compactSuffix}`, extraTagLines: [] };
		};

		// Compute wrapped descriptions up front so we can gracefully degrade
		// spacing/hint/descriptions when terminal height is tight while keeping
		// both toggles and Done always visible inside `maxLines`.
		const items = toggles.filter(({ index }) => actionRows > 1 || this.selectedIndex === index).map((item) => {
			const stateLabel = item.enabled ? on : off;
			const padState = " ".repeat(Math.max(0, stateWidth - visibleWidth(stateLabel)));
			// Keep the state and a recognizable control name on narrow rows.
			const badge = innerWidth >= 22
				? `[${item.enabled ? "✓" : " "} ${stateLabel}${padState}]`
				: innerWidth >= 12 ? stateLabel : item.enabled ? "✓" : "○";
			const prefix = this.selectedIndex === item.index ? "→ " : "  ";
			const indent = " ".repeat(Math.min(Math.max(0, innerWidth - 1), visibleWidth(prefix) + visibleWidth(badge) + 1));
			const descBudget = Math.max(1, innerWidth - indent.length);
			const formatted = formatHeading(prefix, badge, item.baseLabel, item.priorityTag);
			return {
				...item,
				heading: formatted.heading,
				extraTagLines: formatted.extraTagLines,
				indent,
				wrappedDesc: wrapTextWithAnsi(item.desc, descBudget),
				singleDesc: truncateToWidth(item.desc, descBudget, "…"),
			};
		});

		const extraTagLineCount = items.reduce((sum, item) => sum + item.extraTagLines.length, 0);
		const baseLines = minimalBaseLines + extraTagLineCount;
		const fullDescLines = items.reduce((sum, item) => sum + item.wrappedDesc.length, 0);
		const descMode = baseLines + fullDescLines <= controlBudget
			? "full"
			: baseLines + items.length <= controlBudget ? "single" : "none";
		const controlLines = baseLines + (descMode === "full" ? fullDescLines : descMode === "single" ? items.length : 0);
		const includeSpacer = items.length === 2 && controlLines < controlBudget;
		const includeHint = controlLines + Number(includeSpacer) < controlBudget;

		const lines: string[] = [];
		const titleText = ` ${t("christina.panel.title")} `;
		if (framed) {
			const label = truncateToWidth(titleText, Math.max(1, width - 2), "…");
			lines.push(border(`╭${label}${"─".repeat(Math.max(0, width - 2 - visibleWidth(label)))}╮`));
		} else if (showTitle) {
			lines.push(theme.fg("accent", truncateToWidth(titleText.trim(), width, "…")));
		}

		for (const item of items) {
			const selected = this.selectedIndex === item.index;
			const headingColor = selected ? "accent" : item.enabled ? "success" : "text";
			this.hitRows.set(lines.length, item.index);
			lines.push(frame(theme.fg(headingColor, item.heading)));
			for (const tagLine of item.extraTagLines) {
				this.hitRows.set(lines.length, item.index);
				lines.push(
					tagLine.compact
						? frameCompact(theme.fg(headingColor, tagLine.text))
						: frame(theme.fg(headingColor, tagLine.text)),
				);
			}

			if (descMode === "full") {
				for (const wrapped of item.wrappedDesc) {
					this.hitRows.set(lines.length, item.index);
					lines.push(frame(theme.fg(selected ? "text" : "dim", `${item.indent}${wrapped}`)));
				}
			} else if (descMode === "single") {
				this.hitRows.set(lines.length, item.index);
				lines.push(frame(theme.fg(selected ? "text" : "dim", `${item.indent}${item.singleDesc}`)));
			}
			if (item.index === 0 && includeSpacer) {
				lines.push(frame(""));
			}
		}

		if (framed) {
			lines.push(border(`├${"─".repeat(Math.max(0, width - 2))}┤`));
		}

		const doneSelected = this.selectedIndex === 2;
		if (actionRows > 1 || doneSelected) {
			const doneLabel = `${doneSelected ? "→ " : "  "}${t("manager.done")}`;
			this.hitRows.set(lines.length, 2);
			lines.push(frame(theme.fg(doneSelected ? "accent" : "text", doneLabel)));
		}

		if (includeHint) {
			const keys = this.keyLabels();
			const zh = getLocale() === "zh-CN";
			const select = [keys.up, keys.down].filter(Boolean).join("/");
			const confirm = [zh ? "单击" : "Click", keys.confirm].filter(Boolean).join("/");
			const hints = [
				select && `${select} ${zh ? "选择" : "select"}`,
				`${confirm} ${zh ? "确认" : "activate"}`,
				keys.cancel && `${keys.cancel} ${zh ? "关闭" : "close"}`,
			];
			lines.push(frame(theme.fg("dim", hints.filter(Boolean).join(" · "))));
		}

		if (roster !== undefined) {
			const height = maxLines - lines.length - Number(framed);
			lines.push(...this.renderRoster(roster, innerWidth, height).map(frame));
		}

		if (framed) {
			lines.push(border(`╰${"─".repeat(Math.max(0, width - 2))}╯`));
		}
		return lines;
	}

	private renderRoster(roster: readonly ChristinaRosterRow[], width: number, height: number): string[] {
		if (height < 1) {
			this.rosterOffset = this.rosterMaxOffset = 0;
			return [];
		}
		const { theme } = this.options;
		if (roster.length === 0) {
			this.rosterOffset = this.rosterMaxOffset = 0;
			return [theme.fg("dim", t("christina.roster.empty"))];
		}

		const now = Date.now();
		const body = roster.flatMap((row) => wrapTextWithAnsi(formatChristinaRosterRow(row, theme, now), width));
		const showHeading = height >= 3 || (height === 2 && body.length > height);
		this.rosterPage = height - Number(showHeading);
		this.rosterMaxOffset = Math.max(0, body.length - this.rosterPage);
		this.scrollRoster(0);
		const visible = body.slice(this.rosterOffset, this.rosterOffset + this.rosterPage);
		if (!showHeading) return visible;

		const title = t("christina.roster.title", { count: roster.length });
		if (!this.rosterMaxOffset) return [theme.fg("accent", title), ...visible];
		const position = `${this.rosterOffset + 1}–${this.rosterOffset + visible.length}/${body.length}`;
		const keys = this.keyLabels();
		const zh = getLocale() === "zh-CN";
		const scroll = [zh ? "滚轮" : "Wheel", keys.pageUp, keys.pageDown].filter(Boolean).join("/");
		const heading = `${title} · ${position} · ${scroll} ${zh ? "滚动员工列表" : "scroll workers"}`;
		const compact = `↕ ${position} ${title}`;
		return [theme.fg("accent", visibleWidth(heading) <= width ? heading : compact), ...visible];
	}

	private keyLabels(): Record<PanelAction, string> {
		const configured = (action: PanelKey): readonly KeyId[] => {
			try {
				return this.options.getKeys?.(action) ?? getKeybindings().getKeys(action);
			} catch {
				return [DEFAULT_KEYS[action]];
			}
		};
		const host = this.options.getInputHost?.();
		const hostKeys: KeyId[] = [];
		if (host?.mode === "fullscreen") {
			// Fullscreen checks search before deferring viewport input to a focused
			// overlay. Search navigation and transcript paging are not global here.
			hostKeys.push(...getKeybindings().getKeys("tui.altScreen.search"));
		}
		if (host?.onDebug) hostKeys.push(Key.ctrlShift("d"));
		const blocked = new Set(hostKeys.map(panelKeyIdentity).filter(key => key !== undefined).map(key => key.id));
		const fallbackClose = CLOSE_KEYS.map(panelKeyIdentity).filter(key => key !== undefined);
		const claimed = new Set([...blocked, ...fallbackClose.map(key => key.id)]);
		const labels: Record<PanelAction, string> = { cancel: "", up: "", down: "", confirm: "", pageUp: "", pageDown: "" };
		for (const action of PANEL_ACTIONS) {
			const visible: string[] = [];
			for (const key of configured(`tui.select.${action}`)) {
				const effective = panelKeyIdentity(key);
				if (!effective || claimed.has(effective.id)) continue;
				claimed.add(effective.id);
				visible.push(effective.label);
			}
			labels[action] = visible.join("/");
		}
		labels.cancel ||= fallbackClose.find(key => !blocked.has(key.id))?.label ?? "";
		return labels;
	}

	private scrollRoster(delta: number): boolean {
		const next = Math.min(this.rosterMaxOffset, Math.max(0, this.rosterOffset + Math.trunc(delta)));
		if (this.rosterOffset === next) return false;
		this.rosterOffset = next;
		return true;
	}

	private activate(): void {
		if (this.selectedIndex === 0) {
			// Once enabled in a session, christina mode is intentionally locked on
			// and cannot be turned off.
			if (this.options.isBusy() || this.options.getSessionEnabled()) return;
			this.options.onToggleSession(true);
		} else if (this.selectedIndex === 1) {
			this.options.onToggleDefault(!this.options.getDefaultEnabled());
		} else {
			this.close();
		}
	}

	private close(): void {
		this.closed = true;
		this.options.close();
	}
}
