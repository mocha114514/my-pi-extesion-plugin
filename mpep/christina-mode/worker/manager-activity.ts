import * as path from "node:path";
import type { ChristinaRpcClient, RpcEvent } from "../rpc-client.ts";
import {
	untrustedText,
	type ChristinaWorkerEventPayload,
} from "../protocol.ts";
import { extractTextBlocks } from "../tree.ts";
import {
	HEARTBEAT_TICK_MS, MAX_ACTIVITY_ITEMS, MAX_SETTLE_RETRIES, RPC_PROBE_INTERVAL_MS, SETTLE_CONFIRM_MS,
	sanitizeControlText, truncateLine, type ChristinaWorkerHooks, type WorkerActivityItem, type WorkerMeta, type WorkerStatus,
} from "./types.ts";

const MAX_STATS_HYDRATION_RETRIES = 6;
const HEARTBEAT_FAILURE = "Worker stopped responding to RPC health probes.";

function formatToolCallSummary(toolName: string, args: Record<string, unknown>): string {
	const pathArg = typeof args.path === "string" ? args.path : "";
	switch (toolName) {
		case "bash":
		case "powershell":
			return `$ ${truncateLine(String(args.command ?? ""), 100)}`;
		case "read": {
			const offset = Number(args.offset);
			const limit = Number(args.limit);
			const range = offset > 0 ? `:${offset}${limit > 0 ? `-${offset + limit - 1}` : ""}` : "";
			return `read ${pathArg}${range}`;
		}
		case "write":
		case "edit":
			return `${toolName} ${pathArg}`;
		case "grep":
			return `grep /${String(args.pattern ?? "")}/ ${pathArg || "."}`;
		case "find":
			return `find ${String(args.pattern ?? "")} in ${pathArg || "."}`;
		case "ls":
			return `ls ${pathArg || "."}`;
		default:
			return toolName;
	}
}

function extractFinalAssistantText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const record = messages[i] as Record<string, unknown> | undefined;
		if (!record || record.role !== "assistant") continue;
		const text = extractTextBlocks(record.content);
		if (text.trim()) return text;
	}
	return "";
}

function terminalStopError(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const record = messages[i] as Record<string, unknown> | undefined;
		if (!record || record.role !== "assistant") continue;
		if (record.stopReason === "error") {
			return typeof record.errorMessage === "string" && record.errorMessage.trim()
				? record.errorMessage.trim()
				: "provider error (no errorMessage reported)";
		}
		return undefined;
	}
	return undefined;
}

function isStateBusy(state: Record<string, unknown>): boolean {
	return Boolean(state.isStreaming) || Boolean(state.isCompacting) || state.isRetrying === true ||
		Number(state.pendingMessageCount ?? 0) > 0;
}

interface ActivitySample {
	sequence: number;
	generation: number;
	branch: number;
	run: number;
	compaction: number;
	approval: number;
}

interface StateSample extends ActivitySample {
	identitySequence: number;
}

interface SettlementSample extends ActivitySample {
	client: ChristinaRpcClient;
}

interface RunSettlement {
	aborted: boolean;
	error?: string;
}

export interface WorkerActivityPort {
	currentClient(): ChristinaRpcClient | undefined;
	generation(): number;
	backgroundAllowed(client: ChristinaRpcClient): boolean;
	meta(): WorkerMeta;
	persistMeta(): void;
	refreshIdentity(state: Record<string, unknown>): boolean;
	cancelPendingApprovals(toolCallId?: string): void;
	clearSeenApprovals(): void;
	approvalSize(): number;
	approvalRevision(): number;
	deferSettlement(): void;
	deferCompaction(): void;
	onPromptError(event: RpcEvent, formatted: string): boolean | undefined;
	promptDispatch(): { abort(reason: Error): void } | undefined;
	stallTimeoutSeconds(): number;
	workerId(): string;
	statusCall(view?: "summary" | "latest"): string;
	restartCall(): string;
	recordRunCompletion(event: ChristinaWorkerEventPayload): (() => void) | void;
	hooks: ChristinaWorkerHooks;
}

