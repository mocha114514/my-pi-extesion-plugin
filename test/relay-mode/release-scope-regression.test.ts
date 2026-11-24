import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { posixRelayGroupDrained } from "../../mpep/relay-mode/process-posix-proof.mjs";
import { parseDarwinProcessTable, parseLinuxPosixStat, posixProcMountIdentity } from "../../mpep/relay-mode/process-posix-table.mjs";
import { launchWindowsRelayProcess } from "../../mpep/relay-mode/process-windows.ts";
import {
	classifyReleaseProcesses, probePosixReleaseProcesses, probeWindowsReleaseProcesses,
} from "../../mpep/relay-mode/worker/release-children.ts";
import { installMcpOwnership } from "../../mpep/relay-mode/worker/release-mcp.ts";
import { workerReleaseRuntime } from "../../mpep/relay-mode/worker/release-runtime.ts";

function snapshot(...entries: [pid: number, parent: number, group: number, zombie?: boolean, session?: number][]) {
	return {
		kind: "linux" as const,
		rows: new Map(entries.map(([pid, ppid, pgid, zombie = false, sid = pgid]) => [pid, { pid, ppid, pgid, sid, zombie }])),
	};
}

const ownsTransport = (pid: number) => pid === 20 || pid === 21;

test("POSIX release authenticates the guardian and the old or detached writer group", () => {
	const legacy = snapshot([10, 1, 10], [11, 10, 10], [20, 11, 20]);
	const detached = snapshot([10, 1, 10], [11, 10, 11], [20, 11, 20], [30, 1, 11]);
	assert.deepEqual(probePosixReleaseProcesses(legacy, 11, "posix:10"), { managed: [], direct: [20] });
	assert.equal(probePosixReleaseProcesses(detached, 11, "posix:10"), undefined);
	assert.deepEqual(probePosixReleaseProcesses(detached, 11, "posix-v2:11:10"), { managed: [30], direct: [20] });
	assert.equal(probePosixReleaseProcesses(detached, 11, "posix-v2:20:10"), undefined);
	assert.equal(probePosixReleaseProcesses(snapshot([10, 1, 11], [11, 10, 11]), 11, "posix-v2:11:10"), undefined);
	assert.equal(probePosixReleaseProcesses(snapshot([10, 1, 10], [11, 10, 11, false, 10]), 11, "posix-v2:11:10"), undefined);
	assert.equal(probePosixReleaseProcesses(detached, 11, "posix:20"), undefined);
	assert.equal(probePosixReleaseProcesses(snapshot([10, 1, 10, true], [11, 10, 11]), 11, "posix:10"), undefined);
	assert.equal(probePosixReleaseProcesses(snapshot([10, 1, 10], [11, 10, 20]), 11, "posix:10"), undefined);
});

test("POSIX release exempts only the MCP transport, including when its group outlives it", () => {
	const worker = [[10, 1, 10], [11, 10, 11]] satisfies Parameters<typeof snapshot>;
	const inspect = (...rows: Parameters<typeof snapshot>) => probePosixReleaseProcesses(snapshot(...worker, ...rows), 11, "posix-v2:11:10");
	assert.equal(classifyReleaseProcesses(inspect([20, 11, 20], [21, 20, 20, true]), ownsTransport), "clear");
	assert.equal(classifyReleaseProcesses(inspect([20, 11, 20], [21, 20, 20]), ownsTransport), "children");
	assert.equal(classifyReleaseProcesses(inspect([20, 11, 11], [21, 20, 11]), ownsTransport), "children");
	const orphaned = probePosixReleaseProcesses(snapshot(...worker, [21, 1, 20]), 11, "posix-v2:11:10", live => {
		assert.ok(live.has(20));
		return [20];
	});
	assert.equal(classifyReleaseProcesses(orphaned, ownsTransport), "children");
});

test("Darwin BSD ps confirms ordinary release and exposes non-zombie work in the writer group", () => {
	const report = (extra = "") => [
		"    1     0     1     0 Ss  ",
		"   10     1    10   501  s  ", // BSD session leader, no Mach run-state character.
		"   11    10    11    -2 Ss  ",
		"   12    11    11    -2 R   ", // The actual ps scanner is the only ignored child.
		"   20    11    20    -2 Ss  ",
		"   31     1    11   501 Z   ",
		"   40     1    40   502     ", // Unavailable Mach state, still a usable BSD row.
	].join("\n") + "\n" + extra;
	const parse = (text: string) => parseDarwinProcessTable(text, 12, 11, 10, 0xfffffffe);
	const table = parse(report());
	assert.ok(table);
	assert.equal(table.rows.get(40)?.zombie, false);
	assert.equal(classifyReleaseProcesses(probePosixReleaseProcesses(table, 11, "posix-v2:11:10"), ownsTransport), "clear");
	const busy = parse(report("   30     1    11   502 ?   \n"));
	assert.ok(busy);
	assert.equal(classifyReleaseProcesses(probePosixReleaseProcesses(busy, 11, "posix-v2:11:10"), ownsTransport), "children");
	assert.equal(parse(report().replace("   12    11", "   12    10")), undefined);
	assert.equal(parse(report().replace(/^.*\n/, "")), undefined);
	assert.equal(parse(report("   30     1    11   502\n")), undefined);
	assert.equal(parse(report("   30     1    11   502 S")), undefined);
});

