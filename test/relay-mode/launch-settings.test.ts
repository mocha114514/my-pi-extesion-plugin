import assert from "node:assert/strict";
import { setRelayPiEntryForTest } from "../../mpep/relay-mode/rpc-client.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RelayConfig } from "../../mpep/relay-mode/config.ts";
import { readPosixProcessTable } from "../../mpep/relay-mode/process-posix-table.mjs";
import { buildInheritedCliArgs } from "../../mpep/relay-mode/worker/cli.ts";
import {
	createLaunchDefaults,
	readLaunchDefaults,
	resolveLaunchSettings,
	sampleForegroundLaunch,
	selectWorkerLaunchSettings,
	verifyForegroundApiKey,
} from "../../mpep/relay-mode/worker/launch-settings.ts";
import { planWorkerLaunch } from "../../mpep/relay-mode/worker/manager-launch.ts";

const config: RelayConfig = { remindIntervalPercent: 0, stallTimeoutSeconds: 50, relayPrompt: "", remindPrompt: "", filePath: "" };
const catalog = [
	{ provider: "example/nested", id: "vendor/first:high" },
	{ provider: "other", id: "nested/second" },
	{ provider: "example", id: "nested/vendor/first:high" },
];
const key = "synthetic-bound-key";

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

test("raw thinking suffixes stay on the model spec; an exact literal retains slot thinking", async () => {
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
	assert.equal(literal.thinkingArg, "low");
	assert.equal(literal.catalogMatch, undefined);
	const custom = resolve("unlisted/custom-model:medium");
	assert.deepEqual(custom.target, { kind: "raw", model: "unlisted/custom-model:medium" });
	assert.equal(custom.thinkingArg, undefined);
	assert.equal(resolve("unlisted/custom-model:unrecognized").thinkingArg, "low");
});

test("inline key forwarding needs both an exact worker target and the matching runtime credential", async () => {
	const previous = process.argv;
	const { registry } = foregroundRegistry();
	try {
		assert.equal(await verifyForegroundApiKey(registry, "example/nested", key), true);
		assert.equal(await verifyForegroundApiKey(registry, "other", key), false);
		assert.equal(await verifyForegroundApiKey(registry, "example", key), false);
		process.argv = [process.execPath, "test", "--api-key", key, "--provider", "example/nested", "--models", "not forwarded"];
		const unverified = launchArgs("example/nested", "vendor/first:high");
		assert.deepEqual(unverified.apiKeyCandidate, { provider: "example/nested", apiKey: key });
		assert.equal(unverified.args.includes(key), false);
		const bound = await planLaunch({ verifyApiKeyForProvider: (provider, candidate) => verifyForegroundApiKey(registry, provider, candidate) });
		assert.equal(value(bound.args, "--provider"), "example/nested");
		assert.equal(value(bound.args, "--model"), "example/nested/vendor/first:high");
		assert.equal(value(bound.args, "--api-key"), key);
		assert.equal(bound.args.includes("--models"), false);
		const wrong = launchArgs("other", "nested/second");
		assert.equal(wrong.apiKeyCandidate, undefined);
		assert.equal(wrong.args.includes("--api-key"), false);
		assert.equal(value(wrong.args, "--provider"), "other");
		process.argv = [process.execPath, "test", `--api-key=${key}`, "--", "--api-key", key];
		const unbound = launchArgs("example/nested", "vendor/first:high");
		assert.equal(unbound.apiKeyCandidate, undefined);
		assert.equal(unbound.args.some((arg) => arg.includes(key)), false);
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
		process.argv = [process.execPath, "test", "--provider", "gateway", "--api-key", key];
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
		// the exact gateway ID. Relay must reproduce a direct invocation of this host,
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

// A real stdio fixture makes launch argv and the observed child model disagree on purpose.
test("new slots sample current settings; retained and archived slots keep structured defaults across rebind", { timeout: 35_000 }, async (t) => {
	const supported = process.platform === "win32"
		? existsSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
		: existsSync("/bin/sh") && Boolean(readPosixProcessTable());
	if (!supported) return t.skip("This host cannot run the relay containment backend.");
	const dir = mkdtempSync(join(tmpdir(), "relay-launch-test-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousArgv = process.argv;
	const keepAlive = setInterval(() => {}, 1000);
	const cleanups: Array<() => Promise<void>> = [];
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		const fixtureEntry = fileURLToPath(new URL("./fixtures/rpc-launch.mjs", import.meta.url));
		cleanups.push(setRelayPiEntryForTest(fixtureEntry));
		process.argv = [process.execPath, fixtureEntry,
			"--api-key", key, "--models", "not-inherited"];
		const { RelayWorkerManager } = await import("../../mpep/relay-mode/worker/manager.ts");
		const { RelayRosterStore } = await import("../../mpep/relay-mode/roster-store.ts");
		let index = 0;
		const { registry, runtime } = foregroundRegistry();
		const ctx = { get model() { return catalog[index]; }, modelRegistry: registry } as unknown as ExtensionContext;
		const pi = { getThinkingLevel: () => index ? "high" : "low" } as unknown as ExtensionAPI;
		const store = RelayRosterStore.open("worker-settings", dir, { cwd: dir });
		cleanups.push(async () => { assert.ok(store.close(), "the roster lease must be released"); });
		const verified: string[] = [];
		const verifier = (binding: string) => async (provider: string, candidate: string) => {
			verified.push(`${binding}:${provider}`);
			return verifyForegroundApiKey(registry, provider, candidate);
		};
		const make = (id: string) => {
			const launch = sampleForegroundLaunch(ctx, pi);
			const worker = new RelayWorkerManager("fg", "worker-settings", dir, dir, config,
				launch.model, launch.thinking, false, false, { onWakeup() {}, onStateChange() {} },
				launch.provider, launch.modelId, launch.catalog, verifier("original"), undefined, undefined, id);
			cleanups.push(() => worker.disposeAsync());
			return worker;
		};
		const observed = (worker: { dir: string }) => JSON.parse(readFileSync(join(worker.dir, "observed-launch.json"), "utf8"));
		const first = make(store.allocate());
		await first.startReady();
		const initial = { model: "example/nested/vendor/first:high", provider: "example/nested", thinking: "low", credential: "accepted", scoped: false };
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
		assert.equal(verified.at(-1), "rebound:example/nested");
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
