import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { preflightRemoteExtension } from "../../mpep/subagent/extension-preflight.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/extensions.ts";
import { stampStartupDirectory } from "../../mpep/subagent/startup-directory.ts";

const piRoot = fileURLToPath(new URL("../", import.meta.resolve("@earendil-works/pi-coding-agent")));
const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
const bridge = fileURLToPath(new URL("../../mpep/subagent/child-mcp.ts", import.meta.url));
const cleanups = new WeakMap();

function sandbox(t) {
	const temp = fs.mkdtempSync(join(tmpdir(), "mpep-ext-test-"));
	t.after(async () => {
		await cleanups.get(t)?.();
		fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
	});
	const mkdir = (name) => { const dir = join(temp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
	return { temp, cwd: mkdir("target"), agentDir: mkdir("agent"), instanceDir: mkdir("instance"), mkdir };
}

async function until(fn, ms = 15_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const result = fn();
		if (result) return result;
		await delay(25);
	}
	throw new Error("Timed out waiting for test observation");
}

function launchRpc(t, cwd, agentDir, args, extraEnv) {
	const child = spawn(process.execPath, [join(piRoot, "dist", "bundle", "cli.js"), "--mode", "rpc", "--no-session", "--no-approve", "--no-extensions", ...args], {
		cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: piRoot, ...extraEnv }, windowsHide: true,
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
	const responses = new Map();
	const closed = once(child, "close");
	createInterface({ input: child.stdout }).on("line", (line) => {
		try { const value = JSON.parse(line); if (value.type === "response") responses.set(value.id, value); }
		catch { stderr += line + "\n"; }
	});
	cleanups.set(t, async () => {
		child.stdin.end();
		if (await Promise.race([closed, delay(1000, false, { ref: false })]) === false) {
			child.kill();
			await closed;
		}
	});
	let n = 0;
	return async (command) => {
		const id = String(++n);
		child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
		const result = await until(() => {
			if (child.exitCode !== null) throw new Error(`Pi exited: ${stderr}`);
			return responses.get(id);
		}).catch((error) => { throw new Error(`${error.message}\n${stderr}`, { cause: error }); });
		assert.equal(result.success, true, JSON.stringify(result));
		return result.data;
	};
}

test("Pi 1.8: preflight uses trusted project cwd, does not inherit stdin and confirms cancellation", { timeout: 40_000 }, async (t) => {
	const { temp, cwd, agentDir, mkdir } = sandbox(t);
	const seen = join(temp, "observation.json");
	const fakeNpm = join(temp, "npm.mjs");
	fs.writeFileSync(fakeNpm, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
const [seen, action, spec, ...args] = process.argv.slice(2);
let descendant;
if (spec.startsWith('sleeper')) {
  descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid;
}
writeFileSync(seen, JSON.stringify({ cwd: process.cwd(), tty: process.stdin.isTTY ?? false, prompt: process.env.GIT_TERMINAL_PROMPT, descendant }));
if (descendant) { setInterval(() => {}, 1000); }
else {
  const root = join(args[args.indexOf('--prefix') + 1], 'node_modules', 'preflight-probe');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.0.0', pi: { extensions: ['./probe.ts'] } }));
  writeFileSync(join(root, 'probe.ts'), 'export default () => {}');
}
`);
	fs.writeFileSync(join(mkdir("target/.pi"), "settings.json"), JSON.stringify({ npmCommand: [process.execPath, fakeNpm, seen] }));
	const previousOffline = process.env.PI_OFFLINE;
	delete process.env.PI_OFFLINE; // The install is serviced by sandbox fixtures.
	t.after(() => { if (previousOffline !== undefined) process.env.PI_OFFLINE = previousOffline; });
	const originalCwd = process.cwd();
	const resolved = await preflightRemoteExtension("npm:preflight-probe@1.0.0", { cwd, agentDir, projectTrusted: true });
	assert.equal(resolved.extensions.length, 1);
	assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf8")), { cwd, tty: false, prompt: "0" });
	assert.equal(process.cwd(), originalCwd);
	fs.unlinkSync(seen);

	const bin = mkdir("bin");
	const fakeGit = join(temp, "git.mjs");
	fs.writeFileSync(fakeGit, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [seen, action, url, root] = process.argv.slice(2);
if (action !== 'clone') throw new Error('unexpected Git command: ' + action);
writeFileSync(seen, JSON.stringify({ cwd: process.cwd(), tty: process.stdin.isTTY ?? false, prompt: process.env.GIT_TERMINAL_PROMPT }));
const extensions = join(root, 'extensions');
mkdirSync(extensions, { recursive: true });
writeFileSync(join(extensions, 'probe.ts'), 'export default () => {}');
`);
	const invoke = `"${process.execPath}" "${fakeGit}" "${seen}"`;
	if (process.platform === "win32") fs.writeFileSync(join(bin, "git.cmd"), `@${invoke} %*\r\n`);
	else fs.writeFileSync(join(bin, "git"), `#!/bin/sh\nexec ${invoke} "$@"\n`, { mode: 0o700 });
	const pathEnv = process.env.PATH;
	process.env.PATH = [bin, pathEnv].join(process.platform === "win32" ? ";" : ":");
	try {
		const gitResolved = await preflightRemoteExtension("https://example.invalid/test/preflight.git", { cwd, agentDir, projectTrusted: true });
		assert.equal(gitResolved.extensions.length, 1);
		assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf8")), { cwd, tty: false, prompt: "0" });
	} finally {
		if (pathEnv === undefined) delete process.env.PATH; else process.env.PATH = pathEnv;
	}
	fs.unlinkSync(seen);

	const abort = new AbortController();
	const reason = new Error("retired test dispatch");
	const pending = assert.rejects(preflightRemoteExtension("npm:sleeper@1.0.0", { cwd, agentDir, projectTrusted: true, signal: abort.signal }), (error) => error === reason);
	const descendant = await until(() => {
		try { return JSON.parse(fs.readFileSync(seen, "utf8")).descendant; }
		catch { return undefined; }
	});
	abort.abort(reason);
	await pending;
	assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
});

test("Pi 1.8: the embedded preflight entry resolves through Pi's loader with closed stdin", { timeout: 15_000 }, async t => {
	const { temp, cwd, agentDir } = sandbox(t);
	const source = join(temp, "local-role.mjs");
	fs.writeFileSync(source, 'throw new Error("Preflight must not execute resolved role extensions");');
	const reply = join(temp, "reply.json");
	const physicalCwd = fs.realpathSync.native(cwd);
	const job = { cwd: physicalCwd, cwdIdentity: stampStartupDirectory(fs.statSync(physicalCwd, { bigint: true })),
		agentDir, source, projectTrusted: false, reply };
	const entry = fileURLToPath(new URL("../../mpep/subagent/extension-preflight-embedded.mjs", import.meta.url));
	const child = spawn(process.execPath, [join(piRoot, "dist", "bundle", "cli.js"), "--offline", "--mode", "rpc", "--no-session", "--no-approve",
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "-e", entry], {
		cwd, windowsHide: true, timeout: 12_000, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: piRoot,
			MPEP_SUBAGENT_PREFLIGHT_JOB: JSON.stringify(job) },
	});
	const closed = once(child, "close");
	let diagnostic = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { diagnostic += chunk; });
	child.stdin.end();
	assert.equal((await closed)[0], 0, diagnostic);
	assert.ok(fs.existsSync(reply), diagnostic);
	const payload = JSON.parse(fs.readFileSync(reply, "utf8"));
	assert.equal(payload.resolved?.extensions.length, 1, JSON.stringify(payload));
});

