import type { ExtensionAPI, MessageEndEvent, SessionCompactFailedEvent } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { formatCompactDuration } from "../shared/duration.ts";
import { t } from "../shared/i18n/index.ts";
import { notifyTurnComplete } from "./notify.ts";
import { ensureBubbleSound } from "./sound.ts";

const PLUGIN_ID = "turn-notify";
const CHRISTINA_WORKER_ENV = "MPEP_CHRISTINA_WORKER";

/**
 * Cross-plugin slot published by compact-forewarn while a compaction request is
 * queued and waiting for the session to go idle (plugins cannot import each
 * other, so a globalThis symbol is the established channel). Read-only here: this
 * plugin never sets or clears it.
 */
const COMPACT_PENDING_SLOT = Symbol.for("mpep.compact-forewarn.pending");

/**
 * Agent lifecycle handler pair, with the notifier injected for testability.
 * The elapsed time is measured from the first agent_start and reported only
 * when Pi has no retry, compaction retry, or queued follow-up left to run.
 */
export function createTurnNotify(
	notify: (title: string, body: string, soundPath?: string) => void,
) {
	let startMs: number | null = null;
	let outcome: "completed" | "failed" | "aborted" | undefined;
	return {
		agentStart() {
			// Retries can emit another agent_start before agent_settled. Keep the original clock.
			startMs ??= Date.now();
		},
		messageEnd({ message }: MessageEndEvent) {
			if (message.role !== "assistant") return;
			// The latest response wins: a successful retry replaces the earlier failure.
			switch (message.stopReason) {
				case "error": outcome = "failed"; break;
				case "aborted": outcome = "aborted"; break;
				case "pending":
				case "deferred": outcome = undefined; break;
				default: outcome = "completed";
			}
		},
		compactionFailed(event: SessionCompactFailedEvent) {
			// An overflow recovery can fail after the last assistant message.
			if (startMs === null || event.reason !== "overflow") return;
			if (event.aborted) outcome = "aborted";
			else if (event.errorMessage) outcome = "failed";
		},
		agentSettled(aborted = false) {
			// Cancellation wins even if compaction is queued. Never carry it into the next run.
			if (aborted || outcome === "aborted") {
				startMs = null;
				outcome = undefined;
				return;
			}
			// The compaction extension will resume the work in a new run. Keep its
			// original clock, but don't let this run's result stand in for the next reply.
			if ((globalThis as unknown as Record<symbol, boolean | undefined>)[COMPACT_PENDING_SLOT]) {
				outcome = undefined;
				return;
			}
			const seconds = startMs === null ? null : (Date.now() - startMs) / 1000;
			const result = outcome;
			startMs = null;
			outcome = undefined;
			if (result === undefined) return;

			const body = seconds === null
				? t(result === "failed" ? "turnNotify.failed" : "turnNotify.body")
				: t(result === "failed" ? "turnNotify.failedWithSeconds" : "turnNotify.bodyWithSeconds", {
					elapsed: formatCompactDuration(seconds),
				});
			// Synthesized bubble chime from the cache; undefined falls back to system sounds.
			notify(t("turnNotify.title"), body, ensureBubbleSound());
		},
	};
}

/**
 * Pops up a native system notification with a sound after the full agent run
 * settles. agent_end can fire before automatic retries or compaction retries,
 * so it must not trigger the completion notification.
 */
export default function turnNotify(pi: ExtensionAPI): void {
	// Suppress desktop notifications/sounds inside a background Christina worker so
	// only the foreground Christina session chimes when reporting back to the user.
	if (process.env[CHRISTINA_WORKER_ENV] === "1") return;
	if (!isPluginEnabled(PLUGIN_ID)) return;
	const handler = createTurnNotify(notifyTurnComplete);
	pi.on("agent_start", handler.agentStart);
	pi.on("message_end", handler.messageEnd);
	pi.on("session_compact_failed", handler.compactionFailed);
	pi.on("agent_settled", (event) => {
		handler.agentSettled(event.aborted);
	});
}
