import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { framePrompt } from "../../mpep/subagent/command-work.ts";
import { randomUUID } from "node:crypto";
import { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { CHILD_CAPABILITY_ENV, CHILD_CAPABILITY_NOTICE } from "../../mpep/subagent/extension-guard.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/extensions.ts";
import { managedBash } from "../../mpep/subagent/macos-bash-extension.ts";
import { MCP_DIAGNOSTICS, MCP_SERVERS_ENV } from "../../mpep/subagent/mcp.ts";

const legacy = resolve(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");
const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
const adapter = fileURLToPath(new URL("../../mpep/subagent/macos-bash-extension.ts", import.meta.url));
const bridge = fileURLToPath(new URL("../../mpep/subagent/child-mcp.ts", import.meta.url));
const require = createRequire(import.meta.url);

async function rpcChild(t, piRoot, fixture, {
	mac = false, withAdapter = mac, missingHelper = false, noOpGuard = false, tools, persistent = false, mcp = false,
} = {}) {
	const cwd = fs.mkdtempSync(join(tmpdir(), "mpep-capability-test-"));
	const role = join(cwd, "role.ts");
	const cache = join(cwd, "mpep-cache");
	const guardFile = noOpGuard ? join(cwd, "guard.ts") : guard;
	if (mac) fs.writeFileSync(join(cwd, "settings.json"), JSON.stringify({ shellPath: process.execPath }));
	if (noOpGuard) fs.writeFileSync(guardFile, "export function installManagedDeleteGuard() {}");
	fs.writeFileSync(role, fixture);
	if (mcp) fs.writeFileSync(join(cwd, "mcp.json"), "malformed-config-fixture-secret");
	const plan = await resolveSpawnExtensions([role, ...(mcp ? [bridge] : [])], { cwd, projectTrusted: false, instanceDir: cwd, guard: guardFile });
	const token = `${mac ? "mac" : "guard"}:test-capability-binding`;
	const args = ["--mode", "rpc", "--no-approve", "--no-extensions"];
	if (persistent) {
		const file = join(cwd, "same-session.jsonl");
		fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "same-id-fixture", timestamp: new Date().toISOString(), cwd }) + "\n");
		args.push("--session", file);
	} else {
		args.push("--no-session");
	}
	if (tools) args.push("--tools", tools);
	if (withAdapter) args.push("-e", adapter);
	for (const file of plan.paths) args.push("--extension", file);
	const child = spawn(process.execPath, [join(piRoot, "dist/bundle/cli.js"), ...args], {
		cwd, windowsHide: true,
		env: {
			...process.env, PI_CODING_AGENT_DIR: cwd, PI_PACKAGE_DIR: piRoot, MPEP_DELETE_GUARD_CHILD: plan.finalGuard,
			[CHILD_CAPABILITY_ENV]: token,
			[MCP_SERVERS_ENV]: mcp ? '["selected"]' : "[]",
			...(mac && {
				MPEP_POSIX_BASH_ADAPTER_TOKEN: token,
				MPEP_POSIX_GROUP_EXECUTABLE: missingHelper ? join(cwd, "missing-group-helper") : process.execPath,
			}),
		},
	});
	const closed = once(child, "close");
	let stderr = "";
	const rows = [];
	let client;
	child.on("close", code => client?.handleClose(code));
	const prefix = `${CHILD_CAPABILITY_NOTICE}${token}:`;
	child.stderr.on("data", chunk => { stderr += chunk; });
	child.stdin.on("error", () => { /* Tests include deliberate child retirement. */ });
	createInterface({ input: child.stdout }).on("line", line => {
		try { rows.push(JSON.parse(line)); } catch { stderr += `${line}\n`; }
		client?.handleLine(line);
	});
	t.after(async () => {
		child.stdin.end();
		if (await Promise.race([closed, delay(1_000, false, { ref: false })]) === false) child.kill();
		await closed;
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	const notices = () => rows.filter(row => row.method === "notify" && row.message.startsWith(prefix))
		.map(row => JSON.parse(row.message.slice(prefix.length)));
	async function waitFor(observe) {
		for (let i = 0; i < 400; i++) {
			const value = observe();
			if (value !== undefined) return value;
			if (child.exitCode !== null) throw new Error(`Pi exited: ${stderr}`);
			await delay(20);
		}
		throw new Error(`Timed out waiting for Pi: ${stderr}`);
	}
	let seq = 0;
	function send(type, fields = {}) {
		const id = String(++seq);
		child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
		return id;
	}
	async function rpc(type, fields) {
		const id = send(type, fields);
		const row = await waitFor(() => rows.find(value => value.id === id && value.type === "response"));
		assert.equal(row.success, true, JSON.stringify(row));
		return row.data;
	}
	return {
		closed, notices, role, rpc, send, waitFor, rows, token, finalGuard: plan.finalGuard, stderr: () => stderr,
		attachClient(rpc) {
			client = rpc;
			client.capabilityToken = token;
			client.proc = child;
			client.alive = true;
			for (const row of rows) client.handleLine(JSON.stringify(row));
			return child;
		},
		guardPreference(enabled) {
			fs.mkdirSync(cache, { recursive: true });
			fs.writeFileSync(join(cache, "plugins.json"), JSON.stringify({ version: 1, enabled: { "delete-guard": enabled } }));
		},
	};
}

function fixture(mode) {
	return `
import { AgentSession, createBashTool } from '@earendil-works/pi-coding-agent';
const mode = ${JSON.stringify(mode)};
const fixtureResult = { output: 'fixture hook result', exitCode: 7, cancelled: false, truncated: false };
let session, before;
const proto = AgentSession.prototype;
const build = proto._buildRuntime;
proto._buildRuntime = function (...args) {
  session = this;
  if (mode === 'sdk') {
    this._baseToolsOverride = { bash: createBashTool(process.cwd(), { operations: {
      async exec() { return { exitCode: 23 }; },
    } }) };
  }
  return build.apply(this, args);
};
export default pi => {
  if (mode === 'role') {
    pi.on('session_start', () => {
      pi.registerTool({ name: 'bash', label: 'Role Bash', description: 'Fixture tool', parameters: { type: 'object' },
        async execute() { return { content: [{ type: 'text', text: 'role tool' }] }; } });
    });
    pi.on('user_bash', () => ({ result: fixtureResult }));
  }
  pi.on('session_start', () => { before = { execute: session.getToolDefinition('bash')?.execute, active: pi.getActiveTools() }; });
  pi.registerCommand('fixture-reload', { description: '', handler: (_args, ctx) => ctx.reload() });
  pi.registerCommand('fixture-inspect', { description: '', handler: (_args, ctx) => {
    const bash = pi.getAllTools().find(tool => tool.name === 'bash');
    ctx.ui.notify('fixture:' + JSON.stringify({
      sameExecute: before.execute === session.getToolDefinition('bash')?.execute,
      active: pi.getActiveTools(), previousActive: before.active, source: bash?.sourceInfo.source,
      userHooks: session.extensionRunner.extensions.flatMap(ext => ext.handlers.get('user_bash') ?? []).length,
    }));
  } });
};`;
}

const versions = [["0.85.1", legacy], ["1.6.0", process.env.MPEP_TEST_PI_16]];
for (const [version, root] of versions) {
	test(`Pi ${version}: Bash changes only the built-in implementation; reload preserves role Bash and user hooks`, { skip: !root, timeout: 20_000 }, async t => {
		const child = await rpcChild(t, root, fixture("local"), { mac: true, tools: "read,bash" });
		await child.rpc("get_state");
		const expectGeneration = (generation, guard, bash) => {
			const last = child.notices().slice(-2);
			assert.deepEqual(last, [{ generation, phase: "loading" }, { generation, phase: "ready", guard, bash }]);
		};
		const inspect = async () => {
			const offset = child.rows.length;
			await child.rpc("prompt", { message: "/fixture-inspect" });
			const row = await child.waitFor(() => child.rows.slice(offset).find(row => row.message?.startsWith?.("fixture:")));
			return JSON.parse(row.message.slice("fixture:".length));
		};
		expectGeneration(1, "registered", { tool: "managed-local", user: "managed-local" });
		let info = await inspect();
		assert.equal(info.source, "builtin");
		assert.equal(info.sameExecute, false);
		assert.equal(info.userHooks, 0);
		assert.deepEqual(info.active, info.previousActive);

		fs.writeFileSync(child.role, fixture("role"));
		child.guardPreference(false);
		await child.rpc("prompt", { message: "/fixture-reload" });
		expectGeneration(2, "disabled", { tool: "external", user: "extension-hook" });
		info = await inspect();
		assert.notEqual(info.source, "builtin");
		assert.equal(info.sameExecute, true);
		assert.equal(info.userHooks, 1);
		assert.deepEqual(info.active, info.previousActive);
		assert.equal((await child.rpc("bash", { command: "fixture-only" })).output, "fixture hook result");

		fs.writeFileSync(child.role, fixture("local"));
		child.guardPreference(true);
		await child.rpc("prompt", { message: "/fixture-reload" });
		expectGeneration(3, "registered", { tool: "managed-local", user: "managed-local" });
	});

	test(`Pi ${version}: an excluded Bash tool stays unavailable`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, fixture("local"), { mac: true, tools: "read" });
		await child.rpc("get_state");
		assert.deepEqual(child.notices().at(-1)?.bash, { tool: "unavailable", user: "managed-local" });
	});

	test(`Pi ${version}: an SDK base Bash with builtin metadata is not local, and needs no helper`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, fixture("sdk"), { mac: true, missingHelper: true });
		await child.rpc("get_state");
		assert.deepEqual(child.notices().at(-1)?.bash, { tool: "external", user: "external" });
		await child.rpc("prompt", { message: "/fixture-inspect" });
		const row = await child.waitFor(() => child.rows.find(row => row.message?.startsWith?.("fixture:")));
		const info = JSON.parse(row.message.slice("fixture:".length));
		assert.equal(info.source, "builtin");
		assert.equal(info.sameExecute, true);
	});

	test(`Pi ${version}: a same-ID root replacement revokes readiness without affecting another SDK session`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, `
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
export default pi => {
  pi.registerCommand('fixture-side-session', { description: '', handler: async (_args, ctx) => {
    const cwd = ctx.cwd;
    const agentDir = join(cwd, 'side-agent');
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true });
    await resourceLoader.reload();
    const sessionManager = SessionManager.inMemory(cwd, undefined, [{ type: 'session', version: 3,
      id: ctx.sessionManager.getSessionId(), timestamp: new Date().toISOString(), cwd }]);
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager });
    const prompt = session.prompt;
    const notices = [];
    try {
      await session.bindExtensions({ mode: 'rpc', uiContext: { notify: message => notices.push(message) } });
      await session.reload();
      ctx.ui.notify('fixture:' + JSON.stringify({
        sameId: session.sessionManager.getSessionId() === ctx.sessionManager.getSessionId(),
        unchangedPrompt: session.prompt === prompt,
        extensions: session.extensionRunner.extensions.length,
        notices,
      }));
    } finally { session.dispose(); }
  } });
};`, { persistent: true });
		const initial = await child.rpc("get_state");
		await child.rpc("prompt", { message: framePrompt(child.token, randomUUID(), "/fixture-side-session") });
		const row = await child.waitFor(() => child.rows.find(row => row.message?.startsWith?.("fixture:")));
		assert.deepEqual(JSON.parse(row.message.slice("fixture:".length)), {
			sameId: true, unchangedPrompt: true, extensions: 0, notices: [],
		});
		await child.waitFor(() => child.rows.find(row => row.message?.startsWith?.("mpep:subagent-command-work:")));
		assert.deepEqual(child.notices(), [
			{ generation: 1, phase: "loading" },
			{ generation: 1, phase: "ready", guard: "registered", bash: null },
		]);
		await child.rpc("switch_session", { sessionPath: initial.sessionFile });
		assert.equal((await child.rpc("get_state")).sessionId, initial.sessionId);
		assert.deepEqual(child.notices().slice(2), [
			{ generation: 2, phase: "loading" },
			{ generation: 2, phase: "ready", guard: "registered", bash: null },
		]);
	});

	test(`Pi ${version}: a no-op first guard load refuses the parent handshake without sending a prompt`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, "export default () => {};", { noOpGuard: true });
		const client = new RpcSubprocess(process.cwd(), []);
		const proc = child.attachClient(client);
		const write = t.mock.method(proc.stdin, "write");
		await assert.rejects(client.handshake(proc, AbortSignal.timeout(8_000)), /process exited|did not confirm/);
		assert.deepEqual(write.mock.calls.map(call => JSON.parse(call.arguments[0]).type), ["get_state"]);
		assert.deepEqual(child.notices(), []);
	});

	test(`Pi ${version}: a missing adapter does not serve state`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, "export default () => {};", { mac: true, withAdapter: false });
		const id = child.send("get_state");
		assert.equal((await child.closed)[0], 1, child.stderr());
		assert.match(child.stderr(), /macOS Bash adapter/);
		assert.ok(!child.rows.some(row => row.id === id && row.type === "response"));
		assert.ok(!child.notices().some(notice => notice.phase === "ready"));
	});

	test(`Pi ${version}: reload resolution failure retires the already-started guard generation`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, fixture("local"));
		await child.rpc("get_state");
		assert.deepEqual(child.notices().at(-1), { generation: 1, phase: "ready", guard: "registered", bash: null });
		fs.renameSync(child.finalGuard, `${child.finalGuard}.unavailable`);
		child.send("prompt", { message: "/fixture-reload" });
		assert.equal((await child.closed)[0], 1, child.stderr());
		assert.match(child.stderr(), /final managed delete-guard entry/);
		assert.deepEqual(child.notices().at(-1), { generation: 2, phase: "loading" });
	});

	test(`Pi ${version}: a reload that now needs an unavailable helper retires instead of reusing readiness`, { skip: !root, timeout: 15_000 }, async t => {
		const child = await rpcChild(t, root, fixture("role"), { mac: true, missingHelper: true });
		await child.rpc("get_state");
		assert.deepEqual(child.notices().at(-1)?.bash, { tool: "external", user: "extension-hook" });
		fs.writeFileSync(child.role, fixture("local"));
		child.send("prompt", { message: "/fixture-reload" });
		assert.equal((await child.closed)[0], 1, child.stderr());
		assert.match(child.stderr(), /missing-group-helper/);
		assert.deepEqual(child.notices().at(-1), { generation: 2, phase: "loading" });
	});
}

