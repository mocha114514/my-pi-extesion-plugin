import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { workerDir } from "../../mpep/christina-mode/paths.ts";
import { WORKER_SLOT_FILE } from "../../mpep/christina-mode/worker-name.ts";
import { setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";

const root = new URL("../../", import.meta.url);
const christina = new URL("mpep/christina-mode/", root);

/** Load the historical code straight from Git under separate ESM identities.
 * Both generations share the real Pi SDK and process-wide ownership slots.
 */
async function loadBaseline(baseline: string, dir: string): Promise<ExtensionFactory> {
	// Each fixture is a different installation: cached supervisors retain their on-disk helper paths.
	const tag = `?upgrade-from=${baseline}&install=${encodeURIComponent(dir)}`;
	const readSource = (url: string) => execFileSync("git", ["show", `${baseline}:${url.slice(root.href.length)}`], {
		cwd: fileURLToPath(root), encoding: "utf8", windowsHide: true,
	});
	const relocated = new Map<string, string>();
	if (baseline === "3608556") {
		// These supervisors open/spawn their helpers by file path, not ESM import.
		// Relocate their module URLs next to the matching historical helper files.
		for (const name of ["process-windows-job.cs", "process-posix-guardian.mjs", "process-posix-table.mjs"]) {
			writeFileSync(join(dir, name), readSource(new URL(name, christina).href));
		}
		for (const name of ["process-windows.ts", "process-posix.ts"]) {
			relocated.set(new URL(name, christina).href, pathToFileURL(join(dir, name)).href);
		}
	}
	const original = new Map([...relocated].map(([source, target]) => [target, source]));
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			const parent = context.parentURL?.endsWith(tag) ? context.parentURL.slice(0, -tag.length) : undefined;
			const found = next(specifier, parent ? { ...context, parentURL: original.get(parent) ?? parent } : context);
			if (parent && found.url.startsWith(christina.href) && !found.url.includes("?")) {
				return { ...found, url: (relocated.get(found.url) ?? found.url) + tag };
			}
			return found;
		},
		load(url, context, next) {
			if (!url.endsWith(tag)) return next(url, context);
			const target = url.slice(0, -tag.length);
			const source = readSource(original.get(target) ?? target);
			return { shortCircuit: true, format: target.endsWith(".mjs") ? "module" : "module-typescript", source };
		},
	});
	try { return (await import(new URL(`index.ts${tag}`, christina).href)).default; }
	finally { hooks.deregister(); }
}

