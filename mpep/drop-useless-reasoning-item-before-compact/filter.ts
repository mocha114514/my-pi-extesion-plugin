import type {
	AgentBeforeSettleEvent,
	BoundaryResult,
	ContextEditEntryDraft,
	ProjectedSessionEntry,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Classify an entire completed response, never individual reasoning blocks.
 * Keep truncated and failed responses in projection for Pi's native recovery.
 */
export function isThinkingOnlyAssistantMessage(value: unknown): boolean {
	if (!isRecord(value) || value.role !== "assistant" || value.stopReason !== "stop" || !Array.isArray(value.content)) {
		return false;
	}

	let hasThinking = false;
	for (const block of value.content) {
		if (!isRecord(block)) return false;
		if (block.type === "thinking" && typeof block.thinking === "string") {
			hasThinking = true;
			continue;
		}
		if (block.type === "text" && typeof block.text === "string" && block.text.trim() === "") {
			continue;
		}
		return false;
	}
	return hasThinking;
}

/** Scan the full effective projection, including older retained responses. */
export function collectThinkingOnlyOmissions(contextEntries: readonly ProjectedSessionEntry[]): ContextEditEntryDraft[] {
	const drafts: ContextEditEntryDraft[] = [];
	const seen = new Set<string>();

	for (const { sourceEntry, messages } of contextEntries) {
		if (sourceEntry.type !== "message" || !sourceEntry.id) continue;
		// Zero messages means an existing edit already omitted the source entry.
		// Multi-message projections may contain other output: do not drop them.
		if (messages.length !== 1) continue;
		if (seen.has(sourceEntry.id) || !isThinkingOnlyAssistantMessage(messages[0])) continue;

		seen.add(sourceEntry.id);
		drafts.push({ type: "context_edit", targetId: sourceEntry.id, replacement: null });
	}
	return drafts;
}

export function buildCleanupBoundaryResult(event: TurnEndEvent | AgentBeforeSettleEvent): BoundaryResult | undefined {
	const omissions = collectThinkingOnlyOmissions(event.context.contextEntries);
	if (omissions.length === 0) return undefined;

	// Extend earlier handlers' drafts without replacing their decisions or
	// requesting continuation. Pi commits these edits and rebuilds its context.
	return { entries: [...event.entries, ...omissions] };
}