test("Linux release treats a zombie leader with running threads as live; open groups are not drained", () => {
	const stat = (threads: number) => `30 (worker) Z 1 11 11 ${"0 ".repeat(13)}${threads} 0 0`;
	const table = snapshot([10, 1, 10], [11, 10, 11]);
	for (const [threads, expected] of [[1, "clear"], [2, "children"]] as const) {
		const row = parseLinuxPosixStat(stat(threads), 30);
		assert.ok(row);
		table.rows.set(30, { ...row, sid: row.sid! });
		assert.equal(classifyReleaseProcesses(probePosixReleaseProcesses(table, 11, "posix-v2:11:10"), ownsTransport), expected);
	}
	const mount = "21 1 0:10 / /proc rw,nosuid - proc proc rw";
	assert.equal(posixProcMountIdentity(`${mount},hidepid=2\n`), undefined);
	assert.equal(posixProcMountIdentity(`${mount}\n22 21 0:1 / /proc/30/stat ro - tmpfs tmpfs ro\n`), undefined);
	assert.equal(posixRelayGroupDrained(11, (pid: number, signal: number) => {
		assert.equal(pid, -11);
		assert.equal(signal, 0);
		return true;
	}), false);
	for (const [code, drained] of [["EPERM", false], ["ESRCH", true]] as const) {
		assert.equal(posixRelayGroupDrained(11, () => { throw Object.assign(new Error(code), { code }); }), drained);
	}
});

test("Windows release joins console evidence to the final Job instance and does not subtract an old scanner PID", () => {
	const exe = "C:\\Windows\\System32\\conhost.exe";
	const report = (command = `\\??\\${exe} 0x4`) => JSON.stringify([
		{ ProcessId: 12, ParentProcessId: 11 },
		{ ProcessId: 20, ParentProcessId: 11 },
		{ ProcessId: 21, ParentProcessId: 11 },
		{ ProcessId: 30, ParentProcessId: 11, ExecutablePath: exe, ConsoleCommand: command, ConsoleStarted: "300" },
	]);
	const before = new Map([[20, "200"], [21, "210"], [30, "300"]]);
	const inspect = (after: typeof before, output = report()) => probeWindowsReleaseProcesses(output, "C:\\Windows", 11, 12, before, after);
	assert.deepEqual(inspect(before), { managed: [20, 21], direct: [20, 21] });
	assert.equal(classifyReleaseProcesses(inspect(before), ownsTransport), "clear");
	const replacedConsole = inspect(new Map(before).set(30, "301"));
	assert.deepEqual(replacedConsole, { managed: [20, 21, 30], direct: [20, 21] });
	assert.equal(classifyReleaseProcesses(replacedConsole, pid => ownsTransport(pid) || pid === 30), "children");
	const replacedScanner = inspect(new Map(before).set(12, "120"));
	assert.deepEqual(replacedScanner, { managed: [20, 21, 12], direct: [20, 21] });
	assert.equal(classifyReleaseProcesses(replacedScanner, pid => ownsTransport(pid) || pid === 12), "children");
	assert.equal(classifyReleaseProcesses(inspect(new Map(before).set(20, "201")), ownsTransport), "children");
	assert.equal(classifyReleaseProcesses(inspect(before, report(`\\??\\${exe} 0x4 --headless`)), ownsTransport), "children");
	assert.equal(inspect(before, "[]"), undefined);
});

