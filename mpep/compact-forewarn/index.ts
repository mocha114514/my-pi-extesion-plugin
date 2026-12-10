import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { buildCompactionCompletedNotice, NativeCompactionContinuation } from "./continuation.ts";

/**
 * Compact Forewarn (/m-ask)
 *
 * Fires a forewarning before Pi's own auto-compaction kicks in. When the
 * estimated context usage crosses `contextWindow - reserveTokens - margin`
 * (margin defaults to 30000 tokens, adjustable via /m-ask), the extension
 * records one warning and adds a <system-reminder> to the conversation. Tool
 * runs receive it as steering; a finished text reply adds it to context
 * without starting another turn. The tool itself is NOT gated: the
 * model may call it at any time, ideally at clean milestones or major task
 * boundaries, and the forewarning simply nudges it to do so near the limit.
 * The forewarn flag resets as soon as Pi reports the compaction (manual,
 * threshold, or overflow), so the extension can warn again as usage climbs.
 *
 * The tool does not call `ctx.compact()` itself. That API always aborts an
 * active run first, and the aborted follow-up assistant message is what the
 * TUI paints as the red "Operation aborted" line. Instead the tool returns
 * `terminate: true`, which ends the run normally. Compaction starts later, from
 * `agent_settled`, when the run is already idle and abort is a no-op.
 */

const COMMAND = "m-ask";
const TOOL_NAME = "request_compaction";
const ENTRY_TYPE = "compact-forewarn";
const DEFAULT_MARGIN_TOKENS = 30_000;

/**
 * Cross-plugin slot: while a compaction request is queued and waiting for the
 * session to go idle, this flag is true. The subagent plugin reads it to
 * switch its completion notices to silent delivery (no triggerTurn), so a
 * doorbell cannot keep postponing the settle the queued compaction waits for.
 * (Plugins cannot import each other; a globalThis symbol is the established
 * channel in this suite.)
 */
export const PENDING_SLOT = Symbol.for("mpep.compact-forewarn.pending");
const sharedState = globalThis as unknown as Record<symbol, boolean | undefined>;

/**
 * The reminder is always English: it is an instruction for the model, not UI
 * copy, so it stays out of the i18n tables on purpose.
 */
function buildReminder(marginTokens: number, issuedAt: string): string {
	return [
		"<system-reminder>",
		"This is an automated notice injected by the local environment (compact-forewarn extension), not a message from the user.",
		`This notice was issued at ${issuedAt}. It stays in the conversation history. Once any compaction has completed, every copy of this notice with an earlier timestamp is OBSOLETE — never act on it again; only the newest notice matters.`,
		`A context compaction will trigger soon (approximately ${marginTokens.toLocaleString("en-US")} tokens remaining).`,
		"To keep a sudden compaction from splitting an atomic piece of work, please:",
		`1. If you see this notice while at a clean task boundary (an old task has ended, a new one is starting) or a milestone, call \`${TOOL_NAME}\` immediately before proceeding.`,
		"2. Take stock of the current situation and make a brief plan.",
		"3. Finish the locally coherent unit of work you are in the middle of, so nothing atomic gets cut in half.",
		`4. Before calling \`${TOOL_NAME}\`, state your completed progress and upcoming tasks in your response text, and pass upcoming tasks into the \`next_steps\` parameter of \`${TOOL_NAME}\`.`,
		`5. Proactively call \`${TOOL_NAME}\` by itself, with no other tool calls in that response. The turn ends after it returns. Once compaction finishes, you will be automatically resumed to continue your remaining work seamlessly.`,
		`If you are not in the middle of anything that needs continuity, call \`${TOOL_NAME}\` right away.`,
		"</system-reminder>",
	].join("\n");
}

