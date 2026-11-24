import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preflightHostModules } from "../../mpep/subagent/extension-preflight-host.ts";
import { preflightJobLines } from "../../mpep/subagent/extension-preflight-output.ts";
import { preflightRemoteExtension, UnconfirmedPreflightStop } from "../../mpep/subagent/extension-preflight.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/extensions.ts";
import { hostPackageRoot } from "../../mpep/subagent/pi-invocation.ts";
import { OwnedProcessReaper } from "../../mpep/subagent/process-reaper.ts";
import { trackStartupArtifacts } from "../../mpep/subagent/startup-artifacts.ts";
import { stampStartupDirectory } from "../../mpep/subagent/startup-directory.ts";

const legacy = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const installed = fs.realpathSync.native(hostPackageRoot());
const sdkIs = (host) => !!host && fs.realpathSync.native(host) === installed;
const versions = [["bundled test dependency", legacy], ["Pi 1.6", process.env.MPEP_TEST_PI_16]];
const sdkLoader = new URL("./helpers/preflight-host-loader.mjs", import.meta.url).href;
const hostModulesUrl = new URL("../../mpep/subagent/extension-preflight-host.ts", import.meta.url).href;
const preflightUrl = new URL("../../mpep/subagent/extension-preflight.ts", import.meta.url).href;
const embeddedEntry = fileURLToPath(new URL("../../mpep/subagent/extension-preflight-embedded.mjs", import.meta.url));

