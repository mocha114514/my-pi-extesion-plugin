import assert from "node:assert/strict";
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
	verifyForegroundApiKey,
} from "../../mpep/relay-mode/worker/launch-settings.ts";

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

function launchArgs(provider: string | undefined, id: string | undefined, verified?: string) {
	return buildInheritedCliArgs(process.cwd(), false, undefined, provider, id, catalog, verified);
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

test("explicit thinking beats a raw suffix, which beats slot defaults; an exact literal is never a suffix", () => {
	const defaults = createLaunchDefaults(undefined, "example/nested", "vendor/first:high", "low");
	const resolve = (model: string, thinking?: string) => resolveLaunchSettings({ model, thinking }, defaults, catalog);
	assert.deepEqual(resolve("other/nested/second:high"), {
		model: "other/nested/second", provider: "other", modelId: "nested/second", thinking: "high",
	});
	assert.equal(resolve("other/nested/second:high", "off").thinking, "off");
	assert.deepEqual(resolve("example/nested/vendor/first:high"), resolveLaunchSettings({}, defaults));
	assert.deepEqual(resolve("unlisted/custom-model:medium"), {
		model: "unlisted/custom-model", provider: undefined, modelId: undefined, thinking: "medium",
	});
	assert.equal(resolve("unlisted/custom-model:unrecognized").model, "unlisted/custom-model:unrecognized");
	const ambiguous = resolveLaunchSettings({ model: "model:high" }, defaults, [
		{ provider: "p1", id: "model:high" }, { provider: "p2", id: "model:high" }, { provider: "p3", id: "model" },
	]);
	assert.equal(ambiguous.model, "model:high");
	assert.equal(ambiguous.thinking, "low");
});

test("inline key forwarding needs both an exact worker target and the matching runtime credential", async () => {
	const previous = process.argv;
	const { registry } = foregroundRegistry();
	try {
		assert.equal(await verifyForegroundApiKey(registry, "example/nested", key), true);
		assert.equal(await verifyForegroundApiKey(registry, "other", key), false);
		assert.equal(await verifyForegroundApiKey(registry, "example", key), false);
		process.argv = [process.execPath, "test", "--api-key", key, "--provider", "example/nested", "--models", "not forwarded"];
		const bound = launchArgs("example/nested", "vendor/first:high", "example/nested");
		assert.deepEqual(bound.args.slice(-6), ["--provider", "example/nested", "--model", "example/nested/vendor/first:high", "--api-key", key]);
		assert.equal(bound.args.includes("--models"), false);
		const wrong = launchArgs("other", "nested/second", "other");
		assert.equal(wrong.apiKeyCandidate, undefined);
		assert.equal(wrong.args.includes("--api-key"), false);
		assert.equal(wrong.modelPinnedByArgs, true);
		process.argv = [process.execPath, "test", "--", "--api-key", key];
		assert.equal(launchArgs("example/nested", "vendor/first:high").apiKeyCandidate, undefined);
	} finally {
		process.argv = previous;
	}
});

test("the host Pi resolver honors a pinned slash-bearing provider and a literal thinking-like ID", async () => {
	const { resolveCliModel } = await import(new URL(
		"./core/model-resolver.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const { args } = launchArgs("example/nested", "vendor/first:high");
	const value = (name: string) => args[args.indexOf(name) + 1];
	const selection = resolveCliModel({
		cliProvider: value("--provider"), cliModel: value("--model"), cliThinking: "low",
		modelRuntime: { getModels: () => [...catalog, { provider: "example/nested", id: "vendor/first" }], hasConfiguredAuth: () => false },
	});
	assert.equal(selection.error, undefined);
	assert.deepEqual(selection.model, catalog[0]);
	assert.equal(selection.thinkingLevel, undefined);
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
		process.argv = [process.execPath, fileURLToPath(new URL("./fixtures/rpc-launch.mjs", import.meta.url)),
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
		assert.deepEqual(observed(archived), { ...secondSelection, thinking: "medium" });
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