test("worker runtime keeps exact Pi queue and MCP ownership across extension reload and reconnect", async t => {
	const root = fs.mkdtempSync(join(tmpdir(), "mpep-release-pi-unit-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const bundle = join(root, "dist", "bundle");
	const chunks = join(bundle, "chunks");
	fs.mkdirSync(chunks, { recursive: true });
	fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "commonjs" }));
	const entry = join(bundle, "cli.js");
	fs.writeFileSync(entry, "");
	const api = join(bundle, "index.js");
	fs.writeFileSync(api, `exports.AgentSession = class AgentSession {
		get isIdle() { return !this.busy; }
	};`);
	fs.writeFileSync(join(chunks, "chunk-transport.js"), `
		const { ChildProcess } = require('node:child_process');
		exports.Transport = class Transport {
			start() {
				if (this.child) throw new Error('MCP stdio transport already started');
				this.child = new ChildProcess();
				this.child.spawn({ detached: true });
				return this.child;
			}
		};`);
	const connectionFile = join(chunks, "chunk-connection.js");
	fs.writeFileSync(connectionFile, `
		const { Transport } = require('./chunk-transport.js');
		const createDefaultTransport = () => new Transport();
		exports.Connection = class Connection {
			getClient() { return this.connectOnce(); }
			async reconnect() { await Promise.resolve(); return this.getClient(); }
			connectOnce() { return createDefaultTransport().start(); }
		};`);
	const ownerFile = join(chunks, "chunk-owner.js");
	fs.writeFileSync(ownerFile, `
		// MCP servers need attention
		exports.startConnection = connection => connection.getClient();`);

	let pid = 100;
	t.mock.method(ChildProcess.prototype, "spawn", function (this: ChildProcess) {
		Object.assign(this, { pid: ++pid });
		return 0;
	});
	const argv1 = process.argv[1];
	process.argv[1] = entry;
	t.after(() => { process.argv[1] = argv1; });
	const runtime = workerReleaseRuntime();
	const wrappedSpawn = Reflect.get(ChildProcess.prototype, "spawn");
	const host = createRequire(entry);
	const { AgentSession } = host(api);
	const session = new AgentSession();
	session.sessionManager = {};
	const ctx = { sessionManager: session.sessionManager, isIdle: () => session.isIdle } as Parameters<typeof runtime.pendingNextTurn>[0];
	assert.equal(runtime.pendingNextTurn(ctx), undefined);
	session._pendingNextTurnMessages = [];
	assert.equal(runtime.pendingNextTurn(ctx), false);
	session._pendingNextTurnMessages.push({ ignored: "only the queue length matters" });
	const runtimeUrl = new URL("../../mpep/relay-mode/worker/release-runtime.ts?release-scope-unit", import.meta.url);
	const reloaded = (await import(runtimeUrl.href) as typeof import("../../mpep/relay-mode/worker/release-runtime.ts")).workerReleaseRuntime();
	assert.equal(reloaded.pendingNextTurn(ctx), true);
	assert.equal(reloaded.pendingNextTurn({ ...ctx, sessionManager: {} as typeof ctx.sessionManager }), undefined);
	session.busy = true;
	assert.equal(reloaded.pendingNextTurn(ctx), undefined);
	assert.equal(Reflect.get(ChildProcess.prototype, "spawn"), wrappedSpawn);

	const { Connection } = host(connectionFile);
	const { startConnection } = host(ownerFile);
	const connection = new Connection();
	const ordinary = new Connection().getClient();
	const initial = startConnection(connection);
	assert.equal(runtime.ownsMcpChild(ordinary.pid), false);
	assert.equal(runtime.ownsMcpChild(initial.pid), true);
	initial.emit("exit", 0);
	assert.equal(runtime.ownsMcpChild(initial.pid), false);
	const reopened = await connection.reconnect();
	assert.equal(reloaded.ownsMcpChild(reopened.pid), true);
	assert.equal(installMcpOwnership(fs.realpathSync(root))(reopened.pid), true);
	assert.equal(Reflect.get(ChildProcess.prototype, "spawn"), wrappedSpawn);
});

test("Windows drain is accepted only from native supervisor status, not the worker's mailbox", t => {
	// Simulate supervisor status and the formerly writable mailbox without
	// creating a process, a directory, or sending a termination signal.
	const require = createRequire(import.meta.url);
	const procModule = require("node:child_process");
	const fs = require("node:fs");
	const dir = "mock-relay-job";
	let drainCode = 0;
	let nativeStatus = 1;
	t.mock.method(procModule, "spawn", (_file: string, _args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
		drainCode = Number(env.MPEP_RELAY_JOB_DRAIN_CODE);
		return Object.assign(new ChildProcess(), { pid: 42 });
	});
	t.mock.method(procModule, "execFileSync", (_file: string, args: string[]) =>
		args.at(-1)?.includes("::PrintExitCode") ? String(nativeStatus) : "123456789");
	t.mock.method(fs, "mkdtempSync", () => dir);
	t.mock.method(fs, "unlinkSync", () => {});
	t.mock.method(fs, "rmdirSync", () => {});
	t.mock.method(fs, "writeFileSync", () => {});
	t.mock.method(fs, "existsSync", (file: string) => file.endsWith("drained"));
	syncBuiltinESMExports();
	try {
		const launch = () => {
			const control = launchWindowsRelayProcess({ command: "relay", args: [], cwd: dir, env: {} });
			assert.ok(drainCode > 1);
			t.mock.method(control.proc, "kill", () => true);
			return control;
		};
		const unproven = launch();
		assert.equal(unproven.confirmed(), false, "forged drained file");
		assert.throws(() => unproven.force(), /did not confirm/);
		unproven.proc.emit("exit", 1, null);
		assert.equal(unproven.confirmed(), false, "missing creating file must not imply that launch never happened");

		const asynchronous = launch();
		asynchronous.proc.emit("exit", drainCode, null);
		assert.equal(asynchronous.confirmed(), true);
		const synchronous = launch();
		nativeStatus = drainCode;
		synchronous.force();
		assert.equal(synchronous.confirmed(), true);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});