function sandbox(t) {
	const root = fs.mkdtempSync(join(tmpdir(), "mpep-preflight-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const mkdir = (name) => { const dir = join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
	return { root, cwd: mkdir("target"), agentDir: mkdir("agent"), instanceDir: mkdir("instance"), mkdir };
}

function setEnv(t, entries) {
	for (const [name, value] of Object.entries(entries)) {
		const previous = process.env[name];
		if (value === undefined) delete process.env[name]; else process.env[name] = value;
		t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
	}
}

const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

async function waitForFile(file) {
	const deadline = performance.now() + 10_000;
	while (!fs.existsSync(file) && performance.now() < deadline) await delay(20);
	assert.ok(fs.existsSync(file), `Missing fixture observation: ${file}`);
}

async function runChild(command, args, cwd, env) {
	const child = spawn(command, args, { cwd, env, timeout: 15_000, windowsHide: true });
	const closed = once(child, "close");
	let output = "";
	let diagnostics = "";
	child.stdout.on("data", chunk => { output += chunk; });
	child.stderr.on("data", chunk => { diagnostics += chunk; });
	child.stdin.end();
	const [code] = await closed;
	assert.equal(code, 0, diagnostics || output);
	return output;
}

test("Windows preflight frames stdout before line decoding", () => {
	const lines = [];
	let diagnosticBytes = 0;
	const reader = preflightJobLines((line) => lines.push(line), (chunk) => { diagnosticBytes += chunk.length; });
	const block = Buffer.alloc(64 * 1024, 0x61);
	for (let i = 0; i < 64; i++) reader.push(block);
	reader.push(Buffer.from("not-a-receipt\nreal-ready\r"));
	reader.push(Buffer.from("\nreal-exit\ntruncated"));
	reader.finish();
	assert.deepEqual(lines, ["real-ready", "real-exit"]);
	assert.equal(diagnosticBytes, block.length * 64 + Buffer.byteLength("not-a-receipt\ntruncated"));
});

test("preflight retries the original stop, shares concurrent calls, and memoizes confirmed cleanup", async () => {
	let attempts = 0;
	const failure = new UnconfirmedPreflightStop([], "Pending drain", async () => {
		if (++attempts === 1) throw new Error("Not drained");
	});
	const first = failure.retryStop();
	assert.equal(failure.retryStop(), first);
	await assert.rejects(first, /Not drained/);
	const second = failure.retryStop();
	assert.equal(failure.retryStop(), second);
	await second;
	assert.equal(failure.retryStop(), second);
	assert.equal(attempts, 2);
});

test("unconfirmed preflight retains its real job and private files until retry drains", { timeout: 25_000 }, async (t) => {
	const { root, cwd, agentDir, instanceDir, mkdir } = sandbox(t);
	const temporary = mkdir("tmp");
	const started = join(root, "started");
	const npm = join(root, "npm.mjs");
	fs.writeFileSync(npm, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(started)}, 'yes'); setInterval(() => {}, 1000);`);
	json(join(agentDir, "settings.json"), { npmCommand: [process.execPath, npm] });
	setEnv(t, { PI_PACKAGE_DIR: installed, PI_OFFLINE: undefined, TMP: temporary, TEMP: temporary, TMPDIR: temporary });
	t.mock.method(OwnedProcessReaper.prototype, "stop", async () => { throw new Error("Receipt temporarily unavailable"); }, { times: 1 });
	const controller = new AbortController();
	const pending = preflightRemoteExtension("npm:requested@1.0.0", { cwd, agentDir, instanceDir, projectTrusted: false,
		signal: controller.signal }).catch((error) => error);
	let observationError;
	try { await waitForFile(started); }
	catch (error) { observationError = error; }
	finally { controller.abort(); }
	const failure = await pending;
	const scratch = () => fs.readdirSync(temporary).filter((name) => name.startsWith("mpep-extension-preflight-"));
	try {
		if (observationError) throw observationError;
		assert.ok(failure instanceof UnconfirmedPreflightStop, String(failure));
		assert.equal(scratch().length, 1);
		assert.equal(fs.readdirSync(instanceDir).length, 1);
	} finally {
		if (failure instanceof UnconfirmedPreflightStop) await failure.retryStop();
	}
	assert.deepEqual(scratch(), []);
	assert.deepEqual(fs.readdirSync(instanceDir), []);
});

for (const succeeds of [true, false]) {
	test(`a drained ${succeeds ? "successful" : "failed"} preflight retains retryable scratch cleanup`, { timeout: 20_000 }, async (t) => {
		const fixture = sandbox(t);
		const { agentDir, instanceDir, cwd, mkdir } = fixture;
		const temporary = mkdir("tmp");
		if (succeeds) npmFixture(fixture);
		else json(join(agentDir, "settings.json"), { npmCommand: [process.execPath, "-e", "process.exit(3)", "--"] });
		setEnv(t, { PI_OFFLINE: undefined, TMP: temporary, TEMP: temporary, TMPDIR: temporary });
		const nativeFs = createRequire(import.meta.url)("node:fs");
		const remove = nativeFs.rmSync;
		let locked;
		let allowRemoval = false;
		const mock = t.mock.method(nativeFs, "rmSync", (file, options) => {
			if (dirname(file) === temporary && file.includes("mpep-extension-preflight-") && !allowRemoval) {
				locked = file;
				throw Object.assign(new Error("Fixture scratch is busy"), { code: "EBUSY" });
			}
			return remove(file, options);
		});
		syncBuiltinESMExports();
		let debt;
		try {
			await assert.rejects(preflightRemoteExtension("npm:requested@1.0.0", { cwd, agentDir, instanceDir, projectTrusted: false }),
				(error) => (debt = error) instanceof UnconfirmedPreflightStop && /files were cleaned up/.test(error.message));
			assert.ok(fs.existsSync(locked));
			assert.deepEqual(fs.readdirSync(instanceDir), [], "a result not delivered must not keep its checkout");
			await assert.rejects(debt.retryStop(), /Fixture scratch is busy/);
		} finally {
			mock.mock.restore();
			syncBuiltinESMExports();
			allowRemoval = true;
			await debt?.retryStop?.();
		}
		assert.equal(fs.existsSync(locked), false);
	});
}

test("asset paths and embedding app ancestors cannot select the resolver SDK", (t) => {
	const fixture = sandbox(t);
	const other = fixture.mkdir("embedding-app");
	const entry = join(other, "cli.js");
	json(join(other, "package.json"), { name: "@earendil-works/pi-coding-agent" });
	fs.writeFileSync(entry, "");
	const core = fixture.mkdir("embedding-app/dist/core");
	for (const name of ["package-manager", "settings-manager"]) fs.writeFileSync(join(core, `${name}.js`), "");
	setEnv(t, { PI_PACKAGE_DIR: relative(process.cwd(), other) });
	const argv = process.argv[1];
	process.argv[1] = entry;
	try {
		assert.equal(preflightHostModules().packageManager, join(installed, "dist", "core", "package-manager.js"));
	} finally { process.argv[1] = argv; }
});

test("a proven source SDK keeps its source layout even when stale dist exists", async (t) => {
	const fixture = sandbox(t);
	const root = fixture.mkdir("host");
	const src = fixture.mkdir("host/src");
	json(join(root, "package.json"), { name: "@earendil-works/pi-coding-agent", type: "module" });
	fs.writeFileSync(join(src, "index.ts"), `export const getPackageDir = () => process.env.PI_PACKAGE_DIR ?? ${JSON.stringify(root)};`);
	for (const [layout, suffix] of [["src", "ts"], ["dist", "js"]]) {
		const core = fixture.mkdir(`host/${layout}/core`);
		for (const name of ["package-manager", "settings-manager"]) fs.writeFileSync(join(core, `${name}.${suffix}`), "");
	}
	const hook = join(fixture.mkdir("host/src/experimental"), "source-resolver.ts");
	fs.writeFileSync(hook, "");
	const out = await runChild(process.execPath, ["--import", sdkLoader, "--input-type=module", "-e",
		`import { preflightHostModules } from ${JSON.stringify(hostModulesUrl)}; console.log(JSON.stringify(preflightHostModules()));`], fixture.cwd,
		{ ...process.env, MPEP_PREFLIGHT_SDK_ROOT: root, MPEP_PREFLIGHT_SDK_ENTRY: "src/index.ts", PI_PACKAGE_DIR: "../assets" });
	assert.deepEqual(JSON.parse(out), {
		root, packageManager: join(src, "core", "package-manager.ts"), settingsManager: join(src, "core", "settings-manager.ts"), sourceHook: hook,
	});
});

function npmFixture(fixture) {
	const script = join(fixture.root, "npm.mjs");
	const seen = join(fixture.root, "npm.json");
	fs.writeFileSync(script, `
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [seen, scope, action, requested, ...args] = process.argv.slice(2);
assert.equal(action, 'install');
assert.equal(requested, 'requested@1.0.0');
const prefix = args[args.indexOf('--prefix') + 1];
assert.equal(JSON.parse(readFileSync(join(prefix, 'package.json'), 'utf8')).dependencies, undefined);
const pkg = join(prefix, 'node_modules', 'requested');
mkdirSync(pkg, { recursive: true });
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '1.0.0', pi: { extensions: ['./entry.ts'] } }));
writeFileSync(join(pkg, 'entry.ts'), 'export default () => {}');
writeFileSync(seen, JSON.stringify({ cwd: process.cwd(), scope, dotenv: process.env.MPEP_PREFLIGHT_TEST_DOTENV ?? null }));
`);
	const settings = (scope) => ({ npmCommand: [process.execPath, script, seen, scope], packages: ["npm:unrelated@1.0.0"] });
	json(join(fixture.agentDir, "settings.json"), settings("user"));
	json(join(fixture.mkdir("target/.pi"), "settings.json"), settings("project"));
	return seen;
}

for (const [name, host] of versions) {
	test(`${name}: resolve only the requested npm package with the target settings and trust`, { skip: !sdkIs(host), timeout: 30_000 }, async (t) => {
		const fixture = sandbox(t);
		const { cwd, agentDir, instanceDir } = fixture;
		const seen = npmFixture(fixture);
		setEnv(t, { PI_PACKAGE_DIR: relative(process.cwd(), host), PI_OFFLINE: undefined });
		for (const projectTrusted of [true, false]) {
			const result = await preflightRemoteExtension("npm:requested@1.0.0", { cwd, agentDir, instanceDir, projectTrusted });
			assert.equal(result.extensions.length, 1);
			assert.ok(relative(instanceDir, result.startupSource).startsWith(".preflight-"));
			assert.deepEqual(readJson(seen), { cwd, scope: projectTrusted ? "project" : "user", dotenv: null });
		}
	});

	test(`${name}: the embedded loader resolves without a configured model or unrelated packages`, { skip: !host, timeout: 20_000 }, async (t) => {
		const fixture = sandbox(t);
		const { root, cwd, agentDir, mkdir } = fixture;
		const seen = npmFixture(fixture);
		const reply = join(root, "result.json");
		const physicalCwd = fs.realpathSync.native(cwd);
		const job = {
			embedded: true, cwd: physicalCwd, cwdIdentity: stampStartupDirectory(fs.statSync(physicalCwd, { bigint: true })),
			agentDir, source: "npm:requested@1.0.0", projectTrusted: true, checkout: mkdir("checkout"), reply,
			npmCommand: readJson(join(cwd, ".pi", "settings.json")).npmCommand,
		};
		await runChild(process.execPath, [join(host, "dist", "bundle", "cli.js"), "--offline", "--mode", "rpc",
			"--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
			"--model", "unconfigured-fixture-model", "-e", embeddedEntry], mkdir("bootstrap"), {
			...process.env, PI_PACKAGE_DIR: host, PI_CODING_AGENT_DIR: mkdir("bootstrap-agent"),
			PI_SESSION_DIR: mkdir("bootstrap-sessions"), MPEP_SUBAGENT_PREFLIGHT_JOB: JSON.stringify(job),
		});
		assert.equal(readJson(reply).resolved.extensions.length, 1);
		assert.deepEqual(readJson(seen), { cwd, scope: "project", dotenv: null });
	});

	test(`${name}: offline fixed Git reuse requires a sealed install and survives a cold host restart`, { skip: !sdkIs(host), timeout: 40_000 }, async (t) => {
		const fixture = sandbox(t);
		const { root, cwd, agentDir, instanceDir, mkdir } = fixture;
		const head = "b".repeat(40);
		const source = `https://example.invalid/team/pkg.git@${head}`;
		const { DefaultPackageManager } = await import(pathToFileURL(join(host, "dist", "core", "package-manager.js")));
		const { SettingsManager } = await import(pathToFileURL(join(host, "dist", "core", "settings-manager.js")));
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.inMemory() });
		const cached = manager.getGitInstallPath(manager.parseSource(source), "temporary");
		fs.mkdirSync(join(cached, ".git"), { recursive: true });
		fs.writeFileSync(join(cached, ".git", "HEAD"), head + "\n");
		fs.writeFileSync(join(cached, "shared.txt"), "shared checkout must stay untouched");

		const npm = join(root, "git-deps.mjs");
		const first = join(root, "first-install.json");
		fs.writeFileSync(npm, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [first] = process.argv.slice(2);
if (!existsSync(first)) {
  writeFileSync(first + '.partial', JSON.stringify({ cwd: process.cwd() }));
  renameSync(first + '.partial', first);
  setInterval(() => {}, 1000);
} else writeFileSync(join(process.cwd(), 'dependencies-ready'), 'yes');
`);
		json(join(mkdir("target/.pi"), "settings.json"), { npmCommand: [process.execPath, npm, first] });
		const git = join(root, "git.mjs");
		const ssh = join(root, "ssh.json");
		fs.writeFileSync(git, `
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [seen, head, action, ...args] = process.argv.slice(2);
if (action === 'clone') {
  assert.equal(process.env.PI_OFFLINE, undefined);
  const dest = args[1];
  mkdirSync(join(dest, '.git'), { recursive: true });
  appendFileSync(seen + '.clones', dest + '\\n');
  writeFileSync(join(dest, 'package.json'), JSON.stringify({ pi: { extensions: ['./entry.ts'] } }));
  writeFileSync(join(dest, 'entry.ts'), 'export default () => {}');
  writeFileSync(seen, JSON.stringify({ command: process.env.GIT_SSH_COMMAND ?? null, ssh: process.env.GIT_SSH, variant: process.env.GIT_SSH_VARIANT }));
} else if (action === 'checkout') {
  assert.equal(args[0], head);
  writeFileSync(join(process.cwd(), '.git', 'HEAD'), head + '\\n');
} else if (action === 'rev-parse') console.log(head);
else if (action !== 'for-each-ref') throw new Error('Unexpected Git command: ' + action);
`);
		const bin = mkdir("bin");
		const command = `"${process.execPath}" "${git}" "${ssh}" "${head}"`;
		if (process.platform === "win32") fs.writeFileSync(join(bin, "git.cmd"), `@${command} %*\r\n`);
		else fs.writeFileSync(join(bin, "git"), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
		setEnv(t, {
			PI_PACKAGE_DIR: host, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: undefined, PATH: [bin, process.env.PATH].join(delimiter),
			GIT_SSH_COMMAND: undefined, GIT_SSH: "custom-fixture-ssh", GIT_SSH_VARIANT: "simple",
		});
		const role = "fixture-role";
		const options = { cwd, agentDir, instanceDir, role, projectTrusted: true };
		const controller = new AbortController();
		const reason = new Error("Fixture cancellation");
		const running = assert.rejects(preflightRemoteExtension(source, { ...options, signal: controller.signal }), (error) => error === reason);
		try { await waitForFile(first); }
		finally { controller.abort(reason); await running; }
		const previous = readJson(first).cwd;
		assert.equal(fs.existsSync(previous), false);
		assert.deepEqual(readJson(ssh), { command: null, ssh: "custom-fixture-ssh", variant: "simple" });
		process.env.PI_OFFLINE = "1";
		await assert.rejects(preflightRemoteExtension(source, options), /previously completed private Git checkout/);
		delete process.env.PI_OFFLINE;
		const sshCommand = '"custom command" --fixture-option';
		process.env.GIT_SSH_COMMAND = sshCommand;

		const guard = join(root, "guard.ts");
		fs.writeFileSync(guard, "export default () => {};");
		const plan = await resolveSpawnExtensions([source], { ...options, guard });
		const checkout = plan.paths[0];
		const cache = join(agentDir, "mpep-cache", "subagent", "extension-packages-v1");
		assert.ok(!relative(cache, checkout).startsWith(".."));
		assert.notEqual(checkout, previous);
		assert.equal(fs.readFileSync(join(checkout, "dependencies-ready"), "utf8"), "yes");
		assert.equal(readJson(ssh).command, sshCommand);
		assert.equal(plan.paths.at(-1), plan.finalGuard);
		assert.deepEqual(fs.readdirSync(cached).sort(), [".git", "shared.txt"]);
		const [slot] = fs.readdirSync(cache);
		assert.equal(fs.readdirSync(join(cache, slot)).filter((entry) => entry.startsWith("attempt-")).length, 1);

		process.env.PI_OFFLINE = "1";
		assert.equal((await preflightRemoteExtension(source, options)).startupSource, checkout);
		await assert.rejects(preflightRemoteExtension(source, { ...options, role: "different" }), /previously completed private/);
		await assert.rejects(preflightRemoteExtension(source, { ...options, projectTrusted: false }), /previously completed private/);
		const cold = await runChild(process.execPath, ["--import", sdkLoader, "--input-type=module", "-e",
			`import { preflightRemoteExtension } from ${JSON.stringify(preflightUrl)};` +
			`console.log((await preflightRemoteExtension(${JSON.stringify(source)}, ${JSON.stringify(options)})).startupSource);`],
		mkdir("cold-parent"), { ...process.env, MPEP_PREFLIGHT_SDK_ROOT: host });
		assert.equal(cold.trim(), checkout);
		assert.equal(fs.readFileSync(ssh + ".clones", "utf8").trim().split("\n").length, 2);

		// Same HEAD in the shared cache is insufficient after the private seal is lost.
		fs.writeFileSync(join(cache, slot, "completion.json"), "partial fixture record");
		assert.throws(plan.assertUnchanged, /completed private Git checkout changed/);
		await assert.rejects(preflightRemoteExtension(source, options), /previously completed private/);
		delete process.env.PI_OFFLINE;
		const repaired = (await preflightRemoteExtension(source, options)).startupSource;
		assert.notEqual(repaired, checkout);
		assert.ok(fs.existsSync(checkout), "do not delete a potentially live earlier checkout");
		process.env.PI_OFFLINE = "1";
		assert.equal((await preflightRemoteExtension(source, options)).startupSource, repaired);
	});
}

test("multiple sources preserve exact fresh rollback evidence but not unknown prefix matches", { timeout: 30_000 }, async (t) => {
	const { initialMailboxProof, metaText } = await import("../../mpep/subagent/pool-mailbox.ts");
	const { root, cwd, agentDir, instanceDir } = sandbox(t);
	const guard = join(root, "guard.ts");
	fs.writeFileSync(guard, "export default () => {};");
	const mailbox = { dir: instanceDir, finalOutput: "", meta: {
		id: "instance", agent: "fixture", sessionId: "fixture-session", cwd, task: "", status: "recovered", createdAt: 1, updatedAt: 1,
	} };
	fs.writeFileSync(join(instanceDir, "meta.json"), metaText(mailbox.meta));
	trackStartupArtifacts(mailbox);
	const proof = initialMailboxProof(mailbox);
	assert.ok(proof);
	const npm = join(root, "fixture-install.mjs");
	fs.writeFileSync(npm, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, spec, ...args] = process.argv.slice(2);
if (!/^(?:one|two|fail)@1\\.0\\.0$/.test(spec)) throw new Error('Unexpected fixture package: ' + spec);
if (spec.startsWith('fail@')) process.exit(1);
const pkg = join(args[args.indexOf('--prefix') + 1], 'node_modules', spec.split('@')[0]);
mkdirSync(pkg, { recursive: true });
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '1.0.0', pi: { extensions: ['entry.ts'] } }));
writeFileSync(join(pkg, 'entry.ts'), 'export default () => {}');
`);
	setEnv(t, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: undefined });
	json(join(agentDir, "settings.json"), { npmCommand: [process.execPath, npm] });
	const options = { cwd, projectTrusted: false, instanceDir, mailbox, guard };
	await assert.rejects(resolveSpawnExtensions(["npm:one@1.0.0", "npm:fail@1.0.0"], options), /npm:fail/);
	assert.equal(initialMailboxProof(mailbox), proof, "earlier completed packages must not block rollback");
	const plan = await resolveSpawnExtensions(["npm:one@1.0.0", "npm:two@1.0.0"], options);
	fs.writeFileSync(join(plan.paths[0], "entry.ts"), "// changed before child launch\n");
	assert.throws(plan.assertUnchanged, /inputs changed before startup/);
	assert.equal(initialMailboxProof(mailbox), proof);
	const [ownName] = fs.readdirSync(instanceDir).filter((name) => name.startsWith(".preflight-"));
	const replaced = join(instanceDir, ownName);
	fs.renameSync(replaced, join(root, "parked-package"));
	fs.mkdirSync(replaced);
	fs.writeFileSync(join(replaced, "user.txt"), "unknown mailbox entry");
	assert.equal(initialMailboxProof(mailbox), undefined, "even the original name requires the original identity");
});

