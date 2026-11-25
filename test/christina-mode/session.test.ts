import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getPiInvocation, setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { isCurrentBranchUnsafeLegacy, readSessionLeaf } from "../../mpep/christina-mode/foreground-session-state.ts";
import { saveChristinaPreferences } from "../../mpep/christina-mode/preferences.ts";
import { ReloadWatch } from "../../mpep/christina-mode/reload-watch.ts";
import type { ChristinaUnreadEvent } from "../../mpep/christina-mode/unread-events.ts";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentSession, InteractiveMode, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

function hasBaseline(revision: string): boolean {
	try {
		const root = new URL("../../", import.meta.url);
		execFileSync("git", ["cat-file", "-e", `${revision}:mpep/christina-mode/index.ts`], {
			cwd: fileURLToPath(root), stdio: "ignore", windowsHide: true,
		});
		return true;
	} catch {
		return false;
	}
}

// Load the actual predecessor modules alongside the current ones, with their
// original working-copy paths for shared imports and import.meta.url.
async function loadPredecessor(): Promise<(api: ExtensionAPI) => void> {
	const root = new URL("../../", import.meta.url);
	const christina = new URL("mpep/christina-mode/", root).href;
	const revision = "5477dec";
	const query = `?revision=${revision}`;
	const entry = `${christina}index.ts${query}`;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === entry) return { url: entry, shortCircuit: true };
			if (context.parentURL?.endsWith(query) && specifier.startsWith(".")) {
				const target = new URL(specifier, context.parentURL).href;
				if (target.startsWith(christina)) return { url: `${target}${query}`, shortCircuit: true };
			}
			return next(specifier, context);
		},
		load(url, context, next) {
			if (!url.startsWith(christina) || !url.endsWith(query)) return next(url, context);
			const path = url.slice(root.href.length, -query.length);
			const source = execFileSync("git", ["show", `${revision}:${path}`], { cwd: fileURLToPath(root) });
			return { format: "module-typescript", source, shortCircuit: true };
		},
	});
	try { return (await import(entry)).default; } finally { hooks.deregister(); }
}

test("a missing launcher script resolves the installed Pi CLI directly, not a shell PID", () => {
	const argv = process.argv;
	try {
		process.argv = [process.execPath];
		const invocation = getPiInvocation(["--mode", "rpc"]);
		assert.equal(invocation.command, process.execPath);
		assert.match(invocation.args[0], /cli\.js$/);
		assert.deepEqual(invocation.args.slice(1), ["--mode", "rpc"]);
	} finally { process.argv = argv; }
});

test("legacy session-state retry distinguishes an unknown branch from a safe sibling", () => {
	const record = { enabled: true, unsafeLegacyLeaf: true, failedEntryIds: ["failed-entry"] };
	const ctx = (manager: object) => ({ sessionManager: manager }) as unknown as ExtensionContext;
	assert.equal(readSessionLeaf(ctx({ getLeafId() { throw new Error("stale context"); } })), undefined);
	assert.equal(readSessionLeaf(ctx({ getLeafId: () => null })), null);
	assert.equal(readSessionLeaf(ctx({ getLeafId: () => "" })), undefined);
	assert.equal(isCurrentBranchUnsafeLegacy(undefined, record, ctx({ getLeafId: () => "sibling" })), true);
	assert.equal(isCurrentBranchUnsafeLegacy(undefined, record, ctx({ getBranch: () => [{ id: "failed-entry" }] })), true);
	assert.equal(isCurrentBranchUnsafeLegacy(undefined, record, ctx({ getBranch: () => [{ id: "sibling" }] })), false);
});