async function verifySdkUpgrade(baseline: string, t: TestContext): Promise<void> {
	try {
		execFileSync("git", ["cat-file", "-e", `${baseline}:mpep/christina-mode/index.ts`], {
			cwd: fileURLToPath(root), stdio: "ignore", windowsHide: true,
		});
	} catch {
		t.skip("The Git baseline is not available in this source distribution.");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "christina-sdk-upgrade-"));
	const savedArgv = process.argv;
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const offline = process.env.PI_OFFLINE;
	const workerRole = process.env.MPEP_CHRISTINA_WORKER;
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground-lifecycle.ts");
	const keepAlive = setInterval(() => {}, 1_000);
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	delete process.env.MPEP_CHRISTINA_WORKER;
	const fixture = new URL("./fixtures/rpc-worker.mjs", import.meta.url);
	const entry = join(dir, "worker-with-instance-tree.mjs");
	const restorePiEntry = setChristinaPiEntryForTest(entry);
	process.argv = [process.execPath, fileURLToPath(fixture)]; // The predecessor uses argv, not the override.
	// Only a current manager launches this fixture, which uses the real current
	// tree transport. A replacement PID alone would not prove a protocol upgrade.
	writeFileSync(entry, `
import { readFileSync } from "node:fs";
import { openTreeChannel, TREE_CHANNEL_PREFIX } from ${JSON.stringify(new URL("worker/tree-protocol.ts", christina).href)};
const args = process.argv.slice(2);
const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const archive = arg("--session");
const sessionId = archive ? JSON.parse(readFileSync(archive, "utf8").split("\\n")[0]).id : arg("--session-id");
const instanceId = "fixture-instance-" + process.pid;
const { port, token } = await openTreeChannel(() => ({ sessionId, instanceId, leafId: null, tree: [] }));
console.log(JSON.stringify({ type: "extension_ui_request", id: "tree", method: "notify",
	message: TREE_CHANNEL_PREFIX + port + ":" + token }));
await import(${JSON.stringify(fixture.href)});
`);
	let close: (() => Promise<void>) | undefined;
	const shared = getSharedLifecycle();
	try {
		const { createAgentSession, DefaultResourceLoader, SessionManager } = await import("@earendil-works/pi-coding-agent");
		let install = await loadBaseline(baseline, dir);
		const loader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true,
			noThemes: true, noContextFiles: true, extensionFactories: [pi => install(pi)],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const sessionManager = SessionManager.create(dir, dir);
		sessionManager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
		const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager });
		close = async () => {
			try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { session.dispose(); }
		};
		const errors: string[] = [];
		const notices: string[] = [];
		const oldWidgetOps: string[] = [];
		await session.bindExtensions({
			mode: "tui", uiContext: fixtureUI(notices, oldWidgetOps),
			onError: error => errors.push(`${error.event}: ${error.error}`),
		});
		const call = async (name: string, args: Record<string, unknown>) => {
			const runner = session.extensionRunner;
			const definition = runner.getToolDefinition(name);
			assert.ok(definition && session.getActiveToolNames().includes(name), `Expected active tool ${name}: ${[...errors, ...notices].join("; ")}`);
			const result = await definition.execute("upgrade-check", args, undefined, undefined, runner.createToolContext("upgrade-check", undefined));
			return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
		};
		const historicalSlot = async (id: string) => {
			const text = await call("christina_status", { workerId: id, view: "summary" });
			const sessionId = /^Session ID: (.+)$/m.exec(text)?.[1];
			const writer = /Model: test\/pid-(\d+)/.exec(text)?.[1];
			assert.ok(sessionId && writer, text);
			return { sessionId, writer };
		};
		const slot = async (id: string) => {
			const text = await call("christina_status", { workerId: id, view: "summary" });
			const { sessionId, model } = JSON.parse(text).data.snapshot;
			const writer = /^test\/pid-(\d+)$/.exec(model)?.[1];
			assert.ok(sessionId && writer, text);
			return { sessionId, writer };
		};
		// This call still runs the historical tool, before names were required.
		await call("christina_worker", { action: "create" });
		const before = await Promise.all([historicalSlot("w1"), historicalSlot("w2")]);
		assert.notEqual(before[0].sessionId, before[1].sessionId);
		assert.notEqual(before[0].writer, before[1].writer);
		const oldRunner = session.extensionRunner;
		const oldFleet = shared.fleet;
		assert.ok(oldFleet);
		const oldWorker = oldFleet.roster.getWorker("w2");
		assert.equal(typeof oldFleet.listUnread, "undefined");
		assert.equal(typeof Reflect.get(oldFleet.store, "nameOf"), "undefined", "the predecessor store cannot read names");
		if (baseline === "3608556") {
			assert.equal(typeof Reflect.get(oldFleet, "restore"), "function", "the direct predecessor already supports fleet restoration");
			assert.equal(typeof oldWorker.rebindRuntime, "function", "rebinding also predates tree instance provenance");
		}
		install = (await import("../../mpep/christina-mode/index.ts")).default;
		await session.reload();
		assert.notEqual(session.extensionRunner, oldRunner, "the host really replaced the extension runner");
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.deepEqual(errors, []);
		const after = await Promise.all([slot("w1"), slot("w2")]);
		assert.deepEqual(after, before, "hot SDK takeover must retain both writer PIDs and archive session IDs");
		assert.equal(shared.fleet, oldFleet);
		assert.equal(oldFleet.roster.getWorker("w2"), oldWorker);
		assert.match(await call("christina_worker", { action: "list" }), /w2/);
		const name = "First after reload";
		const { workerId } = JSON.parse(await call("christina_worker", { action: "create", name }));
		assert.equal(workerId, "w3");
		assert.equal(oldFleet.roster.row(workerId).name, name);
		const slotFile = join(workerDir(oldFleet.key, workerId, dir), WORKER_SLOT_FILE);
		assert.deepEqual(JSON.parse(readFileSync(slotFile, "utf8")), { name });
		await assert.rejects(call("christina_status", { workerId: "w2", view: "tree" }), /previous christina runtime.*tree provenance/i);
		await assert.rejects(call("christina_worker", { workerId: "w2", action: "release" }), /cannot prove managed release/i);
		assert.deepEqual(await slot("w2"), after[1], "unsupported proofs do not disturb the old writer");
		const newWidgetOps: string[] = [];
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices, newWidgetOps) });
		assert.equal(oldWidgetOps.at(-1), "clear");
		assert.deepEqual(newWidgetOps, ["mount"]);
		assert.equal(shared.fleet, oldFleet);
		assert.deepEqual(await Promise.all([slot("w1"), slot("w2")]), before, "a UI-only rebind does not replace either writer");
		const unreadMarker = "baseline-unread-after-upgrade";
		await call("christina_send", { workerId: "w2", message: unreadMarker });
		let unread = "";
		for (let attempt = 0; attempt < 50 && !unread.includes(unreadMarker); attempt++) {
			await delay(50);
			unread = await call("christina_status", { workerId: "w2", view: "unread" });
		}
		assert.equal(unread.split(unreadMarker).length, 2, "an adopted live writer records its fresh event once");
		await call("christina_control", { workerId: "w2", action: "restart" });
		const upgraded = await slot("w2");
		assert.equal(upgraded.sessionId, before[1].sessionId, "explicit upgrade reopens the original archive");
		assert.notEqual(upgraded.writer, after[1].writer);
		assert.throws(() => process.kill(Number(after[1].writer), 0), { code: "ESRCH" });
		assert.notEqual(oldFleet.roster.getWorker("w2"), oldWorker, "recovery replaces the manager and its old RPC client");
		const tree = JSON.parse(await call("christina_status", { workerId: "w2", view: "tree" })).data;
		assert.equal(tree.sessionId, upgraded.sessionId);
		assert.equal(tree.instanceId, `fixture-instance-${upgraded.writer}`);
		assert.deepEqual(await slot("w1"), after[0], "upgrading one slot never replaces its peer");
		await call("christina_worker", { workerId: "w2", action: "release" });
		await call("christina_worker", { workerId: "w2", action: "wake" });
		assert.equal((await slot("w2")).sessionId, upgraded.sessionId);

		const readOwner = () => shared.owner;
		const readFleet = () => shared.fleet;
		const peerLoader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true,
			noThemes: true, noContextFiles: true, extensionFactories: [pi => install(pi)],
		});
		await peerLoader.reload();
		const peerManager = SessionManager.inMemory(dir);
		peerManager.appendCustomEntry("mpep-christina-mode-state", { enabled: false });
		const { session: peer } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: peerLoader, sessionManager: peerManager });
		const uiContext = { setWidget() {}, notify(message: string) { notices.push(message); } } as unknown as ExtensionUIContext;
		try {
			await peer.bindExtensions({ mode: "print", uiContext });
			await peer.bindExtensions({ mode: "tui", uiContext });
			assert.equal(readOwner()?.sessionManager, sessionManager, "neither binding can displace the live SDK owner");
			const originalFleet = shared.fleet;
			assert.ok(originalFleet);
			await session.bindExtensions({ mode: "print" });
			assert.equal(shared.owner, undefined, "a headless rebind surrenders this runner's own claim");
			assert.equal(shared.fleet, undefined, "a headless rebind retires the running fleet");
			await Promise.all(shared.retiringFleets.values());
			await session.bindExtensions({ mode: "tui", uiContext });
			assert.equal(readOwner()?.sessionManager, sessionManager);
			assert.notEqual(shared.fleet, originalFleet);
			assert.deepEqual(readFleet()?.roster.liveIds(), [], "cold SDK rebind does not restart archived writers");
			assert.equal(readFleet()?.roster.row(workerId).name, name, "cold rebind reloads the name from disk");
			await call("christina_worker", { workerId: "w1", action: "wake" });
			assert.equal((await slot("w1")).sessionId, before[0].sessionId);
			assert.deepEqual(readFleet()?.roster.liveIds(), ["w1"]);

			session.dispose(); // No session_shutdown event and no third-party claim to trigger cleanup.
			close = undefined;
			for (let attempt = 0; attempt < 60 && shared.owner; attempt++) await delay(50);
			assert.equal(shared.owner, undefined, "an SDK dispose retires the foreground even without a subsequent claim");
			assert.equal(shared.fleet, undefined);
			await peer.bindExtensions({ mode: "tui", uiContext });
			assert.equal(readOwner()?.sessionManager, peerManager);
		} finally {
			try { await peer.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { peer.dispose(); }
		}
	} finally {
		try {
			await close?.();
			await Promise.all(shared.retiringFleets.values());
		} finally {
			clearInterval(keepAlive);
			restorePiEntry();
			process.argv = savedArgv;
			for (const [key, value] of [["PI_CODING_AGENT_DIR", agentDir], ["PI_OFFLINE", offline], ["MPEP_CHRISTINA_WORKER", workerRole]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}
}

for (const baseline of ["5477dec", "3608556"]) {
	test(`Pi SDK reload takes over live archived slots from the actual ${baseline} plugin`, { timeout: 90_000 },
		t => verifySdkUpgrade(baseline, t));
}

function fixtureUI(notices: string[], widgetOps: string[] = [], failMount = false): ExtensionUIContext {
	return {
		setWidget(_key: string, factory?: unknown) {
			widgetOps.push(factory ? "mount" : "clear");
			if (factory && failMount) throw new Error("fixture UI rejected registry mount");
		},
		notify(message: string) { notices.push(message); },
	} as unknown as ExtensionUIContext;
}

async function withForegroundSdk<T>(run: (fixture: {
	dir: string;
	sdk: typeof import("@earendil-works/pi-coding-agent");
	shared: ReturnType<typeof import("../../mpep/christina-mode/foreground-lifecycle.ts").getSharedLifecycle>;
	create: (manager: import("@earendil-works/pi-coding-agent").SessionManager, getFactory: () => ExtensionFactory) =>
		Promise<import("@earendil-works/pi-coding-agent").AgentSession>;
}) => Promise<T>): Promise<T> {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground-lifecycle.ts");
	const shared = getSharedLifecycle();
	const dir = mkdtempSync(join(tmpdir(), "christina-foreground-sdk-"));
	const priorDir = process.env.PI_CODING_AGENT_DIR;
	const savedArgv = process.argv;
	const savedOffline = process.env.PI_OFFLINE;
	const savedWorkerRole = process.env.MPEP_CHRISTINA_WORKER;
	const keepAlive = setInterval(() => {}, 1_000);
	const restoreEntry = setChristinaPiEntryForTest(fileURLToPath(new URL("./fixtures/rpc-worker.mjs", import.meta.url)));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	delete process.env.MPEP_CHRISTINA_WORKER;
	const sessions: import("@earendil-works/pi-coding-agent").AgentSession[] = [];
	try {
		return await run({ dir, sdk, shared, async create(sessionManager, getFactory) {
			const loader = new sdk.DefaultResourceLoader({
				cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true,
				noThemes: true, noContextFiles: true, extensionFactories: [pi => getFactory()(pi)],
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const { session } = await sdk.createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager });
			sessions.push(session);
			return session;
		} });
	} finally {
		try {
			for (const session of sessions) {
				try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
				finally { session.dispose(); }
			}
			await Promise.all(shared.retiringFleets.values());
		} finally {
			clearInterval(keepAlive);
			restoreEntry();
			process.argv = savedArgv;
			for (const [key, value] of [["PI_CODING_AGENT_DIR", priorDir], ["PI_OFFLINE", savedOffline], ["MPEP_CHRISTINA_WORKER", savedWorkerRole]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}
}

async function until(check: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await delay(25);
	}
	assert.fail(message);
}

const christinaStateType = "mpep-christina-mode-state";

async function manageWorker(
	session: import("@earendil-works/pi-coding-agent").AgentSession,
	args: { action: "create"; name: string } | { action: "wake"; workerId: string },
): Promise<void> {
	const runner = session.extensionRunner;
	const tool = runner.getToolDefinition("christina_worker");
	assert.ok(tool && session.getActiveToolNames().includes("christina_worker"));
	await tool.execute("foreground-worker", args, undefined, undefined, runner.createToolContext("foreground-worker", undefined));
}

test("the first SDK create after reload persists its name with a legacy-shaped store", { timeout: 30_000 }, t =>
	withForegroundSdk(async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const manager = sdk.SessionManager.create(dir, dir);
		manager.appendCustomEntry(christinaStateType, { enabled: true });
		const session = await create(manager, () => install);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI([]) });
		const fleet = shared.fleet!;
		const oldRunner = session.extensionRunner;
		const allocateUnnamed = fleet.store.allocate.bind(fleet.store);
		const oldAllocate = t.mock.method(fleet.store, "allocate", () => allocateUnnamed());
		Object.defineProperty(fleet.store, "nameOf", { configurable: true, value: undefined });
		// The predecessor's allocator ignored extra arguments and its roster had no name cache.
		Reflect.set(fleet.roster, "store", { ids: () => fleet.store.ids(), allocate: () => fleet.store.allocate() });
		Reflect.deleteProperty(fleet.roster, "names");
		try {
			await session.reload();
			assert.notEqual(session.extensionRunner, oldRunner);
			assert.equal(shared.fleet, fleet, "the old store and its lease are retained");
			const name = "First after reload";
			await manageWorker(session, { action: "create", name });
			assert.deepEqual(fleet.roster.liveIds(), ["w1"]);
			assert.equal(fleet.roster.row("w1").name, name);
			const slotFile = join(workerDir(fleet.key, "w1", dir), WORKER_SLOT_FILE);
			assert.deepEqual(JSON.parse(readFileSync(slotFile, "utf8")), { name });
			assert.equal(oldAllocate.mock.callCount(), 0);
		} finally {
			Reflect.deleteProperty(fleet.store, "nameOf");
			oldAllocate.mock.restore();
		}
	}));

// One manager and one transcript ID are deliberately reused; the physical file is the only difference.
test("SDK rebinding uses the exact file identity and returns the claim on UI initialization failure", { timeout: 30_000 }, () =>
	withForegroundSdk(async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const { saveChristinaPreferences } = await import("../../mpep/christina-mode/preferences.ts");
		saveChristinaPreferences({ defaultEnabled: true });
		const fileA = join(dir, "foreground-A.jsonl");
		const fileB = join(dir, "foreground-B.jsonl");
		const id = "same-transcript-id";
		const header = JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: new Date().toISOString() });
		writeFileSync(fileA, `${header}\n`);
		writeFileSync(fileB, `${header}\n${JSON.stringify({ type: "custom", customType: christinaStateType, id: "replacement-state", parentId: null, data: { enabled: false } })}\n`);
		const manager = sdk.SessionManager.open(fileA, dir);
		const session = await create(manager, () => install);
		const readOwner = () => shared.owner;
		const errors: string[] = [];
		const notices: string[] = [];
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices, [], true), onError: error => errors.push(error.error) });
		assert.match(errors.join("\n"), /fixture UI rejected registry mount/);
		assert.equal(shared.owner, undefined, "a failed SDK hook leaves the foreground claim retryable");
		assert.equal(shared.fleet, undefined);

		// The SDK still has its open SessionManager. A directory at the original
		// file path forces an append failure in the SDK and triggers rollback.
		const originalLeaf = manager.getLeafId();
		rmSync(fileA);
		mkdirSync(fileA);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices) });
		const first = shared.fleet!;
		assert.ok(first);
		assert.ok(session.getActiveToolNames().includes("christina_worker"));
		assert.deepEqual(first.roster.rows(), [], "enabling Christina does not allocate or start a default worker");
		const fallback = shared.sessionStateFallback.get(first.key);
		assert.ok(typeof fallback === "object" && fallback.enabled);
		assert.equal(manager.getLeafId(), originalLeaf, "Pi rolls back the failed append");
		manager.setSessionFile(fileB);
		assert.equal(manager.getSessionId(), id);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices) });
		assert.equal(readOwner()?.sessionManager, manager);
		assert.notEqual(readOwner()?.storageKey, first.key);
		assert.equal(shared.fleet, undefined, "the other file's explicitly disabled state wins over the old fallback");
		assert.ok(!session.getActiveToolNames().includes("christina_status"));
		assert.equal(shared.sessionStateFallback.has(first.key), false);
	}));