test("Pi 1.6: the filtered MCP bridge is validated each generation and diagnostics reach the parent", {
	skip: !process.env.MPEP_TEST_PI_16, timeout: 20_000,
}, async (t) => {
	const child = await rpcChild(t, process.env.MPEP_TEST_PI_16, `
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
let omit = false;
const read = DefaultResourceLoader.prototype.getExtensions;
DefaultResourceLoader.prototype.getExtensions = function () {
  const result = read.call(this);
  return omit ? { ...result, extensions: result.extensions.filter(ext => ext.path !== ${JSON.stringify(bridge)}) } : result;
};
export default pi => {
  pi.registerCommand('fixture-reload', { description: '', handler: (args, ctx) => {
    omit = args === 'omit';
    return ctx.reload();
  } });
};`, { mcp: true });
	const client = new RpcSubprocess(process.cwd(), [], { [MCP_SERVERS_ENV]: '["selected"]' });
	child.attachClient(client);
	await child.rpc("get_state");
	assert.deepEqual(child.notices().at(-1), { generation: 1, phase: "ready", guard: "registered", bash: null, mcp: "filtered" });
	assert.deepEqual(client.mcpDiagnostics(), [MCP_DIAGNOSTICS.config, MCP_DIAGNOSTICS.unavailable]);
	assert.doesNotMatch(JSON.stringify(child.rows), /malformed-config-fixture-secret/);
	await child.rpc("prompt", { message: "/fixture-reload" });
	await child.waitFor(() => child.notices().find((notice) => notice.generation === 2 && notice.phase === "ready"));
	assert.equal(child.notices().at(-1).mcp, "filtered");
	assert.equal(client.mcpDiagnostics().length, 2, "reload must not repeat known diagnostics");
	child.send("prompt", { message: "/fixture-reload omit" });
	assert.equal((await child.closed)[0], 1, child.stderr());
	assert.match(child.stderr(), /filtered MCP bridge/);
	assert.deepEqual(child.notices().at(-1), { generation: 3, phase: "loading" });
});

