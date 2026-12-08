import assert from "node:assert/strict";
import { getPiInvocation, setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaConfig } from "../../mpep/christina-mode/config.ts";
import { readPosixProcessTable } from "../../mpep/christina-mode/process-posix-table.mjs";
import { buildInheritedCliArgs } from "../../mpep/christina-mode/worker/cli.ts";
import {
	createLaunchDefaults,
	readLaunchDefaults,
	resolveLaunchSettings,
	sampleForegroundLaunch,
	selectWorkerLaunchSettings,
	verifyForegroundApiKey,
} from "../../mpep/christina-mode/worker/launch-settings.ts";
import { planWorkerLaunch } from "../../mpep/christina-mode/worker/manager-launch.ts";

const config: ChristinaConfig = { remindIntervalPercent: 0, stallTimeoutSeconds: 50, christinaPrompt: "", remindPrompt: "", filePath: "" };
const catalog = [
	{ provider: "example/nested", id: "vendor/first:high" },
	{ provider: "other", id: "nested/second" },
	{ provider: "example", id: "nested/vendor/first:high" },
];
const key = "synthetic-bound-key";
const piCli = getPiInvocation([]).args.at(-1)!;

function foregroundRegistry() {
	const runtime = new Map([["example/nested", key], ["other", "different-synthetic-key"]]);
	const registry = {
		getAll: () => catalog,
		getProviderAuthStatus: (provider: string) => ({ source: runtime.has(provider) ? "runtime" : "stored" }),
		getApiKeyForProvider: async (provider: string) => runtime.get(provider) ?? key,
	} as unknown as ExtensionContext["modelRegistry"];
	return { registry, runtime };
}

const defaults = createLaunchDefaults(undefined, "example/nested", "vendor/first:high", "low");

function launchArgs(provider: string, modelId: string) {
	return buildInheritedCliArgs(process.cwd(), false, { kind: "structured", model: `${provider}/${modelId}`, provider, modelId });
}

function planLaunch(overrides: Partial<Parameters<typeof planWorkerLaunch>[0]> = {}) {
	const cwd = process.cwd();
	return planWorkerLaunch({
		cwd, dir: "archive", launchCwd: cwd, config, creationDefaults: defaults, existingFile: "archive/session.jsonl",
		meta: { sessionId: "worker-session", cwd, createdAt: 0, updatedAt: 0, launchDefaults: defaults },
		sessionMatchesCwd: true, availableModels: catalog, workerStartupEnv: {}, checkCurrent() {}, ...overrides,
	});
}

