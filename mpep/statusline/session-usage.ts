import type { SessionEntry } from "@earendil-works/pi-coding-agent";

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