test("RPC subprocesses: release/wake, isolated reload ownership, degraded start and cold reopen", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-session-test-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousArgv = process.argv;
	const previousRole = process.env.MPEP_CHRISTINA_WORKER;
	delete process.env.MPEP_CHRISTINA_WORKER;
	process.env.PI_CODING_AGENT_DIR = dir;
	const entry = fileURLToPath(new URL("./fixtures/rpc-worker.mjs", import.meta.url));
	const restorePiEntry = setChristinaPiEntryForTest(entry);
	process.argv = [process.execPath, entry]; // Also exercise the predecessor's argv-based launcher.
	const keepAlive = setInterval(() => {}, 1000); // Idle RPC pipes are deliberately unreferenced.
	let shutdown: (() => Promise<void>) | undefined;
	const { getSharedLifecycle, releaseForeground } = await import("../../mpep/christina-mode/foreground-lifecycle.ts");
	try {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/index.ts");
		const { FleetSession } = await import("../../mpep/christina-mode/fleet-session.ts");
		const { writePluginStates } = await import("../../mpep/manager/preferences.ts");
		const notices: string[] = [];
		const deliveries: { triggerTurn: boolean }[] = [];
		const stateEntry = (enabled: boolean) => ({ type: "custom", customType: "mpep-christina-mode-state", data: { enabled } });
		const newManager = (ephemeral: boolean) => {
			const entries = [stateEntry(true)];
			return {
				getSessionId: () => ephemeral ? "ephemeral-test" : "integration",
				getSessionFile: () => ephemeral ? undefined : join(dir, "foreground.jsonl"),
				getEntries: () => entries,
			};
		};
		const managers = [newManager(false), newManager(true)];
		const open = async (reason: string, ephemeral = false, excludeTool = false, options: {
			mode?: "print" | "tui"; independent?: boolean; deferStart?: boolean;
			expectInactive?: boolean; expectStartupFailure?: boolean; expectWarning?: RegExp;
			failPreBind?: boolean; install?: typeof install; promptSession?: { isIdle: boolean };
			customOverlay?: boolean; readModel?: () => ExtensionContext["model"];
		} = {}) => {
			const warnings: string[] = [];
			const events = new Map<string, (event: object, ctx: ExtensionContext) => Promise<void>>();
			const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> }>();
			let active: string[] = [];
			let failPreBind = false;
			let toolBlocked = excludeTool;
			let panel: { handleInput(data: string): void; render(width: number): string[] } | undefined;
			let shortcut: ((ctx: ExtensionContext) => void | Promise<void>) | undefined;
			let inputHostReads = 0;
			const hostTui = {
				get mode() { inputHostReads++; return "normal"; },
				terminal: { rows: 30 }, requestRender() {},
				showOverlay(component: typeof panel) { panel = component; return { hide() {} }; },
			};
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
			const sessionManager = options.independent ? newManager(ephemeral) : managers[Number(ephemeral)];
			const api = {
				on: (name: string, listener: (event: object, ctx: ExtensionContext) => Promise<void>) => events.set(name, listener),
				registerShortcut: (_key: string, { handler }: { handler: NonNullable<typeof shortcut> }) => { shortcut = handler; },
				registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<never> }) => tools.set(tool.name, tool),
				getActiveTools: () => {
					if (failPreBind) { failPreBind = false; throw new Error("test pre-bind failure"); }
					return active;
				},
				setActiveTools: (names: string[]) => { active = names.filter(name => !toolBlocked || name !== "christina_control"); },
				sendMessage: (message: { content: string }, options: { triggerTurn: boolean }) => {
					notices.push(message.content);
					deliveries.push(options);
				},
				appendEntry: (_type: string, { enabled }: { enabled: boolean }) => sessionManager.getEntries().push(stateEntry(enabled)),
			};
			const ctx = {
				hasUI: options.mode !== "print", mode: options.mode ?? "tui", cwd: dir,
				isIdle: () => options.promptSession?.isIdle ?? true,
				get model() { return options.readModel?.(); },
				ui: {
					notify: (message: string) => warnings.push(message), theme,
					setWidget: (name: string, factory?: (tui: unknown) => void) => {
						if (!options.customOverlay && name === "mpep-christina-mode-tui-probe") factory?.(hostTui);
					},
					custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => NonNullable<typeof panel>) =>
						new Promise<void>(resolve => {
							assert.ok(options.customOverlay);
							panel = factory(hostTui, theme, { matches: () => false, getKeys: () => [] }, resolve);
						}),
				},
				sessionManager,
			} as unknown as ExtensionContext;
			(options.install ?? install)(api as unknown as ExtensionAPI);
			const emit = (name: string, event: object = {}) => events.get(name)!(event, ctx);
			const close = (reason: string) => emit("session_shutdown", { reason });
			const start = async () => {
				failPreBind = Boolean(options.failPreBind);
				await emit("session_start", { reason });
				if (options.expectWarning) assert.match(warnings.join("\n"), options.expectWarning);
				else if (excludeTool) assert.match(warnings.join("\n"), /required tools are excluded/);
				else if (options.expectStartupFailure) assert.match(warnings.join("\n"), /w1: .*worker refused test startup/);
				else assert.equal(warnings.length, 0, warnings.join("\n"));
				assert.equal(active.length, excludeTool || options.expectInactive ? 0 : 5);
			};
			if (!options.independent) shutdown = () => close("quit");
			if (!options.deferStart) await start();
			const pressShortcut = (onShortcutModelRead = () => {}) => {
				const snapshot = Object.create(ctx, {
					model: { get() { onShortcutModelRead(); return undefined; } },
				}) as ExtensionContext;
				return Promise.resolve(shortcut!(snapshot));
			};
			const usePanel = (input?: string) => {
				assert.ok(panel);
				const before = inputHostReads;
				panel.render(68);
				assert.ok(inputHostReads > before, "the panel sees the actual overlay's input host");
				if (input) panel.handleInput(input);
			};
			const enableFromPanel = () => {
				void pressShortcut();
				usePanel("\r");
			};
			const call = (name: string, params: object) => tools.get(name)!.execute("test-call", params, undefined, undefined, ctx);
			const manage = (action: string, workerId?: string) => call("christina_worker", { action, ...(workerId ? { workerId } : {}) });
			const summary = async (workerId: string) => (await call("christina_status", { workerId, view: "summary" })).content[0].text;
			const identity = async (id: string) => {
				const text = await summary(id);
				const session = /Session ID: ([^\n]+)/.exec(text)?.[1];
				const pid = /Model: test\/pid-(\d+)/.exec(text)?.[1];
				assert.ok(session && pid, text);
				return { session, pid };
			};
			const unread = async (workerId: string): Promise<ChristinaUnreadEvent[]> => {
				const { content } = await call("christina_status", { workerId, view: "unread" });
				return content[0].text.split("\n").filter(line => line.startsWith("{"))
					.map(line => ({ ...JSON.parse(line), workerId }));
			};
			return {
				call, manage, summary, close, identity, start, emit, enableFromPanel, unread, pressShortcut, usePanel,
				activeTools: () => active,
				setToolBlocked: (blocked: boolean) => { toolBlocked = blocked; },
			};
		};

		if (hasBaseline("5477dec")) {
			const legacyInstall = await loadPredecessor();
			for (const handoff of ["live", "parked"]) {
				let legacyHost = await open("startup", true, false, { install: legacyInstall });
				assert.equal((await legacyHost.manage("list")).details.aliveCount, 1);
				assert.equal((await legacyHost.manage("create")).details.workerId, "w2");
				const oldIdentity = await legacyHost.identity("w1");
				const predecessor = getSharedLifecycle().fleet!;
				const originalWorker = predecessor.roster.getWorker("w1");
				assert.equal(typeof predecessor.restore, "undefined");
				assert.equal(typeof predecessor.roster.restoreDegraded, "undefined");
				assert.equal(typeof originalWorker.rebindRuntime, "undefined");
				await legacyHost.close("reload");
				const buffered = {
					w1: `[Christina w2] ${handoff}-buffered-from-w1\nsecond line`,
					w2: `${handoff}-buffered-from-w2`,
				};
				// Deliver through both old wakeup callbacks while detached, without
				// relying on the timing of the subprocess stdout and shutdown hooks.
				for (const [id, message] of Object.entries(buffered)) {
					Reflect.get(predecessor.roster.getWorker(id), "hooks").onWakeup(message);
				}
				if (handoff === "parked") {
					legacyHost = await open("reload", true, true, { install: legacyInstall });
					const parked = getSharedLifecycle().lateReload;
					assert.ok(parked && !getSharedLifecycle().fleet);
					assert.deepEqual(parked.notices, Object.entries(buffered).map(([id, message]) => `[Christina ${id}] ${message}`));
					await legacyHost.close("reload");
				}
				let current = await open("reload", true);
				if (handoff === "live") {
					assert.equal(getSharedLifecycle().fleet, predecessor);
					assert.equal(predecessor.roster.getWorker("w1"), originalWorker);
					assert.deepEqual(await current.identity("w1"), oldIdentity, "5477dec reload must not restart the live worker");
				} else {
					assert.equal((await current.identity("w1")).session, oldIdentity.session);
				}
				const unread = async (id: string) => (await current.unread(id)).filter(event => event.message.includes(`${handoff}-buffered`));
				const [w1, w2] = await Promise.all([unread("w1"), unread("w2")]);
				assert.deepEqual(w1.map(({ workerId, message }) => [workerId, message]), [["w1", buffered.w1]]);
				assert.deepEqual(w2.map(({ workerId, message }) => [workerId, message]), [["w2", buffered.w2]]);
				await current.close("reload");
				current = await open("reload", true);
				for (let n = 0; n < 50 && !notices.some(notice => notice.includes(buffered.w2)); n++) await delay(30);
				for (const message of Object.values(buffered)) assert.equal(notices.filter(notice => notice.includes(message)).length, 1);
				assert.deepEqual(await unread("w1"), w1, "modern replay must not import the buffer again");
				assert.deepEqual(await unread("w2"), w2);
				await current.close("quit");
			}
		}
		let host = await open("startup");
		const first = await host.identity("w1");
		const independent = { mode: "print", independent: true, expectInactive: true } as const;
		await (await open("startup", false, false, independent)).close("quit");
		assert.deepEqual(await host.identity("w1"), first, "headless startup and quit cannot detach the TUI owner");
		await assert.rejects(() => host.call("christina_send", { workerId: "w1", message: "/mpep-christina-release-idle bypass" }), /reserved worker command/i);
		assert.equal((await host.manage("create")).details.workerId, "w2");
		const second = await host.identity("w2");
		assert.notEqual(first.pid, second.pid);
		const reports = ["w1", "w2"];
		const receivedReport = (id: string) => notices.some(notice => notice.includes(`[Christina ${id}]`) && notice.includes(`report-${id}`));
		await Promise.all(reports.map(workerId => host.call("christina_send", { workerId, message: `report-${workerId}` })));
		for (let n = 0; n < 100 && !reports.every(receivedReport); n++) await delay(30);
		assert.ok(reports.every(receivedReport), notices.join("\n"));
		await host.manage("release", "w1");
		await assert.rejects(() => host.call("christina_send", { workerId: "w1", message: "must not run" }), /wake/i);

		await host.emit("before_agent_start", { systemPrompt: "test" });
		await host.call("christina_send", { workerId: "w2", message: "during-preflight" });
		await delay(550);
		assert.ok(!notices.some(notice => notice.includes("during-preflight")));
		await host.emit("agent_start");
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("during-preflight")); n++) await delay(30);
		assert.equal(deliveries[notices.findIndex(notice => notice.includes("during-preflight"))]?.triggerTurn, true);
		await host.emit("input");
		await host.call("christina_send", { workerId: "w2", message: "failed-preflight" });
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("failed-preflight")); n++) await delay(30);
		assert.equal(deliveries[notices.findIndex(notice => notice.includes("failed-preflight"))]?.triggerTurn, false);

		await host.call("christina_send", { workerId: "w2", message: "during-reload" });
		await host.close("reload");
		const reloaded = await open("reload", false, false, { deferStart: true });
		await (await open("reload", false, false, independent)).close("quit");
		await (await open("reload", false, false, { independent: true, expectInactive: true })).close("quit");
		// Earlier host hooks can delay the matching runtime's session_start.
		await delay(550);
		assert.ok(!notices.some(notice => notice.includes("during-reload")));
		await reloaded.start();
		host = reloaded;
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("during-reload")); n++) await delay(30);
		assert.ok(notices.some(notice => notice.includes("[Christina w2]") && notice.includes("during-reload")));
		assert.match(await host.summary("w1"), /released/i);
		assert.deepEqual(await host.identity("w2"), second, "hot reload retained the original live process");
		const hotEvents = (await host.unread("w2")).filter(event => event.message.includes("during-reload"));
		assert.equal(hotEvents.length, 1, "a hot replay must not record another event");
		await host.manage("wake", "w1");
		const resumed = await host.identity("w1");
		assert.equal(resumed.session, first.session);
		assert.notEqual(resumed.pid, first.pid);
		await host.call("christina_control", { workerId: "w1", action: "reset" });
		assert.notEqual((await host.identity("w1")).session, first.session);
		assert.deepEqual(await host.identity("w2"), second, "reset must not affect a sibling");
		await host.close("quit");
		host = await open("startup");
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		assert.match(await host.summary("w2"), /released/i);
		assert.deepEqual((await host.unread("w2")).filter(event => event.message.includes("during-reload")), hotEvents);
		const noticesBeforeConsume = notices.length;
		await host.call("christina_status", { workerId: "w2", view: "unread", consumeIds: [hotEvents[0].id] });
		assert.ok(!(await host.unread("w2")).some(event => event.id === hotEvents[0].id));
		assert.equal((await host.manage("create")).details.workerId, "w3");
		assert.deepEqual(notices.slice(noticesBeforeConsume), [], "neither reading nor consuming unread events re-delivers them");
		await host.close("quit");

		// The live prompt wrapper must survive the reload and ignore unrelated agent events.
		const settlePrompt = new Map<string, () => void>();
		const promptSession = Object.create(AgentSession.prototype, {
			sessionManager: { value: managers[1] },
			prompt: {
				configurable: true,
				value: (text: string) => new Promise<void>(resolve => { settlePrompt.set(text, resolve); }),
			},
		});
		host = await open("startup", true, false, { promptSession });
		await host.manage("create");
		const ephemeralW2 = await host.identity("w2");
		const oldPrompt = promptSession.prompt("old preflight");
		await host.close("reload");
		promptSession.prompt = (text: string) => new Promise<void>(resolve => { settlePrompt.set(text, resolve); });
		try {
			host = await open("reload", true, false, { promptSession });
			const newPrompt = promptSession.prompt("new preflight");
			settlePrompt.get("old preflight")!();
			await oldPrompt;
			await host.emit("agent_start");
			await host.emit("agent_settled");
			await host.call("christina_send", { workerId: "w2", message: "overlapping-preflight" });
			await delay(250);
			assert.ok(!notices.some(notice => notice.includes("overlapping-preflight")));
			settlePrompt.get("new preflight")!();
			await newPrompt;
			for (let n = 0; n < 50 && !notices.some(notice => notice.includes("overlapping-preflight")); n++) await delay(30);
			assert.ok(notices.some(notice => notice.includes("overlapping-preflight")));
		} finally { for (const resolve of settlePrompt.values()) resolve(); }

		// An unavailable tool or a failed activation on reload is not a final exit.
		const shuttingDown = getSharedLifecycle().fleet!;
		shuttingDown.hold(["parked-pre-bind-notice"]);
		let confirmStop!: () => void;
		const stopGate = new Promise<void>(resolve => { confirmStop = resolve; });
		const waitForRelease = shuttingDown.waitForRelease.bind(shuttingDown);
		t.mock.method(shuttingDown, "waitForRelease", async (workers: Parameters<typeof waitForRelease>[0]) => {
			await Promise.all([waitForRelease(workers), stopGate]);
		});
		try {
			await host.close("reload");
			host = await open("reload", true, false, {
				failPreBind: true, expectInactive: true, expectWarning: /test pre-bind failure/,
			});
			const parked = getSharedLifecycle().lateReload;
			assert.ok(parked);
			assert.equal(getSharedLifecycle().fleet, undefined, "failed pre-bind must park the retained roster");
			assert.deepEqual(parked.ids, ["w1", "w2"]);
			assert.deepEqual(parked.notices, ["parked-pre-bind-notice"]);

			await host.close("reload");
			host = await open("reload", true, false, {
				deferStart: true, expectInactive: true, expectWarning: /still stopping; use Alt\+R/,
			});
			const deadline = new AbortController();
			try {
				await Promise.race([
					host.start(),
					delay(3_000, undefined, { signal: deadline.signal }).then(() => assert.fail("session_start hung on unconfirmed cleanup")),
				]);
			} finally { deadline.abort(); }
			assert.equal(getSharedLifecycle().fleet, undefined, "unconfirmed stop must not open a second store");
			assert.equal(getSharedLifecycle().lateReload, parked);
			assert.ok(!notices.some(notice => notice.includes("parked-pre-bind-notice")));
			confirmStop();
			await parked.stopped;

			await host.close("reload");
			const interrupted = t.mock.method(FleetSession.prototype, "restore", async () => {
				throw new Error("test uncommitted restoration");
			});
			try {
				host = await open("reload", true, false, { expectInactive: true, expectWarning: /test uncommitted restoration/ });
				assert.deepEqual(getSharedLifecycle().lateReload?.ids, ["w1", "w2"]);
				assert.deepEqual(getSharedLifecycle().lateReload?.notices, ["parked-pre-bind-notice"]);
				assert.ok(!notices.some(notice => notice.includes("parked-pre-bind-notice")));
			} finally { interrupted.mock.restore(); }

			await host.close("reload");
			host = await open("reload", true);
			assert.equal(getSharedLifecycle().lateReload, undefined, "only committed activation consumes the handoff");
			assert.equal((await host.identity("w2")).session, ephemeralW2.session);
			for (let n = 0; n < 50 && !notices.some(notice => notice.includes("parked-pre-bind-notice")); n++) await delay(30);
			assert.equal(notices.filter(notice => notice.includes("parked-pre-bind-notice")).length, 1);
		} finally { confirmStop(); }

		await host.close("reload");
		host = await open("reload", true, true);
		await host.close("reload");
		host = await open("reload", true);
		assert.equal((await host.manage("list")).details.aliveCount, 2);
		assert.equal((await host.identity("w2")).session, ephemeralW2.session);

		// Disable the plugin after parking the ephemeral fleet, then re-enable it.
		await host.close("reload");
		host = await open("reload", true, true);
		await host.close("reload");
		writePluginStates({ "christina-mode": false });
		host = await open("reload", true, false, { expectInactive: true });
		await host.close("reload");
		writePluginStates({ "christina-mode": true });
		host = await open("reload", true);
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		assert.equal((await host.manage("create")).details.workerId, "w2", "purged handoff must not restore old roster membership");
		assert.notEqual((await host.identity("w2")).session, ephemeralW2.session);
		await host.close("quit");

		const persisted = managers[0].getEntries();
		persisted.push(stateEntry(false));
		const startReady = ChristinaWorkerManager.prototype.startReady;
		let hitHandshake!: () => void;
		let releaseHandshake!: () => void;
		const handshakeEntered = new Promise<void>(resolve => { hitHandshake = resolve; });
		const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve; });
		const paused = t.mock.method(ChristinaWorkerManager.prototype, "startReady", async function(this: InstanceType<typeof ChristinaWorkerManager>) {
			hitHandshake();
			await handshakeGate;
			return startReady.call(this);
		});
		try {
			let liveModelId = "session-start-model";
			const sampledModels: string[] = [];
			host = await open("startup", false, false, {
				expectInactive: true,
				readModel: () => {
					sampledModels.push(liveModelId);
					return { provider: "test", id: liveModelId } as ExtensionContext["model"];
				},
			});
			let shortcutModelReads = 0;
			await host.pressShortcut(() => { shortcutModelReads++; });
			liveModelId = "model-at-confirmation";
			host.usePanel("\r");
			await handshakeEntered;
			assert.equal(shortcutModelReads, 0, "activation samples the live runner, not the shortcut snapshot");
			assert.ok(sampledModels.length);
			assert.deepEqual(new Set(sampledModels), new Set(["model-at-confirmation"]));
			await host.close("reload");
			assert.equal(persisted.at(-1)?.data.enabled, false);
			const claimed = await open("reload", false, false, { deferStart: true });
			const starting = claimed.start();
			await claimed.emit("session_tree"); // Pi can remove the christina tool loadout before restore settles.
			releaseHandshake();
			await starting;
			host = claimed;
			assert.equal(paused.mock.callCount(), 1, "only the reloaded binding commits the same activation");
			assert.equal(persisted.at(-1)?.data.enabled, true);
		} finally {
			releaseHandshake();
			paused.mock.restore();
		}
		await host.close("quit");

		const fail = t.mock.method(ChristinaWorkerManager.prototype, "startReady", async () => {
			throw new Error("worker refused test startup");
		});
		try {
			host = await open("startup", false, false, { expectStartupFailure: true });
			assert.equal((await host.manage("list")).details.aliveCount, 0);
			assert.match(await host.summary("w1"), /worker refused test startup/);
			await host.close("reload");
			host = await open("reload");
			assert.equal(fail.mock.callCount(), 1, "a settled, empty hot roster must not restart w1");
			assert.match(await host.summary("w1"), /worker refused test startup/);
		} finally { fail.mock.restore(); }
		await host.call("christina_control", { workerId: "w1", action: "restart" });
		assert.equal((await host.manage("list")).details.aliveCount, 1, "degraded activation leaves recovery tools usable");
		await host.close("quit");

		// Default-on in-flight activation has no explicit state to fall back to.
		// The retired runner must not append false; the new runner must recheck
		// the allowlist after the handshake before committing true.
		persisted.length = 0;
		saveChristinaPreferences({ defaultEnabled: true });
		let entered!: () => void;
		let resume!: () => void;
		const enteredRestore = new Promise<void>(resolve => { entered = resolve; });
		const resumeRestore = new Promise<void>(resolve => { resume = resolve; });
		const restore = t.mock.method(ChristinaWorkerManager.prototype, "startReady", async function (this: InstanceType<typeof ChristinaWorkerManager>) {
			entered();
			await resumeRestore;
			return startReady.call(this);
		});
		try {
			const departing = await open("startup", false, false, { deferStart: true });
			const starting = departing.emit("session_start", { reason: "startup" });
			await enteredRestore;
			await departing.close("reload");
			host = await open("reload", false, false, {
				deferStart: true, expectInactive: true, expectWarning: /Required christina tools are excluded.*christina_control/i,
			});
			const rechecking = host.start();
			host.setToolBlocked(true);
			await host.emit("session_tree");
			resume();
			await Promise.all([starting, rechecking]);
			assert.deepEqual(persisted, [], "neither a stale auto-start nor a newly blocked binding persists a state");
			const parked = getSharedLifecycle().lateReload;
			assert.ok(parked);
			await parked.stopped;
			host.setToolBlocked(false);
			host.enableFromPanel();
			for (let attempt = 0; attempt < 60 && !persisted.length; attempt++) await delay(50);
			assert.deepEqual(persisted, [stateEntry(true)], "only the successful explicit retry commits");
		} finally {
			resume();
			restore.mock.restore();
			saveChristinaPreferences({ defaultEnabled: false });
		}
		await host.close("quit");

		// A competing TUI that missed session_start can use Alt+R after the
		// abandoned watch expires; the timer does not auto-start that TUI.
		persisted.push(stateEntry(false));
		host = await open("startup", false, false, { expectInactive: true });
		await host.close("reload");
		const abandoned = getSharedLifecycle().owner!;
		abandoned.reloadWatch!.finish();
		let now = 0;
		abandoned.reloadWatch = new ReloadWatch(() => releaseForeground(abandoned), 60_000, 60_000, () => now);
		const deferred = await open("startup", false, false, { independent: true, expectInactive: true });
		try {
			assert.equal(getSharedLifecycle().owner, abandoned);
			now = 120_000;
			abandoned.reloadWatch.expireIfDue();
			assert.equal(getSharedLifecycle().owner, undefined);
			await deferred.pressShortcut();
			assert.ok(getSharedLifecycle().owner?.runtime);
			assert.deepEqual(deferred.activeTools(), ["christina_worker", "christina_send", "christina_status", "christina_control", "christina_approval"]);
			deferred.usePanel();
		} finally { await deferred.close("quit"); }

		// Model the newer live SDK's handle-owned overlay capability (not a CLI file probe).
		const prototype = InteractiveMode.prototype;
		const original = Object.getOwnPropertyDescriptor(prototype, "showExtensionCustom")!;
		// This capability inspects the installed implementation. A mock wrapper
		// exposes its trampoline source, not the replacement method body.
		Object.defineProperty(prototype, "showExtensionCustom", { ...original, value() {
			const extensionOverlays = { hide() {} }; extensionOverlays.hide();
		} });
		try {
			host = await open("startup", false, false, { expectInactive: true, customOverlay: true });
			const opening = host.pressShortcut();
			host.usePanel("\x03");
			await opening;
		} finally { Object.defineProperty(prototype, "showExtensionCustom", original); }
	} finally {
		try {
			await shutdown?.();
			await Promise.all(getSharedLifecycle().retiringFleets.values());
		} finally {
			clearInterval(keepAlive);
			restorePiEntry();
			process.argv = previousArgv;
			if (previousRole !== undefined) process.env.MPEP_CHRISTINA_WORKER = previousRole;
			if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousDir;
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}
});
