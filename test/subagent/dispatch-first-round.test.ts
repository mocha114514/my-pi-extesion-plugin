import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox-result.ts";
import { emptyUsage, type Instance, type InstancePool } from "../../mpep/subagent/pool.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approvals.ts";
import { createRunDispatcher, TOKEN_LIMIT_NOTICE } from "../../mpep/subagent/run-dispatcher.ts";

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
			return handled ? { disposition: "handled" } : undefined;
		},
		async getState() { probes++; return { isStreaming: busy }; },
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
		start: (structured: boolean) => dispatch(instance, structured, "task", pool),
		counts: () => ({ kills, prompts, probes }),
		async tick(ms: number) { t.mock.timers.tick(ms); await Promise.resolve(); },
		finish(reason: string) {
			busy = false;
			event?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: reason, content: [{ type: "text", text: "partial answer" }] }] });
			event?.({ type: "agent_settled" });
		},
	};
}

test("handled without any child event gives a local notice after a derived turn has had time to start", async t => {
	const run = dispatchFixture(t, true);
	run.start(true);
	await Promise.resolve();
	for (let i = 0; i < 19; i++) await run.tick(500);
	assert.equal(run.instance.meta.status, "running");
	await run.tick(500);
	await run.instance.runPromise;
	assert.deepEqual(run.counts(), { prompts: 1, probes: 20, kills: 0 });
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
	assert.equal(run.instance.finalOutput, `${TOKEN_LIMIT_NOTICE}\npartial answer`);
	assert.match(run.notices.join(""), /truncated/i);
});
