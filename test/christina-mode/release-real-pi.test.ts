import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { finishReleaseArchive } from "../../mpep/christina-mode/worker/release-guard.ts";
import type { ChristinaConfig } from "../../mpep/christina-mode/config.ts";
import { ChristinaRoster } from "../../mpep/christina-mode/roster.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import type { WorkerActivity } from "../../mpep/christina-mode/worker/manager-activity.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { setChristinaPiEntryForTest, type ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { readPosixProcessTable } from "../../mpep/christina-mode/process-posix-table.mjs";

const dependencyRoot = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const agentRoot = process.env.MPEP_CHRISTINA_TEST_PI_ROOT ?? dependencyRoot;
const cli = path.resolve(agentRoot, process.env.MPEP_CHRISTINA_TEST_PI_ENTRY ?? "dist/bundle/cli.js");
const config: ChristinaConfig = { christinaPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };

async function eventually(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) await delay(20);
	assert.ok(condition());
}

function pidExited(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function fixture(t: TestContext, extensionCode: string, prepare?: (root: string, agent: string) => void) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-release-real-pi-"));
	const agent = path.join(root, "agent");
	const extension = path.join(root, "release-fixture.mjs");
	fs.mkdirSync(agent);
	// Keep offline tests independent of user credentials and avoid Pi's
	// placeholder unknown/unknown model appearing in an archived identity.
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: {
		fixture: {
			baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "fixture-key",
			models: [{ id: "offline", name: "Offline fixture", contextWindow: 8192, maxTokens: 1024 }],
		},
	} }));
	fs.writeFileSync(extension, `
import * as fs from "node:fs";
import * as path from "node:path";
import { ChildProcess, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
const root = ${JSON.stringify(root)};
const at = name => path.join(root, name);
export default function(pi) {
	${extensionCode}
}
`);
	// The manager is an SDK host here. Its argv must not masquerade as Pi's
	// own, so register the fixture in the isolated agent settings instead.
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ extensions: [extension] }));
	prepare?.(root, agent);
	const restoreEntry = setChristinaPiEntryForTest(cli);
	// Pi and MPEP must see only fixture settings. Keep the real Pi entry and
	// built-in MCP available without inheriting discovery or host launch flags.
	const environment = {
		PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1",
		HOME: root,
		USERPROFILE: root,
		APPDATA: path.join(root, "appdata"),
		LOCALAPPDATA: path.join(root, "local-appdata"),
		XDG_CONFIG_HOME: path.join(root, "config"),
		XDG_DATA_HOME: path.join(root, "data"),
		XDG_CACHE_HOME: path.join(root, "cache"),
		XDG_STATE_HOME: path.join(root, "state"),
	};
	const keys = new Set([
		...Object.keys(environment), "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS",
		...Object.keys(process.env).filter(key => /^(?:PI|TAU|MPEP)_/i.test(key)),
	]);
	const previous = [...keys].map(key => [key, process.env[key]] as const);
	const managers: ChristinaWorkerManager[] = [];
	let store: ChristinaRosterStore | undefined;
	t.after(async () => {
		try {
			await Promise.all(managers.map(manager => manager.disposeAsync({ preserveEphemeralDir: true })));
		} finally {
			try { store?.close(); } finally {
				restoreEntry();
				for (const [key, value] of previous) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});
	for (const key of keys) delete process.env[key];
	Object.assign(process.env, environment);
	const main = path.join(root, "main.jsonl");
	const openStore = store = ChristinaRosterStore.open("real-release", root, { cwd: root, mainSessionFile: main });
	const make = (slot = openStore.allocate()) => {
		const manager = new ChristinaWorkerManager("main", "real-release", root, root, config, "fixture/offline", "off", false, false,
			{ onWakeup() {}, onStateChange() {} }, undefined, undefined, [], undefined, undefined, main, slot);
		managers.push(manager);
		return manager;
	};
	return {
		at: (name: string) => path.join(root, name),
		make,
		makeRoster: (count: number) => {
			const ids = Array.from({ length: count }, () => openStore.allocate());
			return { ids, roster: new ChristinaRoster(openStore, make, () => {}) };
		},
	};
}

// Backends that can verify a worker's release scope.
const supportsRelease = ["win32", "linux", "darwin"].includes(process.platform);
const hasCli = supportsRelease && fs.existsSync(cli);
const runtimeUrl = new URL("../../mpep/christina-mode/worker/release-runtime.ts", import.meta.url).href;
const mcpUrl = new URL("../../mpep/christina-mode/worker/release-mcp.ts", import.meta.url).href;

function hasBuiltInMcp(): boolean {
	if (fs.existsSync(path.join(agentRoot, "dist/extensions/mcp/runtime.js"))) return true;
	const chunks = path.join(path.dirname(cli), "chunks");
	return fs.existsSync(chunks) && fs.readdirSync(chunks).some(name => {
		if (!/^chunk-[A-Za-z0-9_-]+[.]js$/.test(name)) return false;
		const source = fs.readFileSync(path.join(chunks, name), "utf8");
		return source.includes("MCP servers need attention") && source.includes("startConnection");
	});
}

test("Windows real Pi uses a native release scan while three other workers restart", { skip: !hasCli || process.platform !== "win32" }, async t => {
	const f = fixture(t, `
	pi.registerCommand("observe-native-release", { handler: async () => {
		const scope = process.env.MPEP_CHRISTINA_PROCESS_SCOPE;
		if (!scope?.startsWith("win32:")) throw new Error("Fixture has no Windows Job");
		const job = scope.slice("win32:".length);
		const { createRequire, syncBuiltinESMExports } = await import("node:module");
		const childProcess = createRequire(import.meta.url)("node:child_process");
		const spawnSync = childProcess.spawnSync;
		childProcess.spawnSync = (...args) => {
			// Only reject the worker's old scan, not the manager starting Job helpers.
			if (args[1]?.some(arg => arg.includes("Get-CimInstance Win32_Process"))) {
				fs.writeFileSync(at("legacy-scan"), "");
				throw new Error("Worker spawned the legacy scan");
			}
			return spawnSync(...args);
		};
		syncBuiltinESMExports();
		pi.on("session_shutdown", () => {
			try {
				const marker = fs.readFileSync(path.join(job, "scan-v1"), "utf8").trim();
				const [nonce, writer, mac] = fs.readFileSync(path.join(job, "scan-v1-response"), "utf8").split("\\n")[0].split(":");
				fs.writeFileSync(at("native-release"), JSON.stringify({ marker, writer, nonce, mac }));
			} finally {
				childProcess.spawnSync = spawnSync;
				syncBuiltinESMExports();
			}
		});
	} });`);
	const { roster, ids } = f.makeRoster(4);
	for (const id of ids) await roster.manage("wake", id);
	const [target, ...others] = ids;
	const client = (roster.getWorker(target) as unknown as { client: ChristinaRpcClient }).client;
	const writer = client.pid();
	const previous = others.map(id => roster.getWorker(id).getSnapshot().sessionId);
	const previousPids = others.map(id => (roster.getWorker(id) as unknown as { client: ChristinaRpcClient }).client.pid());
	await client.prompt("/observe-native-release");
	const released = roster.manage("release", target);
	const restarts = others.map(id => roster.recover(id, "restart"));
	const [release, ...recovered] = await Promise.allSettled([released, ...restarts]);
	for (const [index, result] of [release, ...recovered].entries()) {
		if (result.status === "rejected") assert.fail(`${index === 0 ? "release" : `restart ${index}`}: ${result.reason}`);
	}
	assert.equal(roster.row(target).state, "released");
	for (const [index, id] of others.entries()) {
		assert.equal(roster.row(id).state, "live");
		assert.equal(roster.getWorker(id).getSnapshot().sessionId, previous[index]);
		const current = (roster.getWorker(id) as unknown as { client: ChristinaRpcClient }).client.pid();
		assert.notEqual(current, previousPids[index], "restart launched a replacement writer");
	}
	assert.equal(fs.existsSync(f.at("legacy-scan")), false);
	const proof = JSON.parse(fs.readFileSync(f.at("native-release"), "utf8"));
	assert.equal(proof.marker, `native-v1:${writer}`);
	assert.equal(proof.writer, String(writer));
	assert.match(proof.nonce, /^[0-9a-f-]{36}$/);
	assert.match(proof.mac, /^[0-9a-f]{64}$/);
});

test("release accepts an unchanged Pi archive containing a losslessly loaded signed zero", t => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-release-leaf-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const sessionFile = path.join(dir, "fixture.jsonl");
	const timestamp = "2026-01-01T00:00:00.000Z";
	const header = JSON.stringify({ type: "session", version: 3, id: "fixture", cwd: dir, timestamp });
	const entry = `{"type":"custom","customType":"fixture","id":"tip","parentId":null,"timestamp":"${timestamp}","data":{"offset":-0}}`;
	const archive = `${header}\n${entry}\n`;
	fs.writeFileSync(sessionFile, archive);
	const session = SessionManager.open(sessionFile, dir);
	const [tip] = session.getEntries();
	assert.equal(session.getLeafId(), "tip");
	assert.deepEqual(tip.type === "custom" && tip.data, { offset: -0 });
	let stopped = false;
	const identity = { sessionFile, sessionId: "fixture", empty: false };
	const stop = () => { stopped = true; };
	fs.writeFileSync(sessionFile, archive.replace('"offset":-0', '"offset":1'));
	assert.equal(finishReleaseArchive(session, identity, stop), "leaf", "changed payload still fails with the same leaf ID");
	assert.equal(stopped, false);
	fs.writeFileSync(sessionFile, archive);
	assert.equal(finishReleaseArchive(session, identity, stop), undefined);
	assert.equal(stopped, true);
	assert.equal(fs.readFileSync(sessionFile, "utf8"), archive);
});