test("SDK print rebind preserves the ephemeral archive and retries a rolled-back append", { timeout: 30_000 }, t =>
	withForegroundSdk(async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const { saveChristinaPreferences } = await import("../../mpep/christina-mode/preferences.ts");
		const { mainSessionDir } = await import("../../mpep/christina-mode/paths.ts");
		saveChristinaPreferences({ defaultEnabled: true });
		const manager = sdk.SessionManager.inMemory(dir);
		const session = await create(manager, () => install);
		type SessionEntry = ReturnType<typeof manager.getEntries>[number];
		const failedWrites: SessionEntry[] = [];
		const persist = t.mock.method(manager as unknown as { _persist(entry: SessionEntry): void }, "_persist", (entry: SessionEntry) => {
			if (entry.type !== "custom" || entry.customType !== christinaStateType) return;
			failedWrites.push(entry);
			throw new Error("fixture failed session write");
		});
		const notices: string[] = [];
		const ui = fixtureUI(notices);
		await session.bindExtensions({ mode: "tui", uiContext: ui });
		const first = shared.fleet!;
		const archive = mainSessionDir(first.key);
		assert.deepEqual(first.roster.rows(), []);
		await manageWorker(session, { action: "create", name: "Ephemeral archive" });
		assert.deepEqual(first.roster.liveIds(), ["w1"]);
		const originalId = first.roster.getWorker("w1").getSnapshot().sessionId;
		assert.ok(originalId);
		assert.match(notices.join("\n"), /fixture failed session write/);
		assert.equal(failedWrites.length, 1);
		assert.notEqual(manager.getLeafId(), failedWrites[0].id, "Pi does not retain the unsaved leaf");
		assert.ok(!manager.getEntries().some(entry => entry.id === failedWrites[0].id), "Pi removes the failed entry");
		await session.bindExtensions({ mode: "print" });
		await Promise.all(shared.retiringFleets.values());
		assert.equal(shared.owner, undefined);
		assert.equal(shared.fleet, undefined);
		assert.equal(existsSync(archive), true);
		const fallback = shared.sessionStateFallback.get(first.key);
		assert.ok(typeof fallback === "object" && fallback.enabled);
		persist.mock.restore();
		await session.bindExtensions({ mode: "tui", uiContext: ui });
		const reopened = shared.fleet!;
		assert.equal(reopened?.key, first.key);
		assert.equal(reopened.roster.row("w1").state, "released");
		assert.deepEqual(reopened.roster.liveIds(), [], "returning from print leaves the worker archived");
		await manageWorker(session, { action: "wake", workerId: "w1" });
		assert.equal(reopened.roster.getWorker("w1").getSnapshot().sessionId, originalId);
		const states = manager.getEntries().filter((entry): entry is Extract<SessionEntry, { type: "custom" }> =>
			entry.type === "custom" && entry.customType === christinaStateType,
		);
		assert.deepEqual(states.map(entry => entry.data), [{ enabled: true }]);
		assert.notEqual(states[0].parentId, failedWrites[0].id, "the retry cannot descend from the failed write");
		assert.equal(shared.sessionStateFallback.has(first.key), false, "the successful retry clears the fallback");
		await session.bindExtensions({ mode: "print" });
		await session.reload();
		assert.equal(existsSync(archive), true);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		await Promise.all(shared.retiringFleets.values());
		await until(() => !existsSync(archive), "headless quit must remove the matching ephemeral archive");
	}));

