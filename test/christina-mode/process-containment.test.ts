import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchChristinaProcess } from "../../mpep/christina-mode/process-containment.ts";
import { readPosixProcessTable } from "../../mpep/christina-mode/process-posix-table.mjs";
import { decodeWindowsWriterExitReceipt } from "../../mpep/christina-mode/process-windows-exit.ts";
import { setChristinaPiEntryForTest, type ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { ChristinaLifecycleLock } from "../../mpep/christina-mode/worker/locks.ts";
import { requestGuardedRelease } from "../../mpep/christina-mode/worker/manager-release.ts";

const windows = process.platform === "win32";
const options = { timeout: 25_000 };
const childCode = `
	const fs = require('node:fs');
	const name = process.argv[1];
	process.on('SIGTERM', () => {
		fs.writeFileSync(name + '-term', '1');
		if (name !== 'stubborn') process.exit(0);
	});
	const check = setInterval(() => { if (fs.existsSync(name + '-exit')) process.exit(0); }, 25);
	setTimeout(() => clearInterval(check), 20_000);
	fs.writeFileSync(name, String(process.pid));
`;
const release = new URL("../../mpep/christina-mode/worker/release-children.ts", import.meta.url).href;
const christinaFixture = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { childStatus, classifyReleaseProcesses, probeReleaseProcesses } from ${JSON.stringify(release)};
const childCode = ${JSON.stringify(childCode)};
writeFileSync('started', String(process.pid));
const input = createInterface({ input: process.stdin });
input.on('line', async line => {
	const req = JSON.parse(line);
	let data = { pid: process.pid };
	if (req.type === 'make_child') {
		const intermediate = \`
			const [name, code] = process.argv.slice(1);
			const child = require('node:child_process').spawn(process.execPath, ['-e', code, name],
				{ detached: process.platform === 'win32', windowsHide: true, stdio: 'ignore' });
			child.on('spawn', () => child.unref());
		\`;
		// The intermediate exits first. Windows detached children remain Job
		// members; POSIX descendants deliberately stay in the managed group.
		const child = spawn(process.execPath, ['-e', intermediate, req.name || 'descendant', childCode],
			{ detached: process.platform === 'win32', windowsHide: true, stdio: 'ignore' });
		const [status] = await once(child, 'exit');
		if (status !== 0) process.exit(71);
	} else if (req.type === 'make_direct') {
		const child = spawn(process.execPath, ['-e', childCode, 'direct'], { detached: true, windowsHide: true, stdio: 'ignore' });
		await once(child, 'spawn');
		child.unref();
	} else if (req.type === 'probe_processes') {
		const usesMcp = pid => req.mcpPids?.includes(pid) === true;
		const processes = probeReleaseProcesses();
		data = { processes, status: classifyReleaseProcesses(processes, usesMcp) };
	} else if (req.type === 'probe_missing_scope') {
		const scope = process.env.MPEP_CHRISTINA_PROCESS_SCOPE;
		delete process.env.MPEP_CHRISTINA_PROCESS_SCOPE;
		data = childStatus(() => false);
		process.env.MPEP_CHRISTINA_PROCESS_SCOPE = scope;
	} else if (req.type === 'exit_with_code') {
		process.exit(req.code);
	} else if (req.type === 'prompt' && req.message === 'fixture-nonzero-quit') {
		process.exit(37);
	} else if (req.type === 'crash') {
		process.kill(process.pid, 'SIGKILL');
	}
	process.stdout.write(JSON.stringify({ type: 'response', success: true, command: req.type, id: req.id, data }) + '\\n');
});
// Keep the writer alive after RPC stdin EOF so ownership tests check the
// guardian rather than relying on Pi's ordinary EOF behavior.
if (process.argv.includes('--resist-eof')) {
	const check = setInterval(() => { if (existsSync('writer-exit')) process.exit(0); }, 25);
	setTimeout(() => clearInterval(check), 12_000);
}
`;

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-christina-containment-test-"));
	const entry = join(dir, "writer.mjs");
	fs.writeFileSync(entry, christinaFixture);
	const agent = join(dir, "pi");
	fs.mkdirSync(agent);
	// The launcher and its fixture children must keep all Job/guardian state here.
	const env = { TEMP: dir, TMP: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: agent };
	const previousEnv = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const restoreEntry = setChristinaPiEntryForTest(entry);
	const cleanups: (() => void)[] = [];
	t.after(async () => {
		try {
			for (const cleanup of cleanups) cleanup();
		} finally {
			restoreEntry();
			for (const [key, value] of previousEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			// On Windows the native Job helper can briefly hold fixture files
			// after the writer's exit. Wait for those handles before teardown fails.
			await fs.promises.rm(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 150 });
		}
	});
	return {
		dir,
		entry,
		cleanup(callback: () => void) { cleanups.push(callback); },
		async client(env?: Record<string, string>) {
			const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
			const client = new ChristinaRpcClient(dir, [], env);
			cleanups.push(() => client.killSync());
			return client;
		},
		pid(name: string) { return Number(fs.readFileSync(join(dir, name), "utf8")); },
		async readyPid(name: string) {
			await eventually(() => (fs.statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0) > 0);
			return this.pid(name);
		},
		async letExit(name: string) {
			const pid = this.pid(name === "writer" ? "started" : name);
			fs.writeFileSync(join(dir, `${name}-exit`), "1");
			await eventually(() => !alive(pid));
		},
	};
}

function alive(pid: number): boolean {
	assert.ok(Number.isInteger(pid) && pid > 0);
	try {
		process.kill(pid, 0);
		if (windows) return true;
		// Reparented POSIX zombies are not runnable but may still have a PID.
		return readPosixProcessTable()?.rows.get(pid)?.zombie !== true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function eventually(check: () => boolean): Promise<void> {
	const deadline = performance.now() + 6_000;
	while (!check()) {
		assert.ok(performance.now() < deadline, "Lifecycle condition was not met");
		await delay(25);
	}
}

async function rawWriter(f: ReturnType<typeof fixture>) {
	const control = launchChristinaProcess({
		command: process.execPath, args: [f.entry], cwd: f.dir, env: { ...process.env, MPEP_CHRISTINA_WORKER: "1" },
	});
	const input = createInterface({ input: control.proc.stdout! });
	const lines = input[Symbol.asyncIterator]();
	f.cleanup(() => { input.close(); control.force(); });
	await control.waitForWriter();
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
	control.authorizeWriter();
	return {
		control,
		async send(message: Record<string, unknown>, timeout = 4_000) {
			control.proc.stdin!.write(JSON.stringify({ ...message, id: "test" }) + "\n");
			const reply = await Promise.race([
				lines.next(),
				delay(timeout, undefined, { ref: false }).then(() => { throw new Error(`Writer did not answer ${message.type}`); }),
			]);
			assert.ok(!reply.done, "Writer exited before replying");
			return JSON.parse(reply.value).data;
		},
	};
}

async function makeChild(client: Pick<ChristinaRpcClient, "send">, f: ReturnType<typeof fixture>, name = "descendant"): Promise<number> {
	await client.send({ type: "make_child", name }, 4_000);
	const descendant = await f.readyPid(name);
	assert.ok(alive(descendant));
	return descendant;
}

test("Windows writer exit diagnostics authenticate the full nonzero DWORD", () => {
	const key = Buffer.alloc(32, 42);
	const signed = (code: string, signingKey = key) => `${code}:${createHmac("sha256", signingKey).update(code).digest("hex")}`;
	const exception = "3221225477"; // STATUS_ACCESS_VIOLATION
	assert.equal(decodeWindowsWriterExitReceipt(signed(exception), key), 0xc0000005);
	assert.equal(decodeWindowsWriterExitReceipt(signed("4294967295"), key), 0xffffffff);
	for (const invalid of [signed("0"), signed("4294967296"), signed("037"), signed("37") + "\n",
		signed("37", Buffer.alloc(32)), signed("37").replace(/^37:/, "38:"), ""]) {
		assert.equal(decodeWindowsWriterExitReceipt(invalid, key), null, invalid);
	}
});

test("cancelling native startup closes the gate without running the registered writer", options, async t => {
	const f = fixture(t);
	const control = launchChristinaProcess({ command: process.execPath, args: [f.entry], cwd: f.dir, env: process.env });
	f.cleanup(() => control.force());
	const pid = await control.waitForWriter();
	assert.ok(alive(pid));
	await control.stop();
	assert.ok(control.confirmed());
	if (windows) assert.equal(control.writerExitCode!(control.proc.exitCode), null, "cancelling the gate is not a clean writer exit");
	assert.equal(alive(pid), false);
	assert.throws(() => control.authorizeWriter(), /authorization/);
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
});

test("the lease and RPC response identify the same gated writer, not the guardian", options, async t => {
	const f = fixture(t);
	const lease = new ChristinaLifecycleLock(join(f.dir, "lease"));
	assert.ok(lease.acquireOwnership().ok);
	const client = await f.client(lease.workerStartupEnv());
	let published: number | undefined;
	await client.start(pid => {
		assert.equal(fs.existsSync(join(f.dir, "started")), false);
		assert.equal(client.pid(), pid);
		assert.ok(lease.updateLockWorkerPid(pid));
		published = pid;
	});
	assert.equal(f.pid("started"), published);
	assert.deepEqual(await client.getState(), { pid: published });
	const descendant = await makeChild(client, f);
	await client.gracefulStop();
	assert.ok(client.isProcessConfirmedDead());
	assert.equal(alive(descendant), false);
});

test("the Pi startup gate still rejects a revoked lease after containment authorization", options, async t => {
	const f = fixture(t);
	const lease = new ChristinaLifecycleLock(join(f.dir, "lease"));
	assert.ok(lease.acquireOwnership().ok);
	const client = await f.client(lease.workerStartupEnv());
	await assert.rejects(client.start(() => {
		assert.ok(lease.releaseOwnership());
	}), /process exited during startup/i);
	assert.ok(client.isProcessConfirmedDead());
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
});

test("throwing or synchronously cancelling PID publication never releases the writer", options, async t => {
	const f = fixture(t);
	const error = new Error("PID publication failed");
	for (const cancel of [false, true]) {
		const client = await f.client();
		let published = false;
		await assert.rejects(client.start(pid => {
			published = true;
			assert.ok(alive(pid));
			if (cancel) client.killSync();
			else throw error;
		}), cancel ? /authorization|stopped/i : error);
		assert.ok(published);
		assert.ok(client.isProcessConfirmedDead());
		assert.equal(alive(client.pid()!), false);
		assert.equal(fs.existsSync(join(f.dir, "started")), false);
	}
});

test("abrupt writer death stops a reparented managed member without touching an unrelated process", options, async t => {
	const f = fixture(t);
	const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12_000)"], { stdio: "ignore", windowsHide: true });
	t.after(() => unrelated.kill());
	await once(unrelated, "spawn");
	const client = await f.client();
	await client.start();
	const descendant = await makeChild(client, f);
	const confirmed = new Promise<void>(resolve => client.onProcessExit(resolve));
	void client.send({ type: "crash" }, 1_000).catch(() => {});
	await confirmed;
	assert.ok(client.isProcessConfirmedDead());
	assert.equal(alive(descendant), false);
	assert.ok(alive(unrelated.pid!));
});

test("forced stop confirms the writer and managed descendant have stopped", options, async t => {
	const f = fixture(t);
	const client = await f.client();
	await client.start();
	const descendant = await makeChild(client, f);
	client.killSync();
	assert.ok(client.isProcessConfirmedDead(), client.stderrText());
	assert.equal(alive(client.pid()!), false);
	assert.equal(alive(descendant), false);
});

test("abrupt foreground death with a live guardian stops managed members even if the writer ignores EOF", options, async t => {
	const f = fixture(t);
	const containment = new URL("../../mpep/christina-mode/process-containment.ts", import.meta.url).href;
	const source = `
		import { launchChristinaProcess } from ${JSON.stringify(containment)};
		import { writeFileSync } from 'node:fs';
		const control = launchChristinaProcess({ command: process.execPath, args: [process.argv[1], '--resist-eof'], cwd: process.cwd(), env: process.env });
		await control.waitForWriter();
		control.authorizeWriter();
		control.proc.stdout.once('data', () => writeFileSync('ready', '1'));
		control.proc.stdin.write('{"type":"make_child","id":"child"}\\n');
	`;
	const owner = spawn(process.execPath, ["--input-type=module", "-e", source, "--", f.entry], {
		cwd: f.dir,
		stdio: ["ignore", "ignore", "inherit"],
		windowsHide: true,
	});
	f.cleanup(() => owner.kill());
	await eventually(() => fs.existsSync(join(f.dir, "ready")));
	const writer = f.pid("started");
	const descendant = await f.readyPid("descendant");
	assert.ok(alive(writer) && alive(descendant));
	const exited = once(owner, "exit");
	assert.ok(owner.kill("SIGKILL"));
	await exited;
	await eventually(() => !alive(writer) && !alive(descendant));
});

test("Windows native Job drain reports the authorized writer's own exit status", { ...options, skip: !windows }, async t => {
	const f = fixture(t);
	for (const writerCode of [0, 37]) {
		const client = await rawWriter(f);
		const descendant = await makeChild(client, f, `descendant-${writerCode}`);
		const exited = once(client.control.proc, "exit");
		client.control.proc.stdin!.end(JSON.stringify({ type: "exit_with_code", code: writerCode }) + "\n");
		const [helperCode, signal] = await exited;
		assert.equal(signal, null);
		assert.notEqual(helperCode, writerCode, "the helper status is a native receipt, not the writer code");
		assert.equal(client.control.confirmed(), true);
		assert.equal(client.control.writerExitCode!(helperCode), writerCode);
		assert.equal(client.control.writerExitCode!(0), null, "a raw helper zero is not a receipt");
		assert.equal(alive(descendant), false);
		fs.unlinkSync(join(f.dir, "started"));
	}
});

test("Windows RPC exposes the writer exit status and refuses a release after nonzero exit", {
	...options, skip: !windows,
}, async t => {
	const f = fixture(t);
	const client = await f.client();
	await client.start();
	const exited = new Promise<number | null>(resolve => client.onExit(resolve));
	const shutdown = { nonce: "fixture", disturbed: false, shutdownConfirmed: true };
	const outcome = requestGuardedRelease(client, shutdown, "fixture-nonzero-quit");
	assert.equal(await exited, 37);
	assert.ok(client.isProcessConfirmedDead(), client.stderrText());
	assert.equal(await outcome, "unknown", "even a quit receipt and native drain cannot make a nonzero exit clean");
});

test("Windows last Job handle close kills the writer without authenticating a forged drain marker", {
	...options, skip: !windows,
}, async t => {
	const f = fixture(t);
	const control = launchChristinaProcess({ command: process.execPath, args: [f.entry, "--resist-eof"], cwd: f.dir, env: process.env });
	f.cleanup(() => control.proc.kill());
	const writer = await control.waitForWriter();
	control.authorizeWriter();
	control.proc.stdout!.resume();
	control.proc.stdin!.write('{"type":"make_child","id":"child"}\n');
	const descendant = await f.readyPid("descendant");
	assert.ok(alive(writer) && alive(descendant));
	const jobDirs = fs.readdirSync(f.dir).filter(name => name.startsWith("mpep-christina-job-"));
	assert.equal(jobDirs.length, 1);
	// A same-user writer can create the old marker. It proves nothing while
	// the Job is live or when the helper is killed without a native receipt.
	fs.writeFileSync(join(f.dir, jobDirs[0], "drained"), "", { flag: "wx" });
	assert.equal(control.confirmed(), false);
	const exited = once(control.proc, "exit");
	assert.ok(control.proc.kill("SIGKILL"));
	const [helperCode] = await exited;
	await eventually(() => !alive(writer) && !alive(descendant));
	assert.equal(control.confirmed(), false);
	assert.equal(control.writerExitCode!(helperCode), null);
});

test("release checks managed members and ordinary direct children, exempting only owned MCP transports", {
	...options, skip: !windows && process.platform !== "linux" && process.platform !== "darwin",
}, async t => {
	const f = fixture(t);
	const client = await rawWriter(f);
	assert.equal(await client.send({ type: "probe_missing_scope" }), "unverified");
	await client.send({ type: "make_direct" }, 4_000);
	const direct = await f.readyPid("direct");
	try {
		const probe = (mcpPids: number[]) => client.send({ type: "probe_processes", mcpPids }, 13_000);
		const directOnly = { direct: [direct], managed: windows ? [direct] : [] };
		assert.deepEqual(await probe([]), { processes: directOnly, status: "children" });
		assert.deepEqual(await probe([direct]), { processes: directOnly, status: "clear" });
		const descendant = await makeChild(client, f);
		const result = await probe([direct, descendant]) as { processes: { direct: number[]; managed: number[] }; status: string };
		assert.deepEqual(result.processes.direct, [direct]);
		assert.deepEqual(new Set(result.processes.managed), new Set(windows ? [direct, descendant] : [descendant]));
		assert.equal(result.status, "children", "An MCP exemption must not cover a non-child managed member");
	} finally {
		await f.letExit("direct");
	}
});

test("POSIX stop sends TERM to the group and escalates a stubborn managed member", { ...options, skip: windows }, async t => {
	const f = fixture(t);
	const client = await rawWriter(f);
	const stubborn = await makeChild(client, f, "stubborn");
	const cooperative = await makeChild(client, f, "cooperative");
	await client.control.stop();
	assert.ok(fs.existsSync(join(f.dir, "stubborn-term")), "stubborn member received TERM before escalation");
	assert.ok(fs.existsSync(join(f.dir, "cooperative-term")), "TERM reached the rest of the group");
	assert.ok(client.control.confirmed());
	assert.equal(alive(stubborn), false);
	assert.equal(alive(cooperative), false);
	assert.equal(alive(f.pid("started")), false);
});

test("POSIX group drain does not claim an escaped session stopped", { ...options, skip: windows }, async t => {
	const f = fixture(t);
	const client = await rawWriter(f);
	await client.send({ type: "make_direct" }, 4_000);
	const escaped = await f.readyPid("direct");
	try {
		const managed = await makeChild(client, f);
		client.control.force();
		assert.ok(client.control.confirmed());
		assert.equal(alive(f.pid("started")), false);
		assert.equal(alive(managed), false);
		assert.equal(fs.existsSync(join(f.dir, "descendant-term")), false, "synchronous force bypasses TERM grace");
		assert.ok(alive(escaped));
	} finally {
		await f.letExit("direct");
	}
});

test("POSIX guardian SIGKILL is not proof of live-member drain", { ...options, skip: windows }, async t => {
	const f = fixture(t);
	const control = launchChristinaProcess({ command: process.execPath, args: [f.entry, "--resist-eof"], cwd: f.dir, env: process.env });
	const writer = await control.waitForWriter();
	control.authorizeWriter();
	await f.readyPid("started");
	try {
		const exited = once(control.proc, "exit");
		assert.ok(control.proc.kill("SIGKILL")); // The fixture's own guardian only.
		await exited;
		assert.ok(alive(writer));
		assert.equal(control.confirmed(), false);
	} finally {
		await f.letExit("writer");
	}
});
