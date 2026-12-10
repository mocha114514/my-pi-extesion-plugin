import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatCompactDuration } from "./shared/duration.ts";
import { getLocale, t } from "./shared/i18n/index.ts";
import { isPluginEnabled } from "./manager/preferences.ts";

export default function (pi: ExtensionAPI) {
	if (!isPluginEnabled("tps")) return;

	const emptyTotals = () => ({ elapsedMs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
	let pending: ReturnType<typeof emptyTotals> | undefined;

	pi.on("agent_start", () => {
		// Automatic retries start another agent loop before the run settles.
		pending ??= emptyTotals();
	});

	pi.on("message_end", ({ message }) => {
		if (!pending || message.role !== "assistant") return;
		const { durationMs, usage } = message;
		if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return;

		// Count only responses with a measured duration. Output already includes
		// any reasoning and image-output tokens reported by the provider.
		pending.elapsedMs += durationMs;
		pending.input += usage.input;
		pending.output += usage.output;
		pending.cacheRead += usage.cacheRead;
		pending.cacheWrite += usage.cacheWrite;
		pending.totalTokens += usage.totalTokens;
	});

	pi.on("agent_settled", (_event, ctx) => {
		const totals = pending;
		pending = undefined;
		if (!ctx.hasUI || !totals || totals.elapsedMs <= 0 || totals.output <= 0) return;

		const seconds = totals.elapsedMs / 1000;
		const locale = getLocale();
		ctx.ui.notify(t("tps.report", {
			tps: (totals.output / seconds).toFixed(1),
			output: totals.output.toLocaleString(locale),
			input: totals.input.toLocaleString(locale),
			cacheRead: totals.cacheRead.toLocaleString(locale),
			cacheWrite: totals.cacheWrite.toLocaleString(locale),
			total: totals.totalTokens.toLocaleString(locale),
			elapsed: seconds < 1 ? `${totals.elapsedMs}ms` : formatCompactDuration(seconds),
		}), "info");
	});
}
