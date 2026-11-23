/**
 * Subagent plugin: delegate tasks to specialized agents running as resident
 * `pi --mode rpc` subprocesses with isolated context windows.
 *
 * Layout (see paths.ts):
 *   mpep-cache/subagent/agents/             agent definitions (.md)
 *   mpep-cache/subagent/sessions/<main>/<instance>/   session files + metadata
 *
 * Lifecycle contract with the main agent (all dispatches are ASYNC):
 *   - the subagent tool returns immediately; completion is announced by a
 *     light steer notification and the result is fetched via subagent_check
 *     (mailbox model — results are never pushed in full);
 *   - after reading a result the main agent must keep or drop the instance
 *     via subagent_decide; undecided READ instances are swept (dropped) at
 *     turn end, unread results are spared;
 *   - "keep" retains the resident process and its on-disk session for exactly
 *     one follow-up; the question is asked again after the next delivery;
 *   - anything left on disk by an interrupted run is recovered at session
 *     start and reported to the main agent, which must resume or drop it.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isPluginEnabled } from "../manager/preferences.ts";
import { registerSigintCleanup } from "../shared/sigint.ts";
import { discoverAgents, seedPresets, type AgentConfig } from "./agents.ts";
import { RpcPromptUnconfirmedError, RpcSubprocess, RpcTransportError } from "./client.ts";
import { DELETE_APPROVAL_SUPERVISOR_PROMPT, DeleteApprovalBroker, registerDeleteApprovalTool } from "./delete-approvals.ts";
import { emptyUsage, InstancePool, type Instance, type InstanceMeta } from "./pool.ts";
import { DiscoveryRetry } from "./discovery-retry.ts";
import { readSubmission, withDeliveryLease } from "./result-delivery.ts";
import {
	adoptLegacyPendingReaps,
	adoptV1Retirements,
	flushRetiredPoolsBeforeExit,
	markRecoveryReminderProjected,
	onRetiredLeaseRelease,
	recoveryMailbox,
	retryRetiredLeaseReleases,
} from "./retired-pools.ts";
import { ensureSubagentDirs, mainSessionKey } from "./paths.ts";
import { buildSpawn, findHistory, resolveWorkingDirectory } from "./spawn-policy.ts";
import { commitDispatch } from "./dispatch.ts";
import { finishRunTiming, formatRunTiming } from "./timing.ts";
import { installSubagentWidget, type SubagentWidgetController } from "./widget.ts";
import {
	aggregateUsage,
	extractFinalText,
	formatToolCallItem,
	formatUsageStats,
	renderSubagentCall,
	renderSubagentResult,
	terminalStopError,
	truncate,
} from "./render.ts";

// Extensions can be reloaded; the symbol slot lets a fresh copy tear down the
// previous installation instead of stacking handlers and resident processes.
const SLOT = Symbol.for("mpep.subagent.dispose");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;

interface RunOutcome {
	finalOutput: string;
	messages: unknown;
}

function isSignalExitListener(fn: (...args: never[]) => void): boolean {
	try {
		return fn.toString().includes("emitter.count");
	} catch {
		return false;
	}
}

export default function (pi: ExtensionAPI): void {
	// Pi shuts down the old runner first. Drain its legacy Set into async
	// ownership before the old disposer can retry that Set synchronously.
	adoptLegacyPendingReaps();
	try {
		installations[SLOT]?.();
	} finally {
		adoptV1Retirements();
	}
	// Disabling removes the UI and tools, not responsibility for old writers.
	if (!isPluginEnabled("subagent")) return;

	ensureSubagentDirs();
	seedPresets();

	let ctx: ExtensionContext | undefined;
	let pool: InstancePool | undefined;
	let closed = false;
	let disposed = false;
	let stopObservingReleases: (() => void) | undefined;
	const pendingReminders = new Map<string, { instance: Instance; mailbox: string; unreadOnly: boolean }>();
	let widget: SubagentWidgetController | undefined;
	const deleteApprovals = new DeleteApprovalBroker(
		content => queueNotice(content),
		() => pi.getActiveTools().includes("subagent_delete_approval"),
	);

	const needsReap = new WeakSet<RpcSubprocess>();
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const generations = new WeakMap<Instance, number>();
	const bumpGeneration = (instance: Instance) => {
		const next = (generations.get(instance) ?? 0) + 1;
		generations.set(instance, next);
		instance.delivery?.cancel.abort();
		return next;
	};

	function sessionKey(context: ExtensionContext): string {
		const manager = context.sessionManager;
		return mainSessionKey(manager.getSessionFile(), context.cwd, manager.getSessionId());
	}

	function ensurePool(context: ExtensionContext, instanceRef?: string): InstancePool {
		// Validate before lookup, but keep the original spelling for legacy IDs.
		if (instanceRef !== undefined && !instanceRef.trim()) throw new Error("Invalid subagent instance reference: provide a non-blank ID or suffix.");
		if (closed || disposed) throw new Error("Main session has shut down.");
		const key = sessionKey(context);
		if (!pool || pool.sessionKey !== key) {
			stopObservingReleases?.();
			pool?.retire();
			clearSessionNotices();
			deleteApprovals.closeAll("Main session was replaced.");
			const next = pool = new InstancePool(key, stageRecoveryReminder, DiscoveryRetry.forSession(key));
			stopObservingReleases = onRetiredLeaseRelease(key, release => {
				if (closed || pool !== next || !ctx || sessionKey(ctx) !== key) return "retry";
				const recovered = next.recoverReleasedInstance(release);
				if (recovered.state === "retry") return "retry";
				if (recovered.state === "owned") {
					if (closed || pool !== next) return "retry";
					stageRecoveryReminder(recovered.instance);
				}
				return "done";
			});
		}
		ctx = context;
		return pool;
	}

	registerDeleteApprovalTool(pi, deleteApprovals, ensurePool);

	/**
	 * Async completion path (mailbox model). The dispatch tool call has already
	 * returned; the full result waits in the instance until the main agent
	 * fetches it via subagent_check. Only a LIGHT steer notification is pushed:
	 * it lands at the next tool boundary mid-run, or wakes the main agent when
	 * idle. Results are never pushed in full — the main agent pulls them.
	 */
	function runInBackground(instance: Instance, expectsOutput: boolean, task: string, currentPool: InstancePool): void {
		const generation = generations.get(instance);
		const client = instance.client;
		const delivery: NonNullable<Instance["delivery"]> = { dispatchId: instance.meta.dispatchId, cancel: new AbortController() };
		instance.delivery = delivery;
		// Drop revokes publication before it stops the client. That stop can still
		// settle this exact prompt: keep its timestamp, never its write authority.
		const sameDispatch = () => instance.delivery === delivery && instance.meta.dispatchId === delivery.dispatchId &&
			instance.client === client;
		const current = () => !closed && pool === currentPool && generations.get(instance) === generation && sameDispatch() &&
			!instance.abortInitiated && !delivery.cancel.signal.aborted;
		let warned = false;
		const onDelayed = () => {
			if (warned) return;
			warned = true;
			queueNotice(`Delivery for "${instance.meta.id}" is waiting for mailbox storage; it will retry without rerunning the task.`);
		};
		const withLease = <T,>(attempt: () => T, retryIo = false) =>
			withDeliveryLease(currentPool, instance, current, delivery.cancel.signal, attempt, onDelayed, retryIo);
		const read = () => withLease(() => readSubmission(instance), true);

		instance.runPromise = (async () => {
			let output = "";
			let problem: string | undefined;
			const timedPrompt = async (message: string, followUp = false): Promise<boolean> => {
				const previousEnd = delivery.promptEndedAt;
				let sent = false;
				try {
					const outcome = await runPrompt(instance, message, undefined, undefined, {
						onSent: () => {
							if (!sameDispatch()) return;
							sent = true;
							delivery.promptEndedAt = undefined;
						},
						onSettled: (preflightRejected) => {
							if (!sameDispatch()) return;
							// A failed write or explicit preflight rejection did not add another run.
							// A transport or provider failure after dispatch still has an end time.
							delivery.promptEndedAt = !followUp || (sent && !preflightRejected) ? Date.now() : previousEnd;
							currentPool.observePromptEnd(instance, delivery);
						},
					}, !expectsOutput && !followUp ? (text) => {
						// Snapshot before resolving the prompt: reload or synchronous exit can
						// retire this pool before the awaiting continuation runs. Retirement
						// cancels foreground delivery, not this dispatch's completed body.
						if (client && generations.get(instance) === generation && sameDispatch() &&
							!instance.abortInitiated && text.trim()) {
							delivery.textResult = { client, output: text };
						}
					} : undefined);
					if (!output.trim()) output = outcome.finalOutput;
					return true;
				} catch (error) {
					if (!output.trim()) problem = error instanceof Error ? error.message : String(error);
					return false;
				}
			};
			const succeeded = await timedPrompt(task);
			if (expectsOutput) {
				let submission = await read();
				if (!submission) return;
				if (submission.value.state === "missing" && succeeded) {
					// Confirm the lease again before sending. Never replay the nudge or
					// rerun the task to cope with a read failure, even after a prompt error.
					const nudge = await withLease(() => timedPrompt(
						"You finished without calling submit_result. Call submit_result exactly once now, with the required fields.", true,
					));
					if (!nudge) return;
					await nudge.value;
					submission = await read();
					if (!submission) return;
				}
				if (submission.value.state === "submitted") {
					output = submission.value.output;
					problem = undefined;
				} else if (submission.value.state === "invalid") {
					const invalid = "The structured result is invalid JSON.";
					if (output.trim()) output += `\n\n(note: ${invalid} Above is the subagent's raw text output.)`;
					else problem = problem ? `${problem} ${invalid}` : invalid;
				} else if (output.trim()) {
					output += "\n\n(note: the subagent did not submit the structured result; above is its raw text output)";
				}
			}
			if (!output.trim()) problem ??= "Run ended without producing any output (likely a provider failure).";

			const meta: InstanceMeta = {
				...currentPool.metaWithRunTiming(instance),
				status: output.trim() ? "awaiting_decision" : "recovered",
				unread: true,
				lastError: problem,
			};
			finishRunTiming(meta);
			const result = meta.status === "awaiting_decision" ? delivery.textResult ?? { output } : undefined;
			const committed = await withLease(() => currentPool.finishDelivery(instance, meta, result), true);
			if (!committed || !current()) return;
			const summary = problem === undefined ? "has completed" : `was interrupted: ${truncate(problem, 200)}`;
			queueNotice(`Subagent "${instance.meta.id}" (agent: ${instance.meta.agent}) ${summary}. ` +
				`Call subagent_check({ instance: "${instance.meta.id}" }) for details before continuing or dropping it.`);
		})().catch((error: unknown) => {
			if (current()) queueNotice(`Subagent "${instance.meta.id}" could not deliver its mailbox: ${String(error)}`);
		});
	}

	/** Run one prompt on a live client, streaming progress via onUpdate. */
	function runPrompt(
		instance: Instance,
		task: string,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined,
		timing: { onSent(): void; onSettled(preflightRejected: boolean): void },
		onCompleted?: (output: string) => void,
	): Promise<RunOutcome> {
		const client = instance.client;
		// An already-aborted signal (e.g. Esc during startup) must not send the task.
		if (!client || signal?.aborted) {
			timing.onSettled(false);
			return Promise.reject(new Error(!client ? "instance has no live process" : "aborted by user"));
		}
		// Usage is per-task and reset by the dispatch site; nudge rounds of the
		// same delivery must accumulate onto it.

		return new Promise<RunOutcome>((resolve, reject) => {
			let currentTextItem = "";
			let lastMessages: unknown;
			let done = false;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			let pollActive = false;
			let promptAccepted = false;
			let preflightRejected = false;
			let sawRunStart = false;
			let sawAgentEnd = false;
			let settledAborted = false;
			let idleStreak = 0;
			let failStreak = 0;
			let lastActivityAt = Date.now();
			const SILENCE_TIMEOUT_MS = 600_000;
			const touchActivity = () => {
				lastActivityAt = Date.now();
				idleStreak = 0;
				failStreak = 0;
			};
			const hasTimedOutSilently = () => Date.now() - lastActivityAt >= SILENCE_TIMEOUT_MS;
			const approvalRun = deleteApprovals.openRun({
				instanceId: instance.meta.id,
				agent: instance.meta.agent,
				client,
				isCurrent: () => pool?.owns(instance) === true && instance.client === client &&
					instance.meta.status === "running" && !instance.abortInitiated,
				onPending: touchActivity,
			});
			const pushToolItem = (text: string) => {
				currentTextItem = "";
				instance.displayItems.push({ type: "toolCall", text });
			};
			const report = (note: string) => {
				onUpdate?.({
					content: [{ type: "text", text: note }],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						displayItems: [...instance.displayItems],
						finalOutput: "",
						usage: instance.usage,
					},
				});
			};

			const offEvent = client.onEvent((event) => {
				if (event.type === "message_update") {
					touchActivity();
					const delta = (event.assistantMessageEvent as { type?: string; delta?: string } | undefined);
					if (delta?.type === "text_delta" && typeof delta.delta === "string") {
						currentTextItem += delta.delta;
						const last = instance.displayItems[instance.displayItems.length - 1];
						if (last?.type === "text") last.text = truncate(currentTextItem, 200);
						else instance.displayItems.push({ type: "text", text: truncate(currentTextItem, 200) });
						report("subagent running");
					}
				} else if (event.type === "tool_execution_start") {
					touchActivity();
					pushToolItem(formatToolCallItem(String(event.toolName ?? "?"), (event.args ?? {}) as Record<string, unknown>));
					report("subagent running");
				} else if (event.type === "tool_execution_update" || event.type === "turn_start" ||
					event.type === "turn_end" || event.type === "auto_retry_start" ||
					event.type === "auto_retry_end" || event.type === "compaction_start" ||
					event.type === "compaction_end" || event.type === "auto_compaction_start" ||
					event.type === "auto_compaction_end" || event.type === "summarization_retry_scheduled" ||
					event.type === "summarization_retry_attempt_start" || event.type === "summarization_retry_finished") {
					touchActivity();
				} else if (event.type === "tool_execution_end") {
					touchActivity();
					if (event.isError) {
						instance.displayItems.push({ type: "toolResult", text: String(event.toolName ?? ""), isError: true });
					}
				} else if (event.type === "agent_start") {
					touchActivity();
					sawRunStart = true;
					settledAborted = false;
				} else if (event.type === "agent_end") {
					touchActivity();
					// NOT the finish line: retries and compaction continuations (e.g.
					// the injected compact-forewarn) resume the child after agent_end.
					// Accumulate usage per segment; the run truly ends at agent_settled.
					lastMessages = event.messages;
					sawAgentEnd = true;
					const segment = aggregateUsage(event.messages);
					instance.usage.turns += segment.turns;
					instance.usage.input += segment.input;
					instance.usage.output += segment.output;
					instance.usage.cacheRead += segment.cacheRead;
					instance.usage.cacheWrite += segment.cacheWrite;
					instance.usage.cost += segment.cost;
					instance.usage.contextTokens = segment.contextTokens;
				} else if (event.type === "agent_settled") {
					touchActivity();
					if ((event as { aborted?: boolean }).aborted === true) {
						settledAborted = true;
					}
					void confirmIdle();
				}
			});

			// 0.85.x runs auto-compaction asynchronously AFTER agent_settled, and a
			// compaction-resumed run produces further output afterwards. Worse, a
			// FAILED compaction emits no settle at all, and a prompt handled as an
			// extension command starts no run at all (no events, no settle). So the
			// poll loop is armed the moment the prompt is accepted: probe live state
			// until the child is durably idle, then deliver. The no-run watchdog
			// (20 idle probes without agent_start ~ 10s) frees command-only prompts;
			// a 600s heartbeat-silence timeout (refreshed on any live activity or
			// pending approval) retires hung children without capping active runs.
			const waitForApproval = () => {
				if (!approvalRun.hasPending()) return false;
				touchActivity();
				pollActive = false;
				confirmIdle();
				return true;
			};
			const confirmIdle = () => {
				// Single polling chain per run: prompt-accept AND every agent_settled
				// may arm this, and concurrent chains would share (and burn) the
				// probe budget N times faster. The guard is held across the in-flight
				// probe too — a settle arriving mid-request must not arm a parallel
				// timer. It is released only when deliberately re-arming or retiring.
				if (done || pollActive || !promptAccepted) return;
				pollActive = true;
				settleTimer = setTimeout(() => {
					void (async () => {
						if (done) {
							pollActive = false;
							return;
						}
						if (waitForApproval()) return;
						try {
							const state = await client.getState();
							if (done || waitForApproval()) return;
							failStreak = 0;
							const busy = state.isStreaming || state.isCompacting || (state.pendingMessageCount ?? 0) > 0;
							idleStreak = busy ? 0 : idleStreak + 1;
							const delivered = (sawAgentEnd && idleStreak >= 2) || (!sawRunStart && idleStreak >= 20);
							if (!delivered) {
								if (!hasTimedOutSilently()) {
									pollActive = false;
									confirmIdle();
									return;
								}
								done = true;
								cleanup();
								needsReap.add(client);
								reject(client.killSync() ?? new Error("subagent produced no activity for 600s (silent timeout)"));
								return;
							}
						} catch {
							if (done || waitForApproval()) return;
							// Probe failed. Process gone -> offExit rejects. But a LIVE
							// child that stops servicing RPC (stalled event loop) must not
							// hang this handler forever: three consecutive failures with a
							// live process = wedged, retire as an interruption.
							pollActive = false;
							if (!client.alive) return;
							failStreak += 1;
							if (failStreak < 3 && !hasTimedOutSilently()) {
								confirmIdle();
								return;
							}
							done = true;
							cleanup();
							// A wedged child must be reaped, not just abandoned: the resume
							// guidance respawns only when the client is dead, and abort
							// refuses non-running instances — killing here is what makes
							// the leftover actually recoverable.
							needsReap.add(client);
							reject(client.killSync() ?? new Error("subagent stopped servicing RPC (wedged child)"));
							return;
						}
						finish();
					})();
				}, 500);
			};
			const finish = () => {
				if (done) return;
				done = true;
				cleanup();
				if (settledAborted && !instance.abortInitiated) {
					reject(new Error("subagent run was aborted internally before finishing"));
					return;
				}
				// 0.85.x reports provider failures through agent_end rather than
				// rejecting the RPC prompt, and extractFinalText walks BACKWARD past
				// the empty error turn to earlier prose — without this check a failed
				// tail turn would be delivered as a successful partial result.
				const stopError = terminalStopError(lastMessages);
				if (stopError) {
					reject(new Error(`subagent run ended on a provider error: ${stopError}`));
					return;
				}
				const finalOutput = extractFinalText(lastMessages);
				onCompleted?.(finalOutput);
				resolve({ finalOutput, messages: lastMessages });
			};

			const offExit = client.onExit((code) => {
				done = true;
				cleanup();
				reject(new Error(`subagent process exited mid-run (code ${code}). ${client.stderrText()}`.trim()));
			});

			const onAbort = () => {
				done = true;
				cleanup();
				void client.abort().catch(() => undefined);
				client.kill();
				reject(new Error("aborted by user"));
			};
			const cleanup = () => {
				// Record now, before reaping or any mailbox I/O (including sync shutdown).
				timing.onSettled(preflightRejected);
				approvalRun.close("Child prompt retired.");
				offEvent();
				offExit();
				if (settleTimer) clearTimeout(settleTimer);
				pollActive = false;
				signal?.removeEventListener("abort", onAbort);
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			pendingPrompts.add(client);
			client.prompt(task, {
				onSent: () => { if (!done && !preflightRejected) timing.onSent(); },
				onPreflightRejected: () => { preflightRejected = true; },
			}).then(
				() => {
					pendingPrompts.delete(client);
					promptAccepted = true;
					confirmIdle();
				},
				(error: unknown) => {
					pendingPrompts.delete(client);
					if (done) return;
					done = true;
					cleanup();
					if (error instanceof RpcTransportError) {
						needsReap.add(client);
						reject(client.killSync() ?? error);
					} else {
						// A responsive but unconfirmed preflight may still write its session. Leave
						// it alive for inspection, but require a confirmed stop before an explicit retry.
						if (error instanceof RpcPromptUnconfirmedError) needsReap.add(client);
						// An explicit business rejection needs no such quarantine.
						reject(error);
					}
				},
			);
		});
	}

	const INSTANCE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
	const NEW_INSTANCE_CLEANUP_WAIT_MS = 10_000;

	/**
	 * Compose the instance id as "<agent>-<name>". The name is chosen by the
	 * main agent for readability; invalid characters are REJECTED rather than
	 * sanitized, so the id the caller remembers always matches reality.
	 */
	function composeInstanceId(agentName: string, name: string | undefined): string {
		const trimmed = name?.trim();
		if (!trimmed) return `${agentName}-${randomUUID().slice(0, 8)}`;
		if (!INSTANCE_NAME_PATTERN.test(trimmed)) {
			throw new Error(`Invalid subagent name "${trimmed}": use 1-64 characters of letters, digits, underscore or hyphen.`);
		}
		return `${agentName}-${trimmed}`;
	}

	/**
	 * Resolve an instance reference. Exact id first; otherwise a unique
	 * "<agent>-<ref>" suffix match. Models sometimes remember only the name
	 * they chose, not the composed id — be forgiving on lookup (never on
	 * creation, where ambiguity would bite later).
	 */
	function resolveInstance(pool: InstancePool, ref: string): Instance | undefined {
		const exact = pool.get(ref);
		if (exact) return pool.recheckForeign(exact);
		const discovered = pool.retryExactDiscovery(ref);
		if (discovered) return discovered;
		return pool.resolveSuffixDiscovery(ref);
	}

	const decisionInstruction = (id: string) =>
		"\n\n---\nREQUIRED: before finishing your current run, call subagent_decide with " +
		`instance "${id}" and decision "keep" (retain it for follow-up exchanges) or "drop" (delete it). ` +
		"If you have not decided by the time your run ends, it is dropped automatically.";

	// Embed the agent list so the model sees its options without a discovery
	// round-trip. Registration-time snapshot: agents edited mid-session are
	// picked up on dispatch (discovery re-scans), subagent_list shows latest.
	const agentsSummary = discoverAgents().map((a) => `${a.name}: ${a.description}`).join("; ") || "none yet";

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a task to a specialized subagent running as an isolated resident Pi process. " +
			"Start a new one with { agent, task } and an optional absolute cwd (defaults to the main agent's directory); " +
			"continue an existing one with { instance, task } in its original directory (omit cwd). " +
			`Available agents: ${agentsSummary}. ` +
			"Every dispatch is ASYNCHRONOUS: the call returns immediately, a light notification arrives when the " +
			"subagent completes, and you fetch the full result with subagent_check. " +
			"After reading a result you must call subagent_decide to keep or drop the instance.",
		promptSnippet: "delegate an isolated task to a specialized subagent process",
		promptGuidelines: [
			"After reading a subagent result via subagent_check, immediately call subagent_decide (keep or drop) for that instance.",
			"Pass the instance id to continue a kept subagent instead of starting a new one.",
			"Dispatches are asynchronous: do not idle-wait after dispatching; the completion notification will arrive.",
			"When a subagent is interrupted or ends without output (usually a provider failure), do NOT drop it immediately: resume it with a short wrap-up inquiry first — its accumulated work is usually still in context and harvestable.",
			"Name new instances meaningfully (snake_case via the name parameter), e.g. name: frontend_auth_investigation.",
		],
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Agent name from a .md definition (required for a new instance)." })),
			cwd: Type.Optional(Type.String({
				description: "Absolute working directory for a NEW instance; defaults to the main agent's directory. Omit when continuing an existing instance.",
			})),
			task: Type.String({ description: "The task or follow-up instruction for the subagent." }),
			instance: Type.Optional(Type.String({ description: "Existing instance id to continue; omit to start fresh." })),
			name: Type.Optional(Type.String({
			description:
				"Custom name for a NEW instance (ignored when continuing via instance). The full id becomes \"<agent>-<name>\". " +
				"Pick a self-explanatory snake_case name describing the task, e.g. scout-frontend_auth_investigation. " +
				"Allowed: letters, digits, underscore, hyphen; max 64 chars; must be unique among living instances. " +
				"Omit for a random suffix.",
			})),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, context) {
			const currentPool = ensurePool(context, params.instance);
			const task = params.task;
			let instance: Instance;
			let agent: AgentConfig | undefined;
			if (signal?.aborted) throw new Error("Subagent dispatch was cancelled.");
			if (params.instance !== undefined) {
				if (params.cwd !== undefined) throw new Error("Omit cwd when continuing an existing instance.");
				const existing = resolveInstance(currentPool, params.instance);
				if (!existing) throw new Error(`No subagent instance "${params.instance}" in this session.`);
				instance = existing;
				currentPool.assertOwned(instance);
				currentPool.assertAbortSettled(instance);
				if (instance.starting || instance.meta.status === "running") {
					throw new Error(`Subagent instance "${instance.meta.id}" is still running its previous task.`);
				}
				if (instance.meta.status === "awaiting_decision" || instance.meta.unread) {
					throw new Error(`Result awaiting decision for "${instance.meta.id}". Use subagent_check, then subagent_decide (keep) before continuing.`);
				}
				agent = discoverAgents().find(a => a.name === instance.meta.agent);
			} else {
				const agents = discoverAgents();
				agent = agents.find(a => a.name === params.agent);
				if (!agent) throw new Error(`Unknown agent "${params.agent ?? ""}". Available: ${agents.map(a => a.name).join(", ") || "(none)"}.`);
				const cwd = resolveWorkingDirectory(params.cwd ?? context.cwd);
				const id = composeInstanceId(agent.name, params.name);
				// Share one deadline across successive local cleanups for this key,
				// then elect synchronously without borrowing any cleanup lease.
				const deadline = performance.now() + NEW_INSTANCE_CLEANUP_WAIT_MS;
				for (let pending; (pending = currentPool.pendingLeaseCleanup(id, deadline, signal)); ) {
					await pending;
					if (signal?.aborted) throw new Error("Subagent dispatch was cancelled.");
					if (closed || disposed || pool !== currentPool) {
						throw new Error("Main session was replaced during subagent lease cleanup. Retry the dispatch.");
					}
				}
				const now = Date.now();
				instance = {
					meta: {
						id, agent: agent.name, cwd, sessionId: randomUUID(), task,
						createdAt: now, updatedAt: now, status: "recovered",
						hasStructuredOutput: agent.output !== undefined,
					},
					dir: currentPool.directoryFor(id), displayItems: [], usage: emptyUsage(), finalOutput: "",
				};
				currentPool.add(instance);
			}

			// Reserve before any await. Metadata still describes the last committed run, both
			// in memory and on disk, until startup and mailbox retirement have succeeded.
			const generation = bumpGeneration(instance);
			let client = instance.client;
			const sameStartup = () => generations.get(instance) === generation && client === instance.client;
			const verify = () => {
				if (!sameStartup()) throw new Error(`Subagent "${instance.meta.id}" startup was superseded.`);
				currentPool.assertOwned(instance);
				if (signal?.aborted) throw new Error("Subagent dispatch was cancelled.");
			};
			instance.starting = true;
			instance.abortInitiated = false;
			let spawned = false;
			try {
				const next = { ...instance.meta, task, status: "running" as const, unread: false, lastError: undefined };
				if (!client?.alive || needsReap.has(client)) {
					if (!agent) throw new Error(`Agent definition "${instance.meta.agent}" no longer exists; cannot respawn.`);
					if (client) {
						await client.stopAndConfirm();
						verify();
						currentPool.detachStoppedClient(instance, client);
						client = undefined;
					}
					const cwd = resolveWorkingDirectory(next.cwd ?? context.cwd);
					const history = params.instance ? findHistory(cwd, next.sessionId, instance.dir, { coldResume: true }) : undefined;
					if (params.instance && !history) throw new Error(`No matching session history for "${next.id}"; drop it and start a new instance.`);
					const plan = await buildSpawn(agent, instance, cwd, context, history, verify);
					verify();
					const nextClient = new RpcSubprocess(plan.cwd, plan.args, plan.env, plan.assertCwd);
					currentPool.attachClient(instance, nextClient);
					client = nextClient;
					spawned = true;
					await client.start(signal);
					verify();
					Object.assign(next, {
						cwd: plan.cwd,
						startupDirectory: plan.startupDirectory,
						model: plan.model,
						thinking: plan.thinking,
						hasStructuredOutput: agent.output !== undefined,
					});
				} else {
					next.hasStructuredOutput ??= agent?.output !== undefined;
				}
				commitDispatch(currentPool, instance, next);
				runInBackground(instance, next.hasStructuredOutput === true, task, currentPool);
			} catch (error) {
				if (spawned && client && sameStartup() && currentPool.managesClient(instance)) {
					needsReap.add(client);
					const reapError = client.killSync();
					if (reapError) throw new AggregateError([error, reapError], `Startup failed and could not reap the child: ${reapError.message}`);
					// Only the writer journal needs the lease. If unavailable, retain the
					// guarded handle so the next dispatch or retirement can finish it.
					if (currentPool.owns(instance)) currentPool.detachStoppedClient(instance, client);
				}
				throw error;
			} finally {
				// This flag belongs to the local generation, not the filesystem lease.
				if (generations.get(instance) === generation) instance.starting = false;
			}

			return {
				content: [{
					type: "text" as const,
					text: `Subagent "${instance.meta.id}" is now running asynchronously. ` +
						"You will receive a light notification when it completes; fetch its result with subagent_check. " +
						"Do not idle-wait for it: continue with other work or end your turn. To interrupt it, call subagent_abort.",
				}],
				details: {
					instanceId: instance.meta.id,
					agent: instance.meta.agent,
					displayItems: instance.displayItems,
					finalOutput: "",
					usage: instance.usage,
				},
			};
		},

		renderCall: (args, theme) => renderSubagentCall(args as Record<string, unknown>, theme),
		renderResult: (result, { expanded }, theme) => renderSubagentResult(result, { expanded }, theme),
	});

	pi.registerTool({
		name: "subagent_decide",
		label: "Decide Subagent Fate",
		description:
			"decide what happens to a subagent instance after its result has been read via subagent_check: " +
			"\"keep\" retains the resident process and archives saved history; continuation depends on what is usable. \"drop\" kills it and deletes its files. " +
			"Mandatory after every subagent_check of a finished instance; undecided instances are dropped automatically when the run ends.",
		promptSnippet: "keep or drop a delivered subagent instance",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id from the subagent tool result." }),
			decision: Type.Union([Type.Literal("keep"), Type.Literal("drop")], { description: "\"keep\" or \"drop\"." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			const currentPool = ensurePool(context, params.instance);
			const instance = resolveInstance(currentPool, params.instance);
			if (!instance) throw new Error(`No subagent instance "${params.instance}" in this session.`);
			if (instance.foreignOwner) {
				throw new Error(
					currentPool.foreignMessage(instance.meta.id, instance.foreignOwner),
				);
			}

			if (params.decision === "drop") {
				const dropped = await currentPool.dropExplicitly(instance.meta.id, () => {
					// Only the admitted drop may cancel delivery. The pool owns any
					// failed terminal write while its drop barrier still holds the lease.
					bumpGeneration(instance);
					if (instance.client) needsReap.add(instance.client);
				});
				if (!dropped) throw new Error("Drop interrupted by session replacement.");
				return {
					content: [{ type: "text" as const, text: `Subagent instance "${instance.meta.id}" dropped and its files deleted.` }],
					details: { instanceId: instance.meta.id, decision: "drop" },
				};
			}

			const history = currentPool.keep(instance, context.cwd);
			const client = instance.client;
			const canContinueHot = client?.alive === true && !needsReap.has(client);
			const continuation = history === "resumable" ? "resumable" : canContinueHot ? "hot-only" : "unavailable";
			const historyNote = {
				resumable: "",
				none: "No saved session history exists yet. ",
				"archive-only-cwd": "Saved session history was archived, but there is no verified working directory for cold restart. ",
				"archive-only-non-utf8": "Saved session history was archived, but its path contains non-UTF-8 bytes and cannot be reopened by Pi. ",
				"archive-only-header": "Saved session history was archived, but its oversized header could not be verified for cold restart from this filename. ",
			}[history];
			const continueNote = continuation === "unavailable"
				? "The original process is not available for continuation."
				: `Continue it with subagent({ instance: "${instance.meta.id}", task }). ` +
					(continuation === "hot-only" ? "This works only while the original process remains usable. " : "") +
					"After the next delivery you must decide again; it is dropped automatically if you do not.";
			return {
				content: [{
					type: "text" as const,
					text: `Subagent instance "${instance.meta.id}" kept. ` + historyNote + continueNote,
				}],
				details: { instanceId: instance.meta.id, decision: "keep", history, continuation },
			};
		},
	});

	pi.registerTool({
		name: "subagent_abort",
		label: "Abort Subagent Run",
		description:
			"Interrupt a running subagent WITHOUT killing it: aborts its current task but keeps the process and " +
			"its full context alive, so you can then continue it with new instructions via subagent({ instance, task }) " +
			"or drop it via subagent_decide. Mainly for instances stuck in loops or heading the wrong way. " +
			"(Subagents are decoupled from the main agent: the user interrupting YOU with Esc never affects them — " +
			"this tool is the only way to interrupt one.)",
		promptSnippet: "interrupt a running subagent, keeping its process and context alive",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id of the running subagent to interrupt." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			const currentPool = ensurePool(context, params.instance);
			const instance = resolveInstance(currentPool, params.instance);
			if (!instance) throw new Error(`No subagent instance "${params.instance}" in this session.`);
			if (instance.foreignOwner) {
				throw new Error(
					currentPool.foreignMessage(instance.meta.id, instance.foreignOwner),
				);
			}
			currentPool.assertOwned(instance);
			if (currentPool.retryAbortedRun(instance)) {
				return {
					content: [{ type: "text" as const, text: `Finished saving the abort state for "${instance.meta.id}".` }],
					details: { instanceId: instance.meta.id, aborted: true },
				};
			}
			const client = instance.client;
			if (instance.starting) {
				// Invalidate the pending handshake before reaping. Its catch/finally can
				// no longer change this instance, even if a new startup begins immediately.
				bumpGeneration(instance);
				instance.starting = false;
				if (client) {
					needsReap.add(client);
					currentPool.finishAbortedStartup(instance, client);
				}
				return {
					content: [{ type: "text" as const, text: `Aborted startup of "${instance.meta.id}" before sending the task. The previous mailbox is unchanged.` }],
					details: { instanceId: instance.meta.id, aborted: true },
				};
			}
			if (instance.meta.status !== "running") {
				throw new Error(`Subagent instance "${instance.meta.id}" is not running (status: ${instance.meta.status}).`);
			}
			const retiring = instance.runPromise;
			currentPool.beginAbort(instance);
			if (client) deleteApprovals.closeClient(client, "Child run was aborted by the main agent.");

			// ONE deadline covers BOTH phases: the RPC abort itself can pend forever
			// (a child stuck in an abort-insensitive tool, or not answering RPC at
			// all — our send() has no timeout), and the run handler's retirement
			// (our own idle polling) may lag behind it. If either phase wedges, the
			// child is declared stuck: force-reap it SYNCHRONOUSLY (killSync — a
			// soft kill's grace window would let a respawn overlap the old process
			// on the same session directory), then degrade to a resumable leftover.
			let retireTimer: ReturnType<typeof setTimeout> | undefined;
			let retired = false;
			try {
				// RPC abort targets an active run, not a still-pending input preflight. In
				// that window only a confirmed stop can rule out a later start of the old task.
				retired = !!client?.alive && !pendingPrompts.has(client) && await Promise.race([
					(async () => {
						await client.abort();
						await retiring?.catch(() => undefined);
						return true;
					})(),
					new Promise<false>((resolve) => {
						retireTimer = setTimeout(() => resolve(false), 15_000);
					}),
				]);
			} catch {
				// A failed abort RPC is not proof of retirement. Use the same confirmed reap as a timeout.
				retired = false;
			} finally {
				// A referenced timer would keep a short-lived print-mode process
				// alive for the full 15s after the race already settled.
				if (retireTimer) clearTimeout(retireTimer);
			}
			// A drop attempt may only have suspended writes and then failed. Wait
			// for its outcome; storage errors are not proof of a committed drop.
			await currentPool.waitForDrop(instance);
			let reapError: Error | undefined;
			if (currentPool.abortInFlight(instance) && client && instance.client === client &&
				(!retired || needsReap.has(client) || !client.alive)) {
				retired = false;
				needsReap.add(client);
				// Force directly: stopAndConfirm can send a second soft abort on POSIX.
				reapError = client.killSync();
				if (!reapError) await retiring?.catch(() => undefined);
				await currentPool.waitForDrop(instance);
			}
			if (!currentPool.abortInFlight(instance)) {
				throw new Error(`Cannot finalize abort for "${instance.meta.id}": the original instance is no longer writable.`);
			}
			if (reapError && client) {
				try { currentPool.deferAbortStop(instance, client, reapError.message); }
				catch (saveError) {
					throw new AggregateError([reapError, saveError], `Abort state could not be saved after process cleanup failed: ${reapError.message}`);
				}
				throw reapError;
			}
			if (!retired || !client?.alive || instance.client !== client) {
				// A failed drop may already have detached a confirmed-stop client.
				const stoppedClient = instance.client === client ? client : undefined;
				currentPool.saveAbortedRun(instance, "recovered", "Run interrupted; its process was stopped. Any saved history remains available.", stoppedClient);
				return {
					content: [{
						type: "text" as const,
						text: `Subagent "${instance.meta.id}" was interrupted and its process was confirmed stopped. ` +
							`Its context is preserved. Do NOT drop it right away: resume it first with a short wrap-up inquiry, e.g. ` +
							`subagent({ instance: "${instance.meta.id}", task: "You were interrupted. Report what you accomplished so far, then submit your partial findings." }) ` +
							`— interrupted work is usually still in context and harvestable. Only drop it (subagent_decide) if the resume also fails.`,
					}],
					details: { instanceId: instance.meta.id, aborted: true, killed: true },
				};
			}
			currentPool.saveAbortedRun(instance, "awaiting_decision", "Run aborted by the main agent; no result was produced.");

			return {
				content: [{
					type: "text" as const,
					text: `Subagent "${instance.meta.id}" aborted. Its process and context are intact. ` +
						`Keep it via subagent_decide({ instance: "${instance.meta.id}", decision: "keep" }) before continuing, or drop it with subagent_decide.` +
						decisionInstruction(instance.meta.id),
				}],
				details: { instanceId: instance.meta.id, aborted: true },
			};
		},
	});

	pi.registerTool({
		name: "subagent_check",
		label: "Check Subagent Result",
		description:
			"Fetch the result of a subagent instance and mark it as read. This is the ONLY way results are " +
			"delivered: completion notifications are light pings, the full output lives here. " +
			"Works for finished (awaiting decision), interrupted (recovered) and kept instances; for a still-running " +
			"instance it reports progress instead. Includes the latest task's start time and elapsed duration (not lifetime totals). " +
			"After reading a finished result you MUST keep or drop it via subagent_decide.",
		promptSnippet: "fetch a subagent's result and mark it read",
		parameters: Type.Object({
			instance: Type.String({ description: "Instance id to check (exact id or the unique name suffix)." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, context) {
			const currentPool = ensurePool(context, params.instance);
			const instance = resolveInstance(currentPool, params.instance);
			if (!instance) throw new Error(`No subagent instance "${params.instance}" in this session. Use subagent_list to inspect.`);
			// Also verifies ownership for progress checks without consuming a running mailbox.
			if (!instance.foreignOwner) currentPool.markRead(instance);
			const timing = formatRunTiming(currentPool.metaWithRunTiming(instance));

			if (instance.foreignOwner) {
				const unavailable = instance.foreignResultUnavailable === true;
				const message = `The result for "${instance.meta.id}" is temporarily unreadable. Retry subagent_check.`;
				const output = unavailable ? "" : instance.finalOutput || (
					instance.meta.lastError ? `Last error: ${instance.meta.lastError}` :
					instance.meta.status === "running" ? "The run is still in progress; there is no result to read yet." :
					"(no local result recorded)"
				);
				return {
					content: [{
						type: "text" as const,
						text: `${timing}\n[${currentPool.foreignMessage(instance.meta.id, instance.foreignOwner)}]\n${unavailable ? message : output}`,
					}],
					...(unavailable ? { isError: true } : {}),
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						displayItems: instance.displayItems,
						finalOutput: output,
						usage: instance.usage,
						...(unavailable ? { isError: true, errorMessage: message, status: "temporarily_unreadable" } : {}),
						foreignOwnerPid: instance.foreignOwner.pid,
						writerPid: instance.foreignOwner.writerPid,
						writerKind: instance.foreignOwner.writerKind,
						unconfirmedReap: instance.foreignOwner.unconfirmedReap,
					},
				};
			}

			if (instance.starting || instance.meta.status === "running") {
				return {
					content: [{
						type: "text" as const,
						text: `${timing}\nSubagent "${instance.meta.id}" is still running. You will be notified when it completes; there is no result to read yet. ` +
							"If it is waiting for deletion approval, inspect subagent_delete_approval({ action: \"list\" }).",
					}],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						displayItems: instance.displayItems,
						finalOutput: "",
						usage: instance.usage,
						status: "running",
					},
				};
			}

			if (instance.meta.status === "recovered") {
				return {
					content: [{
						type: "text" as const,
						text: `${timing}\nSubagent "${instance.meta.id}" was interrupted and has no result.\n` +
							(instance.meta.lastError ? `Last error: ${instance.meta.lastError}\n` : "") +
							`Its context is preserved. Do NOT drop it right away: resume it first with a short wrap-up inquiry, e.g. ` +
							`subagent({ instance: "${instance.meta.id}", task: "You were interrupted. Report what you accomplished so far, then submit your partial findings." }) ` +
							`— interrupted work is usually still in context and harvestable. Only drop it (subagent_decide) if the resume also fails.`,
					}],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						displayItems: instance.displayItems,
						finalOutput: "",
						usage: instance.usage,
						status: "recovered",
						isError: true,
					},
					isError: true,
				};
			}

			const output = instance.finalOutput
				|| (instance.meta.lastError ? `No result was produced. ${instance.meta.lastError}` : "(subagent produced no text output)");
			return {
				content: [{ type: "text" as const, text: `${timing}\n${output}` + decisionInstruction(instance.meta.id) }],
				details: {
					instanceId: instance.meta.id,
					agent: instance.meta.agent,
					displayItems: instance.displayItems,
					finalOutput: output,
					usage: instance.usage,
				},
			};
		},

		renderCall: (args, theme) => renderSubagentCall(args as Record<string, unknown>, theme),
		renderResult: (result, { expanded }, theme) => renderSubagentResult(result, { expanded }, theme),
	});

	pi.registerTool({
		name: "subagent_list",
		label: "List Subagents",
		description:
			"List the subagent instances of the current session with their status " +
			"(starting / running / awaiting decision / kept / recovered leftover / deleting), whether the process is alive, " +
			"and an UNREAD marker on results not yet fetched via subagent_check. " +
			"Timing describes the latest task (not the instance lifetime) and is omitted during startup and deletion cleanup. " +
			"Inspect any pending child deletion requests with subagent_delete_approval({ action: \"list\" }).",
		promptSnippet: "list the subagent instances of the current session",
		parameters: Type.Object({}),

		async execute(_toolCallId, _params, _signal, _onUpdate, context) {
			const currentPool = ensurePool(context);
			const instances = currentPool.rescanFromDisk();
			const now = Date.now();
			const lines = instances.length === 0
				? ["Instances: none"]
				: ["Instances:", ...instances.map((i) => {
						const live = i.foreignOwner
							? currentPool.foreignMessage(i.meta.id, i.foreignOwner)
							: i.client?.alive
								? "resident"
								: "no process";
						const transition = currentPool.listTransition(i);
						if (transition) return `  ${i.meta.id} [${transition}, ${live}] agent=${i.meta.agent}`;
						const unread = !i.foreignOwner && i.meta.unread ? " UNREAD (call subagent_check)" : "";
						return `  ${i.meta.id} [${i.meta.status}, ${live}${unread}] agent=${i.meta.agent} ` +
							`task="${truncate(i.meta.task, 80)}"\n    ${formatRunTiming(currentPool.metaWithRunTiming(i), now)}`;
					})];
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
		},
	});

	// ---- Session lifecycle: recovery scan, reminder injection, sweep, cleanup ----

	// Compaction-in-flight notice guard. Pi's sendCustomMessage triggerTurn path
	// calls _runAgentPrompt directly and, unlike prompt(), never checks
	// isCompacting — so a completion notice landing while a compaction is
	// running would start an agent run DURING compaction. The compaction_end
	// full chat rebuild then destroys that run's streaming component, leaving
	// the session visibly "running" with nothing on screen. Hold notices from
	// session_before_compact until the compaction settles, then flush them.
	let compactionInFlight = false;
	const compactionHeldNotices: string[] = [];
	let compactionFlushTimer: ReturnType<typeof setTimeout> | undefined;

	const sendNotice = (content: string) => {
		try {
			pi.sendMessage(
				{ customType: "mpep-subagent-notice", display: false, content },
				{ triggerTurn: true, deliverAs: "steer" },
			);
		} catch {
			// During reload/shutdown the old extension context is already
			// invalidated; the instance stays discoverable via subagent_list.
		}
	};

	// All notice sources, including a settled compaction's batch, re-enter this policy.
	const queueNotice = (content: string) => {
		if (compactionInFlight) {
			compactionHeldNotices.push(content);
			return;
		}
		// A compaction request is queued and waiting for the session to go idle
		// (flag published by the compact-forewarn plugin). triggerTurn would start
		// a fresh run and postpone that idle state indefinitely, starving the
		// queued compaction. Deliver silently instead: the notice still enters
		// the context (and thus the upcoming compaction summary) without
		// starting a run.
		if ((globalThis as unknown as Record<symbol, unknown>)[Symbol.for("mpep.compact-forewarn.pending")]) {
			try {
				pi.sendMessage(
					{ customType: "mpep-subagent-notice", display: false, content },
					{ triggerTurn: false },
				);
			} catch {
				// Same invalidation caveat as sendNotice.
			}
			return;
		}
		sendNotice(content);
	};

	pi.on("session_before_compact", () => {
		compactionInFlight = true;
		// A new compaction supersedes any flush scheduled by the previous one.
		if (compactionFlushTimer) {
			clearTimeout(compactionFlushTimer);
			compactionFlushTimer = undefined;
		}
	});

	function clearSessionNotices(): void {
		if (compactionFlushTimer) clearTimeout(compactionFlushTimer);
		compactionFlushTimer = undefined;
		compactionInFlight = false;
		compactionHeldNotices.length = 0;
		pendingReminders.clear();
	}

	function probeSettlement(resumed = false): void {
		compactionFlushTimer = undefined;
		if (!compactionInFlight || closed || !ctx) return;
		if (!resumed && !ctx.isIdle()) {
			// session_compact precedes controller teardown. Elapsed time is not
			// evidence of settlement: the timer schedules only another state probe.
			compactionFlushTimer = setTimeout(probeSettlement, 250);
			compactionFlushTimer.unref?.();
			return;
		}
		compactionInFlight = false;
		const notices = compactionHeldNotices.splice(0);
		if (notices.length) queueNotice(notices.join("\n"));
	}

	const scheduleNoticeFlush = () => {
		if (!compactionInFlight || compactionFlushTimer) return;
		compactionFlushTimer = setTimeout(probeSettlement, 0);
		compactionFlushTimer.unref?.();
	};
	pi.on("session_compact", scheduleNoticeFlush);
	pi.on("session_compact_failed", scheduleNoticeFlush);
	pi.on("agent_start", () => {
		// The terminal compaction event armed this timer. An intervening new
		// compaction cancels it; an actual resumed run can already accept a steer.
		if (!compactionFlushTimer) return;
		clearTimeout(compactionFlushTimer);
		probeSettlement(true);
	});

	function stageRecoveryReminder(instance: Instance): void {
		const { meta } = instance;
		const mailbox = recoveryMailbox(meta);
		// A previously checked mailbox is not a new interruption on reload.
		// Also exclude read/kept results written before the read-mailbox stamp.
		if (meta.readMailbox === mailbox || (!meta.unread && meta.status !== "recovered")) return;
		pendingReminders.set(meta.sessionId, { instance, mailbox, unreadOnly: meta.unread === true });
	}

	pi.on("session_start", (_event, context) => {
		if (disposed) return;
		closed = false;
		deleteApprovals.closeAll("Main session started or switched.");
		const currentPool = ensurePool(context);
		// Rebind the presence widget to the fresh pool.
		widget?.dispose();
		widget = installSubagentWidget(context, currentPool);
		for (const instance of currentPool.recoverFromDisk()) {
			if (!instance.foreignOwner) stageRecoveryReminder(instance);
		}
	});

	pi.on("before_agent_start", event => ({
		systemPrompt: `${event.systemPrompt}\n\n${DELETE_APPROVAL_SUPERVISOR_PROMPT}`,
	}));

	// Only the model sees this projection; before_agent_start.message would persist it.
	pi.on("context", (event, context) => {
		const current = pool;
		if (closed || !current || sessionKey(context) !== current.sessionKey) return;
		retryRetiredLeaseReleases(current.sessionKey);
		current.retryDiscoveryForContext();
		const actionable: Instance[] = [];
		for (const [childSessionId, { instance, mailbox, unreadOnly }] of pendingReminders) {
			// A tool can read, drop or replace this mailbox before the next context.
			// Only a transient ownership probe failure should leave it staged.
			const { meta } = instance;
			if (recoveryMailbox(meta) !== mailbox || meta.readMailbox === mailbox || (unreadOnly && !meta.unread)) {
				pendingReminders.delete(childSessionId);
				continue;
			}
			const ownership = current.ownershipState(instance);
			if (ownership === "retry") continue;
			pendingReminders.delete(childSessionId);
			if (ownership !== "owned" || !markRecoveryReminderProjected(current.sessionKey, childSessionId, mailbox)) continue;
			actionable.push(instance);
		}
		if (!actionable.length) return;
		const content = [
			`[MPEP subagent] This session has ${actionable.length} leftover subagent instance(s) from an interrupted run:`,
			...actionable.map((i) => `  - ${i.meta.id} (agent: ${i.meta.agent}, status: ${i.meta.status})`),
			"Inspect them with subagent_list (or subagent_check), then either resume/continue or drop them with subagent_decide.",
		].join("\n");
		return { messages: [...event.messages, {
			role: "custom" as const, customType: "mpep-subagent-recovery", display: false,
			timestamp: Date.now(), content,
		}] };
	});

	// A new run means queued follow-up notifications have been consumed: from
	// now on the sweep may reclaim those instances if the model never decides.
	// (Unread results are spared by the sweep; see pool.sweepUndecided.)

	pi.on("agent_settled", async () => {
		// Hard guarantee behind the mandatory keep/drop question. The sweep must
		// wait for the whole run (not turn_end): a delivery and its decide call
		// land in DIFFERENT turns of the same run, so sweeping at turn_end would
		// drop every instance before the model gets a chance to decide.
		await pool?.sweepUndecided();
	});

	// Best-effort child reaping when the main process goes away. A force-kill of
	// the parent cannot be intercepted, but crash recovery covers that case.
	// The RPC pipe normally closes with the parent. A surviving writer must still
	// be ruled out by the lease before another host can resume its session.
	const retireSession = () => {
		closed = true;
		stopObservingReleases?.();
		stopObservingReleases = undefined;
		pool?.retire();
		pool = undefined;
		ctx = undefined;
		clearSessionNotices();
		deleteApprovals.closeAll("Main session shut down or reloaded.");
	};
	const finishProcess = () => {
		retireSession();
		flushRetiredPoolsBeforeExit();
	};
	process.on("exit", finishProcess);
	// Signals: coordinate SIGINT across MPEP plugins so sibling cleanups run
	// before re-raising SIGINT to terminate cleanly.
	const unregisterSigint = registerSigintCleanup(finishProcess);
	const onSigterm = () => {
		process.off("SIGTERM", onSigterm);
		retireSession();
		// If the host (e.g. Pi interactive/rpc/print mode) owns SIGTERM shutdown, let
		// its handler complete gracefully instead of re-raising a second SIGTERM.
		const hasExternalHandler = process.listeners("SIGTERM").some(
			(fn) => fn !== onSigterm && !isSignalExitListener(fn as (...args: never[]) => void),
		);
		if (!hasExternalHandler) {
			flushRetiredPoolsBeforeExit();
			process.kill(process.pid, "SIGTERM");
		}
	};
	process.on("SIGTERM", onSigterm);

	// TUI reload / session replacement invalidates this context right after; all
	// UI teardown must happen here while the context is still valid.
	pi.on("session_shutdown", () => {
		try {
			widget?.dispose();
		} catch {
			// UI teardown must never block process cleanup.
		}
		widget = undefined;
		retireSession();
	});

	installations[SLOT] = () => {
		disposed = true;
		process.off("exit", finishProcess);
		unregisterSigint();
		process.off("SIGTERM", onSigterm);
		if (compactionFlushTimer) {
			clearTimeout(compactionFlushTimer);
			compactionFlushTimer = undefined;
		}
		try {
			widget?.dispose();
		} catch {
			// The context may already be invalidated (reload ordering).
		} finally {
			widget = undefined;
			retireSession();
		}
		if (installations[SLOT] !== undefined) delete installations[SLOT];
	};
}