/** Tracks the live run and its observational probes; does not own, launch or replace the client. */
export class WorkerActivity {
	status: WorkerStatus = "starting";
	activeTools = new Map<string, string>();
	private syntheticToolSeq = 0;
	runStartedAt: number | undefined;
	lastActivityAt: number = Date.now();
	private lastProbeAt = 0;
	private probeFailStreak = 0;
	private pulseRevision = 0;
	private heartbeatProbe?: object;
	private silenceWarnedForRun = false;
	private currentTextItem = "";
	recentItems: WorkerActivityItem[] = [];
	finalOutput = "";
	lastMessages: unknown;
	contextTokens: number | null = 0;
	contextWindow: number | undefined;
	turns = 0;
	retryAttempt: number | undefined;
	retryReason: string | undefined;
	sawAgentEnd = false;
	abortRequested = false;
	private receivedSettlement = false;
	private runSettlement?: RunSettlement;
	private readonly completionWakeups: Array<() => void> = [];
	runGeneration = 0;
	pendingStatsHydration = false;
	private statsHydrationRetries = 0;
	branchGeneration = 0;
	private stateSample = 0;
	private identitySequence = 0;
	private identityRevision = 0;
	private observedIdentity?: ActivitySample;
	private slashIdentityRefresh?: object;
	private compactionRevision = 0;
	private compactionSample = 0;
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	settleTimer: ReturnType<typeof setTimeout> | undefined;
	private settleGeneration = 0;
	private pendingSettlement?: SettlementSample;
	private compactionTimer: ReturnType<typeof setTimeout> | undefined;
	private statsHydrationTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly notifiedExtensionErrors = new Set<string>();

	private readonly port: WorkerActivityPort;

	constructor(port: WorkerActivityPort) {
		this.port = port;
	}

	prepareForLaunch(): void {
		// A stopped process cannot produce another settle event. Its half-finished turn must
		// not keep the replacement worker permanently ineligible for idle-only navigation.
		this.sawAgentEnd = false;
		this.abortRequested = false;
		this.receivedSettlement = false;
		this.runSettlement = undefined;
		this.completionWakeups.length = 0;
		this.runStartedAt = undefined;
		this.activeTools.clear();
		this.notifiedExtensionErrors.clear();
		this.retryAttempt = undefined;
		this.retryReason = undefined;
		this.lastProbeAt = 0;
		this.heartbeatProbe = undefined;
		this.invalidateSettlement();
		this.clearCompactionTimer();
		this.touchHeartbeat();
		this.stateSample++;
		this.compactionSample++;
		this.statsHydrationRetries = 0;
	}

	refreshStateFromRpc(
		client: ChristinaRpcClient,
		options?: { includeStats?: boolean; requireIdle?: boolean },
	): Promise<void> {
		const includeStats = options?.includeStats !== false;
		if (includeStats && this.port.backgroundAllowed(client)) this.requestStatsHydration();
		return this.sampleStateFromRpc(client, includeStats, options?.requireIdle === true);
	}

	private async sampleStateFromRpc(client: ChristinaRpcClient, includeStats: boolean, requireIdle: boolean): Promise<void> {
		if (!this.port.backgroundAllowed(client)) return;
		const sample = this.beginStateSample();
		try {
			const state = await client.getState();
			if (!this.isLatestState(client, sample)) return;
			await this.applyStateSample(client, state, sample, includeStats, requireIdle);
		} catch {
			// An observational RPC can fail; the pending hydration can retry.
		} finally {
			// An identity-only refresh can supersede a stats read. Do not lose
			// the pending hydration merely because the newer read needed no stats.
			if (this.isLatestState(client, sample)) this.retryStatsHydration(client);
		}
	}

	async refreshSlashIdentity(client: ChristinaRpcClient): Promise<void> {
		if (!this.port.backgroundAllowed(client)) return;
		const generation = this.port.generation();
		const refresh = this.slashIdentityRefresh = {};
		const isCurrent = () => this.slashIdentityRefresh === refresh && generation === this.port.generation() &&
			this.port.backgroundAllowed(client);
		try {
			while (isCurrent()) {
				const sample = this.captureActivity(++this.identitySequence);
				const state = await client.getState().catch(() => undefined);
				if (!isCurrent()) return;
				const newer = this.observedIdentity;
				if (newer && newer.sequence > sample.sequence && this.isCurrentActivity(client, newer)) return;
				// Activity may have changed the identity after this request. Re-read on
				// this writer without invalidating a newer status/stats observation.
				if (!this.isCurrentActivity(client, sample) || (newer && newer.sequence > sample.sequence)) continue;
				if (state && this.applyObservedIdentity(state, sample)) {
					this.requestStatsHydration();
					this.retryStatsHydration(client);
				}
				return;
			}
		} catch {
			// This observation cannot change the acknowledgement of the slash command.
		} finally {
			if (this.slashIdentityRefresh === refresh) this.slashIdentityRefresh = undefined;
		}
	}

