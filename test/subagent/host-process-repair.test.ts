import { SessionManager } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { getPiInvocation, hostRpcArguments, isStandalonePi } from "../../mpep/subagent/pi-invocation.ts";
import { usesHostSource } from "../../mpep/subagent/pi-sdk-host.ts";
import { agentsDir, mainSessionIdentity } from "../../mpep/subagent/paths.ts";
import { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { managedBash } from "../../mpep/subagent/macos-bash-extension.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { PosixProcessSupervisor } from "../../mpep/subagent/posix-process-supervisor.ts";
import { getSelfStartId } from "../../mpep/subagent/process-reaper.ts";
import { recoverWindowsProcessTree, WindowsProcessJob } from "../../mpep/subagent/windows-process-job.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function fixtureDir(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-host-repair-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function override(t: TestContext, target: object, key: string, value: unknown) {
	const previous = Object.getOwnPropertyDescriptor(target, key);
	Object.defineProperty(target, key, { configurable: true, writable: true, value });
	t.after(() => {
		if (previous) Object.defineProperty(target, key, previous);
		else Reflect.deleteProperty(target, key);
	});
}

test("relative session-dir paths from Pi resolve at the host, not at the runtime cwd", t => {
	const host = fixtureDir(t);
	const project = path.join(host, "project");
	fs.mkdirSync(project);
	const previous = process.cwd();
	try {
		process.chdir(host);
		const manager = SessionManager.create(project, "sessions");
		const file = manager.getSessionFile()!;
		assert.ok(!path.isAbsolute(file));
		assert.equal(mainSessionIdentity(file, project, manager.getSessionId()).path, path.join(fs.realpathSync.native(host), file));
		assert.equal(mainSessionIdentity(undefined, project, manager.getSessionId()).path, fs.realpathSync.native(project));
	} finally { process.chdir(previous); }
});

test("ordinary Bun uses the controlled config and ignores argv as evidence of a compiled Pi CLI", t => {
	override(t, process.versions, "bun", "1.3.3");
	override(t, globalThis, "Bun", { main: path.join(process.cwd(), "fixture.ts") });
	override(t, process, "argv", [process.execPath, "/$bunfs/root/dist/bun/cli.js"]);
	assert.equal(isStandalonePi(), false);
	const launch = getPiInvocation(["--no-session"]);
	assert.equal(launch.controlledBun, true);
	assert.equal(launch.args[0], "run");
	const config = launch.args[1].slice("--config=".length);
	assert.ok(path.isAbsolute(config));
	assert.match(fs.readFileSync(config, "utf8"), /^env = false$/m);
	assert.deepEqual(launch.args.slice(2, 4), ["--no-env-file", "--no-install"]);
	assert.match(launch.args[4], /rpc-entry\.js$/);
	Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.3.2" });
	assert.throws(() => getPiInvocation([]), /requires Bun 1\.3\.3 or newer/);
});

test("Bun SDK mains and Node SEA hosts are not accepted as Pi CLIs", t => {
	const root = fixtureDir(t);
	override(t, process.versions, "bun", "1.fixture");
	const bun = { main: "/$bunfs/root/app.js" };
	override(t, globalThis, "Bun", bun);
	assert.equal(isStandalonePi(), false);
	assert.throws(() => getPiInvocation([]), /does not provide a verified Pi CLI/);

	const executable = path.join(root, "pi");
	fs.writeFileSync(executable, "");
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/bundle/cli.js" } }));
	override(t, process, "execPath", executable);
	bun.main = "B:\\~BUN\\root\\dist\\bun\\cli.js";
	assert.equal(isStandalonePi(), true);
	assert.ok(!getPiInvocation(["--mode", "rpc"]).args.includes("run"));

	Reflect.deleteProperty(process.versions, "bun");
	override(t, process, "getBuiltinModule", (name: string) => name === "node:sea" ? { isSea: () => true } : undefined);
	assert.equal(isStandalonePi(), false);
	assert.throws(() => getPiInvocation([]), /does not provide a verified Pi CLI/);
});

