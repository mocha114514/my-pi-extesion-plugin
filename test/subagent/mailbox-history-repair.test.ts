import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { commitDispatch } from "../../mpep/subagent/dispatch.ts";
import { readForeignResult, readResult, TERMINAL_FILE, terminalResultText } from "../../mpep/subagent/mailbox-result.ts";
import { mainSessionKey } from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool, type Instance, type InstanceMeta } from "../../mpep/subagent/pool.ts";
import { buildSpawn } from "../../mpep/subagent/spawn-policy.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-mailbox-history-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const key = mainSessionKey(undefined, root, randomUUID());
	const pools: InstancePool[] = [];
	const track = (pool = new InstancePool(key)) => { pools.push(pool); return pool; };
	t.after(async () => {
		try {
			for (const pool of pools) {
				pool.retire();
				assert.equal(await pool.reapInBackground(), true);
			}
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return { root, key, track };
}

function add(pool: InstancePool, cwd: string, id: string, overrides?: Partial<InstanceMeta>): Instance {
	const instance: Instance = {
		dir: pool.directoryFor(id), displayItems: [], finalOutput: "", usage: emptyUsage(),
		meta: { id, sessionId: randomUUID(), agent: "scout", task: "test", status: "recovered", createdAt: 1, updatedAt: 1, cwd, ...overrides },
	};
	pool.add(instance);
	return instance;
}

function history(instance: Instance, file: string | Buffer): void {
	const { sessionId: id, cwd } = instance.meta;
	fs.writeFileSync(file, `${JSON.stringify({ type: "session", id, cwd, version: 3, timestamp: "2026-11-24T00:00:00.000Z" })}\n`);
}

function writer() {
	let alive = true;
	const stub = {
		get alive() { return alive; },
		observeSpawn() {}, revokeStartup() {},
		hasConfirmedExit() { return !alive; },
		async stopAndConfirm() { alive = false; },
	};
	return stub as unknown as RpcSubprocess;
}

function storageFailure() { return Object.assign(new Error("Simulated storage failure"), { code: "EIO" }); }

async function buildArtifacts(pool: InstancePool, root: string, instance: Instance) {
	const pkg = path.join(root, `package-${instance.meta.id}`);
	fs.mkdirSync(pkg);
	const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
	fs.writeFileSync(path.join(pkg, "worker.ts"), "export default function () {}\n");
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ pi: { extensions: [guard, "./worker.ts"] } }));
	const role = { name: "scout", description: "fixture", extensions: [pkg], mcp: [], systemPrompt: "Fixture prompt.", filePath: pkg };
	const context = { cwd: root, isProjectTrusted: () => false } as ExtensionContext;
	const plan = await buildSpawn(role, instance, root, context, undefined, () => pool.assertOwned(instance));
	const projection = plan.args.find(value => path.basename(value).startsWith(".cli-package-"));
	const guardEntry = plan.args.find(value => path.basename(value).startsWith(".delete-guard-"));
	assert.ok(projection && guardEntry, "the actual startup plan must create a projection and guard");
	return { projection, guardEntry, prompt: path.join(instance.dir, "prompt.md"), plan };
}

test("rollback removes its actual startup files, but never matches them by familiar names alone", async t => {
	const { root, track } = fixture(t);
	const pool = track();
	const owned = add(pool, root, "owned");
	const actual = await buildArtifacts(pool, root, owned);
	actual.plan.assertCwd();
	assert.equal(await pool.rollbackUnstarted(owned), true);
	assert.equal(fs.existsSync(owned.dir), false);

	const names = ["prompt.md", ".drop-anchor", `.delete-guard-${randomUUID()}.ts`, `.cli-package-${"a".repeat(24)}`];
	for (const [index, name] of names.entries()) {
		const instance = add(pool, root, `unknown-${index}`);
		const foreign = path.join(instance.dir, name);
		fs.writeFileSync(foreign, "Unrelated fixture data.");
		assert.equal(await pool.rollbackUnstarted(instance), false, name);
		assert.equal(fs.readFileSync(foreign, "utf8"), "Unrelated fixture data.");
	}
});

test("a replaced artifact or a new projection entry blocks startup rollback", async t => {
	const { root, track } = fixture(t);
	const pool = track();
	const instance = add(pool, root, "replaced");
	const { projection, guardEntry, prompt, plan } = await buildArtifacts(pool, root, instance);
	const extra = path.join(projection, "unrelated.txt");
	fs.writeFileSync(extra, "Must not be removed.");
	assert.equal(await pool.rollbackUnstarted(instance), false);
	assert.equal(fs.readFileSync(extra, "utf8"), "Must not be removed.");
	fs.unlinkSync(extra);

	const substitute = path.join(root, "replacement.ts");
	fs.copyFileSync(guardEntry, substitute);
	fs.renameSync(substitute, guardEntry);
	assert.equal(await pool.rollbackUnstarted(instance), false);
	assert.throws(plan.assertCwd, /delete-guard entry changed/);
	assert.equal(fs.readFileSync(prompt, "utf8"), "Fixture prompt.");
});

