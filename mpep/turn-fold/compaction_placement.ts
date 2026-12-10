import { InteractiveMode, type ExtensionUIContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Container } from "@earendil-works/pi-tui";
import { resetEntryCapture } from "./entry_capture.ts";
import { resetMouseTiming } from "./mouse_interaction_handler.ts";
import { resetNotifyCapture } from "./notify_capture.ts";
import { installRetainedRegion } from "./retained_region.ts";
import { setLatestTheme } from "./summary_preview_renderer.ts";
import { syncFromSessionHistory } from "./turn_state_manager.ts";

/** Minimal shape needed to find the cut: session entries already carry this. */
export interface PlacementEntry {
	type: string;
	id: string;
}

const patchSlot = Symbol.for("mpep.turn-fold.compaction-placement");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

/**
 * Pi prepends the latest compaction in buildContextEntries(). Live compaction_end
 * then slices that off and appends a banner at the cut. Session rebuild paints the
 * context list as-is, so the banner jumps to the start of the transcript.
 *
 * Reorder a context list back to chronological UI order: kept entries, compaction,
 * then entries that were recorded after the compaction.
 *
 * Lists that do not start with compaction are left untouched (the live path).
 */
export function placeCompactionAtCut<T extends PlacementEntry>(
	entries: readonly T[],
	branch: readonly PlacementEntry[],
): T[] | readonly T[] {
	const compaction = entries[0];
	if (!compaction || compaction.type !== "compaction") return entries;
	const cut = branch.findIndex((entry) => entry.id === compaction.id);
	if (cut < 0) return entries;
	const afterIds = new Set(branch.slice(cut + 1).map((entry) => entry.id));
	const kept: T[] = [];
	const after: T[] = [];
	for (const entry of entries.slice(1)) {
		if (afterIds.has(entry.id)) after.push(entry);
		else kept.push(entry);
	}
	return [...kept, compaction, ...after];
}

interface RenderHost {
	sessionManager: ContextSession;
	session: { isStreaming: boolean };
	chatContainer: Container;
	ui: { requestRender(): void };
	createExtensionUIContext(): Pick<ExtensionUIContext, "getToolsExpanded" | "theme">;
	renderSessionEntries(entries: SessionEntry[], options?: unknown): void;
}

/** Session surface needed to mirror the entry list Pi paints. */
export interface ContextSession {
	buildContextEntries(): SessionEntry[];
	getBranch(): readonly PlacementEntry[];
}

/**
 * Entries in the order Pi renders them, which is also the list fold state must follow.
 *
 * Pi prepends the latest compaction in buildContextEntries() and omits summarized history.
 * Folding from that list as-is anchors a kept tail's process on messages that are not on
 * screen, so the disclosure header never paints and the whole kept tail collapses to zero
 * visible lines. Ordering the list through the cut keeps every fold anchor on a rendered
 * message; on sessions without compactions this is exactly buildContextEntries().
 */
export function orderedSessionEntries(session: ContextSession): readonly SessionEntry[] {
	return placeCompactionAtCut(session.buildContextEntries(), session.getBranch());
}

export function installCompactionPlacement(): () => void {
	patches[patchSlot]?.();
	const proto = InteractiveMode.prototype as unknown as RenderHost;
	const original = proto.renderSessionEntries;
	if (typeof original !== "function") return () => {};
	const transcripts = new WeakMap<RenderHost, Container["children"]>();
	const installed = function (this: RenderHost, entries: SessionEntry[], options?: unknown): void {
		const children = this.chatContainer.children;
		if (transcripts.get(this) !== children) {
			// Container.clear() replaces the child list. Reclaim against the full visible
			// context before Pi builds any components, even on boundary-draft compaction
			// (entry_appended), which paints the kept and post-cut lists in separate calls.
			transcripts.set(this, children);
			const ui = this.createExtensionUIContext();
			const expanded = ui.getToolsExpanded();
			const ordered = orderedSessionEntries(this.sessionManager);
			resetMouseTiming();
			setLatestTheme(ui.theme);
			resetEntryCapture();
			resetNotifyCapture();
			syncFromSessionHistory(ordered, this.session.isStreaming, expanded);

			const cut = ordered.findLast((entry) => entry.type === "compaction");
			// Live compaction appends the banner synchronously after the kept tail.
			queueMicrotask(() => {
				if (patches[patchSlot] === dispose && this.chatContainer.children === children) {
					installRetainedRegion(this, cut?.id, expanded);
				}
			});
		}
		const branch = this.sessionManager.getBranch();
		original.call(this, placeCompactionAtCut(entries, branch) as SessionEntry[], options);
	};
	proto.renderSessionEntries = installed;
	const dispose = () => {
		if (proto.renderSessionEntries === installed) proto.renderSessionEntries = original;
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
