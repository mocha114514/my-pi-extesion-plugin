import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectPosixChristinaGroup } from "./helpers/posix-guardian.ts";
import { parseDarwinProcessTable, parseLinuxPosixStat, posixProcMountIdentity } from "../../mpep/christina-mode/process-posix-table.mjs";
import { launchWindowsChristinaProcess } from "../../mpep/christina-mode/process-windows.ts";
import { decodeWindowsNativeScan } from "../../mpep/christina-mode/process-windows-scan.ts";
import {
	childStatus, classifyReleaseProcesses, probePosixReleaseProcesses, probeWindowsNativeReleaseProcesses,
	probeWindowsReleaseProcesses, probeWindowsReleaseScope,
} from "../../mpep/christina-mode/worker/release-children.ts";
import { installMcpOwnership } from "../../mpep/christina-mode/worker/release-mcp.ts";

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

test("POSIX release exempts a live owned MCP tree, but not unrelated or orphaned work", () => {
	const worker = [[10, 1, 10], [11, 10, 11]] satisfies Parameters<typeof snapshot>;
	const inspect = (...rows: Parameters<typeof snapshot>) => probePosixReleaseProcesses(snapshot(...worker, ...rows), 11, "posix-v2:11:10");
	const classify = (...rows: Parameters<typeof snapshot>) => classifyReleaseProcesses(inspect(...rows), ownsTransport);
	assert.equal(classify([20, 11, 20], [21, 20, 20, true]), "clear");
	assert.equal(classify([20, 11, 20], [21, 20, 20], [22, 21, 20]), "clear");
	assert.equal(classify([20, 11, 20], [22, 1, 20]), "clear", "the live owned leader still covers its group");
	const inWriterGroup = inspect([20, 11, 11], [21, 20, 11], [22, 21, 11]);
	assert.deepEqual(inWriterGroup?.parents, new Map([[21, 20], [22, 21]]));
	assert.equal(classifyReleaseProcesses(inWriterGroup, ownsTransport), "clear");
	assert.equal(classify([20, 11, 11], [21, 1, 11], [22, 21, 11]), "children", "broken parent chain");
	assert.equal(classify([20, 11, 11], [21, 22, 11], [22, 21, 11]), "children", "a disconnected cycle cannot acquire ownership");
	assert.equal(classify([20, 11, 20], [30, 11, 30], [31, 30, 30]), "children", "unowned detached group");
	assert.equal(classify([20, 11, 20], [30, 11, 11]), "children", "ordinary direct child");
	const orphaned = probePosixReleaseProcesses(snapshot(...worker, [20, 11, 20, true], [21, 1, 20]), 11, "posix-v2:11:10", rows => {
		assert.equal(rows.get(21)?.pgid, 20);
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
	assert.equal(inspectPosixChristinaGroup(11, (pid: number, signal: number) => {
		assert.equal(pid, -11);
		assert.equal(signal, 0);
		return true;
	}), "present");
	for (const [code, presence] of [["EPERM", "unknown"], ["ESRCH", "absent"]] as const) {
		assert.equal(inspectPosixChristinaGroup(11, () => { throw Object.assign(new Error(code), { code }); }), presence);
	}
});

test("Linux worker probe retries a vanished row and rejects persistent instance churn", { skip: process.platform !== "linux" }, t => {
	const require = createRequire(import.meta.url);
	const native = require("node:fs") as typeof fs;
	const read = native.readFileSync;
	const self = `/proc/${process.pid}/stat`;
	let mode: "exit-once" | "replace" = "exit-once";
	let vanished = false;
	let reads = 0;
	t.mock.method(native, "readFileSync", (file: string, encoding: BufferEncoding) => {
		if (file !== self) return read(file, encoding);
		if (mode === "exit-once" && !vanished) {
			vanished = true;
			throw Object.assign(new Error("PID exited after enumeration"), { code: "ENOENT" });
		}
		const stat = read(file, encoding);
		if (mode !== "replace") return stat;
		// Same PID, parent and group, but a different stat start time every read.
		const tail = stat.lastIndexOf(") ") + 2;
		const fields = stat.slice(tail).trim().split(/\s+/);
		fields[19] = String(++reads);
		return stat.slice(0, tail) + fields.join(" ");
	});
	syncBuiltinESMExports();
	try {
		assert.equal(childStatus(() => false), "clear");
		assert.ok(vanished, "the actual release probe read the listed row and retried after ENOENT");
		mode = "replace";
		assert.equal(childStatus(() => false), "unverified");
		assert.ok(reads >= 3 && reads <= 6, `bounded native row sampling, got ${reads} reads`);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("Windows release restarts the proof when a Job snapshot goes unanswered", { skip: process.platform !== "win32" }, () => {
	const root = process.env.SystemRoot!;
	const jobDir = join(root, "fixture-job");
	let samples = 0;
	const result = probeWindowsReleaseScope(root, process.pid, jobDir, dir => {
		assert.equal(dir, jobDir);
		// Drop the first post-CIM reply. Neither its initial snapshot nor
		// the scanner's results may stand in for a verified final sample.
		switch (++samples) {
			case 1: case 3: return new Map();
			case 2: return undefined;
			case 4: return new Map([[2_147_483_646, "100"]]);
			default: assert.fail("unexpected extra sample");
		}
	});
	assert.equal(samples, 4);
	assert.deepEqual(result?.managed, [2_147_483_646]);
	assert.equal(classifyReleaseProcesses(result, () => false), "children");
	samples = 0;
	const clear = probeWindowsReleaseScope(root, process.pid, jobDir, () => ++samples === 1 ? undefined : new Map());
	assert.equal(samples, 3);
	assert.equal(classifyReleaseProcesses(clear, () => false), "clear");
	samples = 0;
	const unavailable = probeWindowsReleaseScope(root, process.pid, jobDir, () => { samples++; return undefined; });
	assert.equal(samples, 2);
	assert.equal(classifyReleaseProcesses(unavailable, () => false), "unverified");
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
	const anomalousConsole = inspect(before, report(`\\??\\${exe} 0x4 --headless`));
	assert.equal(classifyReleaseProcesses(anomalousConsole, pid => ownsTransport(pid) || pid === 30), "children");
	assert.equal(inspect(before, "[]"), undefined);
});

test("Windows release requires stable Job ancestry for every layer below an owned MCP transport", () => {
	const exe = "C:\\Windows\\System32\\conhost.exe";
	const base = BigInt("134100000000000000");
	const start = (n: number) => String(base + BigInt(n));
	const owned = (pid: number) => pid === 20;
	const rows = [
		{ ProcessId: 12, ParentProcessId: 11, Name: "powershell.exe" },
		{ ProcessId: 20, ParentProcessId: 11, Name: "cmd.exe", Started: start(20) },
		{ ProcessId: 21, ParentProcessId: 20, Name: "uv.exe", Started: start(21) },
		{ ProcessId: 22, ParentProcessId: 21, Name: "serena.exe", Started: start(22) },
	];
	const job = new Map([[20, start(20)], [21, start(21)], [22, start(22)]]);
	const inspect = (report = rows, before = job, after = job) =>
		probeWindowsReleaseProcesses(JSON.stringify(report), "C:\\Windows", 11, 12, before, after);
	const tree = inspect();
	assert.deepEqual(tree, { managed: [20, 21, 22], direct: [20], parents: new Map([[21, 20], [22, 21]]) });
	assert.equal(classifyReleaseProcesses(tree, owned), "clear");
	assert.equal(classifyReleaseProcesses(tree, () => false), "children");
	const intermediate = (overrides: Partial<typeof rows[number]>) => [rows[0], rows[1], { ...rows[2], ...overrides }, rows[3]];
	assert.equal(classifyReleaseProcesses(inspect(intermediate({ Started: start(99) })), owned), "children");
	assert.equal(classifyReleaseProcesses(inspect(intermediate({ Started: undefined })), owned), "children");
	assert.equal(classifyReleaseProcesses(inspect(intermediate({ ParentProcessId: 41 })), owned), "children");
	assert.equal(classifyReleaseProcesses(inspect(rows, job, new Map(job).set(21, start(99))), owned), "children");
	const replacement = new Map(job).set(21, start(23));
	assert.equal(classifyReleaseProcesses(inspect(intermediate({ Started: start(23) }), replacement, replacement), owned), "children",
		"a stable but younger parent PID cannot own a child left by a previous instance");
	const console = {
		...rows[2], Name: "conhost.exe", ExecutablePath: exe, ConsoleStarted: start(21),
		ConsoleCommand: `\\??\\${exe} 0x4 --headless`,
	};
	const anomalous = inspect([rows[0], rows[1], console, rows[3]]);
	assert.equal(anomalous?.parents?.has(21) ?? false, false);
	assert.equal(classifyReleaseProcesses(anomalous, owned), "children");
	assert.equal(classifyReleaseProcesses(inspect(intermediate({ Name: "conhost.exe" })), owned), "children",
		"an unavailable console detail lookup cannot turn a conhost into an ordinary descendant");
});

test("native Windows release binds authenticated ancestry, direct children and exact console instances", () => {
	const nonce = randomUUID();
	const key = Buffer.alloc(32, 0x4a);
	const root = "C:\\Windows";
	const exe = `${root}\\System32\\conhost.exe`;
	const command = `\\??\\${exe} 0x4`;
	const writer = "11@100";
	const members = `${writer},20@200,21@210,30@300`;
	const row = (pid: number, ppid: number, start: number) => `${pid}:${ppid}:${start}:0::`;
	const b64 = (value: string) => Buffer.from(value, "utf16le").toString("base64");
	const consoleRow = (image = exe, args = command, start = 300) => `30:11:${start}:1:${b64(image)}:${b64(args)}`;
	const reply = (first: string, last: string, rows: string[] = [], prefix = `${nonce}:11:`) => {
		const payload = [first, last, ...rows, ""].join("\n");
		const mac = createHmac("sha256", key).update(prefix + "\n" + payload).digest("hex");
		return `${prefix}${mac}\n${payload}`;
	};
	const decode = (text: string) => decodeWindowsNativeScan(text, nonce, 11, key);
	const probe = (first: string, last: string, ...rows: string[]) => {
		const scan = decode(reply(first, last, rows));
		assert.ok(scan);
		return probeWindowsNativeReleaseProcesses(scan, root, 11);
	};
	const status = (scope: ReturnType<typeof probe>, owned: (pid: number) => boolean = () => false) =>
		classifyReleaseProcesses(scope, owned);
	assert.equal(status(probe(writer, writer)), "clear");
	assert.deepEqual(probe(writer, writer, row(22, 11, 220)), { direct: [22], managed: [] });
	assert.equal(status(probe(writer, writer, row(22, 11, 220))), "children", "direct but outside Job");
	assert.equal(status(probe(writer, `${writer},22@220`)), "children", "joined Job after the process table snapshot");
	assert.equal(status(probe(members, members, row(20, 11, 200), row(21, 20, 210), consoleRow()), ownsTransport), "clear");
	assert.equal(status(probe(members, members, row(20, 11, 200), row(21, 20, 210), consoleRow())), "children");
	for (const anomalous of [consoleRow(exe.replace("System32", "Other")), consoleRow(exe, command + " --headless"),
		consoleRow(exe, command + "\n"), consoleRow(exe, command + "A"), consoleRow(exe, command, 299), "30:11:300:1::"]) {
		assert.equal(status(probe(`${writer},30@300`, `${writer},30@300`, anomalous), () => true), "children");
	}
	assert.equal(status(probe(writer, writer, consoleRow()), () => true), "children", "no final Job instance for the console");
	assert.equal(status(probe(writer, writer, row(22, 11, 0)), () => true), "children", "inaccessible or newly seen direct child");
	assert.equal(status(probe(writer, writer, row(22, 11, 100)), () => true), "children", "stale writer PPID");
	assert.equal(status(probe(`${writer},20@220,21@210`, `${writer},20@220,21@210`, row(20, 11, 220), row(21, 20, 210)),
		pid => pid === 20), "children", "a younger parent cannot own a preexisting child");
	assert.equal(status(probe(`${writer},20@200`, `${writer},20@222`, row(20, 11, 200)), () => true), "children", "Job PID was reused");

	const valid = reply(writer, writer);
	for (const invalid of [valid.replace("11@100", "11@101"), reply(writer, "11@101"), reply(writer, writer, [], `${nonce}:12:`),
		reply(writer, writer, [], `${randomUUID()}:11:`), reply(writer, writer, [row(22, 11, 220), row(22, 11, 220)]),
		valid + "x".repeat(4 * 1024 * 1024)]) assert.equal(decode(invalid), undefined);
	assert.equal(decodeWindowsNativeScan(valid, nonce, 11, Buffer.alloc(32)), undefined);
});

test("Windows release goes straight to the legacy scanner only when no native capability is advertised", t => {
	const root = fs.mkdtempSync(join(tmpdir(), "mpep-release-capability-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const native = createRequire(import.meta.url)("node:child_process");
	let calls = 0;
	const samples: string[] = [];
	t.mock.method(native, "spawnSync", (_exe: string, _args: string[], options: { timeout: number }) => {
		calls++;
		assert.equal(options.timeout, 12_000);
		return { status: 0, pid: 12, stderr: "", stdout: '[{"ProcessId":12,"ParentProcessId":11}]' };
	});
	syncBuiltinESMExports();
	try {
		const read = (dir: string) => { samples.push(dir); return new Map<number, string>(); };
		const probe = (dir?: string) => classifyReleaseProcesses(probeWindowsReleaseScope("C:\\Windows", 11, dir, read), () => false);
		assert.equal(probe(root), "clear");
		assert.equal(probe(), "clear");
		assert.equal(calls, 2);
		assert.deepEqual(samples, [root, root]);
		assert.deepEqual(fs.readdirSync(root), [], "legacy probing did not touch the native mailbox");
		fs.writeFileSync(join(root, "scan-v1"), "native-v1:11\n");
		assert.equal(probe(root), "unverified", "native capability without writer credentials must fail closed");
		fs.writeFileSync(join(root, "scan-v1"), "native-v1:12\n");
		assert.equal(probe(root), "unverified", "a marker for the wrong writer is not permission to downgrade");
		assert.equal(calls, 2);
		assert.deepEqual(samples, [root, root]);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("MCP ownership follows only the selected stdio transport across extension reload and reconnect", async t => {
	const root = fs.mkdtempSync(join(tmpdir(), "mpep-release-pi-unit-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const bundle = join(root, "dist", "bundle");
	const chunks = join(bundle, "chunks");
	fs.mkdirSync(chunks, { recursive: true });
	fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "commonjs" }));
	const entry = join(bundle, "cli.js");
	fs.writeFileSync(entry, "");
	fs.writeFileSync(join(chunks, "chunk-transport.js"), `
		const { spawn } = require('node:child_process');
		exports.Transport = class Transport {
			start() {
				if (this.child) throw new Error('MCP stdio transport already started');
				return this.child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
					detached: process.platform !== 'win32', stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
				});
			}
		};`);
	const connectionFile = join(chunks, "chunk-connection.js");
	fs.writeFileSync(connectionFile, `
		const { Transport } = require('./chunk-transport.js');
		const createDefaultTransport = () => new Transport();
		exports.Connection = class Connection {
			constructor(factory = createDefaultTransport) { this.createTransport = factory; }
			getClient() { return this.connectOnce(); }
			async reconnect() { await Promise.resolve(); return this.getClient(); }
			connectOnce() { return this.createTransport().start(); }
		};`);
	const ownerFile = join(chunks, "chunk-owner.js");
	fs.writeFileSync(ownerFile, `
		// MCP servers need attention
		exports.startConnection = connection => connection.getClient();`);
	const callerFile = join(chunks, "chunk-caller.js");
	fs.writeFileSync(callerFile, `
		exports.open = function (createDefaultTransport, connection) {
			this.createTransport(createDefaultTransport);
			return connection.connectOnce();
		};`);

	const children = new Set<ChildProcess>();
	const keep = (child: ChildProcess) => {
		children.add(child);
		child.once("exit", () => children.delete(child));
		return child;
	};
	t.after(async () => {
		await Promise.all([...children].map(async child => {
			const exit = once(child, "exit");
			child.stdin!.end();
			await exit;
		}));
	});
	const canonicalRoot = fs.realpathSync(root);
	const ownsMcpChild = installMcpOwnership(canonicalRoot, true);
	const wrappedSpawn = Reflect.get(ChildProcess.prototype, "spawn");
	const host = createRequire(entry);
	assert.equal(host.cache[host.resolve(callerFile)], undefined, "a call site is not the connection implementation");
	const reloadUrl = new URL("../../mpep/christina-mode/worker/release-mcp.ts?release-scope-unit", import.meta.url);
	const { installMcpOwnership: reload } = await import(reloadUrl.href) as typeof import("../../mpep/christina-mode/worker/release-mcp.ts");
	const reloaded = reload(canonicalRoot, true);
	assert.equal(Reflect.get(ChildProcess.prototype, "spawn"), wrappedSpawn);

	const { Connection } = host(connectionFile);
	const { Transport } = host(join(chunks, "chunk-transport.js"));
	const { startConnection } = host(ownerFile);
	const sideChildren: ChildProcess[] = [];
	const connection = new Connection(() => {
		// A genuine stdio implementation can also start for some other object
		// inside this factory. Only the returned transport belongs to Pi.
		sideChildren.push(keep(new Transport().start()));
		return new Transport();
	});
	const ordinary = keep(new Connection().getClient());
	const initial = keep(startConnection(connection));
	assert.equal(ownsMcpChild(ordinary.pid!), false);
	assert.equal(ownsMcpChild(sideChildren[0].pid!), false);
	assert.equal(ownsMcpChild(initial.pid!), true);
	const delegated = keep(startConnection(new Connection(() => ({
		start(this: { child?: ChildProcess }): ChildProcess { return this.child = new Transport().start(); },
	}))));
	assert.equal(ownsMcpChild(delegated.pid!), false, "a different transport cannot borrow the exact child's identity");
	const reopened = keep(await connection.reconnect());
	assert.equal(reloaded(reopened.pid!), true);
	assert.equal(reloaded(sideChildren[1].pid!), false);
	assert.equal(ownsMcpChild(reopened.pid!), true);
	assert.equal(ownsMcpChild(initial.pid!), false, "a superseded transport is not exempt even before exit");
	const exited = once(initial, "exit");
	initial.stdin!.end();
	await exited;
	assert.equal(Reflect.get(ChildProcess.prototype, "spawn"), wrappedSpawn);

	if (process.platform !== "win32") {
		const pgid = initial.pid!;
		const worker = [[10, 1, 10], [11, 10, 11]] satisfies Parameters<typeof snapshot>;
		const member = [30, 1, pgid] satisfies Parameters<typeof snapshot>[number];
		const probe = (...rows: Parameters<typeof snapshot>) => classifyReleaseProcesses(
			probePosixReleaseProcesses(snapshot(...worker, ...rows, member), 11, "posix-v2:11:10", ownsMcpChild.posixGroups),
			ownsMcpChild,
		);
		assert.equal(probe(), "children", "the original group still has orphan work");
		assert.equal(probe([pgid, 1, 1]), "children", "a numeric PID without group leadership is not retirement evidence");
		assert.equal(probe([pgid, 1, pgid]), "clear", "a new group leader retires the stale PGID");
		assert.equal(probe(), "clear", "the new unrelated group's surviving members cannot resurrect the old group");
	}
});

test("Windows drain is accepted only from native supervisor status, not the worker's mailbox", t => {
	// Simulate supervisor status and the formerly writable mailbox without
	// creating a process, a directory, or sending a termination signal.
	const require = createRequire(import.meta.url);
	const procModule = require("node:child_process");
	const fs = require("node:fs");
	const dir = "mock-christina-job";
	let drainCode = 0;
	let nativeStatus = 1;
	t.mock.method(procModule, "spawn", (_file: string, _args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
		drainCode = Number(env.MPEP_CHRISTINA_JOB_DRAIN_CODE);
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
			const control = launchWindowsChristinaProcess({ command: "christina", args: [], cwd: dir, env: {} });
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