	private beginStateSample(): StateSample {
		// A newer in-flight read owns the retry; do not let a timer supersede it.
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
		return { ...this.captureActivity(++this.stateSample), identitySequence: ++this.identitySequence };
	}

	private applyObservedIdentity(state: Record<string, unknown>, sample: ActivitySample): boolean {
		if (typeof state.sessionId !== "string" || typeof state.sessionFile !== "string" || !state.sessionFile ||
			(this.observedIdentity && this.observedIdentity.sequence > sample.sequence)) return false;
		this.observedIdentity = sample;
		const switched = this.port.refreshIdentity(state);
		if (switched) this.identityRevision++;
		return switched;
	}

	private captureActivity(sequence: number): ActivitySample {
		return {
			sequence,
			generation: this.port.generation(),
			branch: this.branchGeneration,
			run: this.runGeneration,
			compaction: this.compactionRevision,
			approval: this.port.approvalRevision(),
		};
	}

	private isCurrentBranch(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.port.backgroundAllowed(client) && sample.generation === this.port.generation() &&
			sample.branch === this.branchGeneration;
	}

	private isLatestState(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.isCurrentBranch(client, sample) && sample.sequence === this.stateSample;
	}

	private isCurrentActivity(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.isCurrentBranch(client, sample) && sample.run === this.runGeneration &&
			sample.compaction === this.compactionRevision && sample.approval === this.port.approvalRevision();
	}

	private async applyStateSample(
		client: ChristinaRpcClient,
		state: Record<string, unknown>,
		sample: StateSample,
		includeStats: boolean,
		requireIdle: boolean,
	): Promise<void> {
		if (!this.isLatestState(client, sample) || !this.isCurrentActivity(client, sample)) return;
		const switchedSession = this.applyObservedIdentity(state, { ...sample, sequence: sample.identitySequence });
		const model = state.model as { provider?: unknown; id?: unknown; contextWindow?: unknown } | undefined;
		if (typeof model?.provider === "string" && typeof model.id === "string") {
			this.port.meta().model = `${model.provider}/${model.id}`;
		}
		if (typeof model?.contextWindow === "number") this.contextWindow = model.contextWindow;
		if (typeof state.thinkingLevel === "string") this.port.meta().thinking = state.thinkingLevel;

		// A slash command may switch sessions without starting a turn. Even on
		// identity-only refreshes, eventually hydrate that session's own stats.
		if (!includeStats && !switchedSession) return;
		if (switchedSession) this.requestStatsHydration();
		const identityRevision = this.identityRevision;
		const canHydrate = () => this.isLatestState(client, sample) && this.isCurrentActivity(client, sample) &&
			identityRevision === this.identityRevision && this.port.approvalSize() === 0 &&
			!this.sawAgentEnd && !client.hasUnconfirmedPrompt() &&
			(this.isQuiescent() || (!requireIdle && this.status === "starting"));
		if (!canHydrate() || isStateBusy(state)) return;
		const sessionId = this.port.meta().sessionId;
		if (typeof state.sessionId === "string" && state.sessionId !== sessionId) return;
		const stats = await client.getSessionStats();
		// Never let an older read replace the output from a newer state sample,
		// a new session/branch, or a turn whose `turn_end` owns the increment.
		if (!canHydrate() || this.port.meta().sessionId !== sessionId) return;
		this.pendingStatsHydration = false;
		this.statsHydrationRetries = 0;
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
		const contextUsage = stats.contextUsage as { tokens?: unknown; contextWindow?: unknown } | undefined;
		if (typeof contextUsage?.tokens === "number" || contextUsage?.tokens === null) {
			this.contextTokens = contextUsage.tokens;
		}
		if (typeof contextUsage?.contextWindow === "number") this.contextWindow = contextUsage.contextWindow;
		if (typeof stats.assistantMessages === "number") this.turns = stats.assistantMessages;
	}

	private isQuiescent(): boolean {
		return this.status === "idle" || this.status === "error";
	}

	private requestStatsHydration(): void {
		this.pendingStatsHydration = true;
		this.statsHydrationRetries = 0;
	}

	private retryStatsHydration(client: ChristinaRpcClient): void {
		if (this.pendingStatsHydration && this.isQuiescent()) this.schedulePendingStatsHydration(client);
	}

	pushActivity(item: WorkerActivityItem): void {
		this.recentItems.push(item);
		if (this.recentItems.length > MAX_ACTIVITY_ITEMS) {
			this.recentItems.splice(0, this.recentItems.length - MAX_ACTIVITY_ITEMS);
		}
	}

	touchHeartbeat(): void {
		this.pulseRevision++;
		this.lastActivityAt = Date.now();
		this.silenceWarnedForRun = false;
		this.probeFailStreak = 0;
	}

