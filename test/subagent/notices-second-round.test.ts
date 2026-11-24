import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DELETE_CANCEL_PREFIX, encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";
import type { RpcEvent, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/client.ts";
import { DeleteApprovalBroker, type DeleteApprovalOwnership } from "../../mpep/subagent/delete-approvals.ts";
import { installSubagentNotices, type SubagentNoticeGuard } from "../../mpep/subagent/notices.ts";

function pendingApprovals(queue: (content: string, guard: SubagentNoticeGuard) => void) {
	let ownership: DeleteApprovalOwnership = "owned";
	let available = true;
	let onEvent!: (event: RpcEvent) => void;
	let onUIRequest!: RpcUIRequestHandler;
	const broker = new DeleteApprovalBroker(queue, () => available);
	const run = broker.openRun({
		instanceId: "test-child",
		agent: "fixture",
		isCurrent: () => ownership,
		client: {
			alive: true,
			onEvent(listener) { onEvent = listener; return () => {}; },
			onUIRequest(listener) { onUIRequest = listener; return () => {}; },
			onExit: () => () => {},
		},
	});
	onEvent({ type: "agent_start" });
	onEvent({ type: "turn_start" });
	return {
		broker,
		run,
		setOwnership: (value: DeleteApprovalOwnership) => { ownership = value; },
		setAvailable: (value: boolean) => { available = value; },
		startTool: (toolCallId: string) => onEvent({ type: "tool_execution_start", toolCallId }),
		request(toolCallId: string) {
			onEvent({ type: "tool_execution_start", toolCallId });
			const replies: RpcUIResponse[] = [];
			assert.equal(onUIRequest({
				method: "select",
				title: encodeDeleteRequest({
					toolCallId, toolName: "bash", cwd: ".", command: "fixture command", reasons: ["fixture"], arguments: {},
				}),
				options: ["deny", "approve"],
			}, response => { replies.push(response); return true; }), true);
			return replies;
		},
		cancel: (toolCallId: string) => onUIRequest({ method: "notify", message: DELETE_CANCEL_PREFIX + toolCallId }, () => false),
	};
}

function noticeRunner() {
	let idle = true;
	const listeners = new Map<string, (event: object) => void>();
	const sent: Array<{ content: string; triggerTurn: boolean }> = [];
	const pi = {
		on(type: string, listener: (event: object) => void) { listeners.set(type, listener); },
		sendMessage(message: { content: string }, options: { triggerTurn: boolean }) {
			sent.push({ content: message.content, triggerTurn: options.triggerTurn });
		},
	};
	const emit = (type: string, fields = {}) => listeners.get(type)?.({ type, ...fields });
	return {
		...installSubagentNotices(pi as unknown as Pick<ExtensionAPI, "on" | "sendMessage">, () => ({ isIdle: () => idle })),
		sent,
		emit,
		setIdle: (value: boolean) => { idle = value; },
		startRequest: (toolCallId = "request") => emit("tool_execution_start", { toolName: "request_compaction", toolCallId }),
		endRequest: (toolCallId = "request", accepted = true) => emit("tool_execution_end", {
			toolName: "request_compaction", toolCallId, result: { terminate: accepted }, isError: !accepted,
		}),
	};
}

test("ownership recovery wakes a live request once per retry edge, including retry seen only on an RPC event", () => {
	const notices: string[] = [];
	const approvals = pendingApprovals(text => notices.push(text));
	approvals.request("call");
	const [{ requestId }] = approvals.broker.list();
	assert.equal(notices.length, 1);

	approvals.setOwnership("retry");
	approvals.startTool("unrelated");
	approvals.setOwnership("owned");
	assert.equal(approvals.broker.list(requestId)[0].ownership, "owned");
	assert.match(notices[1], /Ownership could be verified again/);
	assert.ok(notices[1].includes(requestId));
	assert.equal(approvals.run.hasPending(), true);
	approvals.broker.list();
	assert.equal(notices.length, 2);

	approvals.setOwnership("retry");
	assert.equal(approvals.run.hasPending(), true);
	assert.equal(approvals.broker.list(requestId)[0].ownership, "retry");
	approvals.setOwnership("owned");
	assert.equal(approvals.run.hasPending(), true);
	approvals.broker.list();
	assert.equal(notices.length, 3);
});

test("reconciliation does not wake cancelled, directly decided, or disabled requests", () => {
	const keys: string[] = [];
	const approvals = pendingApprovals((_text, guard) => keys.push(guard.key));
	approvals.setOwnership("retry");
	const cancelled = approvals.request("cancelled");
	approvals.request("decided");
	approvals.request("retained");
	const [cancelledId, decidedId, retainedId] = keys;

	approvals.setOwnership("owned");
	approvals.cancel("cancelled");
	assert.deepEqual(cancelled, [{ cancelled: true }]);
	assert.throws(() => approvals.broker.decide(cancelledId, "deny", "fixture"), /retired/);
	approvals.broker.decide(decidedId, "deny", "fixture");
	assert.deepEqual(keys, [cancelledId, decidedId, retainedId, retainedId]);

	approvals.setOwnership("retry");
	approvals.run.hasPending();
	approvals.setAvailable(false);
	approvals.setOwnership("owned");
	assert.equal(approvals.run.hasPending(), false);
	assert.equal(keys.length, 4);
});

test("only the runner that requested compaction suppresses wakes, including the idle-to-compact gap", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const a = noticeRunner();
	const b = noticeRunner();
	const legacyPending = Symbol.for("mpep.compact-forewarn.pending");
	const previous = Object.getOwnPropertyDescriptor(globalThis, legacyPending);
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, legacyPending, previous);
		else Reflect.deleteProperty(globalThis, legacyPending);
	});
	Reflect.set(globalThis, legacyPending, true);
	a.setIdle(false);
	a.startRequest();
	a.queue("during request execution");
	assert.equal(a.sent.length, 0);
	b.queue("independent idle runner");
	assert.deepEqual(b.sent, [{ content: "independent idle runner", triggerTurn: true }]);

	// A different SDK runner can clear the legacy boolean without cancelling A's request.
	Reflect.set(globalThis, legacyPending, false);
	a.endRequest();
	a.setIdle(true);
	a.emit("agent_settled", { aborted: false });
	a.queue("forewarn hasn't entered compact yet");
	assert.deepEqual(a.sent, [
		{ content: "during request execution", triggerTurn: false },
		{ content: "forewarn hasn't entered compact yet", triggerTurn: false },
	]);

	a.setIdle(false);
	a.emit("session_before_compact");
	a.queue("during compaction");
	b.queue("another independent wake");
	assert.deepEqual(b.sent.at(-1), { content: "another independent wake", triggerTurn: true });
	a.emit("session_compact");
	t.mock.timers.tick(0);
	assert.equal(a.sent.length, 2); // Terminal event precedes controller teardown.
	a.setIdle(true);
	t.mock.timers.tick(250);
	assert.deepEqual(a.sent.at(-1), { content: "during compaction", triggerTurn: true });
});

