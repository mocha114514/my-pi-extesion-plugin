/**
 * Christina Mode MPEP extension.
 *
 * Transforms an interactive TUI Pi session into a human-friendly christina &
 * translation front end supervising a roster of independent `pi --mode rpc` workers.
 *
 * Key behavior:
 *   - Inactive in headless print/RPC modes and inside the spawned worker itself
 *     (`MPEP_CHRISTINA_WORKER=1`).
 *   - Reads `mpep-cache/christina-mode/christina-mode.md` once per session start / reload.
 *   - Appends static `<christina-mode>` instructions to the foreground system prompt
 *     without invalidating prompt caching.
 *   - Injects passive `<christina-mode-remind>` notices at configured effective
 *     compaction-window percentage milestones and after compaction.
 *   - Automatically starts (or resumes in idle standby) the symbiotic worker on
 *     session start, hands live instances across reload, and reaps them on shutdown.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { buildReminderMilestones, loadChristinaConfig, type ChristinaConfig } from "./config.ts";
import { FleetSession, refreshFleetWorker } from "./fleet-session.ts";
import {
	LAUNCH_CWD, adoptRetainedFleet, attachGlobalSignalHandlers, claimForeground, clearParkedFleets, departingHandoffs,
	forgetForegroundArchive, forgetHandoff, foregroundStorageKey, getSharedLifecycle, matchesForeground,
	maybeDetachGlobalSignalHandlers, parkedForeground, parkFleet, pendingFleetHandoff, pendingForegroundStop,
	purgePreservedEphemeralKeys, releaseForeground, retireFleet, suspendForeground, waitForForegroundStop,
	watchPausedForeground, type ForegroundOwner, type ParkedFleet,
} from "./foreground-lifecycle.ts";
import {
	getNormalizedSessionFallback, isCurrentBranchUnsafeLegacy, readSessionLeaf, readSessionChristinaState,
	recordUnsafeLegacyLeafId, resolveInitialChristinaEnabled, SESSION_STATE_ENTRY, type SessionChristinaStateEntry,
} from "./foreground-session-state.ts";
import { observeLegacyPrompt } from "./legacy-prompt-gate.ts";
import { ChristinaModePanel, type ChristinaModePanelOptions } from "./panel.ts";
import { buildLegacyWindowsWorkerSessionKey, legacyWorkerSessionKeys } from "./paths.ts";
import { loadChristinaPreferences, saveChristinaPreferences } from "./preferences.ts";
import {
	buildRosterReadyEvent,
	CHRISTINA_TOOL_NAME_SET,
	formatToolErrorJson,
	formatWakeupBatchJson,
	isChristinaToolEnvelopeText,
	isChristinaWorkerNoticeEvent,
	type ChristinaNoticeEvent,
	type ChristinaRosterReadyEvent,
	type ChristinaToolName,
} from "./protocol.ts";
import { TREE_INSTANCE_PROTOCOL } from "./roster.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "./tools.ts";
import { createChristinaBorderBadge, type ChristinaBorderBadgeHandle } from "./widget.ts";
import { sampleForegroundLaunch, verifyForegroundApiKey } from "./worker/launch-settings.ts";
import {
	detectPiRuntimeCapabilities,
	isSamePath,
	CHRISTINA_COMPACT_PREFIX,
	CHRISTINA_TRUSTED_CWD_ENV,
	CHRISTINA_WORKER_ENV,
	ChristinaWorkerManager,
	type ChristinaWorkerHooks,
	type WorkerLaunchOverrides,
} from "./worker/index.ts";
import { recordEphemeralRosterCleanupOnExit, recoverEphemeralRosterCleanup } from "./worker/disposal.ts";
import { registerWorkerNavigation } from "./worker/navigation.ts";
import { registerWorkerReleaseGuard } from "./worker/release-guard.ts";
import { registerWorkerTaskBoundaries } from "./worker/task-boundaries.ts";

export { resolveInitialChristinaEnabled } from "./foreground-session-state.ts";

const WORKER_APIS_SLOT = Symbol.for("mpep.christina-mode.worker-apis.v1");
const globals = globalThis as unknown as Record<symbol, unknown>;
const registeredWorkerApis = (globals[WORKER_APIS_SLOT] ??= new WeakSet<object>()) as WeakSet<object>;

const COMPACT_PENDING_SLOT = Symbol.for("mpep.compact-forewarn.pending");
const DEFAULT_RESERVE_TOKENS = 16_384;
const REMIND_TYPE = "mpep-christina-remind";
const NOTICE_TYPE = "mpep-christina-notice";
const CHRISTINA_TOOL_NAMES = CHRISTINA_TOOL_NAME_SET;

function relatedStorageKeys(key: string, file: string | undefined, legacyWindowsKey: string | undefined): ReadonlySet<string> {
	return new Set([key, ...legacyWorkerSessionKeys(key, file, legacyWindowsKey)]);
}

/** An alias is a stop fence, not proof that its w1 is our w1. Replay notices
 * only when their source slots have verified destinations in the store. */
function mapParkedNotices(current: FleetSession, parked: ParkedFleet): ChristinaNoticeEvent[] | undefined {
	if (current.key === parked.key) return parked.notices;
	const store = current.store as typeof current.store & {
		importedWorkerId?(sourceKey: string, sourceWorkerId: string): string | undefined;
	};
	const mapped = new Map<string, string>();
	const find = (id: string) => {
		if (!mapped.has(id)) {
			const target = store.importedWorkerId?.(parked.key, id);
			if (target) mapped.set(id, target);
		}
		return mapped.get(id);
	};
	const notices: ChristinaNoticeEvent[] = [];
	for (const notice of parked.notices) {
		if (!isChristinaWorkerNoticeEvent(notice)) continue;
		const target = find(notice.workerId);
		if (!target) return undefined;
		notices.push(target === notice.workerId ? notice : { ...notice, workerId: target });
	}
	return notices;
}

/**
 * Replay the current branch's recorded system-message tool deltas (matching Pi's
 * `transcript.ts` order: `toolsRemoved` before `toolsAdded` so schema/description
 * updates to the same tool name retain the tool) and return ONLY still-pending
 * non-christina candidates: tools that are either not yet registered OR registered
 * with `exposure === "hidden"` (e.g. disconnected MCP servers). Explicitly
 * excludes registered, non-hidden tools (such as built-ins deliberately disabled
 * by the user before toggling christina mode).
 */
function findPendingBranchTools(
	ctx: ExtensionContext | undefined,
	pi: ExtensionAPI,
	activeOrRevivedNonChristina: ReadonlySet<string>,
): string[] {
	if (!ctx) return [];
	try {
		const branch = ctx.sessionManager.getBranch?.() ?? [];
		const restored = new Set<string>();
		for (const raw of branch) {
			const entry = raw as {
				type?: unknown;
				message?: {
					role?: unknown;
					toolsAdded?: Array<{ name?: unknown }>;
					toolsRemoved?: Array<{ name?: unknown }>;
				};
			};
			if (entry?.type !== "message" || entry.message?.role !== "system") continue;
			// Apply removals BEFORE additions to match Pi's transcript replay semantics.
			for (const tool of entry.message.toolsRemoved ?? []) {
				if (typeof tool?.name === "string") {
					restored.delete(tool.name);
				}
			}
			for (const tool of entry.message.toolsAdded ?? []) {
				if (typeof tool?.name === "string" && !CHRISTINA_TOOL_NAMES.has(tool.name)) {
					restored.add(tool.name);
				}
			}
		}
		if (restored.size === 0) return [];
		const exposureByName = new Map<string, string | undefined>();
		for (const tool of pi.getAllTools?.() ?? []) {
			exposureByName.set(tool.name, (tool as { exposure?: string }).exposure);
		}
		return [...restored].filter((name) => {
			if (activeOrRevivedNonChristina.has(name)) return false;
			// If the tool is already registered and NOT hidden, it is a visible tool
			// that was deliberately deactivated—never classify it as pending.
			if (exposureByName.has(name) && exposureByName.get(name) !== "hidden") {
				return false;
			}
			return true;
		});
	} catch {
		return [];
	}
}

