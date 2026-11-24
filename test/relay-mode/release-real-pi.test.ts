import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RelayConfig } from "../../mpep/relay-mode/config.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import type { RelayRpcClient } from "../../mpep/relay-mode/rpc-client.ts";

const dependencyRoot = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const agentRoot = process.env.MPEP_RELAY_TEST_PI_ROOT ?? dependencyRoot;
const cliPath = (root: string) => path.resolve(root, process.env.MPEP_RELAY_TEST_PI_ENTRY ?? "dist/bundle/cli.js");
const config: RelayConfig = { relayPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };

async function eventually(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) await delay(20);
	assert.ok(condition());
}

function fixture(t: TestContext, extensionCode: string, piRoot: string, prepare?: (root: string, agent: string) => void) {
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
const root = ${JSON.stringify(root)};
const at = name => path.join(root, name);
export default function(pi) {
	${extensionCode}
}
`);
	prepare?.(root, agent);
	const argv = process.argv;
	const env = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.PI_OFFLINE = "1";
	process.argv = [process.execPath, cliPath(piRoot), "--extension", extension];
	const main = path.join(root, "main.jsonl");
	const store = RelayRosterStore.open("real-release", root, { cwd: root, mainSessionFile: main });
	const managers: RelayWorkerManager[] = [];
	t.after(async () => {
		try {
			await Promise.all(managers.map(manager => manager.disposeAsync({ preserveEphemeralDir: true })));
			store.close();
		} finally {
			process.argv = argv;
			for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE"]) {
				if (env[key] === undefined) delete process.env[key];
				else process.env[key] = env[key];
			}
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return {
		at: (name: string) => path.join(root, name),
		make(slot = store.allocate()) {
			const manager = new RelayWorkerManager("main", "real-release", root, root, config, "fixture/offline", "off", false, false,
				{ onWakeup() {}, onStateChange() {} }, undefined, undefined, [], undefined, undefined, main, slot);
			managers.push(manager);
			return manager;
		},
	};
}

const supportsContainment = process.platform === "win32" || process.platform === "linux" || process.platform === "darwin";
const hasCli = supportsContainment && fs.existsSync(cliPath(agentRoot));
const runtimeUrl = new URL("../../mpep/relay-mode/worker/release-runtime.ts", import.meta.url).href;
const mcpUrl = new URL("../../mpep/relay-mode/worker/release-mcp.ts", import.meta.url).href;

function hasBuiltInMcp(): boolean {
	if (fs.existsSync(path.join(agentRoot, "dist/extensions/mcp/runtime.js"))) return true;
	const chunks = path.join(path.dirname(cliPath(agentRoot)), "chunks");
	return fs.existsSync(chunks) && fs.readdirSync(chunks).some(name => {
		if (!/^chunk-[A-Za-z0-9_-]+[.]js$/.test(name)) return false;
		const source = fs.readFileSync(path.join(chunks, name), "utf8");
		return source.includes("MCP servers need attention") && source.includes("startConnection");
	});
}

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
	});`, agentRoot);
	fs.writeFileSync(f.at("queue-next"), "");
	const queued = f.make();
	await queued.startReady();
	const queuedClient = (queued as unknown as { client: RelayRpcClient }).client;
	await queuedClient.prompt("/probe-reloaded-release-runtime");
	assert.deepEqual(JSON.parse(fs.readFileSync(f.at("reloaded-runtime"), "utf8")), [true, true, true]);
	assert.equal((await queuedClient.getState()).pendingMessageCount, 0, "ordinary RPC/extension pending checks miss nextTurn");
	await assert.rejects(queued.releaseIdle(), /pending extension messages for the next turn/);
	assert.equal(fs.existsSync(f.at("completed-quit")), false);
	assert.equal(queued.hasLiveProcess(), true);
	fs.unlinkSync(f.at("queue-next"));

	const normal = f.make();
	await normal.startReady();
	const status = normal as unknown as {
		client: RelayRpcClient;
		activity: { pendingStatsHydration: boolean; schedulePendingStatsHydration(client: RelayRpcClient, delayMs: number): boolean };
	};
	status.activity.pendingStatsHydration = true;
	assert.equal(status.activity.schedulePendingStatsHydration(status.client, 100), true);
	await normal.releaseIdle();
	assert.equal(fs.existsSync(f.at("completed-quit")), true, "legacy Pi must not exit before running earlier async shutdown handlers");
	const resumed = f.make(normal.workerId);
	await resumed.startReady();
	assert.equal(resumed.getSnapshot().sessionId, normal.getSnapshot().sessionId);
});

const mcpServer = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
fs.writeFileSync(path.join(process.cwd(), process.env.RELEASE_MCP_FIXTURE === "managed" ? "managed.pid" : "ordinary.pid"), String(process.pid));
const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
	const req = JSON.parse(line);
	if (req.id === undefined) return;
	let result = {};
	if (req.method === "initialize") result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } };
	if (req.method === "tools/list") result = { tools: [] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
});
`;

test("real Pi release exempts actual built-in MCP stdio but not an ordinary child with the same argv", {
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
	} });`, agentRoot, (root, agent) => {
		const server = path.join(root, "server.cjs");
		fs.writeFileSync(server, mcpServer, { mode: 0o700 });
		const command = process.platform === "win32" ? process.execPath : server;
		const args = process.platform === "win32" ? [server] : [];
		fs.writeFileSync(path.join(agent, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command, args, env: { RELEASE_MCP_FIXTURE: "managed" } } } }));
	});
	const manager = f.make();
	await manager.startReady();
	const client = (manager as unknown as { client: RelayRpcClient }).client;
	await eventually(() => fs.existsSync(f.at("managed.pid")));
	const pid = Number(fs.readFileSync(f.at("managed.pid"), "utf8"));
	assert.doesNotThrow(() => process.kill(pid, 0));
	await client.prompt("/probe-reloaded-mcp");
	assert.deepEqual(JSON.parse(fs.readFileSync(f.at("mcp-after-reload"), "utf8")), [true, true]);
	await client.prompt("/release-fixture-start");
	await eventually(() => fs.existsSync(f.at("ordinary.pid")));
	await assert.rejects(manager.releaseIdle(), /still has live child processes/);
	await client.prompt("/release-fixture-stop");
	await manager.releaseIdle();
	await eventually(() => {
		try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
	});
});
