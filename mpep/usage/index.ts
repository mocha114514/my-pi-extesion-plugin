import { t } from "../shared/i18n/index.ts";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getCacheDir } from "../shared/paths.ts";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { parseDays } from "./data.ts";
import { UsageLedger } from "./ledger.ts";
import { PriceSync } from "./price-sync.ts";
import { loadPrices, refreshPrices, savePrices } from "./pricing.ts";
import { currentOwner } from "./process/index.ts";
import { Recorder } from "./recorder.ts";
import { makeUsageRow, sessionUsageSample, SessionUsageHistory } from "./session-usage.ts";
import type { UsageRow } from "./types.ts";
import { UsageJob, UsageUI } from "./ui.ts";

const EPHEMERAL_USAGE = Symbol.for("mpep.usage.ephemeral-samples");
const runtime = globalThis as unknown as Record<symbol, WeakMap<ExtensionContext["sessionManager"], Set<string>> | undefined>;
// Reload replaces the recorder but keeps the same in-memory session manager.
const recordedByManager = runtime[EPHEMERAL_USAGE] ??= new WeakMap();

export default function usageExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("usage")) return;
	const root = join(getCacheDir(), "usage");
	const modelsFile = join(getAgentDir(), "models.json");
	let activeContext: ExtensionContext | undefined;
	const sync = new PriceSync(root, modelsFile, async () => {
		if (activeContext) await refreshPrices(pi, activeContext);
	});
	const ui = new UsageUI((ctx) => ({
		load: (target) =>
			loadPrices(
				modelsFile,
				target,
				ctx.modelRegistry.find(target.provider, target.model)?.cost,
			),
		save: async (target, prices) => {
			await savePrices(modelsFile, target, prices);
			try {
				await sync.refreshLocal();
			} finally {
				sync.notifyPeers((count) =>
					ctx.ui.notify(t("usage.peerRefreshFailed", { count }), "warning"),
				);
			}
		},
	}));
	let recorder: Recorder | undefined;
	let starting: Promise<void> | undefined;
	let job: UsageJob | undefined;
	let stopped = false;
	const summaries = new Set<string>();
	const history = new SessionUsageHistory();
	let sampling: ReturnType<typeof setInterval> | undefined;
	let sampledWrites = Promise.resolve();

	const start = (ctx: ExtensionContext) => {
		activeContext = ctx;
		starting ??= (async () => {
			const owner = await currentOwner();
			const endpoint = await sync.start().catch(() => {
				ctx.ui.notify(t("usage.receiverFailed"), "warning");
				return undefined;
			});
			recorder = new Recorder(root, owner, undefined, endpoint);
			await recorder.start();
		})().catch(error => { starting = undefined; throw error; });
		return starting;
	};

	const record = async (row: UsageRow | undefined, ctx: ExtensionContext) => {
		if (stopped || !row) return;
		try {
			await start(ctx);
			await recorder?.append(row);
		} catch (error) {
			ctx.ui.notify(t("usage.recordFailed", { error: String(error) }), "error");
		}
	};

	const sampleEphemeral = (ctx: ExtensionContext) => {
		// entry_appended belongs to AgentSession subscribers, not pi.on(). Pi's
		// JSONL already records file-backed usage; sample only sessions with no file.
		const manager = ctx.sessionManager;
		if (stopped || manager.getSessionFile()) return;
		let recordedEphemeral = recordedByManager.get(manager);
		if (!recordedEphemeral) {
			recordedEphemeral = new Set();
			recordedByManager.set(manager, recordedEphemeral);
		}
		const rows: UsageRow[] = [];
		for (const entry of manager.getEntries()) {
			const sample = sessionUsageSample(entry);
			if (!sample || recordedEphemeral.has(sample.key)) continue;
			recordedEphemeral.add(sample.key);
			rows.push(sample.row);
		}
		if (rows.length) {
			const writes = rows.map((row) => record(row, ctx));
			sampledWrites = Promise.all([sampledWrites, ...writes]).then(() => {});
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			await start(ctx);
			clearInterval(sampling);
			sampleEphemeral(ctx);
			if (!ctx.sessionManager.getSessionFile()) {
				sampling = setInterval(() => sampleEphemeral(ctx), 1000);
				sampling.unref();
			}
		} catch (error) {
			ctx.ui.notify(t("usage.initFailed", { error: String(error) }), "error");
		}
	});

	pi.on("agent_settled", (_event, ctx) => sampleEphemeral(ctx));

	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role === "assistant") {
			await record(makeUsageRow(
				message.usage,
				"assistant",
				message.provider,
				message.responseModel ?? message.model,
				message.timestamp,
			), ctx);
		} else if (message.role === "toolResult" && message.usage) {
			await record(makeUsageRow(message.usage, "tool", "Tools", "summaries", message.timestamp), ctx);
		}
	});

	pi.on("session_compact", async (event, ctx) => {
		const entry = event.compactionEntry;
		if (!entry.usage || summaries.has(entry.id)) return;
		summaries.add(entry.id);
		await record(makeUsageRow(entry.usage, "compaction", "Tools", "summaries", Date.parse(entry.timestamp)), ctx);
	});

	pi.on("session_tree", async (event, ctx) => {
		const entry = event.summaryEntry;
		if (!entry?.usage || summaries.has(entry.id)) return;
		summaries.add(entry.id);
		await record(makeUsageRow(entry.usage, "branch", "Tools", "summaries", Date.parse(entry.timestamp)), ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		clearInterval(sampling);
		sampleEphemeral(ctx);
		stopped = true;
		ui.dispose();
		await starting?.catch(() => {});
		await sampledWrites;
		await ui.settled();
		await sync.close();
		await job?.promise;
		await recorder?.close();
	});

	pi.registerCommand("m-usg", {
		description: t("usage.description"),
		getArgumentCompletions: (prefix) => {
			const values = ["7", "14", "30", "all"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return values.length ? values : null;
		},
		handler: async (args, ctx) => {
			try {
				const days = parseDays(args);
				if (!ctx.hasUI) {
					ctx.ui.notify(t("usage.requiresUI"), "warning");
					return;
				}
				if (!job || job.complete) {
					job = new UsageJob(
						new UsageLedger(root),
						start(ctx).then(async () => {
							sampleEphemeral(ctx);
							await sampledWrites;
							await recorder?.flush();
						}),
						(timeZone) => history.collect(ctx.sessionManager, timeZone),
					);
					ui.watch(job, ctx);
				}
				await ui.show(job, ctx, days);
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});
}
