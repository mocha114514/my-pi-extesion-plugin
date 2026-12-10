import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import {
	completeProcessFolds,
	registerProcessFoldMessage,
	resetProcessFolds,
	setAllProcessFoldsExpanded,
} from "./process_fold_state.ts";
import type {
	Activity,
	CustomEntryRecord,
	CustomMessageRecord,
	MessageState,
	NotificationRecord,
	ToolView,
	TurnState,
} from "./extension_types.ts";

export const turnStates = new Map<number, TurnState>();
export const toolCallTurnMap = new Map<string, number>();
export const toolViews = new Map<string, ToolView>();
/** Claimed custom messages by customMessageKey; their components render empty in place. */
export const customClaims = new Map<string, CustomMessageRecord>();
/** Claimed custom entries by session entry id; their components render empty in place. */
export const customEntryClaims = new Map<string, CustomEntryRecord>();
export const liveState = { globalExpanded: false };

export interface PendingActivity {
	activity: Activity;
	group?: TurnState;
	onBind?: (group: TurnState) => void;
}

let messages = new WeakMap<AssistantMessage, MessageState>();
const timestamps = new Map<number, MessageState[]>();
let activeMessage: MessageState | undefined;
let activeGroup: TurnState | undefined;
let pendingActivities: PendingActivity[] = [];
let isRunActive = false;
let nextMessageId = 0;
let nextGroupId = 0;

export function markRunStart(): void {
	isRunActive = true;
}

export function markRunEnd(): void {
	isRunActive = false;
	// Pending custom items have no visible fold host. Removing only their claims
	// lets the original chat components paint them again on Pi's settlement frame.
	for (const { activity } of pendingActivities) {
		if (activity.type === "custom" && customClaims.get(activity.key) === activity) {
			customClaims.delete(activity.key);
		} else if (activity.type === "customEntry" && customEntryClaims.get(activity.id) === activity) {
			customEntryClaims.delete(activity.id);
		}
	}
	pendingActivities = [];
}

export function isAgentRunActive(): boolean {
	return isRunActive;
}

export function hasPendingActivities(): boolean {
	return pendingActivities.length > 0;
}

export function resetTurnState(expanded = false): void {
	resetProcessFolds();
	turnStates.clear();
	toolCallTurnMap.clear();
	toolViews.clear();
	messages = new WeakMap();
	timestamps.clear();
	customClaims.clear();
	customEntryClaims.clear();
	pendingActivities = [];
	isRunActive = false;
	activeMessage = undefined;
	activeGroup = undefined;
	nextMessageId = 0;
	nextGroupId = 0;
	liveState.globalExpanded = expanded;
}

export function getMessageState(message: AssistantMessage): MessageState | undefined {
	const exact = messages.get(message);
	if (exact) return exact;
	const candidates = timestamps.get(message.timestamp);
	if (candidates?.length === 1) return candidates[0];
	// Timestamps are not identifiers: two responses may start in the same millisecond.
	return candidates?.find((candidate) =>
		message.content.some(
			(block) =>
				block.type === "toolCall" &&
				candidate.message.content.some((other) => other.type === "toolCall" && other.id === block.id),
		),
	);
}

export function getTurnId(toolCallId: string): number | undefined {
	return toolCallTurnMap.get(toolCallId);
}

export function customMessageKey(customType: string | undefined, timestamp: number | undefined): string {
	return `${customType ?? "custom"}@${timestamp ?? 0}`;
}

/**
 * Fold an extension custom message into the active group. Only mid-run displayable
 * messages qualify: a live group means the agent is between agent_start/agent_settled,
 * which is exactly where steered and turn-deferred notes land. Idle notifications
 * (no active group) and invisible context injections (display:false) stay outside.
 */
export function observeCustomMessage(message: {
	customType?: string;
	display?: boolean;
	timestamp?: number;
}): boolean {
	if (message.display === false) return false;
	if (activeGroup) {
		const group = activeGroup;
		const record: CustomMessageRecord = {
			type: "custom",
			key: customMessageKey(message.customType, message.timestamp),
			label: message.customType ?? "custom",
			refresh: () => group.refresh?.(),
		};
		group.activities.push(record);
		customClaims.set(record.key, record);
		group.refresh?.();
		return true;
	}
	if (!isRunActive) return false;
	const record: CustomMessageRecord = {
		type: "custom",
		key: customMessageKey(message.customType, message.timestamp),
		label: message.customType ?? "custom",
	};
	customClaims.set(record.key, record);
	pendingActivities.push({
		activity: record,
		onBind: (group) => {
			record.refresh = () => group.refresh?.();
		},
	});
	return true;
}