test("real Pi refuses startup nextTurn work and completes actual quit handlers on ordinary release", { skip: !hasCli }, async t => {
	const f = fixture(t, `
	pi.on("session_start", () => {
		if (fs.existsSync(at("queue-next"))) pi.sendMessage({ customType: "fixture", content: "queued", display: false }, { deliverAs: "nextTurn" });
	});
	pi.registerCommand("probe-reloaded-release-runtime", { handler: async (_, ctx) => {
		const first = (await import(${JSON.stringify(runtimeUrl + "?probe=first")})).workerReleaseRuntime();
		const spawnWrapper = ChildProcess.prototype.spawn;
		const second = (await import(${JSON.stringify(runtimeUrl + "?probe=second")})).workerReleaseRuntime();
		fs.writeFileSync(at("reloaded-runtime"), JSON.stringify([
			first.pendingNextTurn(ctx), second.pendingNextTurn(ctx), spawnWrapper === ChildProcess.prototype.spawn,
		]));
	} });
	pi.on("session_shutdown", async () => {
		await delay(350);
		fs.writeFileSync(at("completed-quit"), "");
	});`);
	fs.writeFileSync(f.at("queue-next"), "");
	const queued = f.make();
	await queued.startReady();
	const queuedClient = (queued as unknown as { client: ChristinaRpcClient }).client;
	await queuedClient.prompt("/probe-reloaded-release-runtime");
	await eventually(() => fs.existsSync(f.at("reloaded-runtime")));
	assert.deepEqual(JSON.parse(fs.readFileSync(f.at("reloaded-runtime"), "utf8")), [true, true, true]);
	assert.equal((await queuedClient.getState()).pendingMessageCount, 0, "ordinary RPC/extension pending checks miss nextTurn");
	await assert.rejects(queued.releaseIdle(), /pending extension messages for the next turn/);
	assert.equal(fs.existsSync(f.at("completed-quit")), false);
	assert.equal(queued.hasLiveProcess(), true);
	fs.unlinkSync(f.at("queue-next"));

	const normal = f.make();
	await normal.startReady();
	const status = normal as unknown as {
		client: ChristinaRpcClient;
		activity: Pick<WorkerActivity, "pendingStatsHydration" | "schedulePendingStatsHydration">;
	};
	status.activity.pendingStatsHydration = true;
	status.activity.schedulePendingStatsHydration(status.client);
	assert.ok(Reflect.get(status.activity, "statsHydrationTimer"), "release must start with a stats retry pending");
	await normal.releaseIdle();
	assert.equal(fs.existsSync(f.at("completed-quit")), true, "Pi must not exit before running earlier async shutdown handlers");
	const resumed = f.make(normal.workerId);
	await resumed.startReady();
	assert.equal(resumed.getSnapshot().sessionId, normal.getSnapshot().sessionId);
});

