import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as legacy from "@earendil-works/pi-coding-agent";

const currentRoot = process.env.MPEP_TEST_PI_16;
const bridge = fileURLToPath(new URL("../../mpep/subagent/child-mcp.ts", import.meta.url));
const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
const discovery = ["builtin:tool-search", "builtin:codemode"];
const currentBuiltins = currentRoot
	? (await import(pathToFileURL(join(currentRoot, "dist", "extensions", "index.js")).href)).builtInExtensions
	: [];
const selected = "mcp__selected__sample";
const unselected = "mcp__unselected__sample";
const reachabilityWarning = /MCP tools are only reachable.*neither is active/;
const fixtures = new WeakMap();

// A real, local stdio transport. No provider requests, HTTP, or tool calls are needed.
const stdioServer = `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { tools: [{ name: 'sample', inputSchema: { type: 'object' } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`;

function setEnv(t, key, value) {
	const previous = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
	t.after(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
}

function fixture(t, { root, exposure = "deferred", autoEnableCodemode, server = "selected", assetOverride = false }) {
	const cwd = mkdtempSync(join(tmpdir(), "mpep-mcp-test-"));
	const sessions = [];
	fixtures.set(t, sessions);
	t.after(async () => {
		try {
			// Shut down transports before removing the directory used as their cwd.
			await Promise.all(sessions.map(async (session) => {
				try {
					await session._extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					session.dispose();
				}
			}));
		} finally {
			rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
		}
	});
	setEnv(t, "PI_CODING_AGENT_DIR", cwd);
	const assets = assetOverride ? join(cwd, "assets-override") : root;
	if (assetOverride) {
		const decoy = join(assets, "dist", "extensions", "mcp");
		mkdirSync(decoy, { recursive: true });
		writeFileSync(join(decoy, "config.js"), "exports.loadMcpConfig = () => ({ servers: [], errors: [] });");
	}
	setEnv(t, "PI_PACKAGE_DIR", assets);
	setEnv(t, "MPEP_DELETE_GUARD_CHILD", guard);
	setEnv(t, "MPEP_SUBAGENT_MCP_SERVERS", JSON.stringify([server]));
	const argc = process.argv.length;
	process.argv.push("--extension", guard);
	t.after(() => { process.argv.length = argc; });
	writeFileSync(join(cwd, "mcp.json"), JSON.stringify({
		autoEnableCodemode,
		mcpServers: {
			[server]: { command: process.execPath, args: ["--input-type=module", "-e", stdioServer], exposure },
		},
	}));
	return cwd;
}

function tool(name, options = {}) {
	return {
		name, label: name, description: "Fixture tool", parameters: { type: "object" },
		async execute() { return { content: [], details: {} }; },
		...options,
	};
}

function all(session) {
	return session.getAllTools().map(({ name }) => name);
}

async function expectRegistered(session, name) {
	for (let i = 0; i < 200 && !all(session).includes(name); i++) await delay(20);
	assert.ok(all(session).includes(name), `Missing ${name}: ${all(session).join(", ")}`);
}

async function start(t, sdk, cwd, options = {}) {
	const { paths = [], factory, extensionsOverride, allowLoadErrors = false, ...toolOptions } = options;
	const settingsManager = sdk.SettingsManager.inMemory();
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, extensionsOverride,
		additionalExtensionPaths: paths,
		extensionFactories: [
			...(sdk === legacy ? [] : currentBuiltins),
			...(factory ? [{ name: "mcp-test", factory }] : []),
		],
		disabledBuiltinExtensions: ["mcp"],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session, extensionsResult } = await sdk.createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, ...toolOptions,
		sessionManager: sdk.SessionManager.inMemory(cwd),
	});
	fixtures.get(t).push(session);
	if (!allowLoadErrors) assert.deepEqual(extensionsResult.errors, []);
	const notifications = [];
	const hookErrors = [];
	await session.bindExtensions({
		mode: "rpc",
		onError: (error) => hookErrors.push(error),
		uiContext: { ...session._extensionRunner.getUIContext(), notify: (message) => notifications.push(message) },
	});
	assert.deepEqual(hookErrors, []);
	return { session, notifications, errors: extensionsResult.errors };
}

const legacyRoot = fileURLToPath(new URL("../", import.meta.resolve("@earendil-works/pi-coding-agent")));
test("Pi 0.85.1: a managed MCP request fails closed without changing the legacy registry", { timeout: 15_000 }, async (t) => {
	const cwd = fixture(t, { root: legacyRoot });
	const refresh = legacy.AgentSession.prototype._refreshToolRegistry;
	const { session, errors } = await start(t, legacy, cwd, {
		paths: [bridge], tools: ["read"], customTools: [tool(unselected)], allowLoadErrors: true,
	});
	assert.match(errors.find((error) => error.path === bridge)?.error ?? "", /createMcpExtension support/);
	assert.equal(legacy.AgentSession.prototype._refreshToolRegistry, refresh);
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
	assert.ok(!all(session).includes(unselected));
});

const current = currentRoot && await import(pathToFileURL(join(currentRoot, "dist", "index.js")).href);
const pi16 = { skip: !current, timeout: 20_000 };