function value(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

test("structured slot identity survives persistence independently of display text, catalog and literal suffixes", () => {
	const original = createLaunchDefaults("ambiguous display string", "example/nested", "vendor/first:high", "low");
	const saved = readLaunchDefaults(JSON.parse(JSON.stringify(original)), { model: "unrelated", thinking: "max" });
	assert.deepEqual(saved, { provider: "example/nested", modelId: "vendor/first:high", thinking: "low" });
	assert.deepEqual(resolveLaunchSettings({}, saved, [catalog[2]!]), {
		model: "example/nested/vendor/first:high", provider: "example/nested", modelId: "vendor/first:high", thinking: "low",
	});
	assert.deepEqual(readLaunchDefaults({}, saved), { model: undefined, thinking: undefined });
	assert.deepEqual(readLaunchDefaults(undefined, saved), saved);
	assert.deepEqual(readLaunchDefaults({ model: "other/nested/second", thinking: "off" }, saved), {
		model: "other/nested/second", thinking: "off",
	});
});

test("raw thinking suffixes stay on the model spec even for literals in the foreground catalog", async () => {
	const resolve = (model: string, thinking?: string) => selectWorkerLaunchSettings({ model, thinking }, defaults, catalog);
	assert.deepEqual(resolve("other/nested/second:high").target, { kind: "raw", model: "other/nested/second:high" });
	const suffixed = await planLaunch({ config: { ...config, model: "other/nested/second:high" } });
	assert.equal(value(suffixed.args, "--model"), "other/nested/second:high");
	assert.equal(value(suffixed.args, "--thinking"), undefined);
	assert.equal(suffixed.thinking, "high");
	const explicit = await planLaunch({ config: { ...config, model: "other/nested/second:high", thinking: "off" } });
	assert.equal(value(explicit.args, "--model"), "other/nested/second:high");
	assert.equal(value(explicit.args, "--thinking"), "off");
	const literal = resolve("example/nested/vendor/first:high");
	assert.equal(literal.thinkingArg, undefined);
	assert.equal(literal.catalogMatch, undefined);
	const custom = resolve("unlisted/custom-model:medium");
	assert.deepEqual(custom.target, { kind: "raw", model: "unlisted/custom-model:medium" });
	assert.equal(custom.thinkingArg, undefined);
	assert.equal(resolve("unlisted/custom-model:unrecognized").thinkingArg, "low");
});

test("verified Pi CLI flags remain usable but never forward generic inline authentication", async () => {
	const previous = process.argv;
	const { registry } = foregroundRegistry();
	try {
		assert.equal(await verifyForegroundApiKey(registry, "example/nested", key), true);
		process.argv = [process.execPath, piCli, "--api-key", key, "--provider", "example/nested",
			"--models", "not forwarded", "--offline", "--no-tools", "--", "--approve"];
		const launch = await planLaunch({ verifyApiKeyForProvider: async () => assert.fail("Foreground verification is not child proof") });
		assert.equal(value(launch.args, "--provider"), "example/nested");
		assert.equal(value(launch.args, "--model"), "example/nested/vendor/first:high");
		assert.equal(launch.args.includes("--offline"), true);
		assert.equal(launch.args.includes("--no-tools"), true);
		assert.equal(launch.args.includes("--approve"), false);
		assert.equal(launch.args.includes("--models"), false);
		assert.equal(launch.args.includes("--api-key"), false);
		assert.equal(launch.args.some((arg) => arg.includes(key)), false);
		process.argv = [process.execPath, piCli, `--api-key=${key}`, "--api-key"];
		assert.equal(launchArgs("example/nested", "vendor/first:high").args.some(arg => arg.startsWith("--api-key")), false);
	} finally {
		process.argv = previous;
	}
});

test("worker keeps Pi's absolute agent directory without inheriting relative CLI spellings", async () => {
	const previous = process.argv;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const launchCwd = process.cwd();
	const agentDir = join(launchCwd, "foreground-agent-fixture");
	try {
		// Model the absolute environment value Pi sets before loading extensions.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.argv = [process.execPath, piCli, "--agent-dir", "foreground-agent-fixture",
			"--agent-dir=not-a-worker-setting", "--offline", "--no-tools", "--", "--no-mcp"];
		const cwd = join(launchCwd, "different-worker-cwd");
		const launch = await planLaunch({ cwd, launchCwd });
		assert.equal(launch.env.PI_CODING_AGENT_DIR, agentDir);
		assert.ok(!launch.args.some(arg => arg === "--agent-dir" || arg.startsWith("--agent-dir=")));
		assert.ok(!launch.args.includes("foreground-agent-fixture"));
		assert.ok(launch.args.includes("--offline"));
		assert.ok(launch.args.includes("--no-tools"));
		assert.ok(!launch.args.includes("--no-mcp"));
	} finally {
		process.argv = previous;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
});

test("SDK host flags cannot affect worker trust, tools, resource discovery, or credentials", async () => {
	const previous = process.argv;
	try {
		process.argv = [process.execPath, fileURLToPath(import.meta.url), "--approve", "--no-extensions",
			"--no-tools", "--extension", "unrelated-host-script.ts", "--no-mcp", "--host-secret", key, "--api-key", key];
		const launch = await planLaunch({ projectTrusted: true });
		assert.equal(launch.env.MPEP_CHRISTINA_TRUSTED_CWD, process.cwd());
		for (const flag of ["--approve", "--no-extensions", "--no-tools", "--no-mcp", "--host-secret", "--api-key", key]) {
			assert.equal(launch.args.includes(flag), false, flag);
		}
		assert.equal(launch.args.some(arg => arg.endsWith("unrelated-host-script.ts")), false);
		assert.ok(launch.args.some(arg => /christina-mode[\\/]index\.ts$/.test(arg)), "the worker's own extension remains enabled");
	} finally {
		process.argv = previous;
	}
});

test("the host Pi resolver honors a pinned slash-bearing provider and a literal thinking-like ID", async () => {
	const { resolveCliModel } = await import(new URL(
		"./core/model-resolver.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const { args } = launchArgs("example/nested", "vendor/first:high");
	const selection = resolveCliModel({
		cliProvider: value(args, "--provider"), cliModel: value(args, "--model"), cliThinking: "low",
		modelRuntime: { getModels: () => [...catalog, { provider: "example/nested", id: "vendor/first" }], hasConfiguredAuth: () => false },
	});
	assert.equal(selection.error, undefined);
	assert.deepEqual(selection.model, catalog[0]);
	assert.equal(selection.thinkingLevel, undefined);
});

test("user or legacy raw references let child Pi resolve provider ambiguity without an inline key", async () => {
	const { resolveCliModel } = await import(new URL(
		"./core/model-resolver.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const model = "vendor/model";
	const named = { provider: "vendor", id: "model", authenticated: false };
	const gateway = { provider: "gateway", id: model, authenticated: true };
	const availableModels = [named, gateway];
	const verifyApiKeyForProvider = async () => assert.fail("Raw references cannot bind an inline key");
	const original = process.argv;
	try {
		process.argv = [process.execPath, piCli, "--provider", "gateway", "--api-key", key];
		const configured = await planLaunch({ config: { ...config, model }, availableModels, verifyApiKeyForProvider });
		const legacy = await planLaunch({
			meta: { sessionId: "legacy", cwd: process.cwd(), createdAt: 0, updatedAt: 0, launchDefaults: { model } },
			availableModels, verifyApiKeyForProvider,
		});
		for (const { args } of [configured, legacy]) {
			assert.equal(value(args, "--model"), model);
			assert.equal(value(args, "--provider"), undefined);
			assert.equal(value(args, "--api-key"), undefined);
			const selected = resolveCliModel({
				cliModel: value(args, "--model"), cliProvider: value(args, "--provider"),
				modelRuntime: { getModels: () => availableModels, hasConfiguredAuth: (provider: string) => provider === "vendor" },
			});
			assert.equal(selected.error, undefined);
			assert.deepEqual(selected.model, named);
		}
	} finally {
		process.argv = original;
	}
});

test("a gateway's literal ID never forces inherited thinking onto a raw model reference", async () => {
	const { resolveCliModel } = await import(new URL(
		"./core/model-resolver.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const model = "vendor/model:high";
	const named = { provider: "vendor", id: "model", authenticated: true };
	const gateway = { provider: "gateway", id: model, authenticated: true };
	const availableModels = [gateway, named];
	const configured = await planLaunch({ config: { ...config, model }, availableModels });
	const legacy = await planLaunch({
		meta: {
			sessionId: "legacy", cwd: process.cwd(), createdAt: 0, updatedAt: 0,
			launchDefaults: { model, thinking: "low" },
		},
		availableModels,
	});
	const explicit = await planLaunch({ config: { ...config, model, thinking: "off" }, availableModels });
	for (const [launch, expectedThinking] of [[configured, undefined], [legacy, undefined], [explicit, "off"]] as const) {
		const cliModel = value(launch.args, "--model");
		const cliProvider = value(launch.args, "--provider");
		const cliThinking = value(launch.args, "--thinking");
		assert.equal(cliModel, model);
		assert.equal(cliProvider, undefined);
		assert.equal(cliThinking, expectedThinking);
		const modelRuntime = { getModels: () => availableModels, hasConfiguredAuth: () => true };
		// Older Pi prefers the named provider and parses :high; newer Pi can prefer
		// the exact gateway ID. Christina must reproduce a direct invocation of this host,
		// not impose the foreground's 'low' or another Pi version's provider choice.
		const direct = resolveCliModel({ cliModel: model, cliThinking: expectedThinking, modelRuntime });
		const selected = resolveCliModel({ cliModel, cliProvider, cliThinking, modelRuntime });
		assert.equal(selected.error, undefined);
		assert.deepEqual(selected.model, direct.model);
		assert.ok(selected.model === named || selected.model === gateway);
		assert.equal(cliThinking ?? selected.thinkingLevel, expectedThinking ?? direct.thinkingLevel);
		if (selected.model === named) assert.equal(selected.thinkingLevel, "high");
		else assert.equal(selected.thinkingLevel, undefined);
		assert.equal(launch.thinking, expectedThinking ?? "high");
	}
	// A foreground catalog can omit the provider that the child Pi knows.
	const gatewayOnly = selectWorkerLaunchSettings({ model }, defaults, [gateway]);
	assert.equal(gatewayOnly.thinkingArg, undefined);
});

test("a short foreground provider's literal ID cannot override the longer child provider's raw thinking", async () => {
	const { resolveCliModel } = await import(new URL(
		"./core/model-resolver.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const model = "vendor/tenant/custom:high";
	const short = { provider: "vendor", id: "tenant/custom:high" };
	const longer = { provider: "vendor/tenant", id: "default-template" };
	const modelRuntime = { getModels: () => [short, longer], hasConfiguredAuth: () => true };
	const { args } = await planLaunch({ config: { ...config, model }, availableModels: [short] });
	assert.equal(value(args, "--thinking"), undefined);
	const direct = resolveCliModel({ cliModel: model, modelRuntime });
	assert.equal(direct.error, undefined);
	assert.deepEqual(resolveCliModel({
		cliModel: value(args, "--model"), cliProvider: value(args, "--provider"), cliThinking: value(args, "--thinking"), modelRuntime,
	}), direct);
	if (direct.model?.provider === longer.provider) {
		assert.equal(direct.model.id, "custom");
		assert.equal(direct.thinkingLevel, "high");
	}
});

// A real stdio fixture makes launch argv and the observed child model disagree on purpose.
test("new slots sample current settings; retained and archived slots keep structured defaults across rebind", { timeout: 35_000 }, async (t) => {
	const supported = process.platform === "win32"
		? existsSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
		: existsSync("/bin/sh") && Boolean(readPosixProcessTable());
	if (!supported) return t.skip("This host cannot run the christina containment backend.");
	const dir = mkdtempSync(join(tmpdir(), "christina-launch-test-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousArgv = process.argv;
	const keepAlive = setInterval(() => {}, 1000);
	const cleanups: Array<() => void | Promise<void>> = [];
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		const fixtureEntry = fileURLToPath(new URL("./fixtures/rpc-launch.mjs", import.meta.url));
		cleanups.push(setChristinaPiEntryForTest(fixtureEntry));
		process.argv = [process.execPath, piCli,
			"--api-key", key, "--models", "not-inherited"];
		const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
		const { ChristinaRosterStore } = await import("../../mpep/christina-mode/roster-store.ts");
		let index = 0;
		const { registry, runtime } = foregroundRegistry();
		const ctx = { get model() { return catalog[index]; }, modelRegistry: registry } as unknown as ExtensionContext;
		const pi = { getThinkingLevel: () => index ? "high" : "low" } as unknown as ExtensionAPI;
		const store = ChristinaRosterStore.open("worker-settings", dir, { cwd: dir });
		cleanups.push(async () => { assert.ok(store.close(), "the roster lease must be released"); });
		const verified: string[] = [];
		const verifier = (binding: string) => async (provider: string, candidate: string) => {
			verified.push(`${binding}:${provider}`);
			return verifyForegroundApiKey(registry, provider, candidate);
		};
		const make = (id: string) => {
			const launch = sampleForegroundLaunch(ctx, pi);
			const worker = new ChristinaWorkerManager("fg", "worker-settings", dir, dir, config,
				launch.model, launch.thinking, false, false, { onWakeup() {}, onStateChange() {} },
				launch.provider, launch.modelId, launch.catalog, verifier("original"), undefined, undefined, id);
			cleanups.push(() => worker.disposeAsync());
			return worker;
		};
		const observed = (worker: { dir: string }) => JSON.parse(readFileSync(join(worker.dir, "observed-launch.json"), "utf8"));
		const first = make(store.allocate());
		await first.startReady();
		const initial = { model: "example/nested/vendor/first:high", provider: "example/nested", thinking: "low", credential: "missing", scoped: false };
		assert.deepEqual(observed(first), initial);
		const meta = () => JSON.parse(readFileSync(join(first.dir, "meta.json"), "utf8"));
		assert.deepEqual(meta().launchDefaults, { provider: "example/nested", modelId: "vendor/first:high", thinking: "low" });
		assert.match(first.getSnapshot().model ?? "", /^test\/pid-/);
		index = 1;
		const second = make(store.allocate());
		await second.startReady();
		const secondSelection = { model: "other/nested/second", provider: "other", credential: "missing", scoped: false };
		assert.deepEqual(observed(second), { ...secondSelection, thinking: "high" });

		const update = { ...config, stallTimeoutSeconds: 21 };
		first.rebindRuntime(update, catalog, false, verifier("rebound"));
		assert.equal(first.getSnapshot().stallTimeoutSeconds, 21);
		runtime.set("example/nested", "replaced-synthetic-key");
		await first.control("restart");
		assert.deepEqual(observed(first), { ...initial, credential: "missing" });
		assert.deepEqual(verified, [], "no foreground credential verifier should be consulted");
		runtime.set("example/nested", key);
		// Close the first manager without dropping its persistent archive. The
		// launch-settings test does not depend on the idle release protocol.
		await first.disposeAsync();

		const archived = make("w1");
		archived.rebindRuntime({ ...update, model: "other/nested/second:high", thinking: "medium" }, catalog, false, verifier("archive"));
		await archived.startReady();
		assert.deepEqual(observed(archived), { ...secondSelection, model: "other/nested/second:high", provider: null, thinking: "medium" });
		archived.rebindRuntime(update, catalog, false, verifier("archive"));
		await archived.control("restart");
		assert.deepEqual(observed(archived), initial);

		// A worker created with explicit launch overrides keeps those overrides
		// across config changes, restart, archive wake, and reset.
		const customId = store.allocate();
		const configured: ChristinaConfig = {
			...config,
			model: "example/nested/vendor/first:high",
			models: ["example/nested/vendor/first:high", "other/nested/second"],
			thinking: "high",
			thinkings: ["high", "medium", "low"],
		};
		const launch = sampleForegroundLaunch(ctx, pi);
		const custom = new ChristinaWorkerManager(
			"fg", "worker-settings", dir, dir, configured,
			launch.model, launch.thinking, false, false, { onWakeup() {}, onStateChange() {} },
			launch.provider, launch.modelId, launch.catalog, verifier("custom"), undefined, undefined, customId,
			{ model: "other/nested/second", thinking: "low" },
		);
		cleanups.push(() => custom.disposeAsync());
		await custom.startReady();
		const expectedCustom = { ...secondSelection, provider: null, thinking: "low" };
		assert.deepEqual(observed(custom), expectedCustom);
		const customMeta = JSON.parse(readFileSync(join(custom.dir, "meta.json"), "utf8"));
		assert.equal(customMeta.launchDefaults.modelOverride, "other/nested/second");
		assert.equal(customMeta.launchDefaults.thinkingOverride, "low");

		// Changing the global default config does not revert pinned creation overrides.
		custom.rebindRuntime({ ...configured, model: "example/nested/vendor/first:high", thinking: "xhigh" }, catalog, false, verifier("custom"));
		await custom.control("restart");
		assert.deepEqual(observed(custom), expectedCustom);
		await custom.control("reset");
		assert.deepEqual(observed(custom), expectedCustom);
		await custom.disposeAsync();

		// Waking the archived worker without passing creation overrides restores its persisted overrides.
		const woken = new ChristinaWorkerManager(
			"fg", "worker-settings", dir, dir, configured,
			launch.model, launch.thinking, false, false, { onWakeup() {}, onStateChange() {} },
			launch.provider, launch.modelId, launch.catalog, verifier("woken"), undefined, undefined, customId,
		);
		cleanups.push(() => woken.disposeAsync());
		await woken.startReady();
		assert.deepEqual(observed(woken), expectedCustom);
	} finally {
		try { for (const cleanup of cleanups.reverse()) await cleanup(); }
		finally {
			clearInterval(keepAlive);
			process.argv = previousArgv;
			if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousDir;
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("per-worker launch overrides take precedence over global config defaults and survive serialization", () => {
	const pinned = createLaunchDefaults(undefined, "example/nested", "vendor/first:high", "low", {
		model: "other/nested/second",
		thinking: "medium",
	});
	const reloaded = readLaunchDefaults(JSON.parse(JSON.stringify(pinned)), defaults);
	assert.deepEqual(reloaded, pinned);

	const globalConfig = { model: "example/nested/vendor/first:high", thinking: "high" };
	assert.deepEqual(resolveLaunchSettings(globalConfig, reloaded, catalog), {
		model: "other/nested/second",
		provider: "other",
		modelId: "nested/second",
		thinking: "medium",
	});
	const partialOverride = createLaunchDefaults(undefined, "example/nested", "vendor/first:high", "low", {
		thinking: "minimal",
	});
	assert.equal("modelOverride" in partialOverride, false);
	assert.deepEqual(selectWorkerLaunchSettings(globalConfig, partialOverride, catalog).thinkingArg, "minimal");
	assert.equal(selectWorkerLaunchSettings(globalConfig, partialOverride, catalog).target?.model, "example/nested/vendor/first:high");
});
