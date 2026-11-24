import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getPiInvocation } from "../../mpep/relay-mode/rpc-client.ts";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Load the actual predecessor modules alongside the current ones, with their
// original working-copy paths for shared imports and import.meta.url.
async function loadPredecessor(): Promise<(api: ExtensionAPI) => void> {
	const root = new URL("../../", import.meta.url);
	const relay = new URL("mpep/relay-mode/", root).href;
	const revision = "5477dec";
	const query = `?revision=${revision}`;
	const entry = `${relay}index.ts${query}`;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === entry) return { url: entry, shortCircuit: true };
			if (context.parentURL?.endsWith(query) && specifier.startsWith(".")) {
				const target = new URL(specifier, context.parentURL).href;
				if (target.startsWith(relay)) return { url: `${target}${query}`, shortCircuit: true };
			}
			return next(specifier, context);
		},
		load(url, context, next) {
			if (!url.startsWith(relay) || !url.endsWith(query)) return next(url, context);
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

test("RPC subprocesses: release/wake, isolated reload ownership, degraded start and cold reopen", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-session-test-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousArgv = process.argv;
	const previousRole = process.env.MPEP_RELAY_WORKER;
	delete process.env.MPEP_RELAY_WORKER;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.argv = [process.execPath, fileURLToPath(new URL("./fixtures/rpc-worker.mjs", import.meta.url))];
	const keepAlive = setInterval(() => {}, 1000); // Idle RPC pipes are deliberately unreferenced.
	let shutdown: (() => Promise<void>) | undefined;
	try {
		const { default: install } = await import("../../mpep/relay-mode/index.ts");
		const { RelayWorkerManager } = await import("../../mpep/relay-mode/worker/index.ts");
		const { FleetSession } = await import("../../mpep/relay-mode/fleet-session.ts");
		const { getSharedLifecycle } = await import("../../mpep/relay-mode/foreground-lifecycle.ts");
		const { writePluginStates } = await import("../../mpep/manager/preferences.ts");
		const notices: string[] = [];
		const deliveries: { triggerTurn: boolean }[] = [];
		const stateEntry = (enabled: boolean) => ({ type: "custom", customType: "mpep-relay-mode-state", data: { enabled } });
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
		} = {}) => {
			const warnings: string[] = [];
			const events = new Map<string, (event: object, ctx: ExtensionContext) => Promise<void>>();
			const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> }>();
			let active: string[] = [];
			let failPreBind = false;
			let panel: { handleInput(data: string): void } | undefined;
			let shortcut: ((ctx: ExtensionContext) => void) | undefined;
			const sessionManager = options.independent ? newManager(ephemeral) : managers[Number(ephemeral)];
			const api = {
				on: (name: string, listener: (event: object, ctx: ExtensionContext) => Promise<void>) => events.set(name, listener),
				registerShortcut: (_key: string, { handler }: { handler: (ctx: ExtensionContext) => void }) => { shortcut = handler; },
				registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<never> }) => tools.set(tool.name, tool),
				getActiveTools: () => {
					if (failPreBind) { failPreBind = false; throw new Error("test pre-bind failure"); }
					return active;
				},
				setActiveTools: (names: string[]) => { active = names.filter(name => !excludeTool || name !== "relay_control"); },
				sendMessage: (message: { content: string }, options: { triggerTurn: boolean }) => {
					notices.push(message.content);
					deliveries.push(options);
				},
				appendEntry: (_type: string, { enabled }: { enabled: boolean }) => sessionManager.getEntries().push(stateEntry(enabled)),
			};
			const ctx = {
				hasUI: options.mode !== "print", mode: options.mode ?? "tui", cwd: dir,
				isIdle: () => options.promptSession?.isIdle ?? true,
				ui: {
					notify: (message: string) => warnings.push(message), theme: {},
					setWidget: (name: string, factory?: (tui: unknown) => void) => {
						if (name === "mpep-relay-mode-tui-probe") factory?.({
							terminal: { rows: 30 }, requestRender() {},
							showOverlay(component: typeof panel) { panel = component; return { hide() {} }; },
						});
					},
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
			const enableFromPanel = () => {
				shortcut!(ctx);
				assert.ok(panel);
				panel.handleInput("\r");
			};
			const call = (name: string, params: object) => tools.get(name)!.execute("test-call", params, undefined, undefined, ctx);
			const manage = (action: string, workerId?: string) => call("relay_worker", { action, ...(workerId ? { workerId } : {}) });
			const summary = async (workerId: string) => (await call("relay_status", { workerId, view: "summary" })).content[0].text;
			const identity = async (id: string) => {
				const text = await summary(id);
				const session = /Session ID: ([^\n]+)/.exec(text)?.[1];
				const pid = /Model: test\/pid-(\d+)/.exec(text)?.[1];
				assert.ok(session && pid, text);
				return { session, pid };
			};
			return { call, manage, summary, close, identity, start, emit, enableFromPanel };
		};

		let host = await open("startup", false, false, { install: await loadPredecessor() });
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		const oldIdentity = await host.identity("w1");
		const predecessor = getSharedLifecycle().fleet!;
		const originalWorker = predecessor.roster.getWorker("w1");
		assert.equal(typeof predecessor.restore, "undefined");
		assert.equal(typeof predecessor.roster.restoreDegraded, "undefined");
		assert.equal(typeof originalWorker.rebindRuntime, "undefined");
		await host.close("reload");
		host = await open("reload");
		assert.equal(getSharedLifecycle().fleet, predecessor);
		assert.equal(predecessor.roster.getWorker("w1"), originalWorker);
		assert.deepEqual(await host.identity("w1"), oldIdentity, "5477dec reload must not restart the live worker");
		await host.call("relay_send", { workerId: "w1", message: "baseline-hot-notice" });
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("baseline-hot-notice")); n++) await delay(30);
		assert.equal(notices.filter(notice => notice.includes("baseline-hot-notice")).length, 1);
		await host.close("quit");
		host = await open("startup");
		const first = await host.identity("w1");
		const independent = { mode: "print", independent: true, expectInactive: true } as const;
		await (await open("startup", false, false, independent)).close("quit");
		assert.deepEqual(await host.identity("w1"), first, "headless startup and quit cannot detach the TUI owner");
		await assert.rejects(() => host.call("relay_send", { workerId: "w1", message: "/mpep-relay-release-idle bypass" }), /reserved worker command/i);
		assert.equal((await host.manage("create")).details.workerId, "w2");
		const second = await host.identity("w2");
		assert.notEqual(first.pid, second.pid);
		await Promise.all(["w1", "w2"].map(workerId => host.call("relay_send", { workerId, message: `report-${workerId}` })));
		for (let n = 0; n < 100 && !["w1", "w2"].every(id => notices.some(notice => notice.includes(`[Relay ${id}]`))); n++) await delay(30);
		for (const id of ["w1", "w2"]) assert.ok(notices.some(notice => notice.includes(`[Relay ${id}]`) && notice.includes(`report-${id}`)), notices.join("\n"));
		await host.manage("release", "w1");
		await assert.rejects(() => host.call("relay_send", { workerId: "w1", message: "must not run" }), /wake/i);

		await host.emit("before_agent_start", { systemPrompt: "test" });
		await host.call("relay_send", { workerId: "w2", message: "during-preflight" });
		await delay(550);
		assert.ok(!notices.some(notice => notice.includes("during-preflight")));
		await host.emit("agent_start");
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("during-preflight")); n++) await delay(30);
		assert.equal(deliveries[notices.findIndex(notice => notice.includes("during-preflight"))]?.triggerTurn, true);
		await host.emit("input");
		await host.call("relay_send", { workerId: "w2", message: "failed-preflight" });
		for (let n = 0; n < 50 && !notices.some(notice => notice.includes("failed-preflight")); n++) await delay(30);
		assert.equal(deliveries[notices.findIndex(notice => notice.includes("failed-preflight"))]?.triggerTurn, false);

		await host.call("relay_send", { workerId: "w2", message: "during-reload" });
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
		assert.ok(notices.some(notice => notice.includes("[Relay w2]") && notice.includes("during-reload")));
		assert.match(await host.summary("w1"), /released/i);
		assert.deepEqual(await host.identity("w2"), second, "hot reload retained the original live process");
		await host.manage("wake", "w1");
		const resumed = await host.identity("w1");
		assert.equal(resumed.session, first.session);
		assert.notEqual(resumed.pid, first.pid);
		await host.call("relay_control", { workerId: "w1", action: "reset" });
		assert.notEqual((await host.identity("w1")).session, first.session);
		assert.deepEqual(await host.identity("w2"), second, "reset must not affect a sibling");
		await host.close("quit");
		host = await open("startup");
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		assert.match(await host.summary("w2"), /released/i);
		assert.equal((await host.manage("create")).details.workerId, "w3");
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
		const newPrompt = promptSession.prompt("new preflight");
		try {
			host = await open("reload", true, false, { promptSession });
			settlePrompt.get("old preflight")!();
			await oldPrompt;
			await host.emit("agent_start");
			await host.emit("agent_settled");
			await host.call("relay_send", { workerId: "w2", message: "overlapping-preflight" });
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
				deferStart: true, expectInactive: true, expectWarning: /still stopping/,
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
		writePluginStates({ "relay-mode": false });
		host = await open("reload", true, false, { expectInactive: true });
		await host.close("reload");
		writePluginStates({ "relay-mode": true });
		host = await open("reload", true);
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		assert.equal((await host.manage("create")).details.workerId, "w2", "purged handoff must not restore old roster membership");
		assert.notEqual((await host.identity("w2")).session, ephemeralW2.session);
		await host.close("quit");

		const persisted = managers[0].getEntries();
		persisted.push(stateEntry(false));
		const startReady = RelayWorkerManager.prototype.startReady;
		let hitHandshake!: () => void;
		let releaseHandshake!: () => void;
		const handshakeEntered = new Promise<void>(resolve => { hitHandshake = resolve; });
		const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve; });
		const paused = t.mock.method(RelayWorkerManager.prototype, "startReady", async function(this: InstanceType<typeof RelayWorkerManager>) {
			hitHandshake();
			await handshakeGate;
			return startReady.call(this);
		});
		try {
			host = await open("startup", false, false, { expectInactive: true });
			host.enableFromPanel();
			await handshakeEntered;
			await host.close("reload");
			assert.equal(persisted.at(-1)?.data.enabled, false);
			const claimed = await open("reload", false, false, { deferStart: true });
			const starting = claimed.start();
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

		const fail = t.mock.method(RelayWorkerManager.prototype, "startReady", async () => {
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
		await host.call("relay_control", { workerId: "w1", action: "restart" });
		assert.equal((await host.manage("list")).details.aliveCount, 1, "degraded activation leaves recovery tools usable");
	} finally {
		try { await shutdown?.(); } finally {
			clearInterval(keepAlive);
			process.argv = previousArgv;
			if (previousRole !== undefined) process.env.MPEP_RELAY_WORKER = previousRole;
			if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousDir;
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
