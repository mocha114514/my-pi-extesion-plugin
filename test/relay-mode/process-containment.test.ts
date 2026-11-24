import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchRelayProcess } from "../../mpep/relay-mode/process-containment.ts";
import { readPosixProcessTable } from "../../mpep/relay-mode/process-posix-table.mjs";
import type { RelayRpcClient } from "../../mpep/relay-mode/rpc-client.ts";
import { RelayLifecycleLock } from "../../mpep/relay-mode/worker/locks.ts";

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
const release = new URL("../../mpep/relay-mode/worker/release-children.ts", import.meta.url).href;
const relayFixture = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { probeReleaseProcesses, childStatus } from ${JSON.stringify(release)};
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
		data = { processes: probeReleaseProcesses(), status: childStatus(usesMcp) };
	} else if (req.type === 'probe_missing_scope') {
		const scope = process.env.MPEP_RELAY_PROCESS_SCOPE;
		delete process.env.MPEP_RELAY_PROCESS_SCOPE;
		data = childStatus(() => false);
		process.env.MPEP_RELAY_PROCESS_SCOPE = scope;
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
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-relay-containment-test-"));
	const entry = join(dir, "writer.mjs");
	fs.writeFileSync(entry, relayFixture);
	const argv = process.argv;
	process.argv = [process.execPath, entry];
	const cleanups: (() => void)[] = [];
	t.after(() => {
		try {
			for (const cleanup of cleanups) cleanup();
		} finally {
			process.argv = argv;
			fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
		}
	});
	return {
		dir,
		entry,
		cleanup(callback: () => void) { cleanups.push(callback); },
		async client(env?: Record<string, string>) {
			const { RelayRpcClient } = await import("../../mpep/relay-mode/rpc-client.ts");
			const client = new RelayRpcClient(dir, [], env);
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
	const control = launchRelayProcess({
		command: process.execPath, args: [f.entry], cwd: f.dir, env: { ...process.env, MPEP_RELAY_WORKER: "1" },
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

async function makeChild(client: Pick<RelayRpcClient, "send">, f: ReturnType<typeof fixture>, name = "descendant"): Promise<number> {
	await client.send({ type: "make_child", name }, 4_000);
	const descendant = await f.readyPid(name);
	assert.ok(alive(descendant));
	return descendant;
}

test("cancelling native startup closes the gate without running the registered writer", options, async t => {
	const f = fixture(t);
	const control = launchRelayProcess({ command: process.execPath, args: [f.entry], cwd: f.dir, env: process.env });
	f.cleanup(() => control.force());
	const pid = await control.waitForWriter();
	assert.ok(alive(pid));
	await control.stop();
	assert.ok(control.confirmed());
	assert.equal(alive(pid), false);
	assert.throws(() => control.authorizeWriter(), /authorization/);
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
});

test("the lease and RPC response identify the same gated writer, not the guardian", options, async t => {
	const f = fixture(t);
	const lease = new RelayLifecycleLock(join(f.dir, "lease"));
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
	const lease = new RelayLifecycleLock(join(f.dir, "lease"));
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
	const containment = new URL("../../mpep/relay-mode/process-containment.ts", import.meta.url).href;
	const source = `
		import { launchRelayProcess } from ${JSON.stringify(containment)};
		import { writeFileSync } from 'node:fs';
		const control = launchRelayProcess({ command: process.execPath, args: [process.argv[1], '--resist-eof'], cwd: process.cwd(), env: process.env });
		await control.waitForWriter();
		control.authorizeWriter();
		control.proc.stdout.once('data', () => writeFileSync('ready', '1'));
		control.proc.stdin.write('{"type":"make_child","id":"child"}\\n');
	`;
	const owner = spawn(process.execPath, ["--input-type=module", "-e", source, "--", f.entry], {
		cwd: f.dir,
		// Keep any leftover private control files inside this fixture.
		env: { ...process.env, TEMP: f.dir, TMP: f.dir, TMPDIR: f.dir },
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

test("Windows last Job handle close kills the writer but does not fabricate a drain receipt", {
	...options, skip: !windows,
}, async t => {
	const f = fixture(t);
	const control = launchRelayProcess({ command: process.execPath, args: [f.entry, "--resist-eof"], cwd: f.dir, env: process.env });
	f.cleanup(() => control.proc.kill());
	const writer = await control.waitForWriter();
	control.authorizeWriter();
	control.proc.stdout!.resume();
	control.proc.stdin!.write('{"type":"make_child","id":"child"}\n');
	const descendant = await f.readyPid("descendant");
	assert.ok(alive(writer) && alive(descendant));
	const exited = once(control.proc, "exit");
	assert.ok(control.proc.kill("SIGKILL"));
	await exited;
	await eventually(() => !alive(writer) && !alive(descendant));
	assert.equal(control.confirmed(), false);
});

test("release checks managed members and ordinary direct children, exempting only owned MCP transports", options, async t => {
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
	const pid = await makeChild(client, f, "stubborn");
	await client.control.stop();
	assert.ok(fs.existsSync(join(f.dir, "stubborn-term")));
	assert.ok(client.control.confirmed());
	assert.equal(alive(pid), false);
});

test("POSIX group drain does not claim an escaped session stopped", { ...options, skip: windows }, async t => {
	const f = fixture(t);
	const client = await rawWriter(f);
	await client.send({ type: "make_direct" }, 4_000);
	const escaped = await f.readyPid("direct");
	try {
		client.control.force();
		assert.ok(client.control.confirmed());
		assert.ok(alive(escaped));
	} finally {
		await f.letExit("direct");
	}
});

test("POSIX guardian SIGKILL is not proof of live-member drain", { ...options, skip: windows }, async t => {
	const f = fixture(t);
	const control = launchRelayProcess({ command: process.execPath, args: [f.entry, "--resist-eof"], cwd: f.dir, env: process.env });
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
