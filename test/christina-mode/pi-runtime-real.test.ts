import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";

const source = process.env.MPEP_CHRISTINA_TEST_PI_SOURCE_ROOT;
const prereq = process.env.MPEP_CHRISTINA_TEST_PI_SOURCE_PRELOAD;
const standalone = process.env.MPEP_CHRISTINA_TEST_PI_STANDALONE;
const piRoot = getPackageDir();
const key = "synthetic-runtime-probe-key";

function localModule(file: string): string {
	return JSON.stringify(fileURLToPath(new URL(`../../mpep/christina-mode/${file}`, import.meta.url)));
}

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "christina-runtime-real-"));
	const agent = join(root, "agent");
	const extension = join(root, "runtime-probe.ts");
	const resultFile = join(root, "runtime-result.json");
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!/^(?:PI_|TAU_|MPEP_|NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$)|API_KEY|TOKEN|CREDENTIAL|_PROXY/i.test(name),
	));
	Object.assign(env, {
		HOME: root, USERPROFILE: root, APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "local-appdata"),
		XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
		PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
	});
	mkdirSync(agent);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
		fixture: {
			baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "fixture-configured-key",
			models: [{ id: "offline", name: "Offline fixture", contextWindow: 8192, maxTokens: 1024 }],
		},
	} }));
	writeFileSync(extension, `
import { writeFileSync } from "node:fs";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { foregroundPiArgs, inspectPiRuntime } from ${localModule("worker/pi-runtime.ts")};
import { buildInheritedCliArgs, detectPiRuntimeCapabilities } from ${localModule("worker/cli.ts")};
import { workerReleaseRuntime } from ${localModule("worker/release-runtime.ts")};
import { planWorkerLaunch } from ${localModule("worker/manager-launch.ts")};
export default function(pi) {
	const release = workerReleaseRuntime();
	pi.registerCommand("christina-r2-runtime-probe", { handler: async (arg, ctx) => {
		const before = release.pendingNextTurn(ctx);
		if (arg === "queue") pi.sendMessage({ customType: "fixture", content: "queued", display: false }, { deliverAs: "nextTurn" });
		const runtime = inspectPiRuntime();
		const caps = detectPiRuntimeCapabilities();
		const flags = foregroundPiArgs(runtime);
		const inherited = buildInheritedCliArgs(process.cwd(), false, {
			kind: "structured", model: "fixture/offline", modelId: "offline", provider: "fixture",
		});
		const auth = ctx.modelRegistry.getProviderAuthStatus("fixture");
		const cwd = process.cwd();
		const defaults = { provider: "fixture", modelId: "offline", thinking: "off" };
		const worker = arg === "queue" ? await planWorkerLaunch({
			cwd, dir: cwd, launchCwd: cwd, existingFile: "worker.jsonl", sessionMatchesCwd: true,
			config: { christinaPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 },
			creationDefaults: defaults, meta: { sessionId: "fixture", cwd, createdAt: 0, updatedAt: 0, launchDefaults: defaults },
			availableModels: [], workerStartupEnv: {}, checkCurrent() {},
			verifyApiKeyForProvider: async () => auth?.source === "runtime",
		}) : undefined;
		writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
			before, after: release.pendingNextTurn(ctx), caps, kind: runtime.kind, diagnostic: runtime.diagnostic,
			launch: runtime.launch, worker, offline: flags.includes("--offline"),
			evidence: { bunMain: globalThis.Bun?.main, argv1: process.argv[1], execPath: process.execPath, packageDir: getPackageDir(), title: process.title },
			inheritedKey: inherited.args.includes("--api-key") || inherited.args.includes(${JSON.stringify(key)}),
			retainedTools: inherited.args.includes("--no-tools"), authSource: auth?.source, model: ctx.model?.provider,
		}));
	} });
}`);
	t.after(() => rmSync(root, { force: true, recursive: true }));
	return { root, extension, resultFile, env };
}

const layouts = [
	{ name: "Node dist", command: process.execPath, prefix: [join(piRoot, "dist/cli.js")], kind: "node-dist", optional: false },
	{ name: "Node bundle", command: process.execPath, prefix: [join(piRoot, "dist/bundle/cli.js")], kind: "node-dist", optional: false },
	{ name: "Node source", command: process.execPath, prefix: source ? [
		...(prereq ? ["--import", pathToFileURL(prereq).href] : []),
		"--import", pathToFileURL(join(source, "src/experimental/source-resolver.ts")).href, join(source, "src/cli.ts"),
	] : [], kind: "node-source", optional: !source },
	{ name: "Bun standalone", command: standalone ?? "", prefix: [], kind: "bun-standalone", optional: !standalone },
];