test("Pi 0.85's experimental CLI uses the loaded source SDK layout even with a dist tree", t => {
	const root = fixtureDir(t);
	const entry = path.join(root, "src", "experimental", "cli.ts");
	const rpc = path.join(root, "src", "rpc-entry.ts");
	const hook = path.join(path.dirname(entry), "source-resolver.ts");
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.mkdirSync(path.join(root, "dist"));
	for (const file of [entry, rpc, hook, path.join(root, "dist", "rpc-entry.js")]) fs.writeFileSync(file, "");
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent" }));
	override(t, process, "argv", [process.execPath, entry]);
	assert.equal(usesHostSource(root), true);
	const args = hostRpcArguments(root, false, usesHostSource(root));
	assert.equal(args[0], "--import");
	assert.equal(args.at(-1), rpc);
});

test("POSIX checks the last release guard after arming and can stop the still-closed gate", async t => {
	const root = fixtureDir(t);
	const receipt = path.join(root, "state");
	fs.writeFileSync(receipt, Buffer.from([82, 0, 0, 0, 1]));
	const supervisor = new PosixProcessSupervisor();
	const wire = supervisor as unknown as { child: { pid: number }; fd?: number; control: PassThrough; finish(): void };
	wire.child = { pid: 42 };
	wire.fd = fs.openSync(receipt, "r+");
	t.after(() => { if (wire.fd !== undefined) fs.closeSync(wire.fd); });
	wire.control = new PassThrough();
	wire.control.once("close", () => wire.finish());
	await assert.rejects(supervisor.authorize(new AbortController().signal, () => {}, () => {
		assert.equal(fs.readFileSync(receipt)[3], 65);
		throw new Error("history changed");
	}), /history changed/);
	assert.equal(fs.readFileSync(receipt)[1], 0, "the go byte must never be written");
	assert.equal(supervisor.hasConfirmedExit(), false);
	await supervisor.stop();
	assert.equal(supervisor.hasConfirmedExit(), true);
});

test("Windows RPC revalidates launch inputs after journaling ready and before go", {
	skip: process.platform !== "win32", timeout: 20_000,
}, async t => {
	const root = fixtureDir(t);
	const receipt = path.join(root, "receipt");
	let journaled = false;
	let checks = 0;
	const client = new RpcSubprocess(root, [], undefined, () => {
		checks++;
		if (journaled) throw new Error("cwd changed after ready");
	});
	client.observeSpawn({
		beforeSpawn: () => receipt,
		afterSpawn: () => { journaled = true; },
		spawnFailed() { assert.fail("the supervisor must have started"); },
	});
	await assert.rejects(client.start(), /cwd changed after ready/);
	assert.equal(checks, 2);
	assert.equal(client.hasConfirmedExit(), true);
	assert.ok(!fs.existsSync(`${receipt}.armed`));
});

test("Windows force before authorization does not depend on Node delivering pipe EOF", {
	skip: process.platform !== "win32", timeout: 20_000,
}, async t => {
	const root = fixtureDir(t);
	const { job, child, ready, exited } = startWindowsJob(root, path.join(root, "receipt"));
	try {
		await ready;
		const stdin = t.mock.method(child.stdin!, "destroy", () => child.stdin!);
		try { job.force(child); }
		finally { stdin.mock.restore(); }
		assert.equal(job.hasConfirmedExit(child), true);
		assert.ok(!fs.existsSync(path.join(root, "child-started")));
		assert.ok(!fs.existsSync(path.join(root, "receipt.armed")));
	} finally {
		await job.stop(child);
		await exited;
	}
});

test("Windows writes and recovers receipts beyond MAX_PATH", { skip: process.platform !== "win32", timeout: 20_000 }, async t => {
	const root = fixtureDir(t);
	const dir = path.join(root, "日".repeat(135), "長".repeat(135));
	fs.mkdirSync(dir, { recursive: true });
	const receipt = path.join(dir, "receipt");
	assert.ok(receipt.length > 260);
	const { job, child, ready, exited } = startWindowsJob(root, receipt);
	try {
		await ready;
		job.authorize(child);
		await exited;
		assert.equal(job.hasConfirmedExit(child), true);
		assert.equal(fs.readFileSync(`${receipt}.armed`)[0], 1);
		assert.equal(fs.readFileSync(`${receipt}.drained`)[0], 1);
		assert.ok(fs.existsSync(path.join(root, "child-started")));
		assert.equal(recoverWindowsProcessTree(job.identity.token, receipt), "confirmed");
		assert.equal(recoverWindowsProcessTree(randomUUID(), path.join(dir, "unarmed")), "confirmed");
	} finally { await job.stop(child); }
});