function detectModelOverridesSupport(): boolean {
	try {
		const cliEntry = process.argv[1];
		if (!cliEntry) return true;
		// Check package.json up to 2 levels above the running Pi entry script.
		for (const rel of ["../package.json", "../../package.json"]) {
			try {
				const pkgPath = resolve(dirname(cliEntry), rel);
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
				if (pkg.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") {
					const major = Number.parseInt(pkg.version.split(".")[0] ?? "", 10);
					return Number.isFinite(major) ? major >= 1 : true;
				}
			} catch {
				// Keep probing parent directory.
			}
		}
	} catch {
		// Default to supporting modelOverrides.
	}
	return true;
}

const SUPPORTS_COMPACTION_MODEL_OVERRIDES = detectModelOverridesSupport();

function deepMergePlain(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = { ...base };
	for (const [key, val] of Object.entries(over)) {
		if (val && typeof val === "object" && !Array.isArray(val) &&
			result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
			result[key] = deepMergePlain(result[key] as Record<string, unknown>, val as Record<string, unknown>);
		} else {
			result[key] = val;
		}
	}
	return result;
}

function getProjectTrusted(ctx: ExtensionContext): boolean | undefined {
	const fn = (ctx as unknown as { isProjectTrusted?: () => boolean }).isProjectTrusted;
	return typeof fn === "function" ? fn.call(ctx) : undefined;
}

function getCompactionReserveTokens(ctx: ExtensionContext): number {
	const trusted = getProjectTrusted(ctx) ?? true;
	const paths = [
		join(resolve(LAUNCH_CWD, getAgentDir()), "settings.json"),
		trusted && ctx.cwd ? join(ctx.cwd, ".pi", "settings.json") : null,
	].filter((p): p is string => Boolean(p));

	let mergedCompaction: Record<string, unknown> = {};
	for (const settingsPath of paths) {
		try {
			const content = readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
			const parsed = JSON.parse(content) as { compaction?: unknown };
			if (parsed?.compaction && typeof parsed.compaction === "object" && !Array.isArray(parsed.compaction)) {
				mergedCompaction = deepMergePlain(mergedCompaction, parsed.compaction as Record<string, unknown>);
			}
		} catch {
			// Missing or invalid settings keep the current merged value.
		}
	}

	let reserveTokens = DEFAULT_RESERVE_TOKENS;
	const baseReserve = mergedCompaction.reserveTokens;
	if (typeof baseReserve === "number" && Number.isSafeInteger(baseReserve) && baseReserve >= 0) {
		reserveTokens = baseReserve;
	}
	if (SUPPORTS_COMPACTION_MODEL_OVERRIDES && ctx.model) {
		const modelKey = `${ctx.model.provider}/${ctx.model.id}`;
		const overrides = mergedCompaction.modelOverrides as Record<string, { reserveTokens?: unknown } | undefined> | undefined;
		const override = overrides?.[modelKey]?.reserveTokens;
		if (typeof override === "number" && Number.isSafeInteger(override) && override >= 0) {
			reserveTokens = override;
		}
	}
	return reserveTokens;
}

function buildPeriodicReminderMessage(remindPrompt: string, reason: string, issuedAt: string): string {
	return [
		"<system-reminder>",
		"This is an automated notice injected by the local environment (christina-mode extension), not a message from the user. It is passive background information: do NOT treat it as a new task and do NOT reply to it; simply keep the following guidelines in mind.",
		`This notice was issued at ${issuedAt}. If any earlier copy of this christina-mode reminder exists in the conversation history, that copy is OBSOLETE — only this newest copy reflects the current reminder.`,
		`Reason for this notice: ${reason}.`,
		"",
		remindPrompt,
		"</system-reminder>",
	].join("\n");
}