async function probe(
	invocation: { command: string; args: string[] },
	{ root, resultFile, env }: ReturnType<typeof fixture>,
	arg: "queue" | "read",
) {
	rmSync(resultFile, { force: true });
	const child = spawn(invocation.command, invocation.args, { cwd: root, env });
	let errors = "";
	let output = "";
	child.stdin.on("error", () => {}); // The process diagnostic is more useful than EPIPE.
	child.stderr.setEncoding("utf8").on("data", text => { errors += text; });
	const closed = new Promise<number | null>(resolve => { child.once("close", resolve); });
	child.once("error", error => { errors += error.message; });
	const lines = createInterface({ input: child.stdout });
	lines.on("line", line => { output += `${line}\n`; });
	try {
		child.stdin.write(JSON.stringify({ type: "prompt", id: "probe", message: `/christina-r2-runtime-probe ${arg}` }) + "\n");
		for (let i = 0; i < 200 && child.exitCode === null; i++) {
			try { return JSON.parse(readFileSync(resultFile, "utf8")); }
			catch { await delay(50); }
		}
		assert.fail(`Pi failed to run the runtime probe. ${errors}\n${output}`);
	} finally {
		child.stdin.end();
		const shutdown = setTimeout(() => { child.kill(); }, 5_000);
		try { await closed; } finally { clearTimeout(shutdown); }
	}
}

for (const layout of layouts) {
	test(`real Pi ${layout.name}: launch identity, CLI inheritance and live release queue`, {
		skip: layout.optional || (layout.kind === "node-dist" && !existsSync(layout.prefix[0]!)), timeout: 30_000,
	}, async t => {
		const f = fixture(t);
		let command = layout.command;
		if (layout.kind === "bun-standalone") {
			// Exercise a BOM-prefixed sibling manifest without modifying the Pi installation.
			const staged = join(f.root, "standalone");
			mkdirSync(staged);
			command = join(staged, basename(layout.command));
			copyFileSync(layout.command, command);
			const sourceDir = dirname(layout.command);
			const manifest = readFileSync(join(sourceDir, "package.json"), "utf8").replace(/^\uFEFF/, "");
			writeFileSync(join(staged, "package.json"), `\uFEFF${manifest}`);
			for (const asset of ["theme", "assets", "native", "photon_rs_bg.wasm"]) {
				const sourceFile = join(sourceDir, asset);
				if (existsSync(sourceFile)) cpSync(sourceFile, join(staged, asset), { recursive: true });
			}
		}
		const result = await probe({ command, args: [
			...layout.prefix, "--mode", "rpc", "--offline", "--no-session", "--no-approve", "--no-extensions", "--no-tools",
			"-e", f.extension, "--provider", "fixture", "--model", "fixture/offline", "--api-key", key,
		] }, f, "queue");
		assert.equal(result.kind, layout.kind, `${result.diagnostic} ${JSON.stringify(result.evidence)}`);
		assert.ok(result.launch, result.diagnostic);
		if (layout.kind === "bun-standalone") assert.deepEqual(result.launch.args, []);
		else assert.equal(result.launch.args.at(-1), realpathSync.native(layout.prefix.at(-1)!));
		assert.equal(result.offline, true);
		assert.equal(result.inheritedKey, false);
		assert.equal(result.retainedTools, true);
		assert.equal(result.authSource, "runtime", "the top-level Pi CLI really did install the synthetic key");
		assert.equal(result.model, "fixture");
		assert.equal(result.before, false, "the same live SDK session starts with an empty queue");
		assert.equal(result.after, true, "the live SDK sees extension nextTurn work absent from RPC state");
		const supported = layout.kind !== "node-dist" || !VERSION.startsWith("0.85.");
		assert.deepEqual(Object.values(result.caps), Array(5).fill(supported), JSON.stringify(result.caps));

		if (layout.name === "Node bundle" || layout.kind === "bun-standalone") {
			const worker = await probe({ command: result.launch.command, args: [...result.launch.args, ...result.worker.args] }, {
				...f, env: { ...f.env, ...result.worker.env },
			}, "read");
			assert.equal(worker.model, "fixture");
			assert.equal(worker.authSource, "models_json_key", "the actual worker uses its own provider-configured key");
			assert.equal(worker.before, false);
		}
	});
}