test("first dispatch rollback can finish its own retired journal after a cleanup fault", async t => {
	const { root, key, track } = fixture(t);
	class FailedDispatchPool extends InstancePool {
		override commitDispatchMeta(): void { throw storageFailure(); }
	}
	const pool = track(new FailedDispatchPool(key));
	const instance = add(pool, root, "first");
	const rmdir = fs.rmdirSync;
	let failedOnce = false;
	const mock = t.mock.method(fs, "rmdirSync", (file: fs.PathLike) => {
		if (!failedOnce && path.basename(String(file)).startsWith(".dispatch-retired-")) {
			failedOnce = true;
			throw storageFailure();
		}
		rmdir(file);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => commitDispatch(pool, instance, { ...instance.meta, status: "running" }), /previous mailbox could not be restored/);
		assert.equal(failedOnce, true);
		const retired = fs.readdirSync(instance.dir).find(name => name.startsWith(".dispatch-retired-"));
		assert.ok(retired);
		const unexpected = path.join(instance.dir, retired, "notes.txt");
		fs.writeFileSync(unexpected, "Unrelated fixture data.");
		await assert.rejects(pool.rollbackUnstarted(instance), /Unrecognized retired first dispatch entry/);
		assert.equal(fs.readFileSync(unexpected, "utf8"), "Unrelated fixture data.");
		fs.unlinkSync(unexpected);
		assert.equal(await pool.rollbackUnstarted(instance), true);
		assert.equal(fs.existsSync(instance.dir), false);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("a matching terminal checkpoint takes priority for owned and foreign mailbox reads", async t => {
	const { root, track } = fixture(t);
	const first = track();
	const instance = add(first, root, "terminal", { status: "awaiting_decision", dispatchId: randomUUID(), hasStructuredOutput: true });
	const { dir, meta } = instance;
	const file = path.join(dir, TERMINAL_FILE);
	fs.writeFileSync(path.join(dir, "result.md"), "old markdown");
	fs.writeFileSync(path.join(dir, "output.json"), '{"old":true}');
	fs.writeFileSync(file, terminalResultText({ ...meta, dispatchId: randomUUID() }, { output: "older checkpoint" }));
	assert.equal(readResult(dir, meta), "old markdown");
	fs.writeFileSync(file, terminalResultText(meta, { output: "checkpoint body" }));
	assert.equal(readResult(dir, meta), "checkpoint body");
	fs.writeFileSync(file, terminalResultText(meta, { lastError: "Finished without output" }));
	assert.equal(readResult(dir, meta), undefined);
	const foreign = readForeignResult(dir, () => ({ meta: { ...meta }, pendingKeptRead: false }));
	assert.equal(foreign.state, "readable");
	if (foreign.state === "readable") assert.equal(foreign.result, undefined);
	first.retire();
	assert.equal(await first.reapInBackground(), true);
	const reopened = track();
	reopened.recoverFromDisk();
	assert.equal(reopened.get(meta.id)?.finalOutput, "");
});

test("cold and warm startup preserve the original imported history path and file", async t => {
	const { root, track } = fixture(t);
	const first = track();
	const instance = add(first, root, "imported");
	const file = path.join(instance.dir, "nonstandard.jsonl");
	history(instance, file);
	assert.equal(first.keep(instance), "resumable");
	first.retire();
	assert.equal(await first.reapInBackground(), true);

	const second = track();
	second.recoverFromDisk();
	const loaded = second.get(instance.meta.id)!;
	assert.equal(second.resumeHistory(loaded, root), file);
	const client = writer();
	second.attachClient(loaded, client, file);
	second.assertResumeSource(loaded, file, client);
	commitDispatch(second, loaded, { ...loaded.meta, status: "running" });
	second.assertWarmResumeSource(loaded, file, client);
	assert.throws(() => second.assertWarmResumeSource(loaded, path.join(loaded.dir, "different.jsonl"), client), /history changed/);
	fs.renameSync(file, `${file}.previous`);
	history(loaded, file);
	assert.throws(() => second.assertWarmResumeSource(loaded, file, client), /history changed/);
});

test("an ID-only warm RPC check retains the approved startup path", async t => {
	const file = path.join(process.cwd(), "original.jsonl");
	const copy = path.join(process.cwd(), "different.jsonl");
	const client = new RpcSubprocess(process.cwd(), [], undefined, undefined, { id: "child", file });
	client.alive = true;
	const wire = client as unknown as { sendWithTimeout(): Promise<unknown> };
	const idle = { sessionId: "child", isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
	const state = t.mock.method(wire, "sendWithTimeout", async () => ({ ...idle, sessionFile: copy }));
	await assert.rejects(client.verifySession({ id: "child" }), /sessionFile mismatch/);
	assert.equal(state.mock.callCount(), 1);
	state.mock.mockImplementation(async () => ({ ...idle, sessionFile: file }));
	assert.equal(await client.verifySession({ id: "child" }), file);
});

test("keep does not advertise an unrepresentable archive as hot-only", async t => {
	const { root, runner } = sandbox(t);
	const extension = runner();
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	await extension.emit("session_start");
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const instance = add(pool, root, "archive");
	pool.attachClient(instance, writer());
	// Raw filenames only exist on POSIX; simulate the same archival outcome on Windows.
	if (process.platform === "win32") t.mock.method(pool, "keep", () => "archive-only-non-utf8");
	else history(instance, Buffer.concat([Buffer.from(`${instance.dir}/session-`), Buffer.from([0xff]), Buffer.from(".jsonl")]));
	const result = await extension.call("subagent_decide", { instance: instance.meta.id, decision: "keep" });
	assert.equal(result.details.history, "archive-only-non-utf8");
	assert.equal(result.details.continuation, "unavailable");
	assert.doesNotMatch(result.content[0].text, /Continue it with/);
});
