import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DefaultPackageManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RpcSessionMismatchError, RpcSubprocess, RpcTransportError } from "../../mpep/subagent/client.ts";
import { UnconfirmedPreflightStop } from "../../mpep/subagent/extension-preflight.ts";
import extension from "../../mpep/subagent/index.ts";
import { agentsDir } from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import {
	enqueueRetiredPool, hasProjectedRecoveryReminder, markRecoveryReminderProjected,
	onRetiredLeaseRelease, reportRetiredLeaseRelease,
} from "../../mpep/subagent/retired-pools.ts";

function sandbox(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-subagent-lifecycle-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const shutdowns: (() => Promise<void>)[] = [];
	t.after(async () => {
		try { for (const shutdown of shutdowns.reverse()) await shutdown(); }
		finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	function runner(sessionId = randomUUID()) {
		type Handler = (event: object, context: ExtensionContext) => unknown;
		const handlers = new Map<string, Handler[]>();
		const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
		const context = {
			cwd: root, hasUI: false, isIdle: () => false, isProjectTrusted: () => false,
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => sessionId },
		} as unknown as ExtensionContext;
		extension({
			on(name: string, hook: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), hook]); },
			registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) { tools.set(tool.name, tool); },
			getActiveTools: () => [...tools.keys()],
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const emit = async (type: string) => { for (const hook of handlers.get(type) ?? []) await hook({ type }, context); };
		shutdowns.push(() => emit("session_shutdown"));
		return {
			start: () => emit("session_start"),
			switchSession: () => { sessionId = randomUUID(); return emit("session_start"); },
			call: (name: string, args: object) => tools.get(name)!.execute("call", args, undefined, undefined, context),
		};
	}
	const open = (id?: ReturnType<typeof randomUUID>) => {
		const result = runner(id);
		fs.writeFileSync(path.join(agentsDir(), "plain.md"), "---\nname: plain\ndescription: local test\n---\nTest.");
		return result;
	};
	return { root, open };
}

/** Inject only the resolver failure: the pool, lease, startup and drop are real. */
function installerFault(t: TestContext, retryStop: () => Promise<void>) {
	const entered = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<void>();
	const failure = new UnconfirmedPreflightStop([], "installer stop unconfirmed", retryStop);
	const resolveSources = DefaultPackageManager.prototype.resolveExtensionSources;
	const resolve = t.mock.method(DefaultPackageManager.prototype, "resolveExtensionSources", async function (
		this: DefaultPackageManager, ...args: Parameters<typeof resolveSources>
	) {
		if (resolve.mock.callCount() === 1) {
			entered.resolve();
			await fail.promise;
			throw failure;
		}
		return resolveSources.apply(this, args);
	});
	return { entered: entered.promise, fail: fail.resolve, resolve };
}

const dispatch = { agent: "plain", name: "test", task: "task" };
const drop = { instance: "plain-test", decision: "drop" };

test("failed concurrent drop clears the startup flag and retains the exact installer for retry and drop", async t => {
	const { root, open } = sandbox(t);
	const runner = open();
	await runner.start();
	const scratch = path.join(root, "installer-scratch");
	fs.writeFileSync(scratch, "cleanup belongs to the original installer");
	const draining = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	let attempts = 0;
	const installer = installerFault(t, async () => {
		if (++attempts === 1) throw new Error("original installer still busy");
		draining.resolve();
		await drained.promise;
		fs.unlinkSync(scratch);
	});
	const add = t.mock.method(InstancePool.prototype, "add");
	const starting = runner.call("subagent", dispatch);
	const rejected = assert.rejects(starting, /installer stop unconfirmed/);
	const [instance] = add.mock.calls[0]!.arguments;
	try {
		await Promise.race([installer.entered, starting]);
		const deleting = runner.call("subagent_decide", drop);
		const notDeleted = assert.rejects(deleting, /installer stop unconfirmed/);
		installer.fail();
		await Promise.all([rejected, notDeleted]);
		assert.equal(instance.starting, false);
		assert.ok(fs.existsSync(instance.dir));

		const resolvedBeforeRetry = installer.resolve.mock.callCount();
		await assert.rejects(runner.call("subagent", dispatch), /original installer still busy/);
		assert.equal(installer.resolve.mock.callCount(), resolvedBeforeRetry, "retry must not authorize another installer");
		assert.equal(add.mock.callCount(), 1);
		const retryDrop = runner.call("subagent_decide", drop);
		await Promise.race([draining.promise, retryDrop]);
		assert.ok(fs.existsSync(instance.dir));
		assert.ok(fs.existsSync(scratch));
		drained.resolve();
		await retryDrop;
		assert.equal(attempts, 2);
		assert.ok(!fs.existsSync(scratch));
		assert.ok(!fs.existsSync(instance.dir));
	} finally { installer.fail(); drained.resolve(); }
});