test("ordinary Bun starts outside the target's bunfig and dotenv", { skip: !process.env.MPEP_TEST_BUN, timeout: 25_000 }, async (t) => {
	const fixture = sandbox(t);
	const { root, cwd, agentDir, instanceDir, mkdir } = fixture;
	const seen = npmFixture(fixture);
	const preloadMark = join(root, "preload-ran");
	fs.writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./preload.mjs"]\n');
	fs.writeFileSync(join(cwd, ".env"), 'MPEP_PREFLIGHT_TEST_DOTENV=from-target\n');
	fs.writeFileSync(join(cwd, "preload.mjs"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(preloadMark)}, 'yes');`);
	const driver = join(root, "driver.mjs");
	const job = { cwd, agentDir, instanceDir, projectTrusted: true };
	fs.writeFileSync(driver, `import { preflightRemoteExtension } from ${JSON.stringify(preflightUrl)}; ` +
		`await preflightRemoteExtension('npm:requested@1.0.0', ${JSON.stringify(job)});`);
	await runChild(process.env.MPEP_TEST_BUN, ["run", "--no-install", driver], mkdir("bun-start"), {
		...process.env, PI_PACKAGE_DIR: installed, PI_OFFLINE: "",
	});
	assert.equal(fs.existsSync(preloadMark), false);
	assert.deepEqual(readJson(seen), { cwd, scope: "project", dotenv: null });
});
