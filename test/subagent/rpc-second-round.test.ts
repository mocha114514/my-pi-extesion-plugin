import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { observeCommandWork } from "../../mpep/subagent/command-work.ts";
import { RpcSubprocess } from "../../mpep/subagent/client.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approvals.ts";
import { commitDispatch } from "../../mpep/subagent/dispatch.ts";
import { META_FILE } from "../../mpep/subagent/mailbox-meta.ts";
import { OUTPUT_FILE, RESULT_FILE, TERMINAL_FILE } from "../../mpep/subagent/mailbox-result.ts";
import { mainSessionKey } from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { createRunDispatcher } from "../../mpep/subagent/run-dispatcher.ts";

const idleState = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

/** Use the real JSONL request matching, watchdog, and mailbox; replace only Pi's stdio. */
function fixture(t: TestContext, structured = false, task = "Do the task", token?: string) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-rpc-second-round-"));
	const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const key = mainSessionKey(undefined, root, randomUUID());
	const pool = new InstancePool(key);
	const pools = [pool];
	let active: InstancePool | undefined = pool;
	t.after(async () => {
		for (const member of pools) {
			member.retire();
			await member.reapInBackground();
		}
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const now = Date.now();
	const instance: Instance = {
		meta: {
			id: "worker", agent: "worker", task, cwd: root, sessionId: randomUUID(), dispatchId: randomUUID(),
			runStartedAt: now, createdAt: now, updatedAt: now, status: "running", hasStructuredOutput: structured,
		},
		dir: pool.directoryFor("worker"), displayItems: [], finalOutput: "", usage: emptyUsage(),
	};
	pool.add(instance);
	const client = new RpcSubprocess(root, []);
	if (token) Object.assign(client, { capabilityToken: token, childCapabilities: { guard: "disabled", bash: null } });
	pool.attachClient(instance, client);
	const wire = client as unknown as { handleData(text: string): void; proc: object };
	const send = (frame: object) => wire.handleData(`${JSON.stringify(frame)}\n`);
	const prompts: Array<{ id: string; message: string }> = [];
	let probes = 0;
	let state: object | undefined = idleState;
	wire.proc = {
		stdin: {
			write(line: string, written: (error?: Error) => void) {
				const request = JSON.parse(line);
				written();
				if (request.type === "prompt") prompts.push(request);
				if (request.type === "get_state") {
					probes++;
					if (state) send({ type: "response", command: "get_state", id: request.id, success: true, data: state });
				}
			},
		},
	};
	client.alive = true;
	const kill = t.mock.method(client, "killSync");
	const needsReap = new WeakSet<RpcSubprocess>();
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const notices: string[] = [];
	const dispatch = createRunDispatcher({
		activePool: () => active,
		deleteApprovals: { openRun: () => ({ hasPending: () => false, close() {} }) } as unknown as DeleteApprovalBroker,
		generations: new WeakMap(), needsReap, pendingPrompts, queueNotice: text => notices.push(text),
	});
	dispatch(instance, structured, task, pool);
	return {
		client, instance, notices, needsReap, pendingPrompts, prompts, pool, send, root,
		kills: () => kill.mock.callCount(),
		probes: () => probes,
		setState: (value: object | undefined) => { state = value; },
		ack(disposition: "started" | "queued" | "handled") {
			send({ type: "response", command: "prompt", id: prompts.at(-1)?.id, success: true, data: { disposition } });
		},
		startNext(task: string) {
			commitDispatch(pool, instance, { ...instance.meta, task, status: "running", lastError: undefined });
			dispatch(instance, structured, task, pool);
		},
		end(reason: string, text = "") {
			state = idleState;
			send({ type: "agent_end", messages: [{ role: "assistant", stopReason: reason, content: [{ type: "text", text }] }] });
			send({ type: "agent_settled", aborted: reason === "aborted" });
		},
		async tick(count = 1, ms = 500) {
			await flush();
			for (let i = 0; i < count; i++) {
				t.mock.timers.tick(ms);
				await flush();
			}
		},
		retire() { active = undefined; pool.retire(); },
		reopen() {
			const next = new InstancePool(key);
			pools.push(next);
			return { pool: next, instance: next.recoverFromDisk().find(found => found.meta.id === instance.meta.id)! };
		},
	};
}

test("handled /ask delivers its derived turn's native structured submission", async t => {
	const run = fixture(t, true, "/ask Work through this");
	run.send({ type: "extension_error", event: "command", extensionPath: "command:other", error: "unrelated" });
	run.send({ type: "agent_start" });
	run.setState({ ...idleState, isStreaming: true });
	run.ack("handled");
	await run.tick(1, 600_000);
	assert.equal(run.kills(), 0);
	assert.equal(run.instance.meta.status, "running");
	fs.writeFileSync(path.join(run.instance.dir, OUTPUT_FILE), '{"answer":42}');
	run.end("stop", "raw text");
	await run.tick(2);
	await run.instance.runPromise;
	assert.equal(run.instance.meta.status, "awaiting_decision");
	assert.equal(run.instance.meta.lastError, undefined);
	assert.deepEqual(JSON.parse(run.instance.finalOutput), { answer: 42 });
	assert.equal(run.prompts.length, 1);
	assert.doesNotMatch(run.notices.join(""), /no model turn|unrelated/);
});

for (const task of ["/ask late", "plain input handled by a hook\nwith another line"]) {
	test(`derived work survives idle probes and cannot leak into the next root (${task.split("\n")[0]})`, async t => {
		const token = randomUUID();
		const run = fixture(t, true, task, token);
		const gate = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		let lateWork: Promise<void> | undefined;
		let oldPending: string | undefined;
		const notice = (message: string) => run.send({ type: "extension_ui_request", id: randomUUID(), method: "notify", message });
		const session = {
			async prompt(text: string, options: { source: string }) {
				if (options.source === "rpc") {
					if (text === "next task") return;
					assert.equal(text, task, "the framing never reaches the command or input hook");
					void session.prompt("nested message", { source: "extension" });
					lateWork = late.promise.then(() => session.sendCustomMessage({}, { triggerTurn: true })).catch(() => {});
					return;
				}
				await gate.promise;
				run.send({ type: "agent_start" });
				run.end("stop", "actual late answer");
			},
			async sendCustomMessage(_message?: object, _options?: object) { throw new Error("old callback error"); },
		};
		observeCommandWork(session as unknown as AgentSession, token, message => {
			if (!oldPending && message.includes('"pending":1')) oldPending = message;
			notice(message);
		});
		await session.prompt(run.prompts[0]!.message, { source: "rpc" });
		run.ack("handled");
		await run.tick(60);
		assert.equal(run.instance.meta.status, "running", "elapsed idle time cannot discharge a pending input");
		gate.resolve();
		await run.tick(3);
		assert.equal(run.prompts.length, 1, "a handled receipt must not nudge the input's derived turn");
		await run.instance.runPromise;
		assert.equal(run.instance.finalOutput, "actual late answer");

		run.startNext("next task");
		await session.prompt(run.prompts[1]!.message, { source: "rpc" });
		assert.notEqual(run.prompts[0]!.message.split("\n")[0], run.prompts[1]!.message.split("\n")[0]);
		late.resolve();
		await lateWork;
		assert.ok(oldPending);
		const beforeLateNotice = run.probes();
		notice(oldPending);
		await run.tick(1, 30_000);
		assert.equal(run.probes(), beforeLateNotice + 1, "stale pending work must not disarm the next preflight probe");
		run.ack("handled");
		await run.tick(2);
		assert.equal(run.instance.meta.status, "awaiting_decision");
		assert.match(run.instance.finalOutput, /no model turn started/);
		assert.equal(run.instance.meta.lastError, undefined);
	});
}

test("a handled reply after a derived turn never triggers a second prompt", async t => {
	const run = fixture(t, true, "/ask Do the work");
	run.send({ type: "turn_start" });
	run.setState({ ...idleState, isStreaming: true });
	await run.tick(1, 600_000);
	assert.equal(run.probes(), 1);
	assert.equal(run.kills(), 0);
	run.end("stop", "derived answer");
	await run.tick(20);
	assert.equal(run.instance.meta.status, "running", "the command handler has not replied yet");
	run.ack("handled");
	await run.tick(2);
	assert.equal(run.prompts.length, 1);
	await run.instance.runPromise;
	assert.match(run.instance.finalOutput, /^derived answer\b/);
	assert.doesNotMatch(run.notices.join(""), /no model turn/);
});

test("a normal model prompt can still request its missing submission exactly once", async t => {
	const run = fixture(t, true);
	run.ack("started");
	run.end("stop", "answer not submitted");
	await run.tick(2);
	assert.equal(run.prompts.length, 2);
	assert.match(run.prompts[1]!.message, /submit_result/);
	fs.writeFileSync(path.join(run.instance.dir, OUTPUT_FILE), '{"answer":42}');
	run.ack("started");
	run.end("stop");
	await run.tick(2);
	await run.instance.runPromise;
	assert.equal(run.prompts.length, 2);
	assert.deepEqual(JSON.parse(run.instance.finalOutput), { answer: 42 });
});

test("a correlated command extension error wins over a handled ACK", async t => {
	const run = fixture(t, true, "/local args");
	run.send({ type: "extension_error", event: "command", extensionPath: "command:local", error: "handler failed" });
	run.ack("handled");
	await run.tick(20);
	await run.instance.runPromise;
	assert.equal(run.instance.meta.status, "recovered");
	assert.equal(run.instance.finalOutput, "");
	assert.match(run.instance.meta.lastError!, /command \/local failed: handler failed/);
	assert.match(run.notices.join(""), /was interrupted/);
	assert.equal(run.prompts.length, 1);
	assert.equal(run.kills(), 0);
});

for (const event of ["agent_start", "turn_start"]) {
	test(`${event} arms the watchdog before receipt; an unresponsive child is reaped`, async t => {
		const run = fixture(t);
		run.send({ type: event });
		run.setState(undefined);
		for (let i = 0; i < 3; i++) {
			await run.tick();
			await run.tick(1, 5_000);
		}
		await run.instance.runPromise;
		assert.equal(run.probes(), 3);
		assert.equal(run.kills(), 1);
		assert.equal(run.needsReap.has(run.client), true);
		assert.equal(run.pendingPrompts.has(run.client), false);
		assert.equal(run.instance.meta.status, "recovered");
		assert.match(run.instance.meta.lastError!, /stopped servicing RPC/);
	});
}

for (const structured of [false, true]) {
	test(`a length stop with only whitespace has no ${structured ? "structured" : "text"} result`, async t => {
		const run = fixture(t, structured);
		run.ack("started");
		run.end("length", "  \n");
		await run.tick(2);
		await run.instance.runPromise;
		assert.equal(run.instance.meta.status, "recovered");
		assert.equal(run.instance.meta.outputTruncated, true);
		assert.equal(run.instance.finalOutput, "");
		assert.equal(fs.existsSync(path.join(run.instance.dir, RESULT_FILE)), false);
		assert.match(run.instance.meta.lastError!, /token limit without producing any output/);
		assert.equal(run.prompts.length, 1);
	});
}

test("an aborted Pi run suppresses earlier assistant prose", async t => {
	const run = fixture(t);
	run.ack("started");
	run.send({ type: "agent_end", messages: [
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "old prose" }] },
	] });
	run.send({ type: "agent_settled", aborted: true });
	await run.tick(2);
	await run.instance.runPromise;
	assert.equal(run.instance.finalOutput, "");
	assert.equal(run.instance.meta.status, "recovered");
	assert.match(run.instance.meta.lastError!, /aborted internally/);
	assert.equal(run.prompts.length, 1);
});

