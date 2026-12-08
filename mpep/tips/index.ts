import { join } from "node:path";
import {
	SettingsManager,
	type ContextEvent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import {
	addTip,
	applyTemplates,
	emptyState,
	parseTipsState,
	removeTip,
	updateTip,
	type TipsState,
	type LoadedTemplate,
} from "./model.ts";
import { openTipsPanel } from "./panel.ts";
import { readTemplate, selectTemplates } from "./templates.ts";

/**
 * Session-level reminders, managed by the AI tool or the /m-tips panel.
 * Template entries are read-only; session entries are editable. Full immutable
 * snapshots preserve session tips and source provenance across reload, resume,
 * and compaction. Templates are re-matched automatically, never written back.
 *
 * Delivery is passive: session start, model changes, /m-tips edits, and branch
 * switches stage updates locally and flush right before the user's next prompt
 * (on `input` when idle, so the reminder lands before the user entry in the
 * session tree rather than trailing it). Mid-turn tool edits, 25% / 50% / 75%
 * compaction-window milestones, and compaction send a reminder immediately
 * without triggering an extra agent turn.
 */

const COMMAND = "m-tips";
const TOOL_NAME = "tips";
// Keep the entry type stable so existing sessions remain discoverable; data is versioned separately.
const ENTRY_TYPE = "mpep.tips.state.v1";
const REMINDER_TYPE = "tips-reminder";
const REMINDER_SECTION_HEADER = "Session reminders (tips):";
const REMINDER_FOOTER =
	"Manage session-owned reminders with the `tips` tool (add / list / update / remove) only when the user asks. Template reminders are read-only and automatically matched by startup directory and provider/model ID. Use /m-tips to view them or edit session reminders.";
const MILESTONES = [0.25, 0.5, 0.75] as const;

// Reload-safe singleton: Pi re-evaluates extension factories on /reload, so
// the previous installation must dispose itself before the new one binds.
const SLOT = Symbol.for("mpep.tips.dispose.v1");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;

/** Render the canonical reminder list section shared between emission and branch comparison. */
function renderTipsSection(state: TipsState): string {
	const lines = state.tips.length > 0
		? state.tips.map(tip => `${tip.id}. ${tip.source === "template" ? "[template, read-only] " : ""}${tip.content}`)
		: ["No tips remain in this session. All tips in earlier notices are withdrawn."];
	return `${REMINDER_SECTION_HEADER}\n${lines.join("\n")}`;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } =>
			typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string",
		)
		.map(part => part.text)
		.join("");
}

/** Extract the reminder list block from a persisted custom_message for branch parity checks. */
function extractTipsSection(content: unknown): string | null {
	const text = contentToText(content);
	const start = text.indexOf(REMINDER_SECTION_HEADER);
	if (start < 0) return null;
	const footerIndex = text.indexOf(`\n\n${REMINDER_FOOTER}`, start);
	const endIndex = footerIndex >= 0 ? footerIndex : text.indexOf("\n</system-reminder>", start);
	return (endIndex >= 0 ? text.slice(start, endIndex) : text.slice(start)).trim();
}

/** Model-facing reminder text: always English, it is an instruction, not UI copy. */
function buildReminder(state: TipsState, reason: string, issuedAt: string): string {
	return [
		"<system-reminder>",
		"This is an automated notice injected by the local environment (tips extension), not a message from the user. It is passive background information: do NOT treat it as a new task and do NOT reply to it; simply keep the following session-level reminders in mind for the rest of this session.",
		`This notice was issued at ${issuedAt}. If any earlier copy of this tips reminder exists in the conversation history, that copy is OBSOLETE — only this newest copy reflects the current reminders.`,
		`Reason for this notice: ${reason}.`,
		"",
		renderTipsSection(state),
		"",
		REMINDER_FOOTER,
		"</system-reminder>",
	].join("\n");
}

/** Include provenance so the model can choose editable IDs without guessing. */
function formatTips(state: TipsState): string {
	if (state.tips.length === 0) return "No tips recorded for this session yet.";
	return state.tips.map(tip =>
		`${tip.id}. [${tip.source === "template" ? `read-only: ${tip.template}` : "session"}] ${tip.content}`,
	).join("\n");
}

const TipsParams = Type.Object({
	action: Type.Union([
		Type.Literal("add"),
		Type.Literal("list"),
		Type.Literal("update"),
		Type.Literal("remove"),
	], { description: "add: record a new reminder; list: show all; update: rewrite one by id; remove: delete one by id" }),
	id: Type.Optional(Type.Number({ description: "Tip id, required for update and remove" })),
	content: Type.Optional(Type.String({ description: "Reminder text, required for add and update" })),
});
type TipsArgs = Static<typeof TipsParams>;
type TipsReminder = Extract<ContextEvent["messages"][number], { role: "custom" }>;

