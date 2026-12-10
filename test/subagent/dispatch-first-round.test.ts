import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox-result.ts";
import { emptyUsage, type Instance, type InstancePool } from "../../mpep/subagent/pool.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approvals.ts";
import { createRunDispatcher } from "../../mpep/subagent/run-dispatcher.ts";

/** Exercise the real mailbox pipeline; substitute only the process and disk boundary. */
function dispatchFixture(t: TestContext, handled = false) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-dispatch-first-round-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	let busy = !handled;
	let kills = 0;
	let prompts = 0;
	let probes = 0;
	let event: ((message: object) => void) | undefined;
	const client = {
		alive: true,
		onExit: () => () => {},
		onEvent: (listener: typeof event) => { event = listener; return () => { event = undefined; }; },
		async prompt(_message: string, hooks: { onSent(): void }) {
			prompts++;
			hooks.onSent();
			return { disposition: handled ? "handled" : "started" };
		},
		async getState() { probes++; return { isStreaming: busy, isCompacting: false, pendingMessageCount: 0 }; },
		killSync() { kills++; },
	};
	const notices: string[] = [];
	const instance = {
		meta: { id: "worker-test", agent: "worker", task: "task", sessionId: "child", dispatchId: "dispatch", status: "running", createdAt: 1, updatedAt: 1 },
		dir, client, displayItems: [], finalOutput: "", usage: emptyUsage(),
	} as unknown as Instance;
	const pool = {
		ownershipState: () => "owned",
		observePromptEnd() {},
		metaWithRunTiming: () => instance.meta,
		finishDelivery(_instance: Instance, result: TerminalResult) {
			instance.meta = terminalResultMeta(instance.meta, result);
			instance.finalOutput = result.output ?? "";
		},
	} as unknown as InstancePool;
	const dispatch = createRunDispatcher({
		activePool: () => pool,
		deleteApprovals: { openRun: () => ({ hasPending: () => false, close() {} }) } as unknown as DeleteApprovalBroker,
		generations: new WeakMap(), needsReap: new WeakSet(), pendingPrompts: new WeakSet(),
		queueNotice: text => notices.push(text),
	});
	return {
		instance, notices,
		start: (structured: boolean, onUpdate?: Parameters<typeof dispatch>[4]) => dispatch(instance, structured, "task", pool, onUpdate),
		emit: (message: object) => event?.(message),
		counts: () => ({ kills, prompts, probes }),
		async tick(ms: number) { t.mock.timers.tick(ms); await Promise.resolve(); },
		finish(reason: string) {
			busy = false;
			event?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: reason, content: [{ type: "text", text: "partial answer" }] }] });
			event?.({ type: "agent_settled", aborted: false });
		},
	};
}

test("a handled receipt and idle state produce a local notice without a model turn", async t => {
	const run = dispatchFixture(t, true);
	run.start(true);
	await Promise.resolve();
	await run.tick(500);
	await run.instance.runPromise;
	assert.deepEqual(run.counts(), { prompts: 1, probes: 1, kills: 0 });
	assert.match(run.instance.finalOutput, /no model turn started/i);
	assert.equal(run.instance.meta.status, "awaiting_decision");
	assert.match(run.notices.join(""), /handled the input locally/i);
});

test("a quiet accepted prompt survives ten minutes of busy RPC; length delivers its partial output", async t => {
	const run = dispatchFixture(t);
	run.start(false);
	await Promise.resolve();
	await run.tick(601_000);
	assert.deepEqual(run.counts(), { prompts: 1, probes: 1, kills: 0 });
	assert.equal(run.instance.meta.status, "running");
	run.finish("length");
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	assert.equal(run.instance.meta.outputTruncated, true);
	assert.equal(run.instance.finalOutput, "partial answer");
	assert.match(run.notices.join(""), /truncated/i);
});

test("progress callbacks retain their text and usage after subsequent child events", async t => {
	const run = dispatchFixture(t);
	const progress: { displayItems: unknown; usage: unknown }[] = [];
	run.start(false, ({ details }) => progress.push(details));
	const stream = (delta: string) => run.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
	stream("first");
	stream(" second");
	run.emit({ type: "agent_end", messages: [{ role: "assistant", usage: { input: 12, output: 1 } }] });

	assert.deepEqual(run.instance.displayItems, [{ type: "text", text: "first second" }]);
	assert.equal(run.instance.usage.input, 12);
	assert.equal(progress.length, 2);
	assert.deepEqual(progress[0]!.displayItems, [{ type: "text", text: "first" }]);
	assert.deepEqual(progress[1]!.displayItems, [{ type: "text", text: "first second" }]);
	assert.deepEqual(progress.map(update => update.usage), [emptyUsage(), emptyUsage()]);

	run.finish("stop");
	await Promise.resolve();
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
});