test("agent_end cannot deliver until the child settles and queued work drains", async t => {
	const run = fixture(t);
	run.ack("queued");
	run.send({ type: "agent_end", messages: [
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "settled answer" }] },
	] });
	await run.tick(5);
	assert.equal(run.instance.meta.status, "running", "agent_end is not the end of the run");
	run.send({ type: "agent_settled", aborted: false });
	run.setState({ ...idleState, pendingMessageCount: 1 });
	await run.tick(5);
	assert.equal(run.instance.meta.status, "running");
	run.setState({ ...idleState, isCompacting: true });
	await run.tick(5);
	assert.equal(run.instance.meta.status, "running");
	run.setState(idleState);
	await run.tick(2);
	await run.instance.runPromise;
	assert.equal(run.instance.finalOutput, "settled answer");
	assert.equal(run.kills(), 0);
});

for (const [description, event] of [
	["missing", undefined],
	["without an aborted flag", { type: "agent_settled" }],
	["with a non-boolean aborted flag", { type: "agent_settled", aborted: "false" }],
] as const) {
	test(`settlement ${description} interrupts delivery rather than publishing agent_end`, async t => {
		const run = fixture(t);
		run.ack("started");
		run.send({ type: "agent_end", messages: [
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "not yet settled" }] },
		] });
		if (event) run.send(event);
		await run.tick(20);
		await run.instance.runPromise;
		assert.equal(run.kills(), 1);
		assert.equal(run.instance.meta.status, "recovered");
		assert.equal(run.instance.finalOutput, "");
		assert.match(run.instance.meta.lastError!, /agent_settled/);
	});
}