	schedulePendingStatsHydration(client: ChristinaRpcClient): void {
		if (!this.port.backgroundAllowed(client) || this.statsHydrationTimer ||
			this.statsHydrationRetries >= MAX_STATS_HYDRATION_RETRIES) return;
		const delay = Math.min(250 * 2 ** this.statsHydrationRetries, 5_000);
		this.statsHydrationTimer = setTimeout(() => {
			this.statsHydrationTimer = undefined;
			if (!this.port.backgroundAllowed(client) || !this.pendingStatsHydration || !this.isQuiescent()) return;
			// Keep the need for hydration after the retry burst, but don't keep
			// sending reads to a worker that cannot supply a usable snapshot.
			this.statsHydrationRetries++;
			void this.sampleStateFromRpc(client, true, true);
		}, delay);
		this.statsHydrationTimer.unref?.();
	}

	setStatus(next: WorkerStatus, scheduleHydration = true): void {
		if (next !== "crashed" && this.port.approvalSize() > 0) next = "waiting_approval";
		if (this.status === next) return;
		this.status = next;
		this.port.hooks.onStateChange();
		const client = this.port.currentClient();
		if (scheduleHydration && this.isQuiescent() && this.pendingStatsHydration && client) {
			this.statsHydrationRetries = 0;
			this.retryStatsHydration(client);
		}
	}

	getActiveToolSummary(): string | undefined {
		if (this.activeTools.size === 0) return undefined;
		const values = [...this.activeTools.values()];
		const latest = values[values.length - 1]!;
		return values.length === 1 ? latest : `${latest} (+${values.length - 1} more)`;
	}