export default function tipsExtension(pi: ExtensionAPI): void {
	installations[SLOT]?.();
	if (!isPluginEnabled("tips")) return;
	let active = true;
	let sessionId: string | undefined;
	let state: TipsState = emptyState();
	let currentModel: string | undefined;
	// Pending reminder reason for idle-time changes (session start, model switch, /m-tips);
	// flushed on the next before_agent_start so rapid pre-prompt changes coalesce into one notice.
	let pendingReason: string | null = null;
	let retryReminder: TipsReminder | undefined;
	const listeners = new Set<() => void>();
	const notifyPanels = () => {
		for (const listener of listeners) listener();
	};
	const modelKey = (model: ExtensionContext["model"]) => model ? `${model.provider}/${model.id}` : undefined;
	// Milestones already fired since the last compaction (or session start).
	const firedMilestones = new Set<number>();

	const templateDirectory = join(getCacheDir(), "tips");
	const persist = () => pi.appendEntry(ENTRY_TYPE, state);

	/** Invalid files are reported independently so a valid source remains usable. */
	const resolveTemplates = (ctx: ExtensionContext, model: string | undefined): TipsState => {
		const loaded: LoadedTemplate[] = [];
		try {
			const selection = selectTemplates(templateDirectory, ctx.cwd, model);
			for (const error of selection.errors) {
				ctx.ui.notify(t("tips.templateError", { error: `${error.filename}: ${error.message}` }), "warning");
			}
			for (const conflict of selection.conflicts) {
				ctx.ui.notify(t("tips.templateConflict", {
					kind: conflict.kind,
					target: conflict.target,
					files: conflict.filenames.join(", "),
				}), "error");
			}
			for (const source of selection.templates) {
				try {
					loaded.push({ ...source, contents: readTemplate(templateDirectory, source.filename) });
				} catch (error) {
					ctx.ui.notify(t("tips.templateError", { error: `${source.filename}: ${String(error)}` }), "warning");
				}
			}
		} catch (error) {
			ctx.ui.notify(t("tips.templateError", { error: String(error) }), "warning");
		}
		// Never retain a previous model's template when the new selection is empty or invalid.
		return applyTemplates(state, loaded);
	};

	/** Restore session-owned entries, then resolve sources against the current environment. */
	const bind = (ctx: ExtensionContext, model = ctx.model): boolean => {
		sessionId = ctx.sessionManager.getSessionId();
		currentModel = modelKey(model);
		retryReminder = undefined;
		firedMilestones.clear();
		state = emptyState();
		const entry = ctx.sessionManager.getEntries().findLast(candidate =>
			candidate.type === "custom" && candidate.customType === ENTRY_TYPE,
		);
		let migrated = false;
		if (entry?.type === "custom") {
			try {
				state = parseTipsState(entry.data);
				migrated = (entry.data as { version?: number }).version !== 3;
			} catch {
				ctx.ui.notify(t("tips.restoreError"), "warning");
			}
		}
		const previous = state;
		state = resolveTemplates(ctx, currentModel);
		if (!entry || migrated || state !== previous) persist();
		notifyPanels();
		// A changed resume must also withdraw old reminders when the new set is empty.
		return entry ? migrated || state !== previous : state.tips.length > 0;
	};

	const ensureBound = (ctx: ExtensionContext) => {
		if (!active) throw new Error("The tips extension is no longer active.");
		if (sessionId !== ctx.sessionManager.getSessionId()) {
			pendingReason = null;
			if (bind(ctx)) pendingReason = "Tips templates were automatically matched";
		}
	};

	const activeBranchSlice = (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch();
		const lastCompaction = branch.findLastIndex(entry => entry.type === "compaction");
		return lastCompaction >= 0 ? branch.slice(lastCompaction + 1) : branch;
	};

	const hasInjectedReminder = (ctx: ExtensionContext): boolean =>
		activeBranchSlice(ctx).some(
			candidate => candidate.type === "custom_message" && candidate.customType === REMINDER_TYPE,
		);

	/**
	 * Direct delivery path for mid-run updates, milestones, and compaction.
	 * triggerTurn: false appends to the session tree WITHOUT starting a turn.
	 */
	const injectReminder = (reason: string, includeEmpty = false) => {
		if (state.tips.length === 0 && !includeEmpty) return;
		const reminder: TipsReminder = {
			role: "custom",
			customType: REMINDER_TYPE,
			content: buildReminder(state, reason, new Date().toISOString()),
			display: false,
			timestamp: Date.now(),
		};
		pi.sendMessage(reminder, { triggerTurn: false });
		return reminder;
	};

	/** Persist a new snapshot and notify open panels before delivering or staging a notice. */
	const commitState = (next: TipsState) => {
		pi.appendEntry(ENTRY_TYPE, next);
		state = next;
		notifyPanels();
	};

	/** Persist and deliver immediately (used by the AI tool mid-turn). */
	const commit = (next: TipsState, reason: string) => {
		commitState(next);
		pendingReason = null;
		// An empty update must explicitly invalidate reminders already present in context.
		injectReminder(reason, true);
	};

	/** Persist and defer context injection until the user submits the next prompt. */
	const stageCommit = (next: TipsState, reason: string) => {
		commitState(next);
		pendingReason = reason;
	};

	const checkMilestones = (ctx: ExtensionContext) => {
		const usage = ctx.getContextUsage();
		// tokens is null right after a compaction until the next LLM response.
		if (!usage || usage.tokens === null) return;
		// The live snapshot already excludes untrusted project settings. Reuse Pi's
		// resolver for model overrides and defaults without opening any settings files.
		const settings = SettingsManager.inMemory({ compaction: pi.getSettings().compaction });
		const effectiveWindow = usage.contextWindow - settings.getCompactionReserveTokens(ctx.model);
		if (effectiveWindow <= 0) return;
		const ratio = usage.tokens / effectiveWindow;
		const crossed = MILESTONES.filter(m => ratio >= m && !firedMilestones.has(m));
		if (crossed.length === 0) return;
		for (const m of crossed) firedMilestones.add(m);
		const percent = Math.round(crossed[crossed.length - 1] * 100);
		injectReminder(
			`Context usage has reached about ${percent}% of the configured context window ` +
			`(${usage.tokens.toLocaleString("en-US")} / ${effectiveWindow.toLocaleString("en-US")} tokens)`,
		);
	};

	pi.registerTool({
		name: TOOL_NAME,
		label: "Tips",
		description:
			"Manage session-level reminders that stay in effect for the whole session. " +
			"IMPORTANT: only call this tool when the user explicitly asks you to record " +
			"certain points or items into tips; by default you must NOT call it on your " +
			"own initiative. " +
			"When the user asks, use this to record durable notes (e.g. \"do not over-test\", " +
			"\"always summarize in Chinese\") that must survive context compaction. " +
			"The tips extension re-injects all current reminders into your context at 25% / 50% / 75% " +
			"of the compaction window and right after every successful compaction, so they are never forgotten. " +
			"Template-imported tips are read-only: update/remove can only change session-owned tips. " +
			"Templates are matched automatically by startup directory and provider/model ID. The user can view them or edit session tips via /m-tips.",
		parameters: TipsParams,
		async execute(_toolCallId, args: TipsArgs, _signal, _onUpdate, ctx) {
			ensureBound(ctx);
			switch (args.action) {
				case "add": {
					const next = addTip(state, args.content ?? "");
					const tip = next.tips[next.tips.length - 1];
					commit(next, "A session tip was added at the user's request");
					return {
						content: [{ type: "text", text: `Tip #${tip.id} recorded.\n\n${formatTips(state)}` }],
						details: { tip, tips: state.tips },
					};
				}
				case "list":
					return {
						content: [{ type: "text", text: formatTips(state) }],
						details: { tips: state.tips, templates: state.templates },
					};
				case "update": {
					if (args.id === undefined) throw new Error("tips update requires an id");
					commit(updateTip(state, args.id, args.content ?? ""), "A session tip was updated at the user's request");
					const tip = state.tips.find(candidate => candidate.id === args.id)!;
					return {
						content: [{ type: "text", text: `Tip #${tip.id} updated.\n\n${formatTips(state)}` }],
						details: { tip, tips: state.tips },
					};
				}
				case "remove": {
					if (args.id === undefined) throw new Error("tips remove requires an id");
					const tip = state.tips.find(candidate => candidate.id === args.id);
					commit(removeTip(state, args.id), "A session tip was removed at the user's request");
					return {
						content: [{ type: "text", text: `Tip #${args.id} removed.\n\n${formatTips(state)}` }],
						details: { removed: tip, tips: state.tips },
					};
				}
			}
		},
		renderCall: (args, theme) =>
			new Text(theme.fg("accent", `tips · ${args.action}${args.id !== undefined ? ` #${args.id}` : ""}`), 0, 0),
	});

	pi.registerCommand(COMMAND, {
		description: t("tips.command"),
		async handler(_args, ctx) {
			ensureBound(ctx);
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify(t("tips.uiRequired"), "warning");
				return;
			}
			const owner = sessionId;
			const isCurrent = () => active && sessionId === owner && ctx.sessionManager.getSessionId() === owner;
			const requireCurrent = () => {
				if (!isCurrent()) throw new Error("This tips panel belongs to an inactive session");
			};
			await openTipsPanel(ctx, {
				getState: () => state,
				isActive: isCurrent,
				subscribe: listener => {
					listeners.add(listener);
					return () => { listeners.delete(listener); };
				},
				add: content => {
					requireCurrent();
					stageCommit(addTip(state, content), "The user added a session tip through /m-tips");
				},
				update: (id, content) => {
					requireCurrent();
					stageCommit(updateTip(state, id, content), "The user edited a session tip through /m-tips");
				},
				remove: id => {
					requireCurrent();
					stageCommit(removeTip(state, id), "The user removed a session tip through /m-tips");
				},
			});
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (!active) return;
		pendingReason = null;
		if (bind(ctx)) {
			pendingReason = "This is the session-start reminder: tips templates were automatically matched";
		}
	});
	pi.on("model_select", (event, ctx) => {
		if (!active) return;
		// Use the event payload: during restore, ctx.model can still describe the old model.
		if (sessionId !== ctx.sessionManager.getSessionId()) {
			pendingReason = null;
			if (bind(ctx, event.model)) {
				pendingReason = "Tips templates were automatically matched for the selected model";
			}
			return;
		}
		const selectedModel = modelKey(event.model);
		if (selectedModel === currentModel) return;
		const next = resolveTemplates(ctx, selectedModel);
		if (next !== state) {
			stageCommit(next, "The model changed; tips templates were automatically re-matched");
		}
		currentModel = selectedModel;
	});
	pi.on("input", (event, ctx) => {
		if (!active) return;
		// When idle, inject ahead of the upcoming user entry so /tree navigation
		// never finds tips-reminder trailing the user message.
		if (event.streamingBehavior || !ctx.isIdle()) return;
		ensureBound(ctx);
		if (!pendingReason) return;
		const reason = pendingReason;
		pendingReason = null;
		// Never emit a withdrawal notice if this branch has never received a tips reminder.
		if (state.tips.length === 0 && !hasInjectedReminder(ctx)) return;
		injectReminder(reason, true);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		if (!active) return;
		ensureBound(ctx);
		if (!pendingReason) return;
		const reason = pendingReason;
		pendingReason = null;
		// Never emit a withdrawal notice if this branch has never received a tips reminder.
		if (state.tips.length === 0 && !hasInjectedReminder(ctx)) return;
		return {
			message: {
				customType: REMINDER_TYPE,
				content: buildReminder(state, reason, new Date().toISOString()),
				display: false,
			},
		};
	});
	pi.on("session_tree", (_event, ctx) => {
		if (!active) return;
		retryReminder = undefined;
		ensureBound(ctx);
		const activeEntries = activeBranchSlice(ctx);
		const latestReminder = activeEntries.findLast(
			entry => entry.type === "custom_message" && entry.customType === REMINDER_TYPE,
		);
		if (!latestReminder || latestReminder.type !== "custom_message") {
			// Crossing back past the only reminder leaves the branch without one.
			if (state.tips.length > 0) {
				pendingReason ??= "Tips reminders were staged for this session branch";
			} else {
				pendingReason = null;
			}
			return;
		}
		if (extractTipsSection(latestReminder.content) !== renderTipsSection(state)) {
			// Crossing back past a newer reminder leaves stale tips on this branch.
			pendingReason ??= "Session tips differ from the latest reminder on this branch";
		} else {
			pendingReason = null;
		}
	});
	pi.on("session_shutdown", () => {
		// A session switch can reuse this extension instance; drop the old binding
		// without disabling the next session_start. Reload's factory owns dispose.
		sessionId = undefined;
		currentModel = undefined;
		pendingReason = null;
		retryReminder = undefined;
		state = emptyState();
		firedMilestones.clear();
		notifyPanels();
	});
	pi.on("tool_execution_end", (_event, ctx) => {
		if (!active) return;
		ensureBound(ctx);
		checkMilestones(ctx);
	});
	pi.on("session_compact", (event, ctx) => {
		if (!active) return;
		ensureBound(ctx);
		firedMilestones.clear();
		pendingReason = null;
		const reminder = injectReminder("This is the post-compaction reminder: the context was just compacted");
		// Pi queues passive messages while streaming, but an overflow retry can
		// request the model before it flushes that queue. Bridge the same notice
		// into those requests without starting a turn or rewriting history.
		retryReminder = event.willRetry ? reminder : undefined;
	});
	pi.on("context", (event, ctx) => {
		const reminder = retryReminder;
		if (!active || !reminder || sessionId !== ctx.sessionManager.getSessionId()) return;
		if (event.messages.some(message => message.role === "custom" &&
			message.customType === reminder.customType && message.content === reminder.content)) return;
		return { messages: [...event.messages, reminder] };
	});
	pi.on("agent_settled", () => { retryReminder = undefined; });

	const dispose = () => {
		if (!active) return;
		active = false;
		pendingReason = null;
		notifyPanels();
		listeners.clear();
		if (installations[SLOT] === dispose) delete installations[SLOT];
	};
	installations[SLOT] = dispose;
}