test("a real structured submission and its length flag survive a failed read and pool handoff", async t => {
	const run = fixture(t, true);
	const outputFile = path.join(run.instance.dir, OUTPUT_FILE);
	fs.writeFileSync(outputFile, '{"kept":"structured result"}');
	const readFile = fs.readFileSync;
	const failure = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] === outputFile) throw Object.assign(new Error("temporarily unreadable"), { code: "EBUSY" });
		return readFile(...args);
	});
	syncBuiltinESMExports();
	try {
		run.ack("started");
		run.end("length");
		await run.tick(2);
		assert.equal(run.instance.meta.status, "running");
		assert.equal(failure.mock.callCount() > 0, true);
		run.retire();
		await run.instance.runPromise;
		assert.equal(await run.pool.reapInBackground(), false, "an unclassified submission must not be discarded");
	} finally {
		failure.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(await run.pool.reapInBackground(), true);
	const { instance } = run.reopen();
	assert.equal(instance.meta.outputTruncated, true);
	assert.equal(instance.meta.status, "awaiting_decision");
	assert.deepEqual(JSON.parse(instance.finalOutput), { kept: "structured result" });
	assert.equal(run.prompts.length, 1);
});

for (const { handled, structured } of [
	{ handled: true, structured: false },
	{ handled: true, structured: true },
	{ handled: false, structured: false },
]) {
	const outcome = handled ? `${structured ? "structured" : "unstructured"} role's handled notice` : "text length result";
	test(`an observed ${outcome} survives a failed publish and reload`, async t => {
		const run = fixture(t, structured, handled ? "/local" : "Do the work");
		const metaFile = path.join(run.instance.dir, META_FILE);
		const runningMeta = fs.readFileSync(metaFile, "utf8");
		const rename = fs.renameSync;
		let failures = 0;
		const failTerminalMeta = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (to === metaFile) {
				failures++;
				throw Object.assign(new Error("terminal metadata write failed"), { code: "EBUSY" });
			}
			return rename(from, to);
		});
		syncBuiltinESMExports();
		try {
			run.ack(handled ? "handled" : "started");
			if (!handled) run.end("length", "genuine partial text");
			await run.tick(handled ? 1 : 2);
			assert.equal(failures, 1);
			assert.equal(run.instance.meta.status, "running");
			assert.equal(fs.existsSync(path.join(run.instance.dir, TERMINAL_FILE)), true);
			run.retire();
			await run.instance.runPromise;
			assert.equal(await run.pool.reapInBackground(), false);
		} finally {
			failTerminalMeta.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(await run.pool.reapInBackground(), true);

		// Reopen from the exact disk prefix before metadata was committed, and
		// model a body rename that did not survive. The checkpoint is sufficient.
		fs.writeFileSync(metaFile, runningMeta);
		fs.renameSync(path.join(run.instance.dir, RESULT_FILE), path.join(run.root, "previous.md"));
		const { instance, pool } = run.reopen();
		assert.equal(instance.meta.status, "awaiting_decision");
		assert.equal(instance.meta.dispatchId, run.instance.meta.dispatchId);
		assert.equal(instance.meta.outputTruncated, handled ? undefined : true);
		assert.equal(instance.meta.runEndedAt, run.instance.meta.runEndedAt);
		if (handled) assert.match(instance.finalOutput, /no model turn started/);
		else assert.equal(instance.finalOutput, "genuine partial text");

		// A warm dispatch may coexist with the old checkpoint; neither its
		// body nor its terminal flags may cross that dispatch boundary.
		commitDispatch(pool, instance, {
			...instance.meta, task: "next task", status: "running", unread: false, outputTruncated: undefined,
		});
		assert.notEqual(instance.meta.dispatchId, run.instance.meta.dispatchId);
		pool.retire();
		assert.equal(await pool.reapInBackground(), true);
		const later = run.reopen().instance;
		assert.equal(later.meta.status, "recovered");
		assert.equal(later.meta.outputTruncated, undefined);
		assert.equal(later.finalOutput, "");
	});
}