test("real Pi rolls back a lazy checkpoint when a child starts after it was published", { skip: !hasCli }, async t => {
	const f = fixture(t, `
	pi.registerCommand("arm-checkpoint-child", { handler: async (_, ctx) => {
		const session = ctx.sessionManager;
		// Initial christina startup resumes a published archive. Switch the real Pi
		// manager to a fresh, unflushed archive in this same worker directory.
		session.newSession();
		const target = session.getSessionFile();
		if (!target || fs.existsSync(target)) throw new Error('Expected an unpublished lazy checkpoint');
		const signal = new Int32Array(new SharedArrayBuffer(4));
		const worker = new Worker(\`
			const { workerData } = require('node:worker_threads');
			const { spawn } = require('node:child_process');
			const { writeFileSync } = require('node:fs');
			const { join } = require('node:path');
			const { signal, root } = workerData;
			if (Atomics.wait(signal, 0, 0, 20000) !== 'timed-out') {
				const child = spawn(process.execPath, ['-e', \${JSON.stringify([
					'const { existsSync } = require("node:fs");',
					'const deadline = Date.now() + 20000;',
					'const timer = setInterval(() => { if (Date.now() > deadline || existsSync("finish-checkpoint-child")) clearInterval(timer); }, 20);',
				].join(' '))}], { cwd: root, windowsHide: true, stdio: 'ignore' });
				const ready = status => { Atomics.store(signal, 0, status); Atomics.notify(signal, 0); };
				child.on('spawn', () => ready(2));
				child.on('error', () => ready(-1));
				child.on('exit', () => writeFileSync(join(root, 'checkpoint-child-exited'), ''));
			}
		\`, { eval: true, workerData: { signal, root } });
		worker.unref();
		const getSessionDir = session.getSessionDir;
		session.getSessionDir = function() {
			const dir = getSessionDir.call(this);
			if (!fs.existsSync(target)) return dir;
			session.getSessionDir = getSessionDir;
			// The production guard just published the lazy archive and is
			// verifying it. Start a real child on another libuv loop while
			// the writer's main thread is still in the release command.
			fs.writeFileSync(at('published-checkpoint'), target);
			Atomics.store(signal, 0, 1);
			Atomics.notify(signal, 0);
			Atomics.wait(signal, 0, 1, 5000);
			if (Atomics.load(signal, 0) !== 2) throw new Error('Late fixture child did not start');
			return dir;
		};
		fs.writeFileSync(at('checkpoint-armed'), '');
	} });
	pi.on('session_shutdown', () => fs.writeFileSync(at('checkpoint-quit'), ''));
	`);
	const manager = f.make();
	await manager.startReady();
	const client = (manager as unknown as { client: ChristinaRpcClient }).client;
	await client.prompt("/arm-checkpoint-child");
	await eventually(() => fs.existsSync(f.at("checkpoint-armed")));
	try {
		await assert.rejects(manager.releaseIdle(), /still has live child processes/);
		const published = fs.readFileSync(f.at("published-checkpoint"), "utf8");
		assert.equal(fs.existsSync(published), false, "the exact lazy checkpoint published before the child started was rolled back");
		assert.equal(fs.existsSync(f.at("checkpoint-quit")), false);
		assert.equal(manager.hasLiveProcess(), true);
	} finally {
		fs.writeFileSync(f.at("finish-checkpoint-child"), "");
	}
	await eventually(() => fs.existsSync(f.at("checkpoint-child-exited")));
	await manager.releaseIdle();
	assert.ok(fs.existsSync(f.at("checkpoint-quit")));
});