test("a same-name retry waits for cleanup before proving its reservation is fresh", async t => {
	const { open } = sandbox(t);
	const runner = open();
	await runner.start();
	let checkout: string;
	const entered = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	const installer = installerFault(t, async () => {
		entered.resolve();
		await drain.promise;
		fs.rmdirSync(checkout);
	});
	const add = t.mock.method(InstancePool.prototype, "add");
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) {
		assert.ok(!fs.existsSync(checkout));
		this.alive = true;
	});
	t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "handled" }));
	const starting = runner.call("subagent", dispatch);
	const rejected = assert.rejects(starting, /installer stop unconfirmed/);
	try {
		await Promise.race([installer.entered, starting]);
		checkout = path.join(add.mock.calls[0]!.arguments[0].dir, `.preflight-${randomUUID()}`);
		fs.mkdirSync(checkout);
		installer.fail();
		await rejected;
		const retry = runner.call("subagent", dispatch);
		await Promise.race([entered.promise, retry]);
		assert.equal(start.mock.callCount(), 0);
		drain.resolve();
		await retry;
		assert.equal(add.mock.callCount(), 1);
		assert.equal(start.mock.callCount(), 1);
		await runner.call("subagent_decide", drop);
		await add.mock.calls[0]!.arguments[0].runPromise;
	} finally { installer.fail(); drain.resolve(); }
});

test("a session switch fences startup until its installer is handed to the retired pool", async t => {
	const { root, open } = sandbox(t);
	const id = randomUUID();
	const original = open(id);
	await original.start();
	const add = t.mock.method(InstancePool.prototype, "add");
	const reap = t.mock.method(InstancePool.prototype, "reapInBackground");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const scratch = path.join(root, "unconfirmed-scratch");
	fs.writeFileSync(scratch, "pending");
	let attempts = 0;
	const installer = installerFault(t, async () => {
		if (++attempts === 1) throw new Error("cleanup must retry after reload");
		fs.unlinkSync(scratch);
	});
	const dispatching = original.call("subagent", dispatch);
	const rejected = assert.rejects(dispatching, /installer stop unconfirmed/);
	try {
		await Promise.race([installer.entered, dispatching]);
		await original.switchSession();
		const next = open(id);
		await next.start();
		const [instance] = add.mock.calls[0]!.arguments;
		const tick = async (ms: number) => {
			t.mock.timers.tick(ms);
			return await reap.mock.calls.at(-1)!.result;
		};
		assert.equal(await tick(0), false);
		assert.equal(attempts, 0);
		await assert.rejects(next.call("subagent_decide", drop), /read-only: the lease belongs to/);

		installer.fail();
		await rejected;
		assert.equal(await tick(5_000), false);
		assert.equal(attempts, 1);
		assert.ok(fs.existsSync(scratch));
		assert.ok(fs.existsSync(instance.dir));
		await assert.rejects(next.call("subagent_decide", drop), /read-only: the lease belongs to/);

		assert.equal(await tick(5_000), true);
		assert.equal(attempts, 2);
		assert.ok(!fs.existsSync(scratch));
		await next.call("subagent_decide", drop);
		assert.ok(!fs.existsSync(instance.dir));
	} finally { installer.fail(); }
});

