import { stripVTControlCharacters } from "node:util";
import { type Component, MouseRegion, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import { toggleToolExpanded, toggleTurnExpanded } from "./turn_state_manager.ts";

interface ClickTiming {
	time: number;
	target: number | object | null;
}

const summaryClick: ClickTiming = { time: 0, target: null };
const blankClick: ClickTiming = { time: 0, target: null };
const compactionClick: ClickTiming = { time: 0, target: null };

function isDoubleClick(state: ClickTiming, target: number | object, event: TuiMouseEvent): boolean {
	if (event?.button !== "left") return false;
	if (event.clickCount && event.clickCount >= 2) return true;
	const now = Date.now();
	// Keep the fallback window independent of the terminal's native click counter.
	if (state.target === target && now - state.time < 450) {
		state.time = 0;
		state.target = null;
		return true;
	}
	state.time = now;
	state.target = target;
	return false;
}

export function isSummaryDoubleClick(event: TuiMouseEvent, turnId: number): boolean {
	return isDoubleClick(summaryClick, turnId, event);
}

export function isBlankDoubleClick(event: TuiMouseEvent, turnId: number): boolean {
	return isDoubleClick(blankClick, turnId, event);
}

export function isCompactionDoubleClick(instance: object, event: TuiMouseEvent): boolean {
	return isDoubleClick(compactionClick, instance, event);
}

/** Native Text/Markdown pad rows to the terminal width; trailing padding is still blank. */
export function isPaddedLineBlank(line: string | undefined, x: number): boolean {
	return line !== undefined && x >= visibleWidth(stripVTControlCharacters(line).trimEnd());
}

export function handleBlankTurnClick(event: TuiMouseEvent, line: string | undefined, turnId: number) {
	if (event.button !== "left" || event.type !== "click" || !isPaddedLineBlank(line, event.x)) return undefined;
	if (isBlankDoubleClick(event, turnId)) toggleTurnExpanded(turnId);
	return { handled: true };
}

/** Observe the last painted row without re-rendering or replacing the child's mouse target. */
export function createRenderedMouseRegion(
	child: Component,
	onMouse: (event: TuiMouseEvent, line: string) => TuiMouseEventResult | undefined,
): MouseRegion {
	let lines: readonly string[] = [];
	const region = new MouseRegion(child, (event) => {
		const line = lines[event.y];
		return line === undefined ? undefined : onMouse(event, line);
	});
	const render = region.render.bind(region);
	region.render = (width) => (lines = render(width));
	return region;
}

export function resetMouseTiming(): void {
	for (const state of [summaryClick, blankClick, compactionClick]) {
		state.time = 0;
		state.target = null;
	}
}

// For the outer single-line summary bar: double-click toggles the whole turn's expand/collapse
export function createSummaryMouseRegion(component: Component, turnId: number): MouseRegion {
	return new MouseRegion(component, (event) => {
		if (event?.button === "left") {
			if (event.type === "press") {
				return { handled: true };
			}
			if (event.type === "click") {
				if (isSummaryDoubleClick(event, turnId)) {
					toggleTurnExpanded(turnId);
				}
				return { handled: true };
			}
		}
		return undefined;
	});
}

export function createToolMouseRegion(component: Component, toolCallId: string, turnId: number): MouseRegion {
	return createRenderedMouseRegion(component, (event, line) => {
		// Do not intercept press/drag: Pi's AltScreen uses them for OSC 8 links
		// and text selection, and dispatches a click when neither consumed it.
		if (event.button !== "left" || event.type !== "click") return undefined;
		const blank = handleBlankTurnClick(event, line, turnId);
		if (blank) return blank;
		// Mirror Pi's click-to-expand while keeping the captured tool state in sync.
		toggleToolExpanded(toolCallId);
		return { handled: true };
	});
}
