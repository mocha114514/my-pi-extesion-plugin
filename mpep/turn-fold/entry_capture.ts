import { InteractiveMode, type AgentSessionEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { completeProcessFolds } from "./process_fold_state.ts";
import { customEntryClaims, observeCustomEntry, observeCustomMessage, sealActiveGroup } from "./turn_state_manager.ts";

type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
interface EntryComponent extends Component {
	setExpanded(expanded: boolean): void;
}

interface ChatHost {
	chatContainer: { children: Component[] };
	entriesRenderedByBoundaryCompaction: Set<string>;
}

// Only suppressed instances need tracking. Replayed entries get fresh views and
// their claims are derived before Pi constructs the new transcript.
const suppressed = new Map<string, { component: EntryComponent; render: Component["render"] }>();

export function resetEntryCapture(): void {
	suppressed.clear();
}

/** Return entries that never found an assistant host to their native position. */
export function releaseUnboundEntryViews(): void {
	for (const [id, { component, render }] of suppressed) {
		if (customEntryClaims.has(id)) continue;
		component.render = render;
		component.invalidate();
		suppressed.delete(id);
	}
}

const patchSlot = Symbol.for("mpep.turn-fold.entry-capture");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export function installEntryCapture(): () => void {
	patches[patchSlot]?.();
	const prototype = InteractiveMode.prototype;
	const disposeEvent = wrapMethod<ChatHost, [AgentSessionEvent], Promise<void>>(
		prototype,
		"handleEvent",
		function (next, event) {
			// A SessionManager append also runs on Pi's boundary-preview clone. Claim
			// only actual UI events, and leave already replayed entries to the rebuild.
			if (event.type === "entry_appended" && !this.entriesRenderedByBoundaryCompaction.has(event.entry.id)) {
				const entry = event.entry;
				if (entry.type === "custom") observeCustomEntry(entry);
				else if (entry.type === "custom_message" && entry.display) {
					// Pi derives the live CustomMessage timestamp from the persisted ISO date.
					if (!observeCustomMessage({ ...entry, timestamp: Date.parse(entry.timestamp) })) {
						sealActiveGroup();
						completeProcessFolds();
					}
				}
			}
			return next(event);
		},
	);
	const disposeAdd = wrapMethod<ChatHost, [CustomEntry], void>(prototype, "addCustomEntryToChat", function (next, entry) {
		const record = customEntryClaims.get(entry.id);
		if (!record) return next(entry);
		const before = new Set(this.chatContainer.children);
		next(entry);
		const component = this.chatContainer.children.find((child) => !before.has(child)) as EntryComponent | undefined;
		if (!component) return;

		const { render, handleMouse } = component;
		suppressed.set(entry.id, { component, render });
		record.view = {
			render: (width) => render.call(component, width),
			handleMouse: (event) => handleMouse?.call(component, event),
			invalidate: () => component.invalidate(),
			setExpanded: (value) => component.setExpanded(value),
		};
		component.render = () => [];
		queueMicrotask(() => record.refresh?.());
	});
	const dispose = () => {
		disposeAdd();
		disposeEvent();
		for (const { component, render } of suppressed.values()) component.render = render;
		resetEntryCapture();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
