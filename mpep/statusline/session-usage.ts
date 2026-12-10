import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

type SessionUsageReader = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getLeafEntry" | "getEntries">;
type SessionUsage = ReturnType<typeof summarizeSessionUsage>;

export function createSessionUsageCache() {
	let cached: {
		session: SessionUsageReader;
		sessionId: string;
		leaf: SessionEntry | undefined;
		usage: SessionUsage;
	} | undefined;

	return {
		read(session: SessionUsageReader): SessionUsage {
			const sessionId = session.getSessionId();
			const leaf = session.getLeafEntry();
			// Every append advances the leaf. No need to copy entries to check for changes.
			if (cached?.session === session && cached.sessionId === sessionId && cached.leaf === leaf) {
				return cached.usage;
			}
			const usage = summarizeSessionUsage(session.getEntries());
			cached = { session, sessionId, leaf, usage };
			return usage;
		},
		invalidate(): void {
			cached = undefined;
		},
	};
}

/** Match Pi's footer: the whole session is billable, but the latest hit rate describes a model reply. */
export function summarizeSessionUsage(entries: readonly SessionEntry[]) {
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let latestCacheHitRate: number | undefined;

	for (const entry of entries) {
		const message = entry.type === "message" ? entry.message : undefined;
		const usage = entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction"
			? entry.usage
			: message?.role === "assistant" || message?.role === "toolResult" ? message.usage : undefined;
		if (!usage) continue;

		totals.input += usage.input || 0;
		totals.output += usage.output || 0;
		totals.cacheRead += usage.cacheRead || 0;
		totals.cacheWrite += usage.cacheWrite || 0;
		totals.cost += usage.cost?.total || 0;
		if (message?.role === "assistant") {
			const promptTokens = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
			latestCacheHitRate = promptTokens > 0 ? ((usage.cacheRead || 0) / promptTokens) * 100 : undefined;
		}
	}

	return { ...totals, latestCacheHitRate };
}
