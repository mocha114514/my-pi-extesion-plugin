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
import { attachRunner } from "./runner-lifecycle.ts";
import { discoverAgents, seedPresets, type AgentConfig } from "./agents.ts";
import { RpcSessionMismatchError, RpcSubprocess } from "./client.ts";
import { DELETE_APPROVAL_SUPERVISOR_PROMPT, registerDeleteApprovalTool } from "./delete-approvals.ts";
import { emptyUsage, InstancePool, type Instance, type InstanceMeta } from "./pool.ts";
import { UnconfirmedPreflightStop } from "./extension-preflight.ts";
import { DiscoveryRetry } from "./discovery-retry.ts";
import { unknownRetirementBlock } from "./legacy-retirement-latch.ts";
import { installSubagentNotices } from "./notices.ts";
import { createRunDispatcher, TOKEN_LIMIT_NOTICE } from "./run-dispatcher.ts";
import {
	adoptLegacyPendingReaps,
	adoptV1Retirements,
	hasProjectedRecoveryReminder,
	markRecoveryReminderProjected,
	onRetiredLeaseRelease,
	recoveryMailbox,
	retirementBlockReason,
	retryRetiredLeaseReleases,
	type ReleasedRetiredLease,
} from "./retired-pools.ts";
import { ensureSubagentDirs, legacyV2MainSessionKey, mainSessionIdentity, mainSessionKey, mainSessionStorageKey } from "./paths.ts";
import { buildSpawn, resolveWorkingDirectory } from "./spawn-policy.ts";
import { commitDispatch } from "./dispatch.ts";
import { formatRunTiming } from "./timing.ts";
import { installSubagentWidget, type SubagentWidgetController } from "./widget.ts";
import {
	renderSubagentCall,
	renderSubagentResult,
	snapshotProgress,
	truncate,
} from "./render.ts";