test("SDK takeover resumes a real 3608556 parked activation without starting a worker", { timeout: 40_000 }, async (t) => {
	try {
		execFileSync("git", ["cat-file", "-e", "3608556:mpep/christina-mode/index.ts"], {
			cwd: fileURLToPath(root), stdio: "ignore", windowsHide: true,
		});
	} catch {
		t.skip("The Git baseline is not available in this source distribution.");
		return;
	}
	await withForegroundSdk(async ({ dir, sdk, shared, create }) => {
		const { saveChristinaPreferences } = await import("../../mpep/christina-mode/preferences.ts");
		saveChristinaPreferences({ defaultEnabled: true });
		let install = await loadBaseline("3608556", dir);
		const blockedWorker = join(dir, "awaiting-legacy-handshake.mjs");
		const entered = join(dir, "legacy-worker-entered");
		writeFileSync(blockedWorker, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(entered)}, "ready"); setInterval(() => {}, 1000);`);
		process.argv = [process.execPath, blockedWorker];
		const manager = sdk.SessionManager.create(dir, dir);
		const session = await create(manager, () => install);
		const errors: string[] = [];
		const starting = session.bindExtensions({ mode: "tui", uiContext: fixtureUI([]), onError: e => errors.push(e.error) });
		await until(() => existsSync(entered), "historical worker should enter the withheld RPC handshake");
		const fleet = shared.fleet!;
		const owner = shared.owner!;
		assert.equal(owner.activation?.persistEntry, true);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		// The historical runtime accepted rendered text, not current structured events.
		Reflect.apply(fleet.hold, fleet, [["[Christina w1] legacy-parked-before-commit"]]);
		const watch = owner.reloadWatch!;
		// Invoke the historical timeout callback, not a constructed ParkedFleet.
		watch.finish();
		Reflect.get(watch, "abandon")();
		const parked = shared.lateReload!;
		assert.equal(parked.sessionManager, manager);
		assert.equal(Reflect.has(parked, "sessionId"), false);
		assert.equal(parked.key, fleet.key);
		await parked.stopped;
		await starting;
		assert.equal(manager.getEntries().some(entry => entry.type === "custom" && entry.customType === christinaStateType), false);

		saveChristinaPreferences({ defaultEnabled: false });
		install = (await import("../../mpep/christina-mode/index.ts")).default;
		await session.reload();
		assert.deepEqual(errors, []);
		const resumed = shared.fleet!;
		assert.equal(resumed?.key, fleet.key);
		assert.ok(session.getActiveToolNames().includes("christina_status"));
		assert.deepEqual(resumed.roster.liveIds(), []);
		assert.deepEqual(resumed.listUnread("w1").map(event => event.message), ["legacy-parked-before-commit"]);
		assert.equal(shared.lateReload, undefined);
		assert.equal(manager.getEntries().some(entry => entry.type === "custom" && entry.customType === christinaStateType && entry.data !== null &&
			typeof entry.data === "object" && "enabled" in entry.data && entry.data.enabled === true), true);
	});
});