/**
 * Fold an extension custom entry into the active group. Entries carry no display flag;
 * archival entries simply never bind a view and stay invisible inside the fold.
 */
export function observeCustomEntry(entry: { id?: string }): boolean {
	if (!entry.id) return false;
	if (activeGroup) {
		const group = activeGroup;
		const record: CustomEntryRecord = {
			type: "customEntry",
			id: entry.id,
			refresh: () => group.refresh?.(),
		};
		group.activities.push(record);
		customEntryClaims.set(record.id, record);
		group.refresh?.();
		return true;
	}
	if (!isRunActive) return false;
	const record: CustomEntryRecord = {
		type: "customEntry",
		id: entry.id,
	};
	customEntryClaims.set(record.id, record);
	pendingActivities.push({
		activity: record,
		onBind: (group) => {
			record.refresh = () => group.refresh?.();
		},
	});
	return true;
}

/** Whether an activity group is currently collecting (agent mid-run). */
export function hasActiveGroup(): boolean {
	return activeGroup !== undefined;
}

/** Claim a live Pi error only when a visible activity group can own it. */
export function observePiError(output: string): boolean {
	if (!activeGroup) return false;
	activeGroup.activities.push({ type: "error", output });
	activeGroup.refresh?.();
	return true;
}

/**
 * Fold an info-level extension notification (ctx.ui.notify) into the active group.
 * The delegate view is built by notify_capture from the suppressed status components.
 * When the agent is mid-run but activeGroup is not yet instantiated (e.g. during
 * the "context" phase before the LLM streams any response), the activity is queued
 * as pending and bound as soon as the assistant message begins.
 */
export function observeNotification(
	view: Component,
	onBind?: (group: TurnState) => void,
): { group?: TurnState; activity: Activity } | undefined {
	if (activeGroup) {
		const group = activeGroup;
		const activity: Activity = { type: "notification", view, refresh: () => group.refresh?.() };
		group.activities.push(activity);
		group.refresh?.();
		return { group, activity };
	}
	if (!isRunActive) return undefined;
	const activity: NotificationRecord = { type: "notification", view };
	const holder: PendingActivity = {
		activity,
		onBind,
	};
	activity.refresh = () => holder.group?.refresh?.();
	pendingActivities.push(holder);
	return { activity };
}

export function sealActiveGroup(): void {
	const group = activeGroup;
	activeGroup = undefined;
	if (!group) return;
	group.sealed = true;
	group.refresh?.();
}

function ensureActiveGroup(state: MessageState): TurnState {
	if (!activeGroup) {
		activeGroup = {
			id: ++nextGroupId,
			tools: new Map(),
			activities: [],
			expanded: liveState.globalExpanded,
			sealed: false,
		};
		turnStates.set(activeGroup.id, activeGroup);
		state.parts.push({ type: "group", groupId: activeGroup.id });
	}
	return activeGroup;
}

/** Only protocol events allocate groups. Rendering never changes activity ownership. */
export function observeAssistant(message: AssistantMessage, start = false): void {
	let state = start ? undefined : (messages.get(message) ?? activeMessage);
	if (!state) {
		state = { id: ++nextMessageId, message, parts: [], blocks: new Map(), finished: false };
		registerProcessFoldMessage(state);
		const candidates = timestamps.get(message.timestamp) ?? [];
		candidates.push(state);
		timestamps.set(message.timestamp, candidates);
	}
	messages.set(message, state);
	state.message = message;
	activeMessage = state;
	const changed = new Set<TurnState>();

	// Flush any activities (e.g. notifications, custom entries) that arrived before the first token.
	if (pendingActivities.length > 0) {
		const group = ensureActiveGroup(state);
		for (const pending of pendingActivities) {
			pending.group = group;
			pending.onBind?.(group);
			group.activities.push(pending.activity);
		}
		pendingActivities = [];
		changed.add(group);
	}

	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index];
		const existing = state.blocks.get(index);
		if (block.type === "text") {
			if (block.text.trim() && !existing) {
				sealActiveGroup();
				state.blocks.set(index, "text");
				state.parts.push({ type: "text", index });
			}
			continue;
		}
		if (block.type === "thinking" && !block.thinking.trim()) continue;
		if (existing) {
			if (block.type === "thinking" && typeof existing !== "string" && existing.output !== block.thinking) {
				existing.output = block.thinking;
				if (activeGroup) changed.add(activeGroup);
			} else if (block.type === "toolCall") {
				const groupId = toolCallTurnMap.get(block.id);
				const group = groupId === undefined ? undefined : turnStates.get(groupId);
				const tool = group?.tools.get(block.id);
				if (tool) tool.args = block.arguments;
			}
			continue;
		}
		const group = ensureActiveGroup(state);
		if (block.type === "thinking") {
			const activity = {
				type: "thinking" as const,
				key: `${state.id}:${index}`,
				output: block.thinking,
				isExpanded: false,
			};
			group.activities.push(activity);
			state.blocks.set(index, activity);
		} else if (block.type === "toolCall") {
			if (!toolCallTurnMap.has(block.id)) {
				toolCallTurnMap.set(block.id, group.id);
				group.tools.set(block.id, {
					id: block.id,
					name: block.name,
					args: block.arguments,
					output: "",
					isPartial: true,
					isError: false,
					isExpanded: false,
				});
				group.activities.push({ type: "tool", toolCallId: block.id });
			}
			state.blocks.set(index, "tool");
		}
		changed.add(group);
	}
	for (const group of changed) group.refresh?.();
}