export default function compactForewarn(pi: ExtensionAPI): void {
	if (!isPluginEnabled("compact-forewarn")) return;

	// Session-scoped state machine: disarmed -> armed (forewarn sent) -> disarmed
	// (compaction observed). `pending` means the model asked to compact and the
	// current run must stop. `compactionStarted` means ctx.compact() was issued
	// and has not settled yet, so a later agent_settled cannot start a second one.
	let armed = false;
	let pending = false;
	let compactionStarted = false;
	let pendingInstructions: string | undefined;
	let marginTokens = DEFAULT_MARGIN_TOKENS;
	let requestedCompactionAborted = false;
	const nativeContinuation = new NativeCompactionContinuation();

	const resetCompactionRequest = () => {
		pending = false;
		compactionStarted = false;
		pendingInstructions = undefined;
		sharedState[PENDING_SLOT] = false;
	};

	// Idle-only. agent_settled is emitted after the run flag is cleared, so
	// compact()'s internal abort does not cancel an assistant response.
	const startQueuedCompaction = (ctx: { isIdle(): boolean; compact: ExtensionContext["compact"] }) => {
		if (!pending || compactionStarted || !ctx.isIdle()) return;
		compactionStarted = true;
		requestedCompactionAborted = false;
		nativeContinuation.cancel();
		const customInstructions = pendingInstructions;
		pendingInstructions = undefined;
		try {
			ctx.compact({
				customInstructions,
				onComplete: () => {
					resetCompactionRequest();
					pi.sendUserMessage(
						buildCompactionCompletedNotice(new Date().toISOString()),
						{ deliverAs: "followUp" },
					);
				},
				onError: () => {
					resetCompactionRequest();
					// A cancelled compaction must not undo the user's interruption.
					if (requestedCompactionAborted) return;
					// The requesting run already terminated, so nothing would wake the
					// agent up otherwise (in practice it used to linger until some
					// unrelated notification happened to trigger a turn). Resume with a
					// failure notice so work continues and a later retry stays possible.
					pi.sendUserMessage(
						"[System Notice: The requested context compaction failed or was aborted, so no compaction took " +
							"place. Continue your work normally; you may call request_compaction again at the next clean " +
							"boundary if the forewarning is still relevant.]",
						{ deliverAs: "followUp" },
					);
				},
			});
		} catch {
			// A synchronous throw (e.g. no model selected) never reaches onError;
			// reset here or the pending flag would wedge the whole pipeline.
			resetCompactionRequest();
		}
	};

	pi.registerCommand(COMMAND, {
		description: t("forewarn.description"),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed.length === 0) {
				ctx.ui.notify(t("forewarn.current", { tokens: marginTokens.toLocaleString("en-US") }), "info");
				return;
			}
			const value = Number(trimmed);
			if (!Number.isInteger(value) || value <= 0) {
				ctx.ui.notify(t("forewarn.invalid"), "warning");
				return;
			}
			marginTokens = value;
			ctx.ui.notify(t("forewarn.set", { tokens: marginTokens.toLocaleString("en-US") }), "info");
		},
	});

	// User-visible marker. Custom entries never enter the LLM context; this is
	// display-only and folds away with the rest of the transcript.
	pi.registerEntryRenderer(ENTRY_TYPE, (_entry, _options, theme) => {
		return new Text(theme.fg("warning", `… ${t("forewarn.asking")}`), 0, 0);
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: "Request Compaction",
		description:
			"Trigger context compaction. Callable at any time; prefer clean boundaries such as completed milestones " +
			"or major task nodes, so compaction never splits an atomic piece of work. When the environment issues " +
			"a compaction forewarning (<system-reminder> about the approaching context limit), wrap up and call this " +
			"promptly. Call this tool by itself. It ends the current turn; compaction starts after the run goes idle, " +
			"and you will be resumed once compaction finishes.",
		promptSnippet: "trigger context compaction at a clean task boundary or milestone, or promptly when the forewarning asks you to wrap up",
		promptGuidelines: [
			"Call request_compaction alone, as the last action of the turn. It ends the turn; do not pair it with other tool calls.",
		],
		parameters: Type.Object({
			next_steps: Type.Optional(
				Type.String({
					description:
						"Brief summary of remaining tasks and upcoming plans to preserve into the compaction summary and resume afterwards.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			if (pending) {
				// Same-batch duplicates must also terminate. One non-terminating
				// result keeps the whole batch alive and the run continues.
				return {
					content: [{ type: "text", text: "Compaction was already requested and is still in progress. No action needed." }],
					details: {},
					terminate: true,
				};
			}
			pending = true;
			// Published for the subagent plugin: from here until the compaction
			// settles, notices must not ring the doorbell (see PENDING_SLOT).
			sharedState[PENDING_SLOT] = true;

			const nextSteps = (params as { next_steps?: string }).next_steps?.trim();
			pendingInstructions = nextSteps
				? `Prioritize preserving the current progress and these remaining tasks: ${nextSteps}`
				: undefined;

			return {
				content: [{
					type: "text",
					text: "Compaction is queued. This turn ends now. Context will be compacted once the run is idle, " +
						"and you will then be resumed to continue your work.",
				}],
				details: {},
				terminate: true,
			};
		},
	});

	pi.on("session_start", () => {
		armed = false;
		requestedCompactionAborted = false;
		resetCompactionRequest();
		nativeContinuation.reset();
	});

	pi.on("agent_start", () => {
		nativeContinuation.cancel();
	});
	pi.on("message_start", (event) => {
		if (event.message.role === "user" || event.message.role === "assistant") {
			nativeContinuation.cancel();
		}
	});
	pi.on("input", (event) => nativeContinuation.handleInput(event.source, event.text));
	pi.on("turn_end", (event, ctx) => {
		// Observe the raw completed response even if a later boundary handler
		// omits it. Length is a continuation signal, not a cleanup condition.
		nativeContinuation.recordTurn(event.message, TOOL_NAME);
		if (event.message.role !== "assistant") return;

		// Pi persists the whole tool batch before turn_end. Earlier per-tool
		// execution events can see a usage estimate that omits those results.
		if (event.toolResults.length > 0) {
			checkForewarning(ctx, true);
		} else if (event.message.stopReason === "stop" &&
			!event.message.content.some((block) => block.type === "toolCall")) {
			checkForewarning(ctx, false);
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) {
			nativeContinuation.cancel();
			resetCompactionRequest();
			return;
		}
		if (pending) {
			startQueuedCompaction(ctx);
			return;
		}
		const notice = nativeContinuation.takeNoticeAtSettlement({
			aborted: event.aborted,
			idle: ctx.isIdle(),
			hasPendingMessages: ctx.hasPendingMessages(),
		}, new Date().toISOString());
		if (notice) pi.sendUserMessage(notice, { deliverAs: "followUp" });
	});

	function checkForewarning(ctx: ExtensionContext, steer: boolean): void {
		if (armed || pending) return;
		const usage = ctx.getContextUsage();
		// tokens is null right after a compaction, before the next LLM response.
		if (!usage || usage.tokens === null) return;

		// The effective settings already exclude untrusted project settings.
		// Reuse Pi's resolver for validation, model overrides, and defaults;
		// inMemory does not consult project settings or the trust store on disk.
		const settings = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);
		if (!settings.enabled) return;
		const autoThreshold = usage.contextWindow - settings.reserveTokens;
		const warningThreshold = autoThreshold - marginTokens;
		if (warningThreshold <= 0 || usage.tokens <= warningThreshold || usage.tokens > autoThreshold) return;

		armed = true;
		pi.appendEntry(ENTRY_TYPE, { tokens: usage.tokens, contextWindow: usage.contextWindow });
		pi.sendMessage(
			{
				customType: "compact-forewarn-reminder",
				content: buildReminder(marginTokens, new Date().toISOString()),
				display: false,
			},
			steer ? { deliverAs: "steer" } : { triggerTurn: false },
		);
	}

	// Any successful compaction (ours, /compact, threshold, or overflow) resets
	// the forewarn flag so the extension can warn again as usage climbs back up.
	// Failure and cancellation leave `armed` unchanged.
	pi.on("session_compact", (event) => {
		// Native compaction can preempt a queued request before ctx.compact()
		// starts; capture that case before clearing the cross-plugin slot.
		const requestQueued = pending && !compactionStarted;
		nativeContinuation.observeCompaction({
			id: event.compactionEntry.id,
			reason: event.reason,
			willRetry: event.willRetry,
		}, requestQueued);
		armed = false;
		resetCompactionRequest();
	});
	pi.on("session_compact_failed", (event) => {
		nativeContinuation.cancel();
		// Pi reports ctx.compact() as manual and emits this event before onError.
		// Let that callback clear our request and suppress its follow-up on abort.
		if (compactionStarted && event.reason === "manual") {
			requestedCompactionAborted = event.aborted;
			return;
		}
		// A failed native compaction did not fulfill a queued request. Keep its
		// instructions and pending slot until settlement unless Pi cancelled it.
		if (event.aborted) resetCompactionRequest();
	});
}