function startWindowsJob(root: string, receipt: string) {
	const job = new WindowsProcessJob();
	const spec = job.invocation(process.execPath, ["-e", "require('node:fs').writeFileSync('child-started', '')"], getSelfStartId()!, process.env);
	job.setReceipt(receipt, spec.env);
	const child = childProcess.spawn(spec.command, spec.args, { cwd: root, env: spec.env, windowsHide: true });
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
	const exited = once(child, "close");
	const ready = new Promise<void>((resolve, reject) => {
		lines.on("line", line => { if (job.readReadyPid(line)) resolve(); });
		void exited.then(() => reject(new Error(`Windows supervisor exited before ready: ${stderr}`)), reject);
	});
	return { job, child, ready, exited };
}

test("cold continuation rechecks the cwd after readiness and preserves the prior mailbox", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	const project = path.join(root, "project");
	fs.mkdirSync(project);
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	await r.emit("session_start");
	fs.writeFileSync(path.join(agentsDir(), "plain.md"), "---\nname: plain\ndescription: fixture\n---\n");
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const instance: Instance = {
		meta: { id: "plain-test", agent: "plain", task: "prior task", cwd: project, sessionId: randomUUID(),
			status: "recovered", createdAt: 1, updatedAt: 1 },
		dir: pool.directoryFor("plain-test"), displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	pool.add(instance);
	fs.writeFileSync(path.join(instance.dir, `2026-11-24T00-00-00_${instance.meta.sessionId}.jsonl`), JSON.stringify({
		type: "session", version: 3, id: instance.meta.sessionId, cwd: project, timestamp: "2026-11-24T00:00:00.000Z",
	}) + "\n");
	const metaFile = path.join(instance.dir, "meta.json");
	const prior = fs.readFileSync(metaFile, "utf8");
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) {
		this.alive = true;
		fs.renameSync(project, path.join(root, "original-project"));
		fs.mkdirSync(project);
	});
	const prompt = t.mock.method(RpcSubprocess.prototype, "prompt", async () => { throw new Error("unexpected prompt"); });
	await assert.rejects(r.call("subagent", { instance: instance.meta.id, task: "follow-up" }), /cwd changed before startup/);
	assert.equal(start.mock.callCount(), 1);
	assert.equal(prompt.mock.callCount(), 0);
	assert.equal(fs.readFileSync(metaFile, "utf8"), prior);
	assert.equal(instance.client, undefined);
});

test("the first cold prompt refuses a history that changed after the dispatch-side check", async () => {
	const client = new RpcSubprocess(process.cwd(), [], undefined, () => { throw new Error("history changed"); }, {
		id: "fixture", file: path.resolve("fixture.jsonl"),
	});
	const wire = client as unknown as { proc: ChildProcess };
	const writes: string[] = [];
	wire.proc = { stdin: { write(line: string) { writes.push(line); } } } as unknown as ChildProcess;
	client.alive = true;
	await assert.rejects(client.prompt("fixture"), /Cold continuation changed before its first prompt: history changed/);
	assert.deepEqual(writes, []);
});

test("macOS managed Bash does not extend the post-exit drain for descendant output", async t => {
	const root = fixtureDir(t);
	const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
	const launched = Promise.withResolvers<void>();
	const mock = t.mock.method(childProcess, "spawn", () => {
		launched.resolve();
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const output: string[] = [];
	const run = managedBash("unused-helper", () => process.execPath).exec("fixture", root, {
		env: {}, onData: chunk => output.push(chunk.toString()),
	});
	await launched.promise;
	child.emit("exit", 17, null);
	now = 90;
	t.mock.timers.tick(90);
	child.stdout.write("buffered");
	now = 110;
	t.mock.timers.tick(20);
	assert.equal(child.stdout.destroyed, true, "the late chunk must not re-arm the timer");
	assert.equal(child.stderr.destroyed, true);
	assert.deepEqual(await run, { exitCode: 17 });
	assert.deepEqual(output, ["buffered"]);
});
