import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const REQUEST_COMPACTION = "request_compaction";

export interface SubagentNoticeGuard {
	key: string;
	isLive(): boolean;
}

type Notice = { content: string; guard?: SubagentNoticeGuard };

/** One notice queue per extension runner; no process-wide compaction state. */
export function installSubagentNotices(
	pi: Pick<ExtensionAPI, "on" | "sendMessage">,
	getContext: () => Pick<ExtensionContext, "isIdle"> | undefined,
) {
	const checkingCalls = new Set<string>();
	let compactionQueued = false;
	let compactionInFlight = false;
	const held = new Map<string | symbol, Notice>();
	let settlementTimer: ReturnType<typeof setTimeout> | undefined;

	const send = (content: string) => {
		try {
			pi.sendMessage(
				{ customType: "mpep-subagent-notice", display: false, content },
				compactionQueued ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
			);
		} catch {
			// An invalidated extension context cannot send. The mailbox remains discoverable.
		}
	};

	const flush = () => {
		if (compactionInFlight || checkingCalls.size || !held.size || !getContext()) return;
		const notices = [...held.values()];
		held.clear();
		const live = notices.filter(notice => !notice.guard || notice.guard.isLive());
		if (live.length) send(live.map(notice => notice.content).join("\n"));
	};

	const queue = (content: string, guard?: SubagentNoticeGuard) => {
		if (!getContext() || (guard && !guard.isLive())) return;
		if (compactionInFlight || checkingCalls.size) {
			// A recovered ownership notice replaces an undelivered earlier notice for
			// the same request. Recheck cancellation/decision at the point of delivery.
			held.set(guard?.key ?? Symbol(), { content, guard });
			return;
		}
		send(content);
	};

	// Pi emits start before the tool hook/execute and end after the result, while
	// the run is still active. Hold notices in that gap: a steer can extend even
	// a terminating turn, but a silent message enters history at turn_end without
	// keeping the run alive. Blocked/failed calls do not confirm a request.
	pi.on("tool_execution_start", event => {
		if (event.toolName === REQUEST_COMPACTION) checkingCalls.add(event.toolCallId);
	});
	pi.on("tool_execution_end", event => {
		if (event.toolName !== REQUEST_COMPACTION || !checkingCalls.delete(event.toolCallId)) return;
		if (!event.isError && event.result?.terminate === true) compactionQueued = true;
		flush();
	});
	pi.on("agent_settled", event => {
		checkingCalls.clear();
		if ("aborted" in event && event.aborted === true) compactionQueued = false;
		// Forewarn starts its queued compaction in its own agent_settled handler.
		// Do not clear a successful request at this moment, regardless of hook order.
		flush();
	});

	const stopProbe = () => {
		if (settlementTimer !== undefined) clearTimeout(settlementTimer);
		settlementTimer = undefined;
	};
	pi.on("session_before_compact", () => {
		// The custom-message trigger path does not check isCompacting. Starting a
		// run here would also let the compaction-end rebuild erase its streaming UI.
		compactionInFlight = true;
		stopProbe();
	});
	const probeSettlement = () => {
		settlementTimer = undefined;
		const context = getContext();
		if (!context) return;
		if (!context.isIdle()) {
			// The terminal event can precede controller teardown. Only an idle
			// context or an actual resumed run is evidence that sending is safe.
			settlementTimer = setTimeout(probeSettlement, 250);
			settlementTimer.unref?.();
			return;
		}
		compactionInFlight = false;
		flush();
	};
	const finishCompaction = () => {
		// A native compaction can preempt a request, and a manual request can
		// fail before session_before_compact (for example, too little history).
		compactionQueued = false;
		if (!compactionInFlight || settlementTimer !== undefined) return;
		settlementTimer = setTimeout(probeSettlement, 0);
		settlementTimer.unref?.();
	};
	pi.on("session_compact", finishCompaction);
	pi.on("session_compact_failed", finishCompaction);
	const flushOnResumedTurn = () => {
		if (settlementTimer === undefined) return;
		stopProbe();
		compactionInFlight = false;
		flush();
	};
	pi.on("agent_start", flushOnResumedTurn);
	pi.on("turn_start", flushOnResumedTurn);

	const clear = () => {
		stopProbe();
		checkingCalls.clear();
		compactionQueued = false;
		compactionInFlight = false;
		held.clear();
	};
	return { queue, clear };
}