	handleRpcEvent(client: ChristinaRpcClient, event: { type: string; [key: string]: unknown }): void {
		switch (event.type) {
			case "agent_start": {
				this.runGeneration += 1;
				this.invalidateSettlement();
				this.notifiedExtensionErrors.clear();
				this.touchHeartbeat();
				this.runStartedAt = Date.now();
				this.sawAgentEnd = false;
				this.abortRequested = false;
				this.receivedSettlement = false;
				this.runSettlement = undefined;
				this.activeTools.clear();
				this.retryAttempt = undefined;
				this.retryReason = undefined;
				this.currentTextItem = "";
				this.finalOutput = "";
				this.lastMessages = undefined;
				this.port.meta().lastError = undefined;
				this.setStatus(this.port.approvalSize() > 0 ? "waiting_approval" : "running");
				break;
			}
			case "turn_start":
			case "message_end":
			case "summarization_retry_scheduled":
			case "summarization_retry_attempt_start":
			case "summarization_retry_finished": {
				// Advance `runGeneration` only on real run activity (not passive custom
				// messages emitted via `message_end` while idle).
				if (event.type === "turn_start") {
					this.runGeneration += 1;
				} else if (event.type === "message_end") {
					const role = (event.message as { role?: unknown } | undefined)?.role;
					if (role === "assistant") {
						this.runGeneration += 1;
					}
				}
				this.touchHeartbeat();
				break;
			}
			case "turn_end": {
				this.runGeneration += 1;
				this.touchHeartbeat();
				const msg = event.message as Record<string, unknown> | undefined;
				if (msg && msg.role === "assistant") {
					this.turns += 1;
					const usage = msg.usage as Record<string, unknown> | undefined;
					if (usage) {
						const total = Number(usage.totalTokens) ||
							(Number(usage.input) || 0) +
								(Number(usage.output) || 0) +
								(Number(usage.cacheRead) || 0) +
								(Number(usage.cacheWrite) || 0);
						if (total > 0) this.contextTokens = total;
					}
					this.port.hooks.onStateChange();
				}
				break;
			}
			case "message_update": {
				this.touchHeartbeat();
				const delta = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
				if (delta?.type === "text_delta" && typeof delta.delta === "string") {
					this.currentTextItem += delta.delta;
					const last = this.recentItems[this.recentItems.length - 1];
					if (last?.type === "text") {
						last.text = truncateLine(this.currentTextItem, 200);
					} else {
						this.pushActivity({ type: "text", text: truncateLine(this.currentTextItem, 200) });
					}
					this.port.hooks.onStateChange();
				}
				break;
			}
			case "tool_execution_start": {
				this.touchHeartbeat();
				this.currentTextItem = "";
				const toolName = String(event.toolName ?? "tool");
				const args = (event.args ?? {}) as Record<string, unknown>;
				const summary = formatToolCallSummary(toolName, args);
				const callKey = typeof event.toolCallId === "string"
					? event.toolCallId
					: `tool-${++this.syntheticToolSeq}`;
				this.activeTools.set(callKey, summary);
				this.pushActivity({ type: "toolCall", text: summary });
				this.port.hooks.onStateChange();
				break;
			}
			case "tool_execution_update": {
				this.touchHeartbeat();
				break;
			}
			case "tool_execution_end": {
				this.touchHeartbeat();
				if (typeof event.toolCallId === "string") {
					this.activeTools.delete(event.toolCallId);
					this.port.cancelPendingApprovals(event.toolCallId);
				} else {
					this.activeTools.clear();
				}
				const toolName = String(event.toolName ?? "tool");
				if (event.isError) {
					this.pushActivity({ type: "toolResult", text: `${toolName} failed`, isError: true });
				}
				this.port.hooks.onStateChange();
				break;
			}
			case "auto_retry_start": {
				this.touchHeartbeat();
				this.retryAttempt = typeof event.attempt === "number" ? event.attempt : (this.retryAttempt ?? 0) + 1;
				this.retryReason = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
				this.pushActivity({
					type: "event",
					text: `retrying (#${this.retryAttempt})${this.retryReason ? `: ${truncateLine(this.retryReason, 80)}` : ""}`,
				});
				this.setStatus("retrying");
				break;
			}
			case "auto_retry_end": {
				this.touchHeartbeat();
				if (event.success) {
					this.retryAttempt = undefined;
					this.retryReason = undefined;
					if (this.port.approvalSize() === 0) this.setStatus("running");
				} else if (typeof event.finalError === "string") {
					this.retryReason = event.finalError;
				}
				break;
			}
			case "compaction_start":
			case "auto_compaction_start": {
				this.clearCompactionTimer();
				this.compactionRevision++;
				this.touchHeartbeat();
				this.pushActivity({ type: "event", text: "compacting worker context" });
				this.setStatus("compacting");
				break;
			}
			case "compaction_end":
			case "auto_compaction_end": {
				this.compactionRevision++;
				this.touchHeartbeat();
				this.pushActivity({
					type: "event",
					text: event.aborted ? "worker compaction aborted" : "worker compaction finished",
				});
				void this.reconcileAfterCompaction(client);
				break;
			}
			case "agent_end": {
				this.touchHeartbeat();
				this.activeTools.clear();
				this.lastMessages = event.messages;
				this.sawAgentEnd = true;
				this.updateUsageFromMessages(event.messages);
				this.port.cancelPendingApprovals();
				this.port.clearSeenApprovals();
				break;
			}
			case "extension_error": {
				this.touchHeartbeat();
				const extErr = typeof event.error === "string" && event.error.trim()
					? event.error.trim()
					: "Worker extension error.";
				const origin = typeof event.extensionPath === "string" ? event.extensionPath.trim() : "";
				const extName = origin ? path.basename(origin) : undefined;
				const formatted = extName ? `${extName}: ${extErr}` : extErr;
				this.pushActivity({ type: "event", text: `extension error: ${truncateLine(formatted, 120)}` });
				if (this.port.onPromptError(event, formatted)) {
					break;
				}
				this.port.meta().lastError = formatted;
				if (this.runStartedAt !== undefined && !this.sawAgentEnd) {
					// Only deduplicate within an execution. There is no shared execution
					// boundary for unattributed idle errors, so do not suppress them.
					const eventName = typeof event.event === "string" ? event.event : "";
					const key = JSON.stringify([origin, eventName, extErr]);
					if (this.notifiedExtensionErrors.has(key)) break;
					this.notifiedExtensionErrors.add(key);
				}
				this.port.hooks.onWakeup({
					eventType: "worker_extension_error",
					summary: "Worker reported an extension error.",
					untrustedError: untrustedText(sanitizeControlText(formatted, 240)),
				});
				break;
			}
			case "agent_settled": {
				// Reset at settlement: hooks can fail before agent_start, and retries can start again within one prompt.
				this.notifiedExtensionErrors.clear();
				this.touchHeartbeat();
				this.recordSettlement(client, event.aborted === true);
				break;
			}
		}
	}

