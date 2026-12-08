import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isOwnedPreflightAsset } from "../../mpep/subagent/extension-preflight-assets.ts";
import { FixedPreflightCache } from "../../mpep/subagent/extension-preflight-cache.ts";
import { resolveToFile } from "../../mpep/subagent/extension-preflight-resolver.mjs";
import { preflightRemoteExtension } from "../../mpep/subagent/extension-preflight.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/extensions.ts";
import { buildSpawn } from "../../mpep/subagent/spawn-policy.ts";
import { stampStartupDirectory } from "../../mpep/subagent/startup-directory.ts";

function env(t, name, value) {
	const original = process.env[name];
	const set = (next) => { if (next === undefined) delete process.env[name]; else process.env[name] = next; };
	set(value);
	t.after(() => set(original));
}

function fixture(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "mpep-package-repair-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const mkdir = (name) => { const dir = join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
	const cwd = mkdir("target");
	const agentDir = mkdir("agent");
	const instanceDir = mkdir("instance");
	const guard = join(root, "guard.ts");
	fs.writeFileSync(guard, "export default () => {};");
	env(t, "PI_CODING_AGENT_DIR", agentDir);
	env(t, "PI_OFFLINE", undefined);
	return { root, mkdir, cwd, agentDir, instanceDir, guard, role: "fixture", projectTrusted: false };
}

function mockNpm({ agentDir, root }) {
	const log = join(root, "npm.log");
	const program = join(root, "npm.mjs");
	fs.writeFileSync(program, `
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [log, command, spec, ...args] = process.argv.slice(2);
assert.equal(command, 'install');
assert.equal(spec, 'fixture-package@1.0.0');
const prefix = args[args.indexOf('--prefix') + 1];
const pkg = join(prefix, 'node_modules', 'fixture-package');
mkdirSync(pkg, { recursive: true });
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'fixture-package', version: '1.0.0', pi: { extensions: ['entry.ts'] } }));
writeFileSync(join(pkg, 'entry.ts'), 'export default () => {};');
appendFileSync(log, pkg + '\\n');
`);
	fs.writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ npmCommand: [process.execPath, program, log] }));
	return () => fs.readFileSync(log, "utf8").trim().split(/\r?\n/);
}

const npmSource = "npm:fixture-package@1.0.0";
const attempts = (dir) => fs.readdirSync(dir).filter(name => name.startsWith(".preflight-"));

test("deduplicated npm is reusable offline only after a private mailbox handoff", { timeout: 25_000 }, async (t) => {
	const options = fixture(t);
	const installs = mockNpm(options);
	const mailbox = { dir: options.instanceDir };
	const plan = await resolveSpawnExtensions([npmSource, npmSource], { ...options, mailbox, deferHandoff: true });
	const [name] = attempts(mailbox.dir);
	assert.deepEqual(plan.paths, [installs()[0], plan.finalGuard]);
	assert.equal(installs().length, 1);
	assert.equal(isOwnedPreflightAsset(mailbox, name), false);
	process.env.PI_OFFLINE = "1";
	await assert.rejects(preflightRemoteExtension(npmSource, options), /previously completed private npm install/);
	plan.handoff();
	assert.equal(isOwnedPreflightAsset(mailbox, name), true);
	const offline = await preflightRemoteExtension(npmSource, options);
	assert.equal(offline.startupSource, plan.paths[0]);
	assert.equal(offline.extensions.length, 1);
	await assert.rejects(preflightRemoteExtension(npmSource, { ...options, role: "different" }), /previously completed private npm install/);
	await assert.rejects(preflightRemoteExtension(npmSource, { ...options, instanceDir: options.mkdir("other-instance") }), /in this mailbox/);
	assert.equal(installs().length, 1);
	fs.writeFileSync(join(mailbox.dir, name, "completion.json"), "incomplete");
	assert.throws(offline.assertComplete, /private package changed/);
});

function agent(options, overrides) {
	return { name: options.role, description: "fixture", extensions: [], mcp: [], systemPrompt: "", filePath: "fixture", ...overrides };
}

function instance(options) {
	return { dir: options.instanceDir, meta: { sessionId: "fixture-session" } };
}

test("an undelivered startup plan reclaims only its own npm install", { timeout: 30_000 }, async (t) => {
	const options = fixture(t);
	const installs = mockNpm(options);
	const mailbox = instance(options);
	const context = { cwd: options.cwd, isProjectTrusted: () => false };
	const config = agent(options, { extensions: [npmSource] });
	const delivered = await buildSpawn(config, mailbox, options.cwd, context);
	const [owned] = attempts(mailbox.dir);
	assert.equal(isOwnedPreflightAsset(mailbox, owned), true);
	fs.mkdirSync(join(mailbox.dir, "prompt.md"));
	await assert.rejects(buildSpawn({ ...config, systemPrompt: "fixture prompt" }, mailbox, options.cwd, context), /startup prompt/);
	const [first, abandoned] = installs();
	assert.ok(delivered.args.includes(first));
	assert.ok(fs.existsSync(first));
	assert.equal(fs.existsSync(abandoned), false);
	assert.deepEqual(attempts(mailbox.dir), [owned]);
	process.env.PI_OFFLINE = "1";
	assert.equal((await preflightRemoteExtension(npmSource, options)).startupSource, first);
});