export default function (pi: ExtensionAPI): void {
	// Adopt outstanding historical work, never dispose another SDK runner.
	adoptLegacyPendingReaps();
	adoptV1Retirements();
	// Disabling removes the UI and tools, not responsibility for old writers.
	if (!isPluginEnabled("subagent")) return;

	ensureSubagentDirs();
	seedPresets();

	let ctx: ExtensionContext | undefined;
	let pool: InstancePool | undefined;
	let closed = false;
	let detachRunner: (() => void) | undefined;
	let stopObservingReleases: (() => void) | undefined;
	const pendingReminders = new Map<string, { instance: Instance; mailbox: string; unreadOnly: boolean }>();
	// Kept until a successful assistant response. Merely constructing a provider
	// request does not acknowledge a transient, non-persisted context message.
	const projectedRequest = new Map<string, string>();
	let widget: SubagentWidgetController | undefined;
	const refreshWidget = () => {
		// A detached UI must never steal a startup reservation or mask its outcome.
		try { widget?.refresh(); } catch { /* The next pool/UI change can redraw. */ }
	};

	const needsReap = new WeakSet<RpcSubprocess>();
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const starts = new Map<Instance, { cancel: AbortController; done: Promise<void>; cleanupFailure?: Error }>();
	const cancelStarts = () => {
		for (const { cancel } of starts.values()) cancel.abort(new Error("Subagent startup was cancelled."));
	};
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
		const blocked = retirementBlockReason();
		if (blocked) throw new Error(blocked);
		// Validate before lookup, but keep the original spelling for legacy IDs.
		if (instanceRef !== undefined && !instanceRef.trim()) throw new Error("Invalid subagent instance reference: provide a non-blank ID or suffix.");
		if (closed) throw new Error("Main session has shut down.");
		detachRunner ??= attachRunner(retireSession, context);
		const identity = mainSessionIdentity(context.sessionManager.getSessionFile(), context.cwd, context.sessionManager.getSessionId());
		const key = mainSessionStorageKey(identity);
		if (!pool || pool.sessionKey !== key) {
			stopObservingReleases?.();
			cancelStarts();
			pool?.retire();
			clearSessionNotices();
			deleteApprovals.closeAll("Main session was replaced.");
			const next = pool = new InstancePool(key, stageRecoveryReminder, DiscoveryRetry.forSession(key), identity);
			const observe = (release: ReleasedRetiredLease) => {
				if (closed || pool !== next || !ctx || sessionKey(ctx) !== key) return "unrelated";
				const recovered = next.recoverReleasedInstance(release);
				if (recovered.state !== "owned") return recovered.state;
				if (closed || pool !== next) return "retry";
				stageRecoveryReminder(recovered.instance);
				return "done";
			};
			const stopCurrent = onRetiredLeaseRelease(key, observe);
			const stopLegacy = onRetiredLeaseRelease(legacyV2MainSessionKey(identity), observe);
			stopObservingReleases = () => { stopCurrent(); stopLegacy(); };
		}
		ctx = context;
		return pool;
	}

	const deleteApprovals = registerDeleteApprovalTool(pi, (content, guard) => queueNotice(content, guard), ensurePool);

	const runInBackground = createRunDispatcher({
		activePool: () => closed || unknownRetirementBlock() ? undefined : pool,
		deleteApprovals, generations, needsReap, pendingPrompts,
		queueNotice: (content, guard) => queueNotice(content, guard),
	});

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
	// round-trip. Dispatch validates definitions live; the tool description is a
	// registration-time snapshot. Reload the main session after adding or renaming a role.
	const agentsSummary = discoverAgents().map((a) => `${a.name}: ${a.description}`).join("; ") || "none yet";

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a task to a specialized subagent running as an isolated resident Pi process. " +
			"Start a new one with { agent, task } and an optional absolute cwd (defaults to the main agent's directory); " +
			"continue an existing one with { instance, task } in its original directory (omit cwd). " +
			`Available agents (reload the main session after adding or renaming role templates): ${agentsSummary}. ` +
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
			let retryFresh = false;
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
					if (closed || pool !== currentPool) {
						throw new Error("Main session was replaced during subagent lease cleanup. Retry the dispatch.");
					}
				}
				const existing = currentPool.get(id);
				if (existing && currentPool.hasRetryableFreshReservation(existing)) {
					currentPool.assertOwned(existing);
					if (existing.starting || existing.meta.cwd !== cwd) {
						throw new Error(`Subagent "${id}" still holds an earlier reservation. Retry cleanup with subagent_decide (drop).`);
					}
					// The installer may still own provisional files inside the mailbox.
					// Recheck the fresh reservation only after that cleanup completes.
					instance = existing;
					retryFresh = true;
				} else {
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
			}

			// Reserve before any await. Metadata still describes the last committed run, both
			// in memory and on disk, until startup and mailbox retirement have succeeded.
			let finishStartup!: () => void;
			const startup = {
				cancel: new AbortController(),
				done: new Promise<void>(resolve => { finishStartup = resolve; }),
				cleanupFailure: undefined as Error | undefined,
			};
			const detachStartup = currentPool.trackStartup(instance, startup.done);
			const generation = bumpGeneration(instance);
			starts.set(instance, startup);
			const startupSignal = signal ? AbortSignal.any([signal, startup.cancel.signal]) : startup.cancel.signal;
			let client = instance.client;
			const sameStartup = () => generations.get(instance) === generation && client === instance.client;
			const verify = () => {
				if (!sameStartup()) throw new Error(`Subagent "${instance.meta.id}" startup was superseded.`);
				currentPool.assertOwned(instance);
				startupSignal.throwIfAborted();
			};
			instance.starting = true;
			refreshWidget();
			instance.abortInitiated = false;
			let spawned = false;
			let warmMismatch = false;
			try {
				const cleanup = currentPool.retryPreflightCleanup(instance);
				if (cleanup) {
					try { await cleanup; }
					catch (error) {
						startup.cleanupFailure = error instanceof Error ? error : new Error(String(error));
						throw startup.cleanupFailure;
					}
					verify();
				}
				if (retryFresh && !currentPool.isUnstarted(instance)) {
					throw new Error(`Subagent "${instance.meta.id}" is not a fresh reservation; continue or drop the existing instance.`);
				}
				const next = { ...instance.meta, task, status: "running" as const, unread: false, outputTruncated: undefined, lastError: undefined };
				let assertColdInputs: (() => void) | undefined;
				if (!client?.alive || needsReap.has(client)) {
					if (!agent) throw new Error(`Agent definition "${instance.meta.agent}" no longer exists; cannot respawn.`);
					if (client) {
						await client.stopAndConfirm();
						verify();
						currentPool.detachStoppedClient(instance, client);
						client = undefined;
					}
					const cwd = resolveWorkingDirectory(next.cwd ?? context.cwd);
					const needsHistory = params.instance !== undefined && !currentPool.isUnstarted(instance);
					const history = needsHistory ? currentPool.resumeHistory(instance, cwd) : undefined;
					if (needsHistory && !history) throw new Error(`No matching session history for "${next.id}"; drop it and start a new instance.`);
					const plan = await buildSpawn(agent, instance, cwd, context, history, verify, startupSignal);
					verify();
					assertColdInputs = () => {
						verify();
						if (history) currentPool.assertResumeSource(instance, history, client?.alive ? client : undefined);
						plan.assertCwd();
					};
					const nextClient = new RpcSubprocess(plan.cwd, plan.args, plan.env, assertColdInputs, { id: next.sessionId, file: history });
					currentPool.attachClient(instance, nextClient, history);
					client = nextClient;
					spawned = true;
					await client.start(startupSignal);
					if (!client.alive) throw new Error(`Subagent "${next.id}" closed before dispatch.`);
					Object.assign(next, {
						cwd: plan.cwd,
						startupDirectory: plan.startupDirectory,
						model: plan.model,
						thinking: plan.thinking,
						hasStructuredOutput: agent.output !== undefined,
					});
				} else {
					const resident = client;
					const file = await resident.verifySession({ id: next.sessionId }, startupSignal).catch((error: unknown) => {
						// Only a positive identity mismatch condemns a live writer. A
						// timeout or an unreadable keep receipt can be retried in place.
						if (error instanceof RpcSessionMismatchError) {
							warmMismatch = true;
							needsReap.add(resident);
						}
						throw error;
					});
					verify();
					currentPool.assertWarmResumeSource(instance, file, resident);
					next.hasStructuredOutput ??= agent?.output !== undefined;
				}
				// Readiness can outlive the selected cwd or history. Check before
				// retiring the prior mailbox, while its keep receipt is still current.
				assertColdInputs?.();
				commitDispatch(currentPool, instance, next);
				runInBackground(instance, next.hasStructuredOutput === true, task, currentPool);
			} catch (error) {
				if (startup.cleanupFailure) throw startup.cleanupFailure; // A retry failed; keep the original owner.
				if (error instanceof UnconfirmedPreflightStop) {
					currentPool.retainPreflightCleanup(instance, error);
					startup.cleanupFailure = error;
					throw error; // Do not roll back a fresh reservation on an unconfirmed stop.
				}
				try {
					if ((spawned || warmMismatch) && client && sameStartup() && currentPool.managesClient(instance)) {
						needsReap.add(client);
						await client.stopAndConfirm();
						if (currentPool.owns(instance)) currentPool.detachStoppedClient(instance, client);
					}
					if (params.instance === undefined && generations.get(instance) === generation && currentPool.managesClient(instance)) {
						await currentPool.rollbackUnstarted(instance);
					}
				} catch (cleanup) {
					startup.cleanupFailure = new AggregateError([error, cleanup],
						`Startup of "${instance.meta.id}" failed and cleanup could not be confirmed: ${String(cleanup)}`);
					throw startup.cleanupFailure;
				}
				throw error;
			} finally {
				// An admitted drop supersedes the dispatch generation immediately,
				// even if it fails. Only a replacement startup can take over this flag.
				if (starts.get(instance) === startup) {
					instance.starting = false;
					starts.delete(instance);
				}
				detachStartup();
				finishStartup();
				if (pool === currentPool) refreshWidget();
			}

			return {
				content: [{
					type: "text" as const,
					text: `Subagent "${instance.meta.id}" is now running asynchronously. ` +
						"You will receive a light notification when it completes; fetch its result with subagent_check. " +
						"Do not idle-wait for it: continue with other work or end your turn. To interrupt it, call subagent_abort.",
				}],
				details: {
					status: "running",
					instanceId: instance.meta.id,
					agent: instance.meta.agent,
					...snapshotProgress(instance),
					finalOutput: "",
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
				const startup = starts.get(instance);
				const dropped = await currentPool.dropExplicitly(instance.meta.id, () => {
					// Only the admitted drop may cancel delivery. The pool owns any
					// failed terminal write while its drop barrier still holds the lease.
					startup?.cancel.abort(new Error("Instance was dropped during startup."));
					bumpGeneration(instance);
					if (instance.client) needsReap.add(instance.client);
					// The pool owns the RPC stop. Drain any installer before deleting its mailbox.
					return startup?.done.then(() => { if (startup.cleanupFailure) throw startup.cleanupFailure; });
				});
				if (!dropped) throw new Error("Drop interrupted by session replacement.");
				return {
					content: [{ type: "text" as const, text: `Subagent instance "${instance.meta.id}" dropped and its files deleted.` }],
					details: { instanceId: instance.meta.id, decision: "drop" },
				};
			}

			const history = currentPool.keep(instance, context.cwd);
			const client = instance.client;
			// Pi cannot report an exact JS string for a raw non-UTF-8 archive,
			// so even a resident writer cannot satisfy the warm resume check.
			const canContinueHot = history !== "archive-only-non-utf8" && client?.alive === true && !needsReap.has(client);
			const coldDefinition = history === "resumable" && discoverAgents().some(role => role.name === instance.meta.agent);
			const continuation = coldDefinition ? "resumable" : canContinueHot ? "hot-only" : "unavailable";
			const historyNote = {
				resumable: coldDefinition ? "" : "History is archived, but the agent definition is unavailable for a cold restart. ",
				none: "No saved session history exists yet. ",
				"archive-only-cwd": "Saved session history was archived, but there is no verified working directory for cold restart. ",
				"archive-only-non-utf8": "Saved session history was archived, but its path contains non-UTF-8 bytes and cannot be reopened by Pi. ",
				"archive-only-header": "Saved session history was archived, but its oversized header could not be verified for cold restart from this filename. ",
			}[history];
			const continueNote = continuation === "unavailable"
				? (history === "archive-only-non-utf8" ? "This archive cannot be used for continuation." : "The original process is not available for continuation.")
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
			const startup = starts.get(instance);
			if (startup) {
				// The startup owner is responsible for both the installer and the RPC tree.
				// Keep its reservation until both have actually stopped, not just until abort().
				startup.cancel.abort(new Error("Subagent startup was aborted before dispatch."));
				await startup.done;
				if (startup.cleanupFailure) throw startup.cleanupFailure;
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
			const runTiming = instance.starting ? "Starting: this task has not been dispatched or timed yet."
				: formatRunTiming(currentPool.metaWithRunTiming(instance));
			const mcpDiagnostics = instance.client?.mcpDiagnostics() ?? [];
			const timing = mcpDiagnostics.length ? `${runTiming}\n${mcpDiagnostics.join("\n")}` : runTiming;

			const { lastError, outputTruncated } = instance.meta;
			const output = instance.finalOutput;
			const headers = [
				outputTruncated && !output.startsWith(TOKEN_LIMIT_NOTICE) ? TOKEN_LIMIT_NOTICE : undefined,
				lastError ? `Last error: ${lastError}` : undefined,
			].filter(Boolean);
			const renderBody = (fallback: string) => [...headers, output || fallback].join("\n");

			if (instance.foreignOwner) {
				if (instance.foreignResultUnavailable) {
					throw new Error(`The result for "${instance.meta.id}" is temporarily unreadable. Retry subagent_check.`);
				}
				const body = renderBody(instance.meta.status === "running" ? "The run is still in progress; there is no result to read yet."
					: "(no local result recorded)");
				const isError = Boolean(lastError) || instance.meta.status === "recovered";
				return {
					isError,
					content: [{
						type: "text" as const,
						text: `${timing}\n[${currentPool.foreignMessage(instance.meta.id, instance.foreignOwner)}]\n${body}`,
					}],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						...snapshotProgress(instance),
						finalOutput: output,
						foreignOwnerPid: instance.foreignOwner.pid,
						writerPid: instance.foreignOwner.writerPid,
						writerKind: instance.foreignOwner.writerKind,
						unconfirmedReap: instance.foreignOwner.unconfirmedReap,
						outputTruncated,
						isError,
						errorMessage: lastError,
					},
				};
			}

			if (instance.starting || instance.meta.status === "running") {
				return {
					content: [{
						type: "text" as const,
						text: instance.starting ? `${timing}\nSubagent "${instance.meta.id}" is preparing its process; no result is available yet.`
							: `${timing}\nSubagent "${instance.meta.id}" is still running. You will be notified when it completes; there is no result to read yet. ` +
							"If it is waiting for deletion approval, inspect subagent_delete_approval({ action: \"list\" }).",
					}],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						...snapshotProgress(instance),
						finalOutput: "",
						status: instance.starting ? "starting" : "running",
					},
				};
			}

			if (instance.meta.status === "recovered") {
				return {
					isError: true,
					content: [{
						type: "text" as const,
						text: `${timing}\n${renderBody(`Subagent "${instance.meta.id}" was interrupted and has no result.`)}\n` +
							`Its context is preserved. Do NOT drop it right away: resume it first with a short wrap-up inquiry, e.g. ` +
							`subagent({ instance: "${instance.meta.id}", task: "You were interrupted. Report what you accomplished so far, then submit your partial findings." }) ` +
							`— interrupted work is usually still in context and harvestable. Only drop it (subagent_decide) if the resume also fails.`,
					}],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						...snapshotProgress(instance),
						finalOutput: "",
						status: "recovered",
						isError: true,
						errorMessage: lastError ?? "The run was interrupted without a result.",
						outputTruncated,
					},
				};
			}

			const isError = Boolean(lastError);
			return {
				isError,
				content: [{ type: "text" as const, text: `${timing}\n${renderBody("(subagent produced no text output)")}` + decisionInstruction(instance.meta.id) }],
				details: {
					instanceId: instance.meta.id,
					agent: instance.meta.agent,
					...snapshotProgress(instance),
					finalOutput: output,
					outputTruncated,
					isError,
					errorMessage: lastError,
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
			const legacy = currentPool.legacyListStatus();
			if (legacy.blocked.length) {
				lines.push("Verified legacy mailboxes not imported (retry with the full ID):");
				for (const row of legacy.blocked) lines.push(`  ${row.id} [${row.state}]`);
			}
			if (legacy.unverified) lines.push("Some legacy storage could not be verified and was not imported.");
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
		},
	});

	// ---- Session lifecycle: recovery scan, reminder injection, sweep, cleanup ----

	const { queue: queueNotice, clear: resetNoticeQueue } = installSubagentNotices(pi, () => closed ? undefined : ctx);

	function clearSessionNotices(): void {
		resetNoticeQueue();
		pendingReminders.clear();
		projectedRequest.clear();
	}

	function stageRecoveryReminder(instance: Instance): void {
		const { meta } = instance;
		const mailbox = recoveryMailbox(meta);
		// A previously checked mailbox is not a new interruption on reload.
		// Also exclude read/kept results written before the read-mailbox stamp.
		if (meta.readMailbox === mailbox || (!meta.unread && meta.status !== "recovered")) return;
		pendingReminders.set(meta.sessionId, { instance, mailbox, unreadOnly: meta.unread === true });
	}

	pi.on("session_start", (_event, context) => {
		const blocked = retirementBlockReason();
		if (blocked) {
			widget?.dispose();
			widget = undefined;
			retireSession();
			if (context.hasUI) context.ui.notify(blocked, "error");
			return;
		}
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

	// Additive on purpose. Returning a `systemPrompt` override would freeze the
	// prompt text at this hook and silently mask every section that later hooks
	// add (Pi's built-ins such as codemode load after package extensions), while
	// the transcript would still record them. A named section keeps the rule
	// visible to the model and lets Pi diff it like any other section.
	const SUPERVISOR_SECTION = "subagent-delete-supervision";
	pi.on("before_agent_start", event => {
		event.systemPromptOptions.sections[SUPERVISOR_SECTION] = DELETE_APPROVAL_SUPERVISOR_PROMPT;
	});

	// Only the model sees this projection; before_agent_start.message would persist it.
	pi.on("context", (event, context) => {
		const current = pool;
		if (closed || !current || sessionKey(context) !== current.sessionKey || retirementBlockReason()) return;
		retryRetiredLeaseReleases(current.sessionKey);
		if (current.mainSession) retryRetiredLeaseReleases(legacyV2MainSessionKey(current.mainSession));
		current.retryDiscoveryForContext();
		projectedRequest.clear();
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
			if (ownership !== "owned" || hasProjectedRecoveryReminder(current.sessionKey, childSessionId, mailbox)) {
				pendingReminders.delete(childSessionId);
				continue;
			}
			projectedRequest.set(childSessionId, mailbox);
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

	pi.on("message_end", (event, context) => {
		const message = event.message;
		if (!pool || closed || !projectedRequest.size || message.role !== "assistant" ||
			sessionKey(context) !== pool.sessionKey) return;
		if (message.stopReason !== "error" && message.stopReason !== "aborted") {
			for (const [id, mailbox] of projectedRequest) {
				const entry = pendingReminders.get(id);
				if (entry?.mailbox !== mailbox || recoveryMailbox(entry.instance.meta) !== mailbox) continue;
				markRecoveryReminderProjected(pool.sessionKey, id, mailbox);
				pendingReminders.delete(id);
			}
		}
		projectedRequest.clear();
	});

	// A new run means queued follow-up notifications have been consumed: from
	// now on the sweep may reclaim those instances if the model never decides.
	// (Unread results are spared by the sweep; see pool.sweepUndecided.)

	pi.on("agent_settled", async () => {
		// Hard guarantee behind the mandatory keep/drop question. The sweep must
		// wait for the whole run (not turn_end): a delivery and its decide call
		// land in DIFFERENT turns of the same run, so sweeping at turn_end would
		// drop every instance before the model gets a chance to decide.
		if (!retirementBlockReason()) await pool?.sweepUndecided();
	});

	// Best-effort child reaping when the main process goes away. A force-kill of
	// the parent cannot be intercepted, but crash recovery covers that case.
	// The RPC pipe normally closes with the parent. A surviving writer must still
	// be ruled out by the lease before another host can resume its session.
	const retireSession = () => {
		closed = true;
		const retiring = pool;
		pool = undefined;
		ctx = undefined;
		try {
			cancelStarts();
			stopObservingReleases?.();
			retiring?.retire();
			clearSessionNotices();
			deleteApprovals.closeAll("Main session shut down or reloaded.");
			widget?.dispose();
		} finally {
			widget = undefined;
			stopObservingReleases = undefined;
			detachRunner?.();
			detachRunner = undefined;
		}
	};
	// A normal shutdown can await startup owners. Direct SDK disposal is
	// synchronous: retireSession revokes launch authority and the reaper follows up.
	pi.on("session_shutdown", async () => {
		closed = true;
		cancelStarts();
		try { await Promise.all([...starts.values()].map(startup => startup.done)); }
		finally { retireSession(); }
	});
}