test("transient warm probe keeps the writer; a proven mismatch forces a confirmed stop before cold continue", async t => {
	const { root, open } = sandbox(t);
	const runner = open();
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	await runner.start();
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const instance: Instance = {
		meta: { id: drop.instance, agent: "plain", task: "prior task", cwd: root, sessionId: randomUUID(),
			status: "recovered", createdAt: 1, updatedAt: 1 },
		dir: pool.directoryFor(drop.instance), displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	pool.add(instance);
	const resident = new RpcSubprocess(root, []);
	pool.attachClient(instance, resident);
	resident.alive = true;
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) { this.alive = true; });
	const prompt = t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "handled" }));
	const history = path.join(instance.dir, `2026-11-24T00-00-00_${instance.meta.sessionId}.jsonl`);
	fs.writeFileSync(history, JSON.stringify({ type: "session", version: 3, id: instance.meta.sessionId, cwd: root,
		timestamp: "2026-11-24T00:00:00.000Z" }) + "\n");
	await runner.call("subagent_check", { instance: drop.instance });
	await runner.call("subagent_decide", { instance: drop.instance, decision: "keep" });

	const previous = fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8");
	const continuation = { instance: drop.instance, task: "follow-up" };
	let mismatch = false;
	const verify = t.mock.method(RpcSubprocess.prototype, "verifySession", async () => {
		if (mismatch) throw new RpcSessionMismatchError("sessionId", instance.meta.sessionId, "different");
		throw new RpcTransportError("transient state timeout");
	});
	const stopAndConfirm = RpcSubprocess.prototype.stopAndConfirm;
	let failStop = true;
	const stop = t.mock.method(RpcSubprocess.prototype, "stopAndConfirm", async function (this: RpcSubprocess) {
		if (this === resident && failStop) {
			failStop = false;
			throw new Error("stop unconfirmed");
		}
		return stopAndConfirm.call(this);
	});
	await assert.rejects(runner.call("subagent", continuation), /transient state timeout/);
	assert.equal(stop.mock.callCount(), 0);
	assert.equal(instance.client, resident);
	assert.equal(resident.alive, true);

	mismatch = true;
	await assert.rejects(runner.call("subagent", continuation), (error: AggregateError) => {
		assert.ok(error.errors[0] instanceof RpcSessionMismatchError);
		return /stop unconfirmed/.test(error.message);
	});
	assert.equal(start.mock.callCount(), 0);
	assert.equal(prompt.mock.callCount(), 0);
	assert.equal(fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8"), previous);

	await runner.call("subagent", continuation);
	assert.equal(stop.mock.callCount(), 2);
	assert.equal(resident.alive, false);
	assert.equal(verify.mock.callCount(), 2, "the suspect writer must not be probed again");
	assert.equal(start.mock.callCount(), 1);
	assert.equal(prompt.mock.callCount(), 1);
	assert.notEqual(instance.client, resident);
	await runner.call("subagent_decide", drop);
	await instance.runPromise;
});

test("a cached re-upgrade repairs the old queue prototype in place without losing pending work", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const session = randomUUID();
	const meta = { id: "instance", agent: "plain", task: "", sessionId: randomUUID(),
		status: "recovered" as const, createdAt: 1, updatedAt: 1 };
	const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
	const host = globalThis as typeof globalThis & { [slot]?: object };
	const running = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<void>();
	const reaped = Promise.withResolvers<void>();
	let attempts = 0;
	assert.equal(markRecoveryReminderProjected(session, meta.sessionId, "legacy:1"), true);
	enqueueRetiredPool({
		async reapInBackground() {
			attempts++;
			running.resolve();
			await stopped.promise;
			reportRetiredLeaseRelease(session, meta);
			reaped.resolve();
			return true;
		},
		reapBeforeExit() {},
	});
	t.mock.timers.tick(0);
	await running.promise;
	const queue = host[slot]!;
	const modern = Object.getPrototypeOf(queue);
	const oldMethods = Object.getOwnPropertyDescriptors(modern);
	delete oldMethods.hasProjected;
	const old = Object.create(Object.getPrototypeOf(modern), oldMethods);
	const delivered = Promise.withResolvers<string>();
	const unobserve = onRetiredLeaseRelease(session, release => { delivered.resolve(release.childSessionId); return "done"; });
	try {
		Object.setPrototypeOf(queue, old);
		assert.equal(hasProjectedRecoveryReminder(session, meta.sessionId, "legacy:1"), true);
		assert.equal(host[slot], queue);
		Object.setPrototypeOf(queue, old);
		stopped.resolve();
		await reaped.promise;
		assert.equal(await delivered.promise, meta.sessionId);
		assert.equal(host[slot], queue);
		assert.equal(attempts, 1);
	} finally {
		unobserve();
		Object.setPrototypeOf(queue, modern);
		stopped.resolve();
	}
});