	async reconcileAfterCompaction(client: ChristinaRpcClient, retry = 0): Promise<void> {
		this.clearCompactionTimer();
		if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
		const sample = this.beginStateSample();
		const reconciliation = ++this.compactionSample;
		const previousStatus = this.status;
		if (retry === 0) this.requestStatsHydration();
		const isCurrent = () => reconciliation === this.compactionSample && this.isCurrentActivity(client, sample) &&
			this.status === previousStatus;
		const recheck = () => {
			if (this.status !== "compacting" || retry >= MAX_SETTLE_RETRIES) return;
			this.compactionTimer = setTimeout(() => {
				this.compactionTimer = undefined;
				if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
				if (isCurrent()) void this.reconcileAfterCompaction(client, retry + 1);
			}, 500);
			this.compactionTimer.unref?.();
		};
		try {
			const state = await client.getState();
			if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
			if (!isCurrent()) return;
			if (!this.isLatestState(client, sample)) return recheck();
			if (state.isCompacting) {
				// Pi can emit compaction_end before it clears isCompacting, e.g.
				// while delivering extension failure hooks. Check again instead of
				// inventing a running turn or leaving the status stuck immediately.
				recheck();
			} else {
				if (this.status === "compacting") {
					if (isStateBusy(state)) this.setStatus("running");
					else if (!this.sawAgentEnd) this.setStatus("idle", false);
				}
				// Compaction invalidates the pre-compaction settle sample. Re-arm even
				// if another queue item is pending; the new probe must prove quiescence.
				if (this.runSettlement) this.scheduleSettleConfirm(client);
			}
			// The same observation drives status and stats eligibility. No second
			// get_state can race the first and change the meaning of the result.
			await this.applyStateSample(client, state, sample, true, true);
		} catch {
			if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
			if (!isCurrent()) return;
			if (this.runSettlement) this.scheduleSettleConfirm(client);
			else recheck();
		} finally {
			if (this.isLatestState(client, sample)) this.retryStatsHydration(client);
		}
	}