export function observeToolResult(toolCallId: string, result: unknown, isPartial: boolean, isError: boolean): void {
	const groupId = toolCallTurnMap.get(toolCallId);
	const group = groupId === undefined ? undefined : turnStates.get(groupId);
	const tool = group?.tools.get(toolCallId);
	if (!tool || !group) return;
	// Late partial output cannot undo a completed (or interrupted) execution.
	if (!tool.isPartial && isPartial) return;
	tool.isPartial = isPartial;
	tool.isError = isError;
	tool.output = getResultText(result);
	group.refresh?.();
}

export function getResultText(result: unknown): string {
	if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
	return result.content
		.flatMap((block: unknown) =>
			block &&
			typeof block === "object" &&
			"type" in block &&
			block.type === "text" &&
			"text" in block &&
			typeof block.text === "string"
				? [block.text]
				: [],
		)
		.join("\n");
}

export function endLiveCollection(): void {
	for (const group of turnStates.values()) {
		let changed = false;
		for (const tool of group.tools.values()) {
			if (!tool.isPartial) continue;
			tool.isPartial = false;
			tool.isError = true;
			tool.output ||= "Execution ended without a result";
			changed = true;
		}
		if (changed) group.refresh?.();
	}
	markRunEnd();
	sealActiveGroup();
	activeMessage = undefined;
	completeProcessFolds();
}

export function finishAssistant(message: AssistantMessage): void {
	observeAssistant(message);
	const state = getMessageState(message);
	if (state) {
		state.finished = true;
		if (message.stopReason === "error") {
			const output = message.errorMessage || "Unknown error";
			if (state.error) {
				state.error.output = output;
			} else {
				// An empty failed response still needs a host for its diagnostic. Reuse
				// the active group across attempts; a real text/user boundary seals it.
				const group = ensureActiveGroup(state);
				state.error = { type: "error", output };
				group.activities.push(state.error);
				group.refresh?.();
			}
		}
	}
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			observeToolResult(
				block.id,
				{ content: [{ type: "text", text: message.errorMessage || message.stopReason }] },
				false,
				true,
			);
		}
		// A failed attempt is not the end of the run: Pi may automatically retry.
		// Cancellation and length stops retain their existing boundary behavior.
		if (message.stopReason !== "error") sealActiveGroup();
	}
	activeMessage = undefined;
}

export function syncFromSessionHistory(
	entries: readonly { type: string; message?: unknown }[],
	isRunning = false,
	expanded = false,
): void {
	resetTurnState(expanded);
	isRunActive = isRunning;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "compaction") {
			sealActiveGroup();
			// The compaction boundary seals the kept tail like any other boundary; the
			// retained region header (retained_region.ts) now marks the whole tail.
			completeProcessFolds();
		} else if (entry.type === "branch_summary") {
			sealActiveGroup();
			completeProcessFolds();
		} else if (entry.type === "custom_message") {
			// Invisible context injections (display:false, e.g. subagent notices and
			// compaction forewarnings) are never boundaries, matching the live
			// message_start path. Without this check the replay splits a fold at
			// every invisible message that the live path correctly ignored.
			const display = (entry as { display?: boolean }).display;
			if (display !== false && !claimHistoryCustomMessage(entry, entries, index, isRunning)) {
				sealActiveGroup();
				completeProcessFolds();
			}
			continue;
		} else if (entry.type === "custom") {
			// Custom entries never act as boundaries; they only join a group mid-run.
			claimHistoryCustomEntry(entry, entries, index, isRunning);
			continue;
		}
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || !("role" in entry.message))
			continue;
		if (entry.message.role === "assistant") {
			observeAssistant(entry.message as AssistantMessage, true);
			finishAssistant(entry.message as AssistantMessage);
		} else if (entry.message.role === "toolResult") {
			const result = entry.message as ToolResultMessage;
			observeToolResult(result.toolCallId, result, false, result.isError);
		} else if (entry.message.role === "system") {
			// System messages record prompt/tool mutations (e.g. toolsRemoved/toolsAdded)
			// and do not render or act as turn boundaries.
			continue;
		} else {
			sealActiveGroup();
			completeProcessFolds();
		}
	}
	if (!isRunning) endLiveCollection();
	setAllProcessFoldsExpanded(expanded);
}