test("a failure while sealing an undelivered npm plan still reclaims the private install", { timeout: 20_000 }, async (t) => {
	const options = fixture(t);
	const installs = mockNpm(options);
	const native = createRequire(import.meta.url)("node:fs");
	const link = native.linkSync;
	const mock = t.mock.method(native, "linkSync", (source, target) => {
		link(source, target);
		if (basename(target) === "completion.json" && basename(dirname(target)).startsWith(".preflight-")) {
			throw new Error("Fixture completion barrier failed");
		}
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(resolveSpawnExtensions([npmSource], options), /Fixture completion barrier failed/);
		assert.equal(installs().length, 1);
		assert.deepEqual(attempts(options.instanceDir), []);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
});

test("Pi 1.8 validates tool selectors before startup and preserves structured delivery", async (t) => {
	const options = fixture(t);
	mockNpm(options);
	const mailbox = instance(options);
	const context = { cwd: options.cwd, isProjectTrusted: () => false };
	const structured = { output: { summary: "string" }, extensions: [npmSource] };
	await assert.rejects(buildSpawn(agent(options, { ...structured, tools: ["read", "-submit_result"] }), mailbox, options.cwd, context),
		/must use either a plain allowlist or only \+name\/-name modifiers/);
	assert.equal(fs.existsSync(join(options.root, "npm.log")), false);
	assert.deepEqual(fs.readdirSync(mailbox.dir), []);
	const modifiers = await buildSpawn(agent(options, { ...structured, extensions: [], tools: ["-submit_result", "-bash"] }),
		mailbox, options.cwd, context);
	assert.equal(modifiers.args[modifiers.args.indexOf("--tools") + 1], "-submit_result,-bash,+submit_result,+request_compaction");
	const plan = await buildSpawn(agent(options, { ...structured, extensions: [], tools: ["read", "mcp_*"], excludeTools: ["submit_result", "bash*"] }),
		mailbox, options.cwd, context);
	assert.equal(plan.args[plan.args.indexOf("--tools") + 1], "read,mcp_*,submit_result,request_compaction");
	assert.equal(plan.args[plan.args.indexOf("--exclude-tools") + 1], "bash*");
	await assert.rejects(buildSpawn(agent(options, { ...structured, extensions: [], excludeTools: ["submit_*"] }),
		mailbox, options.cwd, context), /conflicts with required structured-output tool/);
});

test("role-builtins are kept verbatim and MCP still uses the role-filtered path", async (t) => {
	const options = fixture(t);
	const plan = await buildSpawn(agent(options, {
		extensions: ["builtin:llama.cpp", "builtin:tool-search", "builtin:llama.cpp", "builtin:mcp"],
	}), instance(options), options.cwd, { cwd: options.cwd, isProjectTrusted: () => false });
	const extensions = plan.args.flatMap((arg, index) => arg === "--extension" ? [plan.args[index + 1]] : []);
	assert.deepEqual(extensions.filter(source => source.startsWith("builtin:")), [
		"builtin:llama.cpp", "builtin:tool-search", "builtin:mcp",
	]);
	assert.equal(extensions.at(-1), plan.env.MPEP_DELETE_GUARD_CHILD);
	assert.ok(plan.args.includes("--no-mcp"));
	assert.equal(plan.env.MPEP_SUBAGENT_MCP_SERVERS, "[]");
	assert.doesNotThrow(plan.assertCwd);
});

test("concurrent fixed Git repairs pick one valid winner without overwriting the earlier checkout", (t) => {
	const options = fixture(t);
	const head = "b".repeat(40);
	const scope = { cwd: options.cwd, role: options.role, projectTrusted: false, source: `https://example.invalid/team/pkg.git@${head}`, ref: head, host: "fixture" };
	const start = () => {
		const cache = new FixedPreflightCache(options.agentDir, scope);
		const owned = cache.start();
		const pkg = join(owned.path, "checkout");
		fs.mkdirSync(join(pkg, ".git"), { recursive: true });
		fs.writeFileSync(join(pkg, ".git", "HEAD"), head + "\n");
		return { cache, pkg, publish: () => cache.publish(owned, pkg, head, true) };
	};
	const original = start();
	original.publish();
	const slot = dirname(original.cache.attempt);
	fs.writeFileSync(join(slot, "completion.json"), "interrupted");
	assert.equal(original.cache.find(), undefined);
	const first = start();
	const second = start();
	const native = createRequire(import.meta.url)("node:fs");
	const link = native.linkSync;
	let secondResult;
	const mock = t.mock.method(native, "linkSync", (source, target) => {
		if (source === join(first.cache.attempt, "completion.json")) secondResult = second.publish();
		return link(source, target);
	});
	syncBuiltinESMExports();
	try {
		const firstResult = first.publish();
		assert.equal(secondResult?.startupSource, second.pkg);
		assert.equal(firstResult.startupSource, second.pkg);
		assert.equal(original.cache.find()?.startupSource, second.pkg);
		firstResult.assertComplete();
		assert.ok(fs.existsSync(original.pkg));
		assert.deepEqual(fs.readdirSync(slot).filter(name => /^completion(?:\.\d+)?\.json$/.test(name)).sort(),
			["completion.1.json", "completion.json"]);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
});

test("a hex tag stays symbolic even when its target starts with the same hex", async (t) => {
	const options = fixture(t);
	const head = "a".repeat(40);
	const ref = head.slice(0, 8);
	const checkout = options.mkdir("checkout");
	const reply = join(options.root, "result.json");
	class Manager {
		parseSource() { return { type: "git", ref }; }
		getGitInstallPath() { throw new Error("Expected the private checkout override"); }
		async resolveExtensionSources() {
			fs.mkdirSync(this.getGitInstallPath({}, "temporary"));
			return { extensions: [], skills: [], prompts: [], themes: [] };
		}
		async runCommandCapture(_command, [action]) {
			return action === "for-each-ref" ? `refs/tags/${ref}\n` : `${head}\n`;
		}
	}
	const Settings = { create: () => ({ getNpmCommand: () => undefined }), inMemory: () => ({}) };
	const original = process.cwd();
	try {
		assert.equal(await resolveToFile({ DefaultPackageManager: Manager, SettingsManager: Settings }, {
			...options, checkout, reply, source: `https://example.invalid/team/pkg.git@${ref}`,
			cwdIdentity: stampStartupDirectory(fs.statSync(options.cwd, { bigint: true })),
		}), 1);
	} finally { process.chdir(original); }
	assert.match(JSON.parse(fs.readFileSync(reply, "utf8")).error, /named ref, not a fixed commit/);
});

test("interrupted floating Git cannot reuse a shared partial checkout on retry", { timeout: 35_000 }, async (t) => {
	const options = fixture(t);
	const source = "https://example.invalid/team/pkg.git";
	const manager = new DefaultPackageManager({ cwd: options.cwd, agentDir: options.agentDir, settingsManager: SettingsManager.inMemory() });
	const shared = manager.getGitInstallPath(manager.parseSource(source), "temporary");
	fs.mkdirSync(shared, { recursive: true });
	fs.writeFileSync(join(shared, "unrelated.txt"), "existing shared cache");
	const bin = options.mkdir("bin");
	const log = join(options.root, "git.log");
	const program = join(options.root, "git.mjs");
	fs.writeFileSync(program, `
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [log, action, url, checkout] = process.argv.slice(2);
assert.equal(action, 'clone');
const interrupted = !existsSync(log);
const extensions = join(checkout, 'extensions');
mkdirSync(extensions, { recursive: true });
appendFileSync(log, checkout + '\\n');
if (interrupted) setInterval(() => {}, 1000);
else writeFileSync(join(extensions, 'entry.ts'), 'export default () => {};');
`);
	const command = `"${process.execPath}" "${program}" "${log}"`;
	if (process.platform === "win32") fs.writeFileSync(join(bin, "git.cmd"), `@${command} %*\r\n`);
	else fs.writeFileSync(join(bin, "git"), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
	env(t, "PATH", [bin, process.env.PATH].join(delimiter));
	const controller = new AbortController();
	const stopped = assert.rejects(preflightRemoteExtension(source, { ...options, signal: controller.signal }), { name: "AbortError" });
	try {
		const deadline = performance.now() + 9_000;
		while (!fs.existsSync(log) && performance.now() < deadline) await delay(20);
		assert.ok(fs.existsSync(log), "the isolated clone should create its partial fixture");
	} finally { controller.abort(); await stopped; }
	assert.deepEqual(attempts(options.instanceDir), []);
	const result = await preflightRemoteExtension(source, options);
	const [partial, completed] = fs.readFileSync(log, "utf8").trim().split(/\r?\n/);
	assert.equal(result.startupSource, completed);
	assert.notEqual(completed, partial);
	assert.ok(basename(dirname(completed)).startsWith(".preflight-"));
	assert.equal(fs.existsSync(partial), false);
	assert.deepEqual(fs.readdirSync(shared), ["unrelated.txt"]);
});