test("RPC readiness is required at startup and invalidated until the next generation is verified", async t => {
	const client = new RpcSubprocess(process.cwd(), []);
	const token = client.capabilityToken = "mac:test-client";
	client.alive = true;
	const proc = client.proc = { unref() {}, stdin: { write() { assert.fail("Readiness failure must not dispatch work"); } } };
	t.mock.method(client, "sendWithTimeout", async () => ({ sessionId: "fixture" }));
	const signal = new AbortController().signal;
	const notice = (generation, phase, fields) => client.handleLine(JSON.stringify({
		type: "extension_ui_request", id: `${generation}-${phase}`, method: "notify",
		message: `${CHILD_CAPABILITY_NOTICE}${token}:${JSON.stringify({ generation, phase, ...fields })}`,
	}));
	await assert.rejects(client.handshake(proc, signal), /did not confirm/);
	notice(1, "loading");
	notice(1, "ready", { guard: "registered", bash: { tool: "managed-local", user: "managed-local" } });
	await client.handshake(proc, signal);
	notice(2, "loading");
	await assert.rejects(client.prompt("must wait"), /did not confirm/);
	await assert.rejects(client.verifySession({ id: "fixture" }), /did not confirm/);
	notice(2, "ready", { guard: "disabled", bash: { tool: "external", user: "extension-hook" } });
	await client.verifySession({ id: "fixture" });
});