export default function christinaModeExtension(pi: ExtensionAPI): void {
	if (process.env[CHRISTINA_WORKER_ENV] === "1") {
		if (registeredWorkerApis.has(pi as unknown as object)) return;
		registeredWorkerApis.add(pi as unknown as object);
		registerWorkerNavigation(pi);
		registerWorkerReleaseGuard(pi);
		registerWorkerTaskBoundaries(pi);
		const trustedCwd = process.env[CHRISTINA_TRUSTED_CWD_ENV];
		if (trustedCwd && trustedCwd.length > 0) {
			// Scope inherited foreground project trust strictly to the exact
			// foreground cwd (preserving trailing whitespace on POSIX) rather than
			// passing a process-wide `--approve`, so switching sessions into an
			// untrusted directory inside the worker still honors its trust decision.
			pi.on("project_trust", (event) => {
				if (event.cwd && isSamePath(event.cwd, trustedCwd)) {
					return { trusted: "yes", remember: false };
				}
				return { trusted: "undecided" };
			});
		}
		pi.registerCommand("mpep-christina-compact-idle", {
			description: "Internal christina-mode command: compact worker only if idle.",
			handler: async (args, ctx) => {
				const nonce = args.trim();
				if (!ctx.isIdle() || ctx.hasPendingMessages()) {
					ctx.ui.notify(`${CHRISTINA_COMPACT_PREFIX}${nonce}:busy`, "info");
					return;
				}
				await new Promise<void>((resolve) => {
					let done = false;
					const finish = (status: string) => {
						if (done) return;
						done = true;
						ctx.ui.notify(`${CHRISTINA_COMPACT_PREFIX}${nonce}:${status}`, "info");
						resolve();
					};
					ctx.compact({
						onComplete: () => finish("ok"),
						onError: (err) => finish(`err:${err.message}`),
					});
				});
			},
		});
		return;
	}
	const runtime = Symbol("christina foreground runtime");
	let owner: ForegroundOwner | undefined;
	const watchAtLoad = getSharedLifecycle().owner?.reloadWatch;
	watchAtLoad?.arrive(runtime);
	const identify = (ctx: ExtensionContext, reload: boolean) => {
		const claimed = claimForeground(ctx, runtime, reload);
		watchAtLoad?.identify(runtime, !!claimed);
		if (claimed) {
			claimed.reloadWatch?.finish();
			claimed.reloadWatch = undefined;
		}
		return claimed;
	};

	if (!isPluginEnabled("christina-mode")) {
		// Even while disabled, strip historical christina-mode reminders/notices from
		// replayed transcripts so they never direct a non-christina session, and clean
		// up any preserved ephemeral worker state carried over from a reload before
		// the plugin was disabled.
		pi.on("context", (event) => {
			const filtered = event.messages.filter((msg) => {
				const rec = msg as unknown as { role?: unknown; customType?: unknown };
				return !(rec.role === "custom" && (rec.customType === REMIND_TYPE || rec.customType === NOTICE_TYPE));
			});
			if (filtered.length !== event.messages.length) {
				return { messages: filtered };
			}
		});
		const cleanupDisabledState = async (incomingKey?: string) => {
			const shared = getSharedLifecycle();
			const retiring = shared.fleet ? retireFleet(shared.fleet, false) : undefined;
			// Disabled runtimes cannot restore a parked roster. Forget both the
			// handoff and its ephemeral token before deleting any archives.
			if (shared.activeEphemeralKey) recordEphemeralRosterCleanupOnExit(shared.activeEphemeralKey, LAUNCH_CWD);
			shared.activeEphemeralKey = undefined;
			clearParkedFleets();
			shared.preservedPendingToolsBySession.clear();
			shared.ephemeralTokens.clear();
			if (owner) owner.activation = undefined;
			for (const sid of [...shared.sessionStateFallback.keys()]) {
				if (!incomingKey || sid !== incomingKey) {
					shared.sessionStateFallback.delete(sid);
				}
			}
			for (const sid of [...shared.unsafeLegacyLeafIdsBySession.keys()]) {
				if (!incomingKey || sid !== incomingKey) {
					shared.unsafeLegacyLeafIdsBySession.delete(sid);
				}
			}
			purgePreservedEphemeralKeys();
			maybeDetachGlobalSignalHandlers();
			if (retiring) await waitForForegroundStop(retiring.disposal);
		};
		const releaseDisabledOwner = (claimed: ForegroundOwner) => {
			owner = undefined;
			const cleanup = cleanupDisabledState();
			releaseForeground(claimed);
			return cleanup;
		};
		pi.on("session_start", async (event, ctx) => {
			const previous = owner;
			if ((!ctx.hasUI || ctx.mode !== "tui") && previous?.runtime === runtime &&
				ctx.sessionManager === previous.sessionManager) {
				await releaseDisabledOwner(previous);
				return;
			}
			const claimed = identify(ctx, event.reason === "reload");
			if (!claimed || owner === claimed) return;
			owner = claimed;
			claimed.onInvalidated = () => { void releaseDisabledOwner(claimed); };
			owner.releasePromptGate?.();
			owner.releasePromptGate = undefined;
			owner.legacyFallbackPending = undefined;
			recoverEphemeralRosterCleanup(LAUNCH_CWD);
			await cleanupDisabledState(owner.storageKey);
		});
		pi.on("session_shutdown", async (event, ctx) => {
			const departing = owner;
			if (!departing || departing.runtime !== runtime || departing.sessionManager !== ctx.sessionManager) return;
			if (event.reason === "reload") {
				owner = undefined;
				suspendForeground(departing);
			} else await releaseDisabledOwner(departing);
		});
		return;
	}

	let activeInSession = false;
	let currentCtx: ExtensionContext | undefined;
	let deferredStart: { ctx: ExtensionContext; key: string; reload: boolean } | undefined;
	let paused: { owner: ForegroundOwner; cancel: () => void } | undefined;
	let mountedUi: ExtensionContext["ui"] | undefined;
	let currentConfig: ChristinaConfig | undefined;
	let fleet: FleetSession | undefined;
	let borderBadge: ChristinaBorderBadgeHandle | undefined;
	let panelOpen = false;
	let panelOpenSeq = 0;
	let activePanelToken = 0;
	let closeActivePanel: (() => void) | undefined;
	let sessionToggleInFlight = false;
	let sessionStarting = false;
	let toggleSeq = 0;
	let transcriptLoadoutRestored = false;
	const preservedPendingTools = new Set<string>();
	let currentStateKey: string | undefined;
	let milestones: number[] = [];
	const firedMilestones = new Set<number>();
	let pendingResumeNotice: ChristinaRosterReadyEvent | undefined;
	let promptHookActiveForRun = false;

	// Defer triggerTurn notices while foreground compaction or tree navigation is running.
	let compactionInFlight = false;
	let treeNavInFlight = false;
	const heldNotices: ChristinaNoticeEvent[] = [];
	let normalNoticeDeadline: number | undefined;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let scheduledFlushAt = 0;
	let treeNavSafetyTimer: ReturnType<typeof setTimeout> | undefined;

	const LEGACY_WAKE_POLICY_RE = /^(?:<christina-mode-wakeup-policy>\n[\s\S]*?\n<\/christina-mode-wakeup-policy>\n\n)+/;

	// Pi has one foreground agent. Batch simultaneous worker events into one
	// single JSON wakeup_batch envelope without replacing earlier messages.
	let promptPreflightTimer: ReturnType<typeof setTimeout> | undefined;
	let flushPassively = false;
	let observedPreflight = false;
	let stopObservingLegacy: ReturnType<typeof observeLegacyPrompt>;
	const isNormalNotice = (notice: ChristinaNoticeEvent) => notice.eventType === "worker_finished" ||
		(notice.eventType === "worker_late_navigation_receipt" && (notice.outcome === "navigated" || notice.outcome === "noop")) ||
		notice.eventType === "worker_transcript_recovery";
	const scheduleFlushHeldNotices = (retryDelay?: number) => {
		if (!heldNotices.length || compactionInFlight || treeNavInFlight || promptPreflightTimer || observedPreflight) return;
		const now = Date.now();
		// Urgent events can advance the timer without moving the existing normal deadline.
		const urgent = heldNotices.some(notice => !isNormalNotice(notice));
		const due = retryDelay === undefined ? (urgent ? now : normalNoticeDeadline ?? now) : now + retryDelay;
		if (flushTimer && scheduledFlushAt <= due) return;
		if (flushTimer) clearTimeout(flushTimer);
		scheduledFlushAt = due;
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			if (!activeInSession || compactionInFlight || treeNavInFlight || promptPreflightTimer || observedPreflight) return;
			const includeNormal = normalNoticeDeadline === undefined || Date.now() >= normalNoticeDeadline;
			const batch = heldNotices.splice(0).filter(notice => {
				if (includeNormal || !isNormalNotice(notice)) return true;
				heldNotices.push(notice);
				return false;
			});
			if (!batch.length) { scheduleFlushHeldNotices(); return; }
			if (includeNormal) normalNoticeDeadline = undefined;
			try {
				const passive = flushPassively || Boolean(globals[COMPACT_PENDING_SLOT]);
				const message = { customType: NOTICE_TYPE, display: false, content: formatWakeupBatchJson(batch) };
				if (passive) {
					pi.sendMessage(message, { triggerTurn: false });
				} else {
					const trigger = () => pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
					if (stopObservingLegacy) stopObservingLegacy.sendWakeup(trigger);
					else trigger();
				}
			} catch {
				heldNotices.unshift(...batch);
				scheduleFlushHeldNotices(1_000);
				return;
			}
			scheduleFlushHeldNotices();
		}, Math.max(0, due - now));
		flushTimer.unref?.();
	};

	const finishFallbackPreflight = () => {
		if (promptPreflightTimer) clearTimeout(promptPreflightTimer);
		promptPreflightTimer = undefined;
		flushPassively = false;
		scheduleFlushHeldNotices();
	};

	const prepareForegroundPrompt = () => {
		if (!activeInSession || runtimeCaps.runsBeforeAgentStartOnCustomWakeup || stopObservingLegacy) return;
		if (promptPreflightTimer) clearTimeout(promptPreflightTimer);
		// Legacy Pi reports idle until the run actually starts. If prompt
		// validation fails there is no settlement event; deliver the held batch
		// passively rather than starting a competing turn on the deadline.
		promptPreflightTimer = setTimeout(() => {
			promptPreflightTimer = undefined;
			// An unsupported host may still be inside a slow input hook. A timer
			// cannot prove it returned: keep *all* further notices passive until a real boundary.
			flushPassively = true;
			scheduleFlushHeldNotices();
		}, 1_000);
		promptPreflightTimer.unref?.();
	};

	const sendWakeup = (notice: ChristinaNoticeEvent) => {
		if (!activeInSession) return;
		heldNotices.push(notice);
		if (isNormalNotice(notice)) normalNoticeDeadline ??= Date.now() + 100;
		scheduleFlushHeldNotices();
	};

	const sendPassiveReminder = (reason: string) => {
		if (!activeInSession || !currentConfig?.remindPrompt) return;
		try {
			pi.sendMessage(
				{
					customType: REMIND_TYPE,
					display: false,
					content: buildPeriodicReminderMessage(
						currentConfig.remindPrompt,
						reason,
						new Date().toISOString(),
					),
				},
				{ triggerTurn: false },
			);
		} catch {
			// Ignore if session context is shutting down.
		}
	};

	const checkReminderMilestones = (ctx: ExtensionContext) => {
		if (!activeInSession || !currentConfig?.remindPrompt || milestones.length === 0) return;
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null || !usage.contextWindow || usage.contextWindow <= 0) return;

		const reserveTokens = getCompactionReserveTokens(ctx);
		const effectiveWindow = Math.max(1, usage.contextWindow - reserveTokens);
		const percent = Math.floor((usage.tokens / effectiveWindow) * 100);

		let highestReached: number | undefined;
		for (const milestone of milestones) {
			if (percent >= milestone && !firedMilestones.has(milestone)) {
				highestReached = milestone;
			}
		}
		if (highestReached === undefined) return;

		for (const milestone of milestones) {
			if (milestone <= highestReached) firedMilestones.add(milestone);
		}
		sendPassiveReminder(
			`Foreground context usage reached ~${highestReached}% of the effective compaction window (${usage.tokens.toLocaleString("en-US")} / ${effectiveWindow.toLocaleString("en-US")} tokens)`,
		);
	};

	let sessionStartSeq = 0;

	const clearPendingUiAndTimers = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		if (promptPreflightTimer) clearTimeout(promptPreflightTimer);
		promptPreflightTimer = undefined;
		flushPassively = false;
		heldNotices.length = 0;
		normalNoticeDeadline = undefined;
	};

	const ownsContext = (ctx: ExtensionContext): boolean => {
		const claimed = owner;
		if (!claimed || claimed.runtime !== runtime || getSharedLifecycle().owner !== claimed) return false;
		try {
			const manager = ctx.sessionManager;
			return ctx.hasUI && ctx.mode === "tui" && matchesForeground(claimed, manager);
		} catch {
			return false; // A retired Pi runner invalidates its context getters.
		}
	};

	const sessionFleet = (ctx: ExtensionContext): FleetSession => {
		if (!activeInSession || !fleet || !ownsContext(ctx)) {
			throw new Error("Christina roster is not active in this session.");
		}
		return fleet;
	};
	const runtimeCaps = detectPiRuntimeCapabilities();
	const christinaHost: ChristinaToolsHost = {
		isActive: () => activeInSession,
		useWorker: (ctx, id, operation, proof) => sessionFleet(ctx).roster.useWorker(id, operation, proof),
		recover: (ctx, id, action, signal) => sessionFleet(ctx).roster.recover(id, action, signal),
		getRow: (ctx, id) => sessionFleet(ctx).roster.row(id),
		manage: (ctx, action, id, signal, launchOverrides) =>
			sessionFleet(ctx).roster.manage(action, id, signal, launchOverrides),
		getLaunchOptions: () => ({
			models: currentConfig?.models ?? [],
			thinkings: currentConfig?.thinkings ?? [],
		}),
		listUnreadPage: (ctx, id, options) => sessionFleet(ctx).listUnreadPage(id, options),
		consumeUnread: (ctx, id, ids) => sessionFleet(ctx).consumeUnread(id, ids),
		getOutput: (ctx, id, outputId) => sessionFleet(ctx).getOutput(id, outputId),
		getLatestOutput: (ctx, id) => sessionFleet(ctx).getLatestOutput(id),
		listScope: (ctx) => sessionFleet(ctx).key,
	};
	const christinaTools = registerChristinaTools(pi, christinaHost, { supportsToolExposure: runtimeCaps.supportsToolExposure });

	// Re-registering tools on Pi >= 1.5 runs `refreshTools()`, which reactivates
	// any allowlisted (`--tools`) non-christina tools that were previously disabled.
	// Capture the pre-toggle non-christina set and prune only unintended revivals so
	// ordinary sessions without `--tools` still avoid calling `setActiveTools()`.
	// When pruning IS needed on shipped Pi 1.5.2 (which clears `_pendingToolNames`
	// on any removal), capture still-pending restored branch tools ONLY when Pi
	// actually restored the transcript loadout (e.g. `/tree` navigation, NOT an
	// explicit `--tools` startup where Pi intentionally skips transcript restore).
	const setExposurePreservingNonChristinaTools = (next: "hidden" | "direct") => {
		const beforeNonChristina = new Set(pi.getActiveTools().filter((name) => !CHRISTINA_TOOL_NAMES.has(name)));
		christinaTools.setExposure(next);
		const after = pi.getActiveTools();
		const revivedNonChristina = after.some((name) => !CHRISTINA_TOOL_NAMES.has(name) && !beforeNonChristina.has(name));
		if (revivedNonChristina) {
			if (transcriptLoadoutRestored) {
				const activeOrRevivedNonChristina = new Set(
					after.filter((name) => !CHRISTINA_TOOL_NAMES.has(name)),
				);
				for (const pending of findPendingBranchTools(currentCtx, pi, activeOrRevivedNonChristina)) {
					preservedPendingTools.add(pending);
				}
			}
			pi.setActiveTools(after.filter((name) => CHRISTINA_TOOL_NAMES.has(name) || beforeNonChristina.has(name)));
		}
	};

	const reconcilePreservedPendingTools = () => {
		if (preservedPendingTools.size === 0) {
			transcriptLoadoutRestored = false;
			return;
		}
		const active = pi.getActiveTools();
		const activeSet = new Set(active);
		const candidates = [...preservedPendingTools].filter((name) => !activeSet.has(name));
		// Expire the preserved pending loadout at run start, matching Pi 1.5.2's
		// `_pendingToolNames.clear()` at run start (`agent-session.js:1511`).
		preservedPendingTools.clear();
		transcriptLoadoutRestored = false;
		if (currentStateKey) {
			getSharedLifecycle().preservedPendingToolsBySession.delete(currentStateKey);
		}
		if (candidates.length > 0) {
			// Additive-only activation: Pi activates candidates that are now
			// registered, non-hidden, and allowed, while ignoring still-hidden
			// or disallowed names without clearing any active tools.
			pi.setActiveTools([...active, ...candidates]);
		}
	};

	const hideChristinaTools = () => {
		setExposurePreservingNonChristinaTools("hidden");
		const active = pi.getActiveTools();
		const filtered = active.filter((name) => !CHRISTINA_TOOL_NAMES.has(name));
		if (filtered.length !== active.length) {
			pi.setActiveTools(filtered);
		}
	};

	const enableChristinaTools = (): string[] => {
		setExposurePreservingNonChristinaTools("direct");
		const active = pi.getActiveTools();
		const missing = [...CHRISTINA_TOOL_NAMES].filter((name) => !active.includes(name));
		if (missing.length) pi.setActiveTools([...active, ...missing]);
		const effective = new Set(pi.getActiveTools());
		return [...CHRISTINA_TOOL_NAMES].filter(name => !effective.has(name));
	};

	const requireChristinaTools = () => {
		const blocked = enableChristinaTools();
		if (blocked.length) throw new Error(`Required christina tools are excluded (${blocked.join(", ")}).`);
	};

	const syncChristinaToolVisibility = () => {
		if (activeInSession) enableChristinaTools();
		else hideChristinaTools();
	};

	const tryAppendSessionState = (enabled: boolean, notifyOnError: boolean): boolean => {
		const ctx = currentCtx;
		if (!ctx || !ownsContext(ctx)) return false;
		const shared = getSharedLifecycle();
		// Normalize any legacy bare-boolean record first, then check whether the
		// current branch contains any unsaved failed entry on Pi 0.85.1 (including
		// IDs remembered from earlier failures even after a retry succeeded elsewhere).
		const existingFallback = getNormalizedSessionFallback(
			currentStateKey,
			runtimeCaps.hasSettleCredentialWrites,
		);
		if (isCurrentBranchUnsafeLegacy(currentStateKey, existingFallback, ctx)) {
			if (currentStateKey) {
				const trackedIds = shared.unsafeLegacyLeafIdsBySession.get(currentStateKey);
				shared.sessionStateFallback.set(currentStateKey, {
					enabled,
					unsafeLegacyLeaf: true,
					failedEntryIds: trackedIds && trackedIds.size > 0
						? [...trackedIds]
						: existingFallback?.failedEntryIds,
					unsafeSessionWide: existingFallback?.unsafeSessionWide,
				});
			}
			return false;
		}
		const legacyHost = !runtimeCaps.hasSettleCredentialWrites;
		const leafBeforeAppend = legacyHost ? readSessionLeaf(ctx) : undefined;
		try {
			pi.appendEntry(SESSION_STATE_ENTRY, { enabled } satisfies SessionChristinaStateEntry);
			if (currentStateKey) {
				// Clear only the pending fallback value; keep `unsafeLegacyLeafIdsBySession`
				// intact so navigating back to an earlier failed node via `/tree` stays guarded.
				shared.sessionStateFallback.delete(currentStateKey);
			}
			return true;
		} catch (error) {
			// Retain an in-process session-scoped fallback across `/reload` so a
			// failed disk/session write never silently flips this open session back.
			// On Pi 0.85.1, record the exact unsaved leaf ID (when advanced) both in
			// the fallback record and in `unsafeLegacyLeafIdsBySession` so writes
			// stay blocked on that node even if another branch later writes safely.
			if (currentStateKey) {
				const leafAfterAppend = legacyHost ? readSessionLeaf(ctx) : undefined;
				const unknownLeaf = leafBeforeAppend === undefined || leafAfterAppend === undefined;
				if (legacyHost && !unknownLeaf && typeof leafAfterAppend === "string" && leafAfterAppend !== leafBeforeAppend) {
					recordUnsafeLegacyLeafId(currentStateKey, leafAfterAppend);
				}
				const trackedIds = shared.unsafeLegacyLeafIdsBySession.get(currentStateKey);
				const nextFailedIds = trackedIds && trackedIds.size > 0
					? [...trackedIds]
					: [...(existingFallback?.failedEntryIds ?? [])];
				const unsafeSessionWide = legacyHost && (Boolean(existingFallback?.unsafeSessionWide) || unknownLeaf);
				shared.sessionStateFallback.set(currentStateKey, {
					enabled,
					unsafeLegacyLeaf: legacyHost && (unsafeSessionWide || nextFailedIds.length > 0),
					failedEntryIds: nextFailedIds.length > 0 ? nextFailedIds : undefined,
					unsafeSessionWide,
				});
			}
			if (notifyOnError) {
				ctx.ui.notify(
					t("christina.panel.saveFailed", {
						error: error instanceof Error ? error.message : String(error),
					}),
					"error",
				);
			}
			return false;
		}
	};

	const disposeBorderBadge = () => {
		const closePanel = closeActivePanel;
		const badge = borderBadge;
		closeActivePanel = undefined;
		borderBadge = undefined;
		mountedUi = undefined;
		try { closePanel?.(); }
		finally { badge?.dispose(); }
	};

	const attachForegroundUi = (ctx: ExtensionContext) => {
		const ui = ctx.ui;
		if (mountedUi === ui) return;
		try { disposeBorderBadge(); }
		catch { /* The old host may already have disposed its UI. */ }
		// Pin the UI facade: the SDK's ctx.ui getter follows later bindings.
		borderBadge = createChristinaBorderBadge({ ui, hasUI: true, mode: "tui" } as ExtensionContext, {
			isActive: () => activeInSession,
			isPanelOpen: () => panelOpen,
			readRoster: () => fleet?.roster.rows() ?? [],
			onClick: () => {
				if (currentCtx) void toggleChristinaModePanel(currentCtx);
			},
		});
		mountedUi = ui;
	};

	const activateSessionChristina = async (
		ctx: ExtensionContext,
		expectedSessionSeq: number,
		expectedToggleSeq: number,
		persistEntry: boolean,
	): Promise<boolean> => {
		const claimed = owner;
		if (!claimed || !ownsContext(ctx)) return false;
		const shared = getSharedLifecycle();
		const stillCurrent = () => owner === claimed && ownsContext(ctx) &&
			expectedSessionSeq === sessionStartSeq && expectedToggleSeq === toggleSeq;
		if (!stillCurrent()) return false;
		const carriedActivation = claimed.activation;
		const activation: NonNullable<ForegroundOwner["activation"]> = { persistEntry: persistEntry || Boolean(carriedActivation?.persistEntry) };
		claimed.activation = activation;
		let retained = shared.fleet;
		let current: FleetSession | undefined;
		let handoff: ParkedFleet | undefined;
		let stopTimedOut = false;

		try {
			const sessionId = claimed.sessionId;
			const sessionFile = ctx.sessionManager.getSessionFile();
			const ephemeral = !sessionFile;
			const storageKey = claimed.storageKey!;
			activation.key = storageKey;
			const legacyWindowsKey = !ephemeral ? buildLegacyWindowsWorkerSessionKey(sessionId, sessionFile) : undefined;
			const stopKeys = relatedStorageKeys(storageKey, sessionFile, legacyWindowsKey);
			const departing = departingHandoffs(claimed, stopKeys);
			handoff = pendingFleetHandoff(storageKey, claimed);
			if (retained && retained.key !== storageKey) {
				retained = undefined;
				throw new Error("Another christina roster is still active.");
			}

			// Respect Pi's allow/exclude-tools policy before creating or binding any fleet.
			const blockedChristinaTools = enableChristinaTools();
			if (blockedChristinaTools.length) {
				if (retained) void parkFleet(retained, claimed);
				if (!retained && !handoff && !carriedActivation) claimed.activation = undefined;
				hideChristinaTools();
				borderBadge?.sync();
				ctx.ui.notify(
					`Christina Mode stayed inactive because required tools are excluded (${blockedChristinaTools.join(", ")}).`,
					"warning",
				);
				return false;
			}

			const config = loadChristinaConfig();
			const liveContext = () => currentCtx ?? ctx;
			const verifyApiKeyForProvider = (provider: string, apiKey: string) =>
				verifyForegroundApiKey(liveContext().modelRegistry, provider, apiKey);
			const binding = {
				make: (id: string, hooks: ChristinaWorkerHooks, launchOverrides?: WorkerLaunchOverrides) => {
					const live = liveContext();
					const launch = sampleForegroundLaunch(live, pi);
					return Object.assign(new ChristinaWorkerManager(
						sessionId, storageKey, live.cwd, LAUNCH_CWD, config, launch.model,
						launch.thinking, getProjectTrusted(live), ephemeral, hooks, launch.provider,
						launch.modelId, launch.catalog, verifyApiKeyForProvider, legacyWindowsKey, sessionFile, id,
						launchOverrides,
					), { [TREE_INSTANCE_PROTOCOL]: true });
				},
				refresh: (manager: ChristinaWorkerManager) => refreshFleetWorker(
					manager, config, sampleForegroundLaunch(liveContext(), pi).catalog, getProjectTrusted(liveContext()), verifyApiKeyForProvider,
				),
				wake: sendWakeup,
				reportUnreadError: (message: string) => liveContext().ui.notify(message, "error"),
				changed: () => borderBadge?.sync(),
			};
			const stopped = pendingForegroundStop(claimed, stopKeys);
			if (stopped) {
				const released = await waitForForegroundStop(stopped);
				if (!stillCurrent()) return false;
				if (!released) {
					stopTimedOut = true;
					throw new Error("The previous Christina roster is still stopping; use Alt+R to retry enabling Christina Mode, or reload again.");
				}
				// Pi may have changed the tool loadout while the old store was stopping.
				requireChristinaTools();
			}
			current = retained ? adoptRetainedFleet(retained) : FleetSession.open(storageKey, ephemeral, LAUNCH_CWD,
				{ cwd: ctx.cwd, mainSessionFile: sessionFile, legacyWindowsKey }, binding);
			fleet = shared.fleet = current;
			const replay: Array<{ parked: ParkedFleet; notices: ChristinaNoticeEvent[] }> = [];
			for (const parked of departing) {
				const notices = mapParkedNotices(current, parked);
				if (!notices) continue; // An unproven alias stays parked for a later import.
				replay.push({ parked, notices });
			}
			if (ephemeral) {
				shared.activeEphemeralKey = storageKey;
				shared.preservedEphemeralKeys.delete(storageKey);
			}
			attachGlobalSignalHandlers();
			if (config.warning) ctx.ui.notify(config.warning, "warning");
			current.bind(binding);
			// A retained fleet keeps its original writers. A newly opened fleet
			// only loads saved slots, including when reopening a parked archive.
			if (!stillCurrent() || fleet !== current) return false;
			const resumeNotice = buildRosterReadyEvent(current.roster.liveIds());
			// Recheck the tool policy before committing the binding.
			requireChristinaTools();
			if (activation.persistEntry) tryAppendSessionState(true, true);
			if (!stillCurrent() || fleet !== current) return false;

			currentConfig = config;
			milestones = buildReminderMilestones(config.remindIntervalPercent);
			firedMilestones.clear();
			pendingResumeNotice = resumeNotice;
			activeInSession = true;
			claimed.activation = undefined;
			current.commitBinding();
			for (const { parked, notices } of replay) {
				if (parked.key !== current.key && parked.notices.length > 0) {
					// A cross-key buffer was not durable in this destination store.
					// Reusing the batch ID makes partial persistence and retries idempotent.
					try {
						const imported = current.importNoticesFrom(
							parked.key, parked.notices, parked.noticeBatchId ??= randomUUID(),
						);
						parked.noticeBatchId = imported.batchId;
						if (imported.entries.some(({ status }) => status === "pending" || status === "unmapped")) continue;
					} catch { continue; }
				}
				for (const notice of notices) sendWakeup(notice);
				forgetHandoff(parked);
			}
		} catch (error) {
			if (!stillCurrent()) return false;
			const failed = current ?? retained;
			const keepIntent = Boolean(stopTimedOut || retained || handoff || current);
			claimed.activation = keepIntent ? activation : carriedActivation;
			if (failed && shared.fleet === failed) {
				fleet = undefined;
				if (keepIntent) void parkFleet(failed, claimed);
				else void retireFleet(failed, false).disposal;
			}
			activeInSession = false;
			currentConfig = undefined;
			milestones = [];
			hideChristinaTools();
			borderBadge?.sync();
			ctx.ui.notify(
				`Failed to activate Christina Mode: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
		borderBadge?.sync();
		return true;
	};

	const toggleChristinaModePanel = async (ctx: ExtensionContext): Promise<void> => {
		if (!ownsContext(ctx) || !ctx.hasUI || ctx.mode !== "tui") return;
		if (panelOpen) {
			closeActivePanel?.();
			return;
		}
		const openToken = ++panelOpenSeq;
		activePanelToken = openToken;
		panelOpen = true;
		const panelSessionSeq = sessionStartSeq;
		const panelIsCurrent = () => activePanelToken === openToken && panelOpen &&
			panelSessionSeq === sessionStartSeq && ownsContext(ctx);
		borderBadge?.sync();
		let defaultEnabled = loadChristinaPreferences().defaultEnabled;
		let panelTui: { requestRender(): void } | undefined;

		const buildPanel = (
			inputHost: TUI,
			theme: Pick<ExtensionContext["ui"]["theme"], "fg" | "bold">,
			close: () => void,
			matches?: ChristinaModePanelOptions["matches"],
			getKeys?: ChristinaModePanelOptions["getKeys"],
		) =>
			new ChristinaModePanel({
				theme,
				rows: () => inputHost.terminal.rows,
				matches,
				getKeys,
				getInputHost: () => inputHost,
				getSessionEnabled: () => activeInSession,
				getDefaultEnabled: () => defaultEnabled,
				readRoster: () => fleet?.roster.rows() ?? [],
				isBusy: () => sessionStarting || sessionToggleInFlight,
				onToggleSession: (next) => {
					// Christina mode is a one-way latch per session: once active, it stays
					// locked on to protect prompt cache stability and context continuity.
					const liveCtx = currentCtx;
					if (!panelIsCurrent() || !liveCtx || sessionStarting || sessionToggleInFlight || !next || activeInSession) return;
					const expectedSessionSeq = sessionStartSeq;
					const expectedToggleSeq = ++toggleSeq;
					sessionToggleInFlight = true;
					panelTui?.requestRender();
					const toggleIsCurrent = () => expectedSessionSeq === sessionStartSeq &&
						expectedToggleSeq === toggleSeq && ownsContext(liveCtx);
					void activateSessionChristina(liveCtx, expectedSessionSeq, expectedToggleSeq, true)
						.catch((error) => {
							if (toggleIsCurrent()) liveCtx.ui.notify(
								`Failed to enable Christina Mode: ${error instanceof Error ? error.message : String(error)}`,
								"error",
							);
						})
						.finally(() => {
							if (!toggleIsCurrent()) return;
							sessionToggleInFlight = false;
							borderBadge?.sync();
							panelTui?.requestRender();
						});
				},
				onToggleDefault: (next) => {
					if (!panelIsCurrent()) return;
					try {
						saveChristinaPreferences({ defaultEnabled: next });
						defaultEnabled = next;
					} catch (error) {
						currentCtx?.ui.notify(
							t("christina.panel.saveFailed", {
								error: error instanceof Error ? error.message : String(error),
							}),
							"error",
						);
					}
					panelTui?.requestRender();
				},
				close,
			});

		const overlayOptions = {
			anchor: "center" as const,
			width: 68,
			maxHeight: "80%" as const,
			margin: { left: 1, right: 1 },
		};

		// Prefer direct TUI overlay handle (`handle.hide()`) so closing our panel
		// removes ONLY our overlay even if another extension (e.g. `list`) opened a
		// second overlay on top. If the border widget has not yet supplied a TUI,
		// probe synchronously via `setWidget` so legacy Pi 0.85.1 never falls back
		// to `ctx.ui.custom`'s stack-popping `done()`.
		let tui: TUI | undefined = borderBadge?.getTui();
		if (!tui) {
			try {
				const probeKey = "mpep-christina-mode-tui-probe";
				ctx.ui.setWidget(probeKey, (host) => {
					tui = host;
					return { render: () => [], invalidate() {} };
				});
				ctx.ui.setWidget(probeKey, undefined);
			} catch {
				// Ignore probe failures and fall through.
			}
		}

		if (tui) {
			const ownedTui = tui;
			panelTui = ownedTui;
			let overlay: OverlayHandle | undefined;
			let closed = false;
			const closeOverlay = () => {
				if (closed) return;
				closed = true;
				overlay?.hide();
				overlay = undefined;
				if (activePanelToken === openToken) {
					if (closeActivePanel === closeOverlay) closeActivePanel = undefined;
					panelOpen = false;
					panelTui = undefined;
					borderBadge?.sync();
				}
				ownedTui.requestRender();
			};
			closeActivePanel = closeOverlay;
			try {
				const panel = buildPanel(ownedTui, ctx.ui.theme, closeOverlay);
				overlay = ownedTui.showOverlay(panel, overlayOptions);
			} catch (error) {
				closeOverlay();
				ctx.ui.notify(
					`Failed to open Christina Mode panel: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
			return;
		}

		if (!runtimeCaps.supportsOverlayHandleDone) {
			// On Pi 0.85.1 without a direct TUI handle, avoid `ctx.ui.custom({ overlay: true })`
			// whose `done()` pops the global overlay stack top indiscriminately.
			if (activePanelToken === openToken) {
				panelOpen = false;
				panelTui = undefined;
				borderBadge?.sync();
			}
			return;
		}

		// Pi >= 1.5 fallback (where `done()` closes strictly by its own handle).
		let fallbackDone: (() => void) | undefined;
		let fallbackClosed = false;
		const cleanupFallbackState = () => {
			if (activePanelToken !== openToken) return;
			if (closeActivePanel === closeFallback) closeActivePanel = undefined;
			fallbackDone = undefined;
			panelOpen = false;
			const tuiToRender = panelTui;
			panelTui = undefined;
			borderBadge?.sync();
			tuiToRender?.requestRender();
		};
		const closeFallback = () => {
			if (fallbackClosed) return;
			fallbackClosed = true;
			const done = fallbackDone;
			fallbackDone = undefined;
			cleanupFallbackState();
			done?.();
		};
		closeActivePanel = closeFallback;
		try {
			await ctx.ui.custom<void>(
				(hostTui, theme, keys, done) => {
					panelTui = hostTui;
					fallbackDone = done;
					return buildPanel(
						hostTui,
						theme,
						closeFallback,
						(data, action) => keys.matches(data, action),
						(action) => keys.getKeys(action),
					);
				},
				{
					overlay: true,
					overlayOptions,
				},
			);
		} finally {
			cleanupFallbackState();
		}
	};

	// Keyboard fallback (Alt+R) for non-fullscreen / mouse-disabled terminals
	// without registering any foreground slash commands.
	pi.registerShortcut("alt+r", {
		description: t("christina.panel.title"),
		handler: async (ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") return;
			const deferred = deferredStart;
			if (!owner && deferred) {
				let matching = false;
				try {
					matching = deferred.ctx.sessionManager === ctx.sessionManager &&
						foregroundStorageKey(ctx.sessionManager) === deferred.key;
				} catch { /* The deferred runner was itself replaced. */ }
				// Retry a start fenced by the reload watch only on explicit input;
				// expiry by itself must not start work in a possibly inactive TUI.
				if (matching) await beginForegroundSession(deferred.ctx, deferred.reload);
			}
			if (!ownsContext(ctx)) return;
			// Interactive Pi constructs shortcut contexts as snapshots. Use the
			// live runner context for future worker launches and trust/model data.
			if (currentCtx) return toggleChristinaModePanel(currentCtx);
		},
	});

	const startForegroundSession = async (ctx: ExtensionContext, claimed: ForegroundOwner, isReloadStart: boolean, seq: number) => {
		const shared = getSharedLifecycle();
		recoverEphemeralRosterCleanup(LAUNCH_CWD);
		if (seq !== sessionStartSeq || !ownsContext(ctx)) return;
		clearPendingUiAndTimers();
		if (!runtimeCaps.runsBeforeAgentStartOnCustomWakeup) {
			stopObservingLegacy ??= observeLegacyPrompt(ctx,
				() => { observedPreflight = true; },
				() => { observedPreflight = false; scheduleFlushHeldNotices(); },
			);
			if (!stopObservingLegacy) flushPassively = Boolean(claimed.legacyFallbackPending);
		}
		claimed.releasePromptGate?.();
		claimed.releasePromptGate = undefined;
		claimed.legacyFallbackPending = undefined;

		const incomingKey = claimed.storageKey!;
		currentCtx = ctx;
		currentStateKey = incomingKey;
		activeInSession = false;
		currentConfig = undefined;
		milestones = [];
		firedMilestones.clear();
		compactionInFlight = false;
		treeNavInFlight = false;
		pendingResumeNotice = undefined;
		promptHookActiveForRun = false;
		sessionToggleInFlight = false;
		preservedPendingTools.clear();
		if (isReloadStart || pendingFleetHandoff(incomingKey, claimed)) {
			const carried = shared.preservedPendingToolsBySession.get(incomingKey);
			if (carried && carried.size > 0) {
				for (const name of carried) preservedPendingTools.add(name);
				transcriptLoadoutRestored = true;
			} else {
				transcriptLoadoutRestored = false;
			}
		} else {
			transcriptLoadoutRestored = false;
		}
		if (shared.fleet && shared.fleet.key !== incomingKey) {
			void retireFleet(shared.fleet, false).disposal;
		}
		purgePreservedEphemeralKeys(shared.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
		attachForegroundUi(ctx);

		const sessionLookup = readSessionChristinaState(
			ctx,
			incomingKey,
			runtimeCaps.hasSettleCredentialWrites,
		);
		const defaultEnabled = loadChristinaPreferences().defaultEnabled;
		const shouldEnable = Boolean(claimed.activation) || resolveInitialChristinaEnabled(sessionLookup.value, defaultEnabled);

		if (!shouldEnable) {
			if (shared.fleet) {
				await waitForForegroundStop(retireFleet(shared.fleet, false).disposal);
				if (seq !== sessionStartSeq || !ownsContext(ctx)) return;
			}
			// Record the session's initial inherited state (or retry a previously
			// failed save once storage recovers) so changing the long-term default
			// later and running `/reload` never alters this open session.
			if (sessionLookup.needsPersistence) {
				tryAppendSessionState(false, true);
			}
			hideChristinaTools();
			borderBadge?.sync();
			return;
		}

		const tSeq = ++toggleSeq;
		const activated = await activateSessionChristina(ctx, seq, tSeq, sessionLookup.needsPersistence);
		// Only record default-off when the session had NO explicit state yet;
		// preserve an explicit `enabled: true` fallback across temporary startup failures.
		if (!activated && !claimed.activation && sessionLookup.value === undefined && sessionLookup.needsPersistence &&
			seq === sessionStartSeq && tSeq === toggleSeq && ownsContext(ctx)) {
			tryAppendSessionState(false, true);
		}
	};

	const beginForegroundSession = async (ctx: ExtensionContext, isReload: boolean) => {
		const manager = ctx.sessionManager;
		const tui = ctx.hasUI && ctx.mode === "tui";
		if (paused && !matchesForeground(paused.owner, manager)) finishPausedForeground();
		const previous = owner;
		if (previous?.runtime === runtime && !matchesForeground(previous, manager)) {
			// SDK can reuse one SessionManager (and the same ID) for a different file.
			void stopForegroundSession(previous, "exit");
		}
		if (!tui) {
			deferredStart = undefined;
			watchAtLoad?.identify(runtime, false);
			const stopping = owner?.runtime === runtime && matchesForeground(owner, manager)
				? stopForegroundSession(owner, "pause", ctx) : undefined;
			if (!owner) {
				// A fresh print runner after /reload inherits cleanup responsibility,
				// but must not claim the TUI slot or reopen the archive.
				const parked = paused ? undefined : parkedForeground(manager);
				if (parked) paused = { owner: parked, cancel: watchPausedForeground(parked, ctx, finishPausedForeground) };
				hideChristinaTools();
			}
			await stopping;
			return;
		}
		const waitingForWatch = Boolean(getSharedLifecycle().owner?.reloadWatch);
		const claimed = identify(ctx, isReload);
		if (!claimed) {
			if (waitingForWatch) deferredStart = { ctx, key: foregroundStorageKey(manager), reload: isReload };
			if (!owner) hideChristinaTools();
			return;
		}
		const resumed = paused?.owner;
		paused?.cancel();
		paused = undefined;
		deferredStart = undefined;
		const duplicate = owner === claimed;
		owner = claimed;
		claimed.onInvalidated = reason => { void stopForegroundSession(claimed, reason, claimed.context); };
		const seq = duplicate ? sessionStartSeq : ++sessionStartSeq;
		try {
			if (duplicate) {
				// setUIContext replaces the facade even on a repeated SDK bind.
				// Do not supersede an activation or touch the running RPC writers.
				currentCtx = ctx;
				attachForegroundUi(ctx);
				borderBadge?.sync();
				return;
			}
			sessionStarting = true;
			claimed.activation ??= resumed?.activation;
			await startForegroundSession(ctx, claimed, isReload || Boolean(resumed), seq);
			if (seq === sessionStartSeq && ownsContext(ctx)) borderBadge?.sync();
		} catch (error) {
			if (seq === sessionStartSeq && owner === claimed) {
				// Roll back ownership even if initialization failed before a fleet
				// was bound. The same SDK hook or Alt+R may try again.
				void stopForegroundSession(claimed, "pause", ctx);
				deferredStart = { ctx, key: claimed.storageKey!, reload: isReload };
				try { hideChristinaTools(); } catch { /* Keep the initialization error. */ }
			}
			throw error;
		} finally {
			if (!duplicate && seq === sessionStartSeq) sessionStarting = false;
		}
	};
	pi.on("session_start", (event, ctx) => beginForegroundSession(ctx, event.reason === "reload"));

	pi.on("context", (event) => {
		if (!activeInSession) {
			// If a session previously recorded christina-mode reminders/notices and is later
			// opened without active christina mode (e.g. headless print/RPC or disabled),
			// strip stale christina directives so they do not misdirect the agent.
			const filtered = event.messages.filter((msg) => {
				const rec = msg as unknown as { role?: unknown; customType?: unknown };
				return !(rec.role === "custom" && (rec.customType === REMIND_TYPE || rec.customType === NOTICE_TYPE));
			});
			if (filtered.length !== event.messages.length) {
				return { messages: filtered };
			}
			return;
		}
		// Strip any legacy inline `<christina-mode-wakeup-policy>` blocks persisted by
		// older revisions before optionally appending the current request-only policy.
		let changed = false;
		const cleaned = event.messages.map((msg) => {
			const rec = msg as unknown as { role?: unknown; customType?: unknown; content?: unknown };
			if (rec.role !== "custom" || rec.customType !== NOTICE_TYPE || typeof rec.content !== "string") {
				return msg;
			}
			if (!LEGACY_WAKE_POLICY_RE.test(rec.content)) return msg;
			changed = true;
			return { ...msg, content: rec.content.replace(LEGACY_WAKE_POLICY_RE, "") } as typeof msg;
		});
		const baseMessages = changed ? cleaned : event.messages;

		// Inject a request-only policy message whenever `before_agent_start` did
		// not run with christina mode active (e.g. Pi 0.85.1 custom wakeups OR the user
		// enabled christina mode mid-turn), keeping persisted transcripts clean.
		if (!promptHookActiveForRun && currentConfig?.christinaPrompt) {
			return {
				messages: [
					...baseMessages,
					{
						role: "custom",
						customType: NOTICE_TYPE,
						content: `<christina-mode-wakeup-policy>\n${currentConfig.christinaPrompt}\n</christina-mode-wakeup-policy>`,
						display: false,
						timestamp: Date.now(),
					} as typeof event.messages[number],
				],
			};
		}
		if (changed) {
			return { messages: baseMessages };
		}
	});

	pi.on("before_agent_start", (event) => {
		prepareForegroundPrompt();
		reconcilePreservedPendingTools();
		if (!activeInSession || !currentConfig?.christinaPrompt) {
			promptHookActiveForRun = false;
			return;
		}
		promptHookActiveForRun = true;
		const resumeNotice = pendingResumeNotice;
		pendingResumeNotice = undefined;
		const insertion = `\n\n${currentConfig.christinaPrompt}`;
		stopObservingLegacy?.recordPolicyInsertion(event.systemPrompt, insertion);
		return {
			systemPrompt: event.systemPrompt + insertion,
			...(resumeNotice ? {
				message: {
					customType: NOTICE_TYPE,
					content: formatWakeupBatchJson([resumeNotice]),
					display: false,
				},
			} : {}),
		};
	});

	// Reset only at the logical run settlement boundary (`agent_settled`), NOT
	// on inner `agent_end`, because retries / continuations reuse the active
	// system prompt override without re-running `before_agent_start`.
	// Agent events cannot settle an observed prompt: another prompt could
	// already be in preflight while an older turn starts or settles.
	pi.on("agent_start", finishFallbackPreflight);
	pi.on("agent_settled", () => {
		promptHookActiveForRun = false;
		finishFallbackPreflight();
	});

	pi.on("tool_result", (event) => {
		if (!CHRISTINA_TOOL_NAMES.has(event.toolName) || !event.isError) return;
		if (
			event.content.length === 1 &&
			event.content[0]?.type === "text" &&
			isChristinaToolEnvelopeText(event.content[0].text)
		) {
			return;
		}
		const rawText = event.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		const rawWorkerId = (event.input as { workerId?: unknown } | undefined)?.workerId;
		const workerId = typeof rawWorkerId === "string" ? rawWorkerId.trim() || undefined : undefined;
		return {
			content: [{
				type: "text",
				text: formatToolErrorJson({
					tool: event.toolName as ChristinaToolName,
					workerId,
					code: "validation_error",
					message: rawText || `Tool ${event.toolName} failed.`,
				}),
			}],
			isError: true,
		};
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		if (!ownsContext(ctx)) return;
		checkReminderMilestones(ctx);
	});

	pi.on("turn_end", (_event, ctx) => {
		if (!ownsContext(ctx)) return;
		checkReminderMilestones(ctx);
	});

	pi.on("session_before_compact", () => {
		compactionInFlight = true;
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
	});

	const finishCompaction = (succeeded: boolean) => {
		compactionInFlight = false;
		if (succeeded) {
			firedMilestones.clear();
			sendPassiveReminder("Foreground context compaction just completed");
		}
		scheduleFlushHeldNotices();
	};

	pi.on("session_compact", () => finishCompaction(true));
	pi.on("session_compact_failed", () => finishCompaction(false));

	pi.on("session_before_tree", (event) => {
		treeNavInFlight = true;
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		const release = () => {
			if (!treeNavInFlight) return;
			treeNavInFlight = false;
			if (treeNavSafetyTimer) {
				clearTimeout(treeNavSafetyTimer);
				treeNavSafetyTimer = undefined;
			}
			scheduleFlushHeldNotices();
		};
		const pollIdle = () => {
			treeNavSafetyTimer = undefined;
			if (!treeNavInFlight) return;
			if (currentCtx?.isIdle?.() === true) {
				release();
				return;
			}
			treeNavSafetyTimer = setTimeout(pollIdle, 2_000);
			treeNavSafetyTimer.unref?.();
		};
		event.signal?.addEventListener("abort", () => {
			if (!treeNavInFlight) return;
			if (treeNavSafetyTimer) clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = setTimeout(pollIdle, 100);
			treeNavSafetyTimer.unref?.();
		}, { once: true });
		treeNavSafetyTimer = setTimeout(pollIdle, 2_000);
		treeNavSafetyTimer.unref?.();
	});

	pi.on("session_tree", () => {
		treeNavInFlight = false;
		if (treeNavSafetyTimer) {
			clearTimeout(treeNavSafetyTimer);
			treeNavSafetyTimer = undefined;
		}
		// Pi's `navigateTree()` calls `_restoreToolsFromTranscript()`, replacing
		// any prior branch's pending loadout with the newly selected branch.
		preservedPendingTools.clear();
		if (currentStateKey) {
			getSharedLifecycle().preservedPendingToolsBySession.delete(currentStateKey);
		}
		transcriptLoadoutRestored = true;
		// Re-align `christina_*` tools immediately with this session's current christina state.
		syncChristinaToolVisibility();
		scheduleFlushHeldNotices();
	});

	pi.on("input", (_event, ctx) => {
		if (activeInSession && ctx.isIdle()) prepareForegroundPrompt();
		if (treeNavInFlight && currentCtx?.isIdle?.() === true) {
			treeNavInFlight = false;
			if (treeNavSafetyTimer) {
				clearTimeout(treeNavSafetyTimer);
				treeNavSafetyTimer = undefined;
			}
			scheduleFlushHeldNotices();
		}
	});

	function finishPausedForeground(): void {
		const departing = paused;
		paused = undefined;
		if (!departing) return;
		departing.cancel();
		forgetForegroundArchive(departing.owner);
	}

	function stopForegroundSession(claimed: ForegroundOwner, reason: "reload" | "pause" | "exit", pausedContext?: ExtensionContext): Promise<boolean> | undefined {
		if (owner !== claimed || getSharedLifecycle().owner !== claimed) return;
		deferredStart = undefined;
		const shared = getSharedLifecycle();
		const key = claimed.storageKey;
		if (reason !== "exit" && key && preservedPendingTools.size) {
			shared.preservedPendingToolsBySession.set(key, new Set(preservedPendingTools));
		}
		preservedPendingTools.clear();
		transcriptLoadoutRestored = false;
		const wasActive = activeInSession;
		activeInSession = false;
		sessionStarting = false;
		sessionToggleInFlight = false;
		++sessionStartSeq;
		++toggleSeq;
		try {
			if (reason === "reload") {
				claimed.legacyFallbackPending = !stopObservingLegacy && Boolean(promptPreflightTimer || flushPassively);
				claimed.releasePromptGate = stopObservingLegacy?.stop(true);
			} else stopObservingLegacy?.stop();
		} catch { /* Host prompt restoration must not retain foreground ownership. */ }
		stopObservingLegacy = undefined;
		observedPreflight = false;
		const current = fleet ?? shared.fleet;
		fleet = undefined;
		if (current && reason !== "exit") {
			current.detach();
			current.hold(heldNotices);
		}
		clearPendingUiAndTimers();
		try { disposeBorderBadge(); }
		catch { /* A disposed SDK UI must not interfere with roster retirement. */ }
		owner = undefined;
		currentCtx = undefined;
		currentStateKey = undefined;
		if (reason === "reload") {
			suspendForeground(claimed);
			return;
		}
		let stopping: Promise<void> | undefined;
		try {
			if (reason === "pause") {
				if (wasActive) claimed.activation ??= { key, persistEntry: false };
				if (current) stopping = parkFleet(current, claimed);
				if (pausedContext) {
					paused?.cancel();
					paused = { owner: claimed, cancel: watchPausedForeground(claimed, pausedContext, finishPausedForeground) };
				}
			} else {
				if (current) stopping = retireFleet(current, false, false, claimed).disposal;
				forgetForegroundArchive(claimed);
			}
		} finally { releaseForeground(claimed); }
		return stopping ? waitForForegroundStop(stopping) : undefined;
	}

	pi.on("session_shutdown", async (event, ctx) => {
		deferredStart = undefined;
		const claimed = owner;
		if (claimed?.runtime === runtime && claimed.sessionManager === ctx.sessionManager) {
			await stopForegroundSession(claimed, event.reason === "reload" ? "reload" : "exit");
		} else if (paused?.owner.sessionManager === ctx.sessionManager) {
			if (event.reason !== "reload") finishPausedForeground();
			else {
				// The old print runner becomes stale on reload, not on quit. The
				// parked handoff belongs to the session, not that runner's context.
				paused.cancel();
				paused = undefined;
			}
		}
	});
}