test("blocked, aborted, and preflight-failed compaction requests do not leave wake suppression behind", () => {
	const runner = noticeRunner();
	runner.startRequest();
	runner.queue("blocked request");
	runner.endRequest("request", false);
	assert.deepEqual(runner.sent, [{ content: "blocked request", triggerTurn: true }]);

	runner.startRequest();
	runner.endRequest();
	runner.emit("agent_settled", { aborted: true });
	runner.queue("after abort");

	runner.startRequest();
	runner.endRequest();
	runner.emit("agent_settled", { aborted: false });
	runner.emit("session_compact_failed"); // No session_before_compact: nothing to compact.
	runner.queue("after prepare failure");
	assert.deepEqual(runner.sent.slice(1), [
		{ content: "after abort", triggerTurn: true },
		{ content: "after prepare failure", triggerTurn: true },
	]);
});

test("compaction batches one live approval wake and drops notices answered or cancelled before the resumed turn", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	runner.emit("session_before_compact");
	approvals.setOwnership("retry");
	approvals.request("retained");
	approvals.request("decided");
	approvals.request("cancelled");
	const [{ requestId: retained }, { requestId: decided }, { requestId: cancelled }] = approvals.broker.list();
	approvals.setOwnership("owned");
	approvals.run.hasPending();
	approvals.broker.decide(decided, "deny", "fixture");
	approvals.cancel("cancelled");
	runner.queue("regular completion");
	assert.equal(runner.sent.length, 0);

	runner.emit("session_compact");
	runner.emit("turn_start"); // Native continuation: safe to steer even while not idle.
	t.mock.timers.tick(250);
	const [batch] = runner.sent;
	assert.equal(runner.sent.length, 1);
	assert.equal(batch.triggerTurn, true);
	assert.equal(batch.content.split("\n").length, 2);
	assert.ok(batch.content.includes(retained));
	assert.match(batch.content, /Ownership could be verified again/);
	assert.ok(batch.content.includes("regular completion"));
	assert.ok(!batch.content.includes(decided) && !batch.content.includes(cancelled));
});

test("session reset discards held notices and clears local request and flush state", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	runner.emit("session_before_compact");
	runner.queue("stale compaction notice");
	runner.emit("session_compact_failed");
	runner.startRequest();
	runner.clear();
	runner.emit("turn_start");
	t.mock.timers.tick(250);
	runner.queue("new session notice");
	assert.deepEqual(runner.sent, [{ content: "new session notice", triggerTurn: true }]);
});