test("Pi 1.6: only an exact bridge receives registry policy, using the real host despite an asset override", pi16, async (t) => {
	const cwd = fixture(t, { root: currentRoot, assetOverride: true });
	const sdkOptions = {
		paths: discovery, tools: ["read"], customTools: [tool(unselected)],
		factory: (pi) => pi.registerCommand("mcp", { description: "Unrelated command", async handler() {} }),
	};
	const { session: before } = await start(t, current, cwd, sdkOptions);
	const expectNativeSdkPolicy = (session) => {
		assert.deepEqual(session.getActiveToolNames(), ["read"]);
		assert.ok(all(session).includes(unselected), "ordinary SDK keeps Pi's implicit MCP registration");
		assert.ok(!all(session).includes("tool_search"), "ordinary SDK does not get child discovery admission");
	};
	expectNativeSdkPolicy(before);
	let removeBridge = false;
	const { session: managed, notifications } = await start(t, current, cwd, {
		paths: [...discovery, bridge, guard], tools: ["read"], customTools: [tool(unselected)],
		extensionsOverride: (result) => removeBridge
			? { ...result, extensions: result.extensions.filter((ext) => ext.path !== bridge) }
			: result,
	});
	await expectRegistered(managed, selected);
	assert.ok(managed.getCallableToolNames().includes(selected));
	assert.ok(!all(managed).includes(unselected));
	assert.ok(managed.getActiveToolNames().includes("tool_search"));
	assert.ok(!managed.getActiveToolNames().includes("codemode"));
	assert.ok(!notifications.some((message) => reachabilityWarning.test(message)));

	// Refresh a preexisting instance and construct another one after installation.
	await before.reload();
	expectNativeSdkPolicy(before);
	const { session: later } = await start(t, current, cwd, sdkOptions);
	expectNativeSdkPolicy(later);

	// A real reload rebinds the bridge; a reload without it restores native policy.
	await managed.reload();
	await expectRegistered(managed, selected);
	assert.ok(!all(managed).includes(unselected));
	removeBridge = true;
	await managed.reload();
	expectNativeSdkPolicy(managed);
});

test("Pi 1.6: selected direct MCP tools are active under an allowlist and retain hashed-name labels", pi16, async (t) => {
	const server = "long_" + "s".repeat(65);
	const cwd = fixture(t, { root: currentRoot, exposure: "direct", server });
	const prefix = `mcp__${server}__`.slice(0, 55);
	const unrelated = [prefix + "_00000000", unselected, "read_mcp_resource"];
	const { session } = await start(t, current, cwd, {
		paths: [...discovery, bridge, guard], tools: ["read"], customTools: unrelated.map((name) => tool(name)),
	});
	const labels = globalThis[Symbol.for("mpep.mcpToolLabels.v1")];
	for (let i = 0; i < 200 && !session.getActiveToolNames().some((name) => name.startsWith(prefix)); i++) {
		await delay(20);
	}
	const actual = session.getActiveToolNames().find((name) => name.startsWith(prefix));
	assert.ok(actual && actual.length === 64);
	assert.equal(labels.get(actual), `${server}/sample`);
	for (const name of unrelated) assert.ok(!all(session).includes(name));
});

for (const { name, exposure, autoEnableCodemode, tools, excludeTools, customTools, active, unavailable, onDemand, diagnostic } of [
	{
		name: "a final -tool_search stays initially off but can be activated on demand",
		tools: ["+tool_search", "-tool_search"], onDemand: ["tool_search"], diagnostic: reachabilityWarning,
	},
	{
		name: "a final -codemode stays initially off but can be activated on demand",
		exposure: "codemode", tools: ["-codemode"], onDemand: ["codemode"], diagnostic: reachabilityWarning,
	},
	{
		name: "wildcard exclusions disable both discovery routes",
		tools: ["read"], excludeTools: ["tool_*", "code*"], unavailable: ["tool_search", "codemode"],
		diagnostic: reachabilityWarning,
	},
	{
		name: "native codemode auto-activation enables an available route",
		exposure: "codemode", tools: ["read"], active: ["codemode"],
	},
	{
		name: "autoEnableCodemode=false does not activate a merely registered codemode",
		exposure: "codemode", autoEnableCodemode: false, tools: ["read"], diagnostic: /autoEnableCodemode is false/,
	},
	{
		name: "a genuinely active fallback route makes indirect MCP reachable",
		exposure: "codemode", autoEnableCodemode: false, tools: ["-tool_search", "+tool_search", "-codemode"],
		active: ["tool_search"], onDemand: ["codemode"],
	},
	{
		name: "an active same-name SDK tool cannot satisfy the diagnostic",
		exposure: "codemode", tools: ["read", "codemode"], active: ["codemode"], diagnostic: reachabilityWarning,
		customTools: [tool("codemode", { reachesTools: () => "all" })],
	},
]) {
	test(`Pi 1.6: ${name}`, pi16, async (t) => {
		const cwd = fixture(t, { root: currentRoot, exposure, autoEnableCodemode });
		const { session, notifications } = await start(t, current, cwd, {
			paths: [...discovery, bridge, guard], tools, excludeTools, customTools,
		});
		await expectRegistered(session, selected);
		assert.deepEqual(session.getActiveToolNames().filter((name) => ["tool_search", "codemode"].includes(name)), active ?? []);
		for (const name of unavailable ?? []) assert.ok(!all(session).includes(name), `${name} remains registered`);
		session.setActiveToolsByName([...session.getActiveToolNames(), ...(onDemand ?? []), ...(unavailable ?? [])]);
		for (const name of onDemand ?? []) assert.ok(session.getActiveToolNames().includes(name), `${name} cannot be activated`);
		for (const name of unavailable ?? []) assert.ok(!session.getActiveToolNames().includes(name), `${name} can be activated despite a hard denial`);
		const warnings = notifications.filter((message) => reachabilityWarning.test(message));
		if (diagnostic) {
			assert.equal(warnings.length, 1, JSON.stringify(notifications));
			assert.match(warnings[0], diagnostic);
		} else {
			assert.deepEqual(warnings, []);
		}
	});
}