const mcpServer = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const managed = process.env.RELEASE_MCP_FIXTURE === "managed";
const at = name => path.join(process.cwd(), name);
fs.writeFileSync(at(managed ? "managed.pid" : "ordinary.pid"), String(process.pid));

if (managed) {
	const watch = setInterval(() => {
		if (!fs.existsSync(at("start-orphan-work"))) return;
		clearInterval(watch);
		// Detach on Windows to survive the transport's libuv cleanup, while
		// remaining in Christina's Job. On POSIX keep the transport's group.
		const work = spawn(process.execPath, ["-e", [
			'const fs = require("node:fs");',
			'fs.writeFileSync("orphan-ready", String(process.pid));',
			'const deadline = Date.now() + 15000;',
			'const wait = setInterval(() => { if (Date.now() > deadline || fs.existsSync("stop-orphan-work")) clearInterval(wait); }, 20);',
		].join(" ")], { detached: process.platform === "win32", windowsHide: true, stdio: "ignore" });
		work.unref();
		const untilReady = setInterval(() => { if (fs.existsSync(at("orphan-ready"))) process.exit(0); }, 20);
		setTimeout(() => clearInterval(untilReady), 5000).unref();
	}, 20);
	watch.unref();
}
const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
	const req = JSON.parse(line);
	if (req.id === undefined) return;
	let result = {};
	if (req.method === "initialize") result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } };
	if (req.method === "tools/list") {
		result = { tools: [] };
		if (managed) fs.writeFileSync(at("managed-ready"), "");
	}
	console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
});
`;

test("real Pi release recognizes built-in MCP reconnect but refuses orphaned and same-argv children", {
	skip: !hasCli || !hasBuiltInMcp(),
}, async t => {
	const f = fixture(t, `
	let ordinary;
	const executable = process.platform === "win32" ? process.execPath : at("server.cjs");
	const args = process.platform === "win32" ? [at("server.cjs")] : [];
	pi.registerCommand("release-fixture-start", { handler: async () => {
		ordinary = spawn(executable, args, { cwd: root, stdio: ["pipe", "ignore", "ignore"] });
	} });
	pi.registerCommand("probe-reloaded-mcp", { handler: async () => {
		const wrapper = ChildProcess.prototype.spawn;
		const { installMcpOwnership } = await import(${JSON.stringify(mcpUrl + "?probe=reloaded")});
		const owns = installMcpOwnership(${JSON.stringify(fs.existsSync(agentRoot) ? fs.realpathSync(agentRoot) : agentRoot)});
		const pid = Number(fs.readFileSync(at("managed.pid"), "utf8"));
		fs.writeFileSync(at("mcp-after-reload"), JSON.stringify([owns(pid), wrapper === ChildProcess.prototype.spawn]));
	} });
	pi.registerCommand("release-fixture-stop", { handler: async () => {
		const done = new Promise(resolve => ordinary.once("exit", resolve));
		ordinary.stdin.end();
		await done;
		fs.writeFileSync(at("ordinary-done"), "");
	} });`, (root, agent) => {
		const server = path.join(root, "server.cjs");
		fs.writeFileSync(server, mcpServer, { mode: 0o700 });
		const command = process.platform === "win32" ? process.execPath : server;
		const args = process.platform === "win32" ? [server] : [];
		fs.writeFileSync(path.join(agent, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command, args, env: { RELEASE_MCP_FIXTURE: "managed" } } } }));
	});
	const manager = f.make();
	await manager.startReady();
	const client = (manager as unknown as { client: ChristinaRpcClient }).client;
	await eventually(() => fs.existsSync(f.at("managed.pid")));
	const pid = Number(fs.readFileSync(f.at("managed.pid"), "utf8"));
	assert.doesNotThrow(() => process.kill(pid, 0));
	const verifyOwnership = async () => {
		fs.rmSync(f.at("mcp-after-reload"), { force: true });
		await client.prompt("/probe-reloaded-mcp");
		await eventually(() => (fs.statSync(f.at("mcp-after-reload"), { throwIfNoEntry: false })?.size ?? 0) > 0);
		assert.deepEqual(JSON.parse(fs.readFileSync(f.at("mcp-after-reload"), "utf8")), [true, true]);
	};
	await verifyOwnership();
	const readPid = () => Number(fs.readFileSync(f.at("managed.pid"), "utf8"));
	await client.prompt("/mcp reconnect fixture");
	await eventually(() => readPid() > 0 && readPid() !== pid);
	const reconnected = readPid();
	await verifyOwnership();
	const gone = (pid: number) => {
		if (process.platform === "win32") return pidExited(pid);
		const table = readPosixProcessTable();
		const row = table?.rows.get(pid);
		return table !== undefined && (!row || row.zombie);
	};
	let orphan: number;
	fs.writeFileSync(f.at("start-orphan-work"), "");
	try {
		await eventually(() => (fs.statSync(f.at("orphan-ready"), { throwIfNoEntry: false })?.size ?? 0) > 0 && gone(reconnected));
		orphan = Number(fs.readFileSync(f.at("orphan-ready"), "utf8"));
		assert.doesNotThrow(() => process.kill(orphan, 0));
		await assert.rejects(manager.releaseIdle(), /still has live child processes/, "the orphan remains live after its MCP transport exits");
	} finally {
		fs.writeFileSync(f.at("stop-orphan-work"), "");
		fs.unlinkSync(f.at("start-orphan-work"));
	}
	await eventually(() => gone(orphan));
	await client.prompt("/mcp reconnect fixture");
	await eventually(() => readPid() > 0 && readPid() !== reconnected);
	const lastTransport = readPid();
	await client.prompt("/release-fixture-start");
	await eventually(() => fs.existsSync(f.at("ordinary.pid")));
	await assert.rejects(manager.releaseIdle(), /still has live child processes/);
	await client.prompt("/release-fixture-stop");
	await eventually(() => fs.existsSync(f.at("ordinary-done")));
	await manager.releaseIdle();
	await eventually(() => pidExited(lastTransport));
});

const mcpWrapper = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const role = process.argv[2];
writeFileSync(role + ".pid", String(process.pid));
const args = role === "transport" ? [__filename, "wrapper"] : [join(__dirname, "server.cjs")];
// Each wrapper stays live until its child exits; MCP stdio reaches the leaf.
const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
child.once("exit", code => { process.exitCode = code ?? 1; });
`;

test("real Pi releases a live built-in MCP transport with two descendant layers", {
	skip: !hasCli || !hasBuiltInMcp(),
}, async t => {
	const f = fixture(t, "", (root, agent) => {
		const wrapper = path.join(root, "wrapper.cjs");
		fs.writeFileSync(wrapper, mcpWrapper);
		fs.writeFileSync(path.join(root, "server.cjs"), mcpServer);
		fs.writeFileSync(path.join(agent, "mcp.json"), JSON.stringify({ mcpServers: { fixture: {
			command: process.execPath, args: [wrapper, "transport"], env: { RELEASE_MCP_FIXTURE: "managed" },
		} } }));
	});
	const manager = f.make();
	await manager.startReady();
	await eventually(() => fs.existsSync(f.at("managed-ready")));
	const pids = ["transport.pid", "wrapper.pid", "managed.pid"].map(name => Number(fs.readFileSync(f.at(name), "utf8")));
	assert.equal(new Set(pids).size, 3);
	assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 1));
	for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0), `MCP PID ${pid} must be live before release`);
	await manager.releaseIdle();
	assert.equal(manager.hasLiveProcess(), false);
	await eventually(() => pids.every(pidExited));
});
