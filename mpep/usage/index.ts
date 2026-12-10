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
import { SessionUsageHistory, SessionUsageRecorder } from "./session-usage.ts";
import { UsageJob, UsageUI } from "./ui.ts";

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
	const history = new SessionUsageHistory();
	const samples = new SessionUsageRecorder();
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

	const sampleEntries = (ctx: ExtensionContext): Promise<void> => {
		if (stopped) return sampledWrites;
		sampledWrites = samples.record(ctx.sessionManager, async (row) => {
			await start(ctx);
			if (!recorder) throw new Error("Usage recorder did not start");
			await recorder.append(row);
		}).catch((error) => {
			ctx.ui.notify(t("usage.recordFailed", { error: String(error) }), "error");
		});
		return sampledWrites;
	};

	pi.on("session_start", async (_event, ctx) => {
		// Snapshot before asynchronous startup so entries already in a resumed file are not billed again.
		samples.observe(ctx.sessionManager);
		try {
			await start(ctx);
			clearInterval(sampling);
			await sampleEntries(ctx);
			if (!ctx.sessionManager.getSessionFile()) {
				// Standalone usage, such as cache warming, may be appended while the session is idle.
				sampling = setInterval(() => { void sampleEntries(ctx); }, 1000);
				sampling.unref();
			}
		} catch (error) {
			ctx.ui.notify(t("usage.initFailed", { error: String(error) }), "error");
		}
	});

	// At turn_end Pi has persisted all finalized messages. Compaction and tree
	// events only trigger a scan, since their payload need not identify the new entry.
	pi.on("turn_end", (_event, ctx) => sampleEntries(ctx));
	pi.on("agent_settled", (_event, ctx) => sampleEntries(ctx));
	pi.on("session_compact", (_event, ctx) => sampleEntries(ctx));
	pi.on("session_tree", (_event, ctx) => sampleEntries(ctx));

	pi.on("session_shutdown", async (_event, ctx) => {
		clearInterval(sampling);
		const finalWrite = sampleEntries(ctx);
		stopped = true;
		ui.dispose();
		await starting?.catch(() => {});
		await finalWrite;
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
				if (ctx.mode !== "tui" || !ctx.hasUI) {
					ctx.ui.notify(t("usage.requiresUI"), "warning");
					return;
				}
				const days = parseDays(args);
				if (!job || job.complete) {
					job = new UsageJob(
						new UsageLedger(root),
						start(ctx).then(async () => {
							await sampleEntries(ctx);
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