	private updateUsageFromMessages(messages: unknown): void {
		if (!Array.isArray(messages)) return;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (!msg || typeof msg !== "object") continue;
			const rec = msg as Record<string, unknown>;
			if (rec.role !== "assistant") continue;
			const usage = rec.usage as Record<string, unknown> | undefined;
			if (!usage) continue;
			const total = Number(usage.totalTokens) ||
				(Number(usage.input) || 0) +
					(Number(usage.output) || 0) +
					(Number(usage.cacheRead) || 0) +
					(Number(usage.cacheWrite) || 0);
			if (total > 0) {
				this.contextTokens = total;
				break;
			}
		}
	}

	private recordSettlement(client: ChristinaRpcClient, reportedAborted: boolean): void {
		if (this.receivedSettlement) return;
		this.receivedSettlement = true;
		const error = terminalStopError(this.lastMessages);
		const aborted = reportedAborted || this.abortRequested;
		this.runSettlement = { aborted, error };
		const elapsedSec = this.runStartedAt === undefined ? 0 : Math.max(1, Math.round((Date.now() - this.runStartedAt) / 1000));
		this.finalOutput = extractFinalAssistantText(this.lastMessages);
		const workerId = this.port.workerId();
		let event: ChristinaWorkerEventPayload;
		if (error) {
			event = {
				eventType: "worker_stopped_with_error",
				elapsedSeconds: elapsedSec,
				summary: `Worker stopped with error after ${elapsedSec}s. Inspect status or latest turns and inform the user.`,
				untrustedError: untrustedText(sanitizeControlText(error, 240)),
				nextActions: [
					{ tool: "christina_status", args: { workerId } },
					{ tool: "christina_status", args: { workerId, view: "latest" } },
				],
			};
		} else if (aborted) {
			event = {
				eventType: "worker_aborted",
				elapsedSeconds: elapsedSec,
				summary: `Worker aborted after ${elapsedSec}s and preserved its session context.`,
				nextActions: [{ tool: "christina_status", args: { workerId } }],
			};
		} else {
			const hasTextOutput = Boolean(this.finalOutput);
			const sanitizedPreview = hasTextOutput ? sanitizeControlText(this.finalOutput, 220) : undefined;
			event = {
				eventType: "worker_finished",
				elapsedSeconds: elapsedSec,
				hasTextOutput,
				summary: hasTextOutput
					? `Worker finished in ${elapsedSec}s. Read the full report and explain it clearly to the user.`
					: `Worker finished in ${elapsedSec}s without assistant text output. Inspect latest turns to review tool or turn results.`,
				...(sanitizedPreview !== undefined
					? {
						untrustedPreview: untrustedText(sanitizedPreview, {
							truncated: this.finalOutput.length > 220,
							totalLength: this.finalOutput.length,
						}),
					}
					: {}),
				nextActions: [
					{ tool: "christina_status", args: { workerId, view: "latest" } },
					{ tool: "christina_status", args: { workerId } },
				],
			};
		}

		// This event closes the logical run (unlike agent_end inside retry loops).
		// Record now; a queue, stalled probe or next run can defer quiescence indefinitely.
		try {
			const wake = this.port.recordRunCompletion(event);
			if (wake) this.completionWakeups.push(wake);
		} finally {
			this.scheduleSettleConfirm(client);
		}
	}

	get settlementPending(): boolean { return this.runSettlement !== undefined; }

	scheduleSettleConfirm(client: ChristinaRpcClient): void {
		if (!this.runSettlement) return;
		if (!this.port.backgroundAllowed(client)) {
			this.port.deferSettlement();
			return;
		}
		this.invalidateSettlement();
		this.queueSettleConfirm({ client, ...this.captureActivity(this.settleGeneration) }, 0);
	}

	private invalidateSettlement(): void {
		this.settleGeneration++;
		this.pendingSettlement = undefined;
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
	}

	private isCurrentSettlement(sample: SettlementSample): boolean {
		return sample.sequence === this.settleGeneration && this.port.approvalSize() === 0 &&
			this.isCurrentActivity(sample.client, sample);
	}

	private queueSettleConfirm(sample: SettlementSample, attempt: number): void {
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = setTimeout(() => {
			this.settleTimer = undefined;
			void this.confirmSettled(sample.client, attempt, sample);
		}, attempt === 0 ? SETTLE_CONFIRM_MS : 500);
		this.settleTimer.unref?.();
	}

	private retrySettlement(sample: SettlementSample, attempt: number): void {
		if (!this.isCurrentSettlement(sample)) return;
		if (attempt < MAX_SETTLE_RETRIES) {
			this.queueSettleConfirm(sample, attempt + 1);
		} else {
			// Stop the rapid retry burst, but retain the event's run/approval
			// identity. A later successful heartbeat can re-arm this settlement.
			this.pendingSettlement = sample;
		}
	}

	async confirmSettled(
		client: ChristinaRpcClient,
		attempt: number,
		sample: SettlementSample = { client, ...this.captureActivity(this.settleGeneration) },
	): Promise<void> {
		const isCurrent = () => this.isCurrentSettlement(sample);
		if (!isCurrent()) return;
		try {
			const state = await client.getState();
			// The reply describes an earlier observation, not a newer run or approval pause.
			const settlement = this.runSettlement;
			if (!isCurrent() || !settlement) return;
			if (this.settlementBusy(state)) return this.retrySettlement(sample, attempt);

			this.invalidateSettlement();
			this.runSettlement = undefined;
			this.activeTools.clear();
			this.retryAttempt = undefined;
			this.retryReason = undefined;
			this.runStartedAt = undefined;
			this.sawAgentEnd = false;
			this.abortRequested = false;
			if (settlement.error) {
				this.port.meta().lastError = settlement.error;
				this.port.persistMeta();
			} else if (this.port.meta().lastError === HEARTBEAT_FAILURE) {
				this.port.meta().lastError = undefined;
				this.port.persistMeta();
			}
			const wakeups = this.completionWakeups.splice(0);
			try { this.setStatus(settlement.error ? "error" : "idle"); }
			finally {
				for (const wake of wakeups) {
					try { wake(); } catch { /* A notification cannot undo the record or block the others. */ }
				}
			}
		} catch {
			this.retrySettlement(sample, attempt);
		}
	}

	invalidateBranch(client: ChristinaRpcClient, clearOutput: boolean): void {
		this.branchGeneration++;
		this.invalidateSettlement();
		if (clearOutput) {
			// Leave real activity intact if a session_tree handler already started a new turn.
			if (this.status === "error" && this.port.meta().lastError === terminalStopError(this.lastMessages)) {
				this.port.meta().lastError = undefined;
				this.setStatus("idle");
			}
			this.lastMessages = undefined;
			this.finalOutput = "";
			this.currentTextItem = "";
			this.recentItems = [];
		}
		this.contextTokens = null;
		this.requestStatsHydration();
		// A session_tree hook can finish a run on the target before the navigation
		// receipt arrives. Replace its observation, not its terminal event.
		this.scheduleSettleConfirm(client);
	}

	private settlementBusy(state: Record<string, unknown>): boolean {
		const wasAborted = this.runSettlement?.aborted || this.abortRequested;
		return Boolean(state.isStreaming) || Boolean(state.isCompacting) || state.isRetrying === true ||
			(!wasAborted && Number(state.pendingMessageCount ?? 0) > 0);
	}

	private clearCompactionTimer(): void {
		if (!this.compactionTimer) return;
		clearTimeout(this.compactionTimer);
		this.compactionTimer = undefined;
	}

	clearTimers(): void {
		this.invalidateSettlement();
		this.runSettlement = undefined;
		this.completionWakeups.length = 0;
		this.clearCompactionTimer();
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
	}

	startHeartbeatMonitor(): void {
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = setInterval(() => {
			void this.checkHeartbeat();
		}, HEARTBEAT_TICK_MS);
		this.heartbeatTimer.unref?.();
	}

	private async checkHeartbeat(): Promise<void> {
		const client = this.port.currentClient();
		if (!client || !this.port.backgroundAllowed(client)) return;
		const pending = this.pendingSettlement;
		const canRecoverSettlement = () => pending !== undefined && pending.client === client &&
			this.pendingSettlement === pending && this.isCurrentSettlement(pending);
		if (pending && !canRecoverSettlement()) this.pendingSettlement = undefined;
		const shouldMonitor = () => this.port.backgroundAllowed(client) &&
			(canRecoverSettlement() || (this.status !== "stalled" &&
				(this.port.promptDispatch() !== undefined || client.hasUnconfirmedPrompt() ||
					this.status === "running" || this.status === "retrying" || this.status === "compacting")));
		if (!shouldMonitor()) return;
		this.port.hooks.onStateChange();
		if (this.port.approvalSize() > 0 || !shouldMonitor()) return;

		const now = Date.now();
		if (!this.heartbeatProbe && now - this.lastProbeAt >= RPC_PROBE_INTERVAL_MS) {
			const probe = this.heartbeatProbe = {};
			const pulse = this.pulseRevision;
			const generation = this.port.generation();
			const approval = this.port.approvalRevision();
			const isCurrent = () => this.heartbeatProbe === probe && this.pulseRevision === pulse &&
				this.port.generation() === generation && this.port.approvalRevision() === approval && shouldMonitor();
			this.lastProbeAt = now;
			try {
				const state = await client.getState();
				if (!isCurrent()) return;
				this.probeFailStreak = 0;
				if (canRecoverSettlement() && !this.settlementBusy(state)) this.scheduleSettleConfirm(client);
			} catch {
				if (!isCurrent()) return;
				this.probeFailStreak += 1;
				if (this.probeFailStreak >= 3 && this.status !== "stalled") {
					this.port.meta().lastError = HEARTBEAT_FAILURE;
					this.port.persistMeta();
					this.setStatus("stalled");
					this.port.promptDispatch()?.abort(
						new Error(
							`Worker stopped responding to 3 consecutive RPC health probes before acknowledging the prompt; delivery status is unknown. Inspect ${this.port.statusCall()} before retrying or restarting.`,
						),
					);
					const workerId = this.port.workerId();
					this.port.hooks.onWakeup({
						eventType: "worker_unresponsive",
						failedProbes: 3,
						summary:
							"Worker process is alive but stopped responding to 3 consecutive RPC health probes. " +
							"Inspect status and coordinate with the user before restarting.",
						nextActions: [
							{ tool: "christina_status", args: { workerId } },
							{ tool: "christina_control", args: { action: "restart", workerId } },
						],
					});
					return;
				}
			} finally {
				if (this.heartbeatProbe === probe) this.heartbeatProbe = undefined;
			}
		}

		if (this.status === "stalled") return;
		const timeoutMs = this.port.stallTimeoutSeconds() * 1000;
		const silenceStart = this.lastActivityAt;
		if (timeoutMs > 0 && !this.silenceWarnedForRun && now - silenceStart >= timeoutMs) {
			this.silenceWarnedForRun = true;
			const silenceSec = Math.round((now - silenceStart) / 1000);
			const activeTool = this.getActiveToolSummary();
			const awaitingPromptAck = !activeTool && Boolean(client.hasUnconfirmedPrompt() || this.port.promptDispatch());
			const activityDesc = activeTool
				? ` currently on "${activeTool}"`
				: awaitingPromptAck
					? " awaiting prompt acknowledgement"
					: "";
			const workerId = this.port.workerId();
			this.port.hooks.onWakeup({
				eventType: "worker_heartbeat_silence",
				silenceSeconds: silenceSec,
				...(activeTool ? { activeTool } : {}),
				...(awaitingPromptAck ? { awaitingPromptAck: true } : {}),
				summary:
					`No new output or tool progress received from the worker for ${silenceSec}s${activityDesc}. ` +
					"This is not automatically an error; inspect status before deciding whether to wait, steer, or interrupt.",
				nextActions: [{ tool: "christina_status", args: { workerId } }],
			});
		}
	}

}