/**
 * Shared mid-run test for history rebuild: the painted order must show more assistant
 * activity after this entry (steered/deferred content always re-enters the loop).
 * An active rebuild can also include trailing drafts already committed by Pi.
 * They may still bind to the next assistant, or return to the chat at settlement.
 */
function hasFollowingAssistant(
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	for (let i = index + 1; i < entries.length; i++) {
		const next = entries[i];
		if (next.type === "compaction" || next.type === "branch_summary") return false;
		// Consecutive custom items claim one by one; only the run's continuation decides.
		if (next.type === "custom_message" || next.type === "custom") continue;
		if (next.type !== "message") continue;
		const role = (next.message as { role?: string } | undefined)?.role;
		if (role === "toolResult" || role === "system") continue;
		return role === "assistant";
	}
	return isRunning;
}

function claimHistoryCustomMessage(
	entry: { type: string; message?: unknown },
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	const custom = entry as { display?: boolean; customType?: string; timestamp?: string };
	if (custom.display === false || !hasFollowingAssistant(entries, index, isRunning)) return false;
	const record: CustomMessageRecord = {
		type: "custom",
		key: customMessageKey(custom.customType, Date.parse(custom.timestamp ?? "") || 0),
		label: custom.customType ?? "custom",
	};
	customClaims.set(record.key, record);
	if (activeGroup) {
		const group = activeGroup;
		record.refresh = () => group.refresh?.();
		group.activities.push(record);
	} else {
		pendingActivities.push({
			activity: record,
			onBind: (group) => {
				record.refresh = () => group.refresh?.();
			},
		});
	}
	return true;
}

function claimHistoryCustomEntry(
	entry: { type: string; message?: unknown },
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	const custom = entry as { id?: string };
	if (!custom.id || !hasFollowingAssistant(entries, index, isRunning)) return false;
	const record: CustomEntryRecord = {
		type: "customEntry",
		id: custom.id,
	};
	customEntryClaims.set(record.id, record);
	if (activeGroup) {
		const group = activeGroup;
		record.refresh = () => group.refresh?.();
		group.activities.push(record);
	} else {
		pendingActivities.push({
			activity: record,
			onBind: (group) => {
				record.refresh = () => group.refresh?.();
			},
		});
	}
	return true;
}

export function toggleTurnExpanded(turnId: number): void {
	const group = turnStates.get(turnId);
	if (!group) return;
	group.expanded = !group.expanded;
	for (const tool of group.tools.values()) {
		tool.isExpanded = false;
		toolViews.get(tool.id)?.setExpanded(false);
	}
	for (const activity of group.activities) if (activity.type === "thinking") activity.isExpanded = false;
	group.refresh?.();
}

export function setAllGlobalExpanded(expanded: boolean): void {
	if (liveState.globalExpanded === expanded) return;
	liveState.globalExpanded = expanded;
	const refreshes = new Set<() => void>();
	for (const group of turnStates.values()) {
		group.expanded = expanded;
		for (const tool of group.tools.values()) tool.isExpanded = false;
		for (const activity of group.activities) if (activity.type === "thinking") activity.isExpanded = false;
		if (group.refresh) refreshes.add(group.refresh);
	}
	for (const view of toolViews.values()) view.setExpanded(false);
	for (const refresh of refreshes) refresh();
	setAllProcessFoldsExpanded(expanded);
}

export function toggleToolExpanded(toolCallId: string): void {
	const id = toolCallTurnMap.get(toolCallId);
	const group = id === undefined ? undefined : turnStates.get(id);
	const tool = group?.tools.get(toolCallId);
	if (!tool) return;
	tool.isExpanded = !tool.isExpanded;
	toolViews.get(toolCallId)?.setExpanded(tool.isExpanded);
	group?.refresh?.();
}
