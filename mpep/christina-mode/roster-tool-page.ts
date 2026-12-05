import { isUtf16Offset, pageHistoryText } from "./history-text-page.ts";
import { ChristinaToolError, jsonEscapedContentBytes } from "./protocol.ts";
import { compareKeys, listContinuation, listPosition, listRevision, withinListBudget } from "./sorted-tool-pages.ts";
import type { ChristinaLaunchOptions } from "./tools.ts";

export function formatRosterList<T extends { workerId: string }>(
	rows: T[],
	aliveCount: number,
	processLimit: number,
	launchOptions: ChristinaLaunchOptions | undefined,
	scope: string,
	limit: number,
	cursor: string | undefined,
) {
	const sorted = [...rows].sort((a, b) => compareKeys(a.workerId, b.workerId));
	const models = launchOptions?.models ?? [];
	const thinkings = launchOptions?.thinkings ?? [];
	const items = [
		...sorted.map(row => ({ kind: "worker" as const, row })),
		...models.map((value, index) => ({ kind: "models" as const, value, index })),
		...thinkings.map((value, index) => ({ kind: "thinkings" as const, value, index })),
	];
	const revision = listRevision(scope, "roster", sorted.map(row => row.workerId), models, thinkings);
	const { index, offset } = listPosition(cursor, revision);
	if (index > items.length || (offset !== 0 && (!items[index] || items[index]?.kind === "worker"))) {
		throw new ChristinaToolError("invalid_arguments", "Invalid roster list cursor position.");
	}

	const workers: T[] = [];
	const options = {
		defaultBehavior: "Omit model/thinking on create to use the default launch settings.",
		models: { configured: models.length > 0, default: null as string | null, available: [] as string[] },
		thinkings: { configured: thinkings.length > 0, default: null as string | null, available: [] as string[] },
	};
	type OptionTextPage = { kind: "models" | "thinkings"; index: number; offset: number; end: number; totalLength: number; text: string };
	let optionTextPage: OptionTextPage | undefined;
	const envelope = (next: number, nextOffset = 0) => ({
		tool: "christina_worker" as const, action: "list", trust: "plugin_data" as const,
		data: {
			workers, aliveCount, limit: processLimit,
			...(launchOptions ? { launchOptions: options } : {}),
			...(optionTextPage ? { optionTextPage } : {}),
			...(next < items.length ? { pagination: listContinuation(revision, next, nextOffset, nextCursor => ({
				tool: "christina_worker", args: { action: "list", limit, cursor: nextCursor },
			})) } : {}),
		},
	});

	let next = index;
	let nextOffset = 0;
	let workerCount = 0;
	let optionCount = 0;
	while (next < items.length) {
		const item = items[next]!;
		if (item.kind === "worker") {
			if (workerCount === limit) break;
			workers.push(item.row);
			if (!withinListBudget(envelope(next + 1))) { workers.pop(); break; }
			workerCount++;
		} else {
			if (optionCount === limit) break;
			const group = options[item.kind];
			const start = next === index ? offset : 0;
			if (!isUtf16Offset(item.value, start)) throw new ChristinaToolError("invalid_arguments", "Invalid launch option offset.");
			if (start === 0) {
				group.available.push(item.value);
				if (item.index === 0) group.default = item.value;
				if (withinListBudget(envelope(next + 1))) { next++; optionCount++; continue; }
				group.available.pop();
				if (item.index === 0) group.default = null;
			}
			if (next !== index) break;
			// A single candidate can be larger than a page. Preserve it losslessly
			// without copying the complete default into every page.
			const page = pageHistoryText(item.value, start, 14_000, jsonEscapedContentBytes);
			optionTextPage = { kind: item.kind, index: item.index, offset: start, end: page.end, totalLength: item.value.length, text: page.text };
			if (page.nextOffset === undefined) next++;
			else nextOffset = page.nextOffset;
			break;
		}
		next++;
	}
	if ((next === index && next < items.length && nextOffset === 0) || !withinListBudget(envelope(next, nextOffset))) {
		throw new Error("A roster entry exceeds its byte budget.");
	}
	return envelope(next, nextOffset);
}