test("managed Bash handles missing streams, spawn errors and signal status on both output paths", async t => {
	const cp = require("node:child_process");
	const cwd = process.cwd();
	const ops = managedBash(process.execPath, () => process.execPath);
	const exec = () => ops.exec("fixture-only", cwd, { onData() {} });
	for (const path of ["missing", "error", "close", "grace"]) await t.test(path, async t => {
		const child = new EventEmitter();
		child.stdout = path === "missing" ? null : new PassThrough();
		child.stderr = new PassThrough();
		let spawned;
		const started = new Promise(resolve => { spawned = resolve; });
		const spawnMock = t.mock.method(cp, "spawn", () => { spawned(); return child; });
		syncBuiltinESMExports();
		t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
		const result = exec();
		const rejection = path === "missing" || path === "error"
			? assert.rejects(result, path === "missing" ? /output pipes/ : /fixture spawn error/) : undefined;
		await started;
		if (rejection) {
			child.emit("error", new Error("fixture spawn error"));
			await rejection;
		} else {
			child.emit("exit", null, "SIGTERM");
			if (path === "close") child.emit("close", null, "SIGTERM");
			assert.deepEqual(await result, { exitCode: 143 });
			if (path === "grace") assert.ok(child.stdout.destroyed && child.stderr.destroyed);
		}
	});
});
