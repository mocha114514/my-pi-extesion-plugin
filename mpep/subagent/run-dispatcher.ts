import { RpcPromptUnconfirmedError, RpcSubprocess, RpcTransportError } from "./client.ts";
import { COMMAND_WORK_EVENT } from "./command-work.ts";
import type { DeleteApprovalBroker } from "./delete-approvals.ts";
import type { Instance, InstancePool } from "./pool.ts";
import { aggregateUsage, extractFinalText, formatToolCallItem, terminalStopError, terminalStopReason, truncate } from "./render.ts";
import { finalizeOutcome, HANDLED_NOTICE, readSubmission, TOKEN_LIMIT_NOTICE, withDeliveryLease, type PromptOutcome } from "./result-delivery.ts";

export { TOKEN_LIMIT_NOTICE } from "./result-delivery.ts";

interface DeliveryControls {
	activePool(): InstancePool | undefined;
	deleteApprovals: DeleteApprovalBroker;
	generations: WeakMap<Instance, number>;
	needsReap: WeakSet<RpcSubprocess>;
	pendingPrompts: WeakSet<RpcSubprocess>;
	queueNotice(content: string): void;
}

/** Each runner owns its own RPC listeners, prompt generations and publication authority. */
export function createRunDispatcher(controls: DeliveryControls) {
	const { activePool, deleteApprovals, generations, needsReap, pendingPrompts, queueNotice } = controls;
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
		const current = () => activePool() === currentPool && generations.get(instance) === generation && sameDispatch() &&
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
			let observed: PromptOutcome = { output: "" };
			const timedPrompt = async (message: string, followUp = false): Promise<void> => {
				const previousEnd = delivery.promptEndedAt;
				let sent = false;
				const observe = (outcome: PromptOutcome) => {
					observed = followUp ? {
						...observed,
						output: observed.output.trim() ? observed.output : outcome.output,
						problem: observed.output.trim() ? observed.problem : outcome.problem,
						truncated: observed.truncated || outcome.truncated,
					} : outcome;
					// Capture before the promise continuation. Reload/exit can intervene
					// here or during output.json reads, even for structured roles.
					if (client && generations.get(instance) === generation && sameDispatch() && !instance.abortInitiated) {
						delivery.staged = { client, observed, expectsOutput };
					}
				};
				try {
					await runPrompt(instance, message, undefined, undefined, {
						onSent: () => {
							if (sent || !sameDispatch()) return;
							sent = true;
							delivery.promptEndedAt = undefined;
						},
						onSettled: (preflightRejected) => {
							if (!sameDispatch()) return;
							// A failed write or explicit preflight rejection did not add another run.
							delivery.promptEndedAt = !followUp || (sent && !preflightRejected) ? Date.now() : previousEnd;
							currentPool.observePromptEnd(instance, delivery);
						},
					}, observe);
				} catch (error) {
					// Transport interruption during retirement does not create a terminal
					// observation; the reaper can still deliver an already observed body.
					const outcome = { output: "", problem: error instanceof Error ? error.message : String(error) };
					if (current()) observe(outcome);
				}
			};
			await timedPrompt(task);
			let submission = expectsOutput ? await read() : undefined;
			if (expectsOutput && !submission) return;
			if (submission?.value.state === "missing" && observed.mayNudge && !observed.truncated && !observed.problem) {
				// A handled command owns its derived turns. Do not send another prompt
				// on its behalf, or replay the nudge to cope with a storage failure.
				const nudge = await withLease(() => timedPrompt(
					"You finished without calling submit_result. Call submit_result exactly once now, with the required fields.", true,
				));
				if (!nudge) return;
				await nudge.value;
				submission = await read();
				if (!submission) return;
			}
			const result = finalizeOutcome(observed, submission?.value, currentPool.metaWithRunTiming(instance).runEndedAt);
			const committed = await withLease(() => currentPool.finishDelivery(instance, result), true);
			if (!committed || !current()) return;
			const summary = result.lastError ? `was interrupted: ${truncate(result.lastError, 200)}.`
				: observed.handled && !observed.ran && result.output === HANDLED_NOTICE ? "handled the input locally; no model turn started."
					: result.outputTruncated ? `has completed with partial output ${TOKEN_LIMIT_NOTICE}.` : "has completed.";
			queueNotice(`Subagent "${instance.meta.id}" (agent: ${instance.meta.agent}) ${summary} ` +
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
		onCompleted: (outcome: PromptOutcome) => void,
	): Promise<void> {
		const client = instance.client;
		// An already-aborted signal (e.g. Esc during startup) must not send the task.
		if (!client || signal?.aborted) {
			timing.onSettled(false);
			return Promise.reject(new Error(!client ? "instance has no live process" : "aborted by user"));
		}
		// Usage is per-task and reset by the dispatch site; nudge rounds of the
		// same delivery must accumulate onto it.

		return new Promise<void>((resolve, reject) => {
			// Pi command failures have a command name but no request ID. Only the
			// exact command this serialized prompt invoked can explain its receipt.
			const commandPath = task.startsWith("/") ? `command:${task.slice(1).split(" ", 1)[0]}` : undefined;
			let commandError: string | undefined;
			let currentTextItem = "";
			let lastMessages: unknown;
			let done = false;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			let pollActive = false;
			let promptAccepted = false;
			let commandScopeClosed = false;
			let registeredCommand = false;
			let sawCommandWork = false;
			let pendingCommandWork = 0;
			let disposition: unknown;
			let ran = false;
			let activity = 0;
			let preflightRejected = false;
			let sawAgentEnd = false;
			let settledAborted = false;
			let idleStreak = 0;
			let failStreak = 0;
			const touchActivity = () => {
				activity++;
				idleStreak = 0;
				failStreak = 0;
			};
			const approvalRun = deleteApprovals.openRun({
				instanceId: instance.meta.id,
				agent: instance.meta.agent,
				client,
				isCurrent: () => instance.client === client && instance.meta.status === "running" && !instance.abortInitiated
					? activePool()?.ownershipState(instance) ?? "lost" : "lost",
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
				if (event.type === COMMAND_WORK_EVENT) {
					commandScopeClosed = event.open === false;
					registeredCommand = event.registered === true;
					pendingCommandWork = Number(event.pending);
					sawCommandWork ||= pendingCommandWork > 0;
					if (typeof event.error === "string") commandError ??= `Derived command work failed: ${event.error}`;
					touchActivity();
					confirmIdle();
				} else if (event.type === "extension_error" && event.event === "command" && commandPath && event.extensionPath === commandPath) {
					const detail = typeof event.error === "string" && event.error.trim() ? event.error : "unknown extension error";
					commandError = `Child command /${commandPath.slice("command:".length)} failed: ${detail}`;
					touchActivity();
				} else if (event.type === "agent_start" || event.type === "turn_start") {
					ran = true;
					touchActivity();
					sawAgentEnd = false;
					settledAborted = false;
					// A command handler can await a model turn before replying to prompt.
					// Its run watchdog must take over before that reply, not after it.
					confirmIdle();
				} else if (event.type === "message_update") {
					ran = true;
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
					ran = true;
					touchActivity();
					pushToolItem(formatToolCallItem(String(event.toolName ?? "?"), (event.args ?? {}) as Record<string, unknown>));
					report("subagent running");
				} else if (event.type === "tool_execution_update" || event.type === "turn_end" || event.type === "auto_retry_start" ||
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
				} else if (event.type === "agent_end") {
					ran = true;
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

			// Some hosts continue after agent_settled. Confirm stable idle; while the child
			// answers busy, silence is not failure (e.g. a long, quiet tool call).
			const waitForApproval = () => {
				if (!approvalRun.hasPending()) return false;
				touchActivity();
				pollActive = false;
				confirmIdle();
				return true;
			};
			const confirmIdle = () => {
				// Hold the single-chain guard across the probe as well as the timer.
				// Start events can arm liveness before receipt; stable idle cannot
				// complete a command whose handler hasn't returned its receipt yet.
				if (done || pollActive || (!promptAccepted && !ran && !sawCommandWork)) return;
				pollActive = true;
				settleTimer = setTimeout(() => {
					void (async () => {
						if (done) {
							pollActive = false;
							return;
						}
						if (waitForApproval()) return;
						const probeActivity = activity;
						try {
							const state = await client.getState();
							if (done || waitForApproval()) return;
							failStreak = 0;
							if (state.isStreaming) ran = true;
							const busy = pendingCommandWork > 0 || state.isStreaming || state.isCompacting || (state.pendingMessageCount ?? 0) > 0;
							idleStreak = busy || activity !== probeActivity ? 0 : idleStreak + 1;
							// A handled receipt can precede an async derived turn (e.g. /ask).
							// Give it the full no-agent-end grace period, including when a
							// state probe initially reports idle during the derived preflight.
							const localFinished = (disposition === "handled" || (disposition === undefined && registeredCommand)) && commandScopeClosed && !ran;
							const delivered = promptAccepted && ((localFinished && idleStreak >= 1) ||
								(sawAgentEnd && idleStreak >= 2) || idleStreak >= 20);
							if (!delivered) {
								pollActive = false;
								confirmIdle();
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
							if (probeActivity !== activity || ++failStreak < 3) {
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
				// Pi reports provider failures through agent_end. Do not mistake prose
				// from a prior turn for a successful outcome after a provider failure.
				const stopError = terminalStopError(lastMessages);
				const aborted = settledAborted && !instance.abortInitiated;
				const problem = commandError ?? (aborted ? "subagent run was aborted internally before finishing"
					: stopError ? `subagent run ended on a provider error: ${stopError}` : undefined);
				onCompleted({
					output: stopError || aborted ? "" : extractFinalText(lastMessages),
					problem,
					commandFailed: commandError ? true : undefined,
					handled: disposition === "handled" || (disposition === undefined && registeredCommand && commandScopeClosed) ? true : undefined,
					ran: ran ? true : undefined,
					// Older Pi replies without a disposition. A slash prompt's turn can
					// belong to its command handler, so only nudge a confirmed model prompt.
					mayNudge: ran && disposition !== "handled" && (!commandPath || disposition === "started" || disposition === "queued")
						? true : undefined,
					truncated: terminalStopReason(lastMessages) === "length" ? true : undefined,
				});
				resolve();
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
				reply => {
					pendingPrompts.delete(client);
					if (done) return;
					disposition = reply && typeof reply === "object" && "disposition" in reply ? reply.disposition : undefined;
					promptAccepted = true;
					touchActivity();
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
						if (commandError) {
							onCompleted({ output: "", problem: commandError, commandFailed: true });
							resolve();
						} else reject(error);
					}
				},
			);
		});
	}

	return runInBackground;
}