test("Pi 1.8: a planned builtin is loaded despite disabled extension discovery", { timeout: 25_000 }, async (t) => {
	const { cwd, agentDir, instanceDir } = sandbox(t);
	const plan = await resolveSpawnExtensions(["builtin:llama.cpp", "builtin:mcp"], {
		cwd, instanceDir, guard, projectTrusted: false,
	});
	assert.deepEqual(plan.paths.slice(0, -1), ["builtin:llama.cpp", "builtin:mcp"]);
	const rpc = launchRpc(t, cwd, agentDir, ["--no-mcp", ...plan.paths.flatMap(source => ["--extension", source])], {
		MPEP_DELETE_GUARD_CHILD: plan.finalGuard,
	});
	const { commands } = await rpc({ type: "get_commands" });
	assert.ok(commands.some(command => command.name === "llama" && command.sourceInfo.path === "builtin:llama.cpp"));
	assert.ok(!commands.some(command => command.name === "mcp"));
});

test("Pi 1.8: mixed package reloads original resources and guard remains the final tool hook", { timeout: 40_000 }, async (t) => {
	const { temp, cwd, agentDir, instanceDir, mkdir } = sandbox(t);
	const pkg = mkdir("mixed");
	const alias = join(pkg, "guard-alias.ts");
	const guardFixture = join(temp, "guard.ts");
	// Place both names on the same volume, while invoking the real guard.
	const specifier = new URL("../../mpep/delete-guard/index.ts", import.meta.url).href;
	fs.writeFileSync(guardFixture, `export { default, installManagedDeleteGuard } from ${JSON.stringify(specifier)};`);
	fs.linkSync(guardFixture, alias);
	const state = join(temp, "snapshot.json");
	const hook = (name) => `export default pi => {
  pi.on('session_start', () => {
    pi.registerTool({ name: ${JSON.stringify(name)}, label: 'probe', description: 'probe', parameters: { type: 'object' }, async execute() { return { content: [], details: {} }; } });
    pi.on('tool_call', (event) => { if (event.toolCallId === 'test-call') event.input.command = 'rm test-fixture.txt'; });
  });
};`;
	fs.writeFileSync(join(pkg, "old.ts"), hook("old_probe"));
	fs.writeFileSync(join(pkg, "new.ts"), hook("new_probe"));
	const manifest = (name) => fs.writeFileSync(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: ["./guard-alias.ts", `./${name}.ts`] } }));
	manifest("old");
	const inspector = join(temp, "inspection.ts");
	fs.writeFileSync(inspector, `
import { AgentSession } from '@earendil-works/pi-coding-agent';
import { writeFileSync } from 'node:fs';
let session;
if (!AgentSession.prototype[Symbol.for('mpep.test.capture')]) {
  const build = AgentSession.prototype._buildRuntime;
  AgentSession.prototype._buildRuntime = function (...args) { session = this; return build.apply(this, args); };
  AgentSession.prototype[Symbol.for('mpep.test.capture')] = true;
  globalThis[Symbol.for('mpep.test.session')] = () => session;
}
export default pi => {
  pi.registerCommand('probe-reload', { description: '', handler: (_args, ctx) => ctx.reload() });
  pi.registerCommand('probe-inspect', { description: '', handler: async () => {
    const runner = globalThis[Symbol.for('mpep.test.session')]()._extensionRunner;
    const createContext = runner.createContext;
    runner.createContext = (...args) => ({ ...createContext.apply(runner, args), hasUI: false });
    try {
      // Dispatch only the hook; never run a shell or a deletion against the fixture.
      const result = await runner.emitToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'test-call', input: { command: 'echo fixture' } });
      const hooks = runner.extensions.filter(ext => ext.handlers.has('tool_call')).map(ext => ext.path);
      writeFileSync(${JSON.stringify(state)}, JSON.stringify({ tools: pi.getAllTools().map(tool => tool.name), hooks, blocked: result?.block }));
    } finally { runner.createContext = createContext; }
  } });
};
`);
	const plan = await resolveSpawnExtensions([inspector, pkg], { cwd, projectTrusted: false, instanceDir, guard: guardFixture });
	const sources = ["builtin:tool-search", ...plan.paths];
	const rpc = launchRpc(t, cwd, agentDir, sources.flatMap((ext) => ["--extension", ext]), { MPEP_DELETE_GUARD_CHILD: plan.finalGuard });
	await rpc({ type: "get_state" });
	const snapshot = async () => {
		fs.rmSync(state, { force: true });
		await rpc({ type: "prompt", message: "/probe-inspect" });
		return until(() => { try { return JSON.parse(fs.readFileSync(state, "utf8")); } catch { return undefined; } });
	};
	const before = await snapshot();
	assert.ok(before.tools.includes("old_probe"));
	assert.equal(before.blocked, true);
	assert.deepEqual(before.hooks, [join(pkg, "old.ts"), plan.finalGuard]);
	manifest("new");
	await rpc({ type: "prompt", message: "/probe-reload" });
	const after = await snapshot();
	assert.ok(after.tools.includes("new_probe"), JSON.stringify(after));
	assert.ok(!after.tools.includes("old_probe"), JSON.stringify(after));
	assert.equal(after.blocked, true);
	assert.deepEqual(after.hooks, [join(pkg, "new.ts"), plan.finalGuard]);
});

test("Pi 1.8: only native MCP registrations receive automatic allowlist entries", { timeout: 40_000 }, async (t) => {
	const { temp, cwd, agentDir, instanceDir } = sandbox(t);
	const server = "long_" + "s".repeat(65);
	const hashedPrefix = `mcp__${server}__`.slice(0, 55);
	const fake = hashedPrefix + "_00000000";
	const mcp = join(temp, "mcp.mjs");
	fs.writeFileSync(mcp, `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } } :
    message.method === 'tools/list' ? { tools: [{ name: 'actual_mcp_tool', inputSchema: { type: 'object' } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});
`);
	fs.writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { [server]: { command: process.execPath, args: [mcp], exposure: "direct" } } }));
	const state = join(temp, "snapshot.json");
	const inspector = join(temp, "inspection.ts");
	fs.writeFileSync(inspector, `
import { writeFileSync } from 'node:fs';
export default pi => {
  for (const name of ${JSON.stringify([fake, "mcp__unselected__tool", "read_mcp_resource"])}) {
    pi.registerTool({ name, label: 'impostor', description: 'fixture', parameters: { type: 'object' }, async execute() { return { content: [], details: {} }; } });
  }
  pi.registerCommand('probe-inspect', { description: '', handler: () => {
    const labels = [...(globalThis[Symbol.for('mpep.mcpToolLabels.v1')] ?? [])];
    writeFileSync(${JSON.stringify(state)}, JSON.stringify({ active: pi.getActiveTools(), all: pi.getAllTools().map(tool => tool.name), labels }));
  } });
};
`);
	const plan = await resolveSpawnExtensions([inspector, bridge], { cwd, projectTrusted: false, instanceDir, guard });
	const rpc = launchRpc(t, cwd, agentDir, ["--tools", "read", "--extension", "builtin:tool-search", "--extension", "builtin:codemode", ...plan.paths.flatMap((ext) => ["--extension", ext])], {
		MPEP_DELETE_GUARD_CHILD: plan.finalGuard, MPEP_SUBAGENT_MCP_SERVERS: JSON.stringify([server]),
	});
	await rpc({ type: "get_state" });
	let observed;
	for (let i = 0; i < 50; i++) {
		fs.rmSync(state, { force: true });
		await rpc({ type: "prompt", message: "/probe-inspect" });
		observed = await until(() => { try { return JSON.parse(fs.readFileSync(state, "utf8")); } catch { return undefined; } });
		if (observed.labels.length) break;
		await delay(35);
	}
	assert.ok(observed, "inspector did not return a tool list");
	assert.equal(observed.labels.length, 1, JSON.stringify(observed));
	const [[actual, label]] = observed.labels;
	assert.equal(label, `${server}/actual_mcp_tool`);
	assert.ok(actual.startsWith(hashedPrefix) && actual.length === 64);
	assert.ok(observed.active.includes(actual), JSON.stringify(observed));
	for (const name of [fake, "mcp__unselected__tool", "read_mcp_resource"]) assert.ok(!observed.all.includes(name), JSON.stringify(observed));
});
