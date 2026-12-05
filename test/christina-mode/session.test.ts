import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getPiInvocation, setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { isCurrentBranchUnsafeLegacy, readSessionLeaf } from "../../mpep/christina-mode/foreground-session-state.ts";
import { saveChristinaPreferences } from "../../mpep/christina-mode/preferences.ts";
import {
	attachWorkerId,
	CHRISTINA_PROTOCOL_SOURCE,
	CHRISTINA_PROTOCOL_VERSION,
	type ChristinaWakeupBatchEnvelope,
} from "../../mpep/christina-mode/protocol.ts";
import { ReloadWatch } from "../../mpep/christina-mode/reload-watch.ts";
import type { ChristinaUnreadEvent } from "../../mpep/christina-mode/unread-events.ts";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentSession, InteractiveMode, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

function parseWakeupBatch(raw: string): ChristinaWakeupBatchEnvelope {
	const parsed = JSON.parse(raw) as ChristinaWakeupBatchEnvelope;
	assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
	assert.equal(parsed.source, CHRISTINA_PROTOCOL_SOURCE);
	assert.equal(parsed.kind, "wakeup_batch");
	assert.ok(Array.isArray(parsed.events));
	return parsed;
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

test("RPC subprocesses: explicit starts, release/wake, reload ownership and cold reopen", async (t) => {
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
			expectInactive?: boolean; expectWarning?: RegExp;
			failPreBind?: boolean; install?: typeof install; promptSession?: { isIdle: boolean };
			customOverlay?: boolean; readModel?: () => ExtensionContext["model"];
		} = {}) => {
			const warnings: string[] = [];
			const events = new Map<string, (event: object, ctx: ExtensionContext) => Promise<void>>();
			const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> }>();
			let active: string[] = [];
			let failPreBind = false;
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
				setActiveTools: (names: string[]) => { active = names.filter(name => !excludeTool || name !== "christina_control"); },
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
			const call = (name: string, params: object) => tools.get(name)!.execute("test-call", params, undefined, undefined, ctx);
			const manage = (action: string, workerId?: string) => call("christina_worker", { action, ...(workerId ? { workerId } : {}) });
			const roster = async () => {
				const { details } = await manage("list");
				const workers = details.workers as { workerId: string; state: string }[];
				return { aliveCount: details.aliveCount, workers: workers.map(({ workerId, state }) => [workerId, state]) };
			};
			const summary = async (workerId: string) => (await call("christina_status", { workerId, view: "summary" })).content[0].text;
			const identity = async (id: string) => {
				const text = await summary(id);
				const parsed = JSON.parse(text) as {
					protocol: string;
					kind: string;
					ok: boolean;
					data?: { snapshot?: { sessionId?: string; model?: string | null } };
				};
				assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
				assert.equal(parsed.kind, "tool_result");
				assert.equal(parsed.ok, true);
				const session = parsed.data?.snapshot?.sessionId;
				const pid = /^test\/pid-(\d+)$/.exec(parsed.data?.snapshot?.model ?? "")?.[1];
				assert.ok(session && pid, text);
				return { session, pid };
			};
			const unread = async (workerId: string): Promise<ChristinaUnreadEvent[]> => {
				const { content } = await call("christina_status", { workerId, view: "unread" });
				const parsed = JSON.parse(content[0].text) as {
					data: { events: Array<{ id: string; createdAt: number; event?: unknown; chunk?: string }> };
				};
				return parsed.data.events.map((row) => ({
					id: row.id,
					workerId,
					createdAt: row.createdAt,
					message: row.event !== undefined ? JSON.stringify(row.event) : (row.chunk ?? ""),
				}));
			};
			return {
				call, manage, roster, summary, close, identity, start, emit, unread, pressShortcut, usePanel,
				activeTools: () => active,
			};
		};

		const emptyRoster = { aliveCount: 0, workers: [] };
		const releasedPair = { aliveCount: 0, workers: [["w1", "released"], ["w2", "released"]] };
		let host = await open("startup");
		assert.deepEqual(await host.roster(), emptyRoster, "first activation must not allocate or start w1");
		assert.equal((await host.manage("create")).details.workerId, "w1");
		const first = await host.identity("w1");
		const independent = { mode: "print", independent: true, expectInactive: true } as const;
		await (await open("startup", false, false, independent)).close("quit");
		assert.deepEqual(await host.identity("w1"), first, "headless startup and quit cannot detach the TUI owner");
		await assert.rejects(() => host.call("christina_send", { workerId: "w1", message: "/mpep-christina-release-idle bypass" }), /reserved worker command/i);
		assert.equal((await host.manage("create")).details.workerId, "w2");
		const second = await host.identity("w2");
		assert.notEqual(first.pid, second.pid);
		const reports = ["w1", "w2"];
		const completionsFor = (workerId: string) => notices.flatMap(raw => parseWakeupBatch(raw).events)
			.filter(event => event.eventType === "worker_finished" && event.workerId === workerId && event.outputId);
		const receivedReport = (workerId: string) => completionsFor(workerId)[0];
		const readReport = async (workerId: string, outputId: string) => {
			const result = await host.call("christina_status", { workerId, view: "output", outputId });
			return JSON.parse(result.content[0].text).data.untrustedOutput.text;
		};
		await Promise.all(reports.map(workerId => host.call("christina_send", { workerId, message: `report-${workerId}` })));
		for (let n = 0; n < 100 && !reports.every(receivedReport); n++) await delay(30);
		assert.ok(reports.every(receivedReport), notices.join("\n"));
		for (const id of reports) assert.equal(await readReport(id, receivedReport(id)!.outputId!), `report-${id}`);

		// A second normal completion must not slide the deadline; an approval
		// bypasses the window without flushing the low-priority batch early.
		const manager = getSharedLifecycle().fleet!.roster.getWorker("w2");
		const { hooks } = manager as unknown as { hooks: import("../../mpep/christina-mode/worker/types.ts").ChristinaWorkerHooks };
		const noticeStart = notices.length;
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
		try {
			const finish = (summary: string) => hooks.onWakeup({ eventType: "worker_finished", elapsedSeconds: 0,
				hasTextOutput: false, summary, nextActions: [] });
			finish("batch-first");
			t.mock.timers.tick(50);
			finish("batch-second");
			hooks.onWakeup({ eventType: "worker_awaiting_deletion_approval", requestId: "test-priority",
				summary: "urgent-fixture", nextActions: [] });
			t.mock.timers.tick(1);
			assert.deepEqual(notices.slice(noticeStart).map(raw => parseWakeupBatch(raw).events.map(event => event.summary)), [["urgent-fixture"]]);
			t.mock.timers.tick(48);
			assert.equal(notices.length, noticeStart + 1);
			t.mock.timers.tick(1);
			assert.deepEqual(parseWakeupBatch(notices[noticeStart + 1]).events.map(event => event.summary), ["batch-first", "batch-second"]);
		} finally { t.mock.timers.reset(); }

		await host.manage("release", "w1");
		await assert.rejects(() => host.call("christina_send", { workerId: "w1", message: "must not run" }), /wake/i);

		await host.emit("before_agent_start", { systemPrompt: "test" });
		const beforePreflight = completionsFor("w2").length;
		await host.call("christina_send", { workerId: "w2", message: "during-preflight" });
		await delay(550);
		assert.equal(completionsFor("w2").length, beforePreflight);
		await host.emit("agent_start");
		for (let n = 0; n < 50 && completionsFor("w2").length === beforePreflight; n++) await delay(30);
		assert.equal(deliveries.at(-1)?.triggerTurn, true);
		assert.equal(await readReport("w2", completionsFor("w2").at(-1)!.outputId!), "during-preflight");
		await host.emit("input");
		const beforeFailed = completionsFor("w2").length;
		await host.call("christina_send", { workerId: "w2", message: "failed-preflight" });
		for (let n = 0; n < 50 && completionsFor("w2").length === beforeFailed; n++) await delay(30);
		assert.equal(deliveries.at(-1)?.triggerTurn, false);
		assert.equal(await readReport("w2", completionsFor("w2").at(-1)!.outputId!), "failed-preflight");

		const beforeReload = completionsFor("w2").length;
		await host.call("christina_send", { workerId: "w2", message: "during-reload" });
		await host.close("reload");
		const reloaded = await open("reload", false, false, { deferStart: true });
		await (await open("reload", false, false, independent)).close("quit");
		await (await open("reload", false, false, { independent: true, expectInactive: true })).close("quit");
		await delay(550);
		assert.equal(completionsFor("w2").length, beforeReload);
		await reloaded.start();
		host = reloaded;
		for (let n = 0; n < 50 && completionsFor("w2").length === beforeReload; n++) await delay(30);
		const hotOutputId = completionsFor("w2").at(-1)!.outputId!;
		assert.equal(await readReport("w2", hotOutputId), "during-reload");
		assert.match(await host.summary("w1"), /released/i);
		assert.deepEqual(await host.identity("w2"), second, "hot reload retained the original live process");
		const hotEvents = (await host.unread("w2")).filter(event => event.message.includes(hotOutputId));
		assert.equal(hotEvents.length, 1, "a hot replay must not record another event");
		await host.manage("wake", "w1");
		const resumed = await host.identity("w1");
		assert.equal(resumed.session, first.session);
		assert.notEqual(resumed.pid, first.pid);
		await host.call("christina_control", { workerId: "w1", action: "reset" });
		assert.notEqual((await host.identity("w1")).session, first.session);
		assert.deepEqual(await host.identity("w2"), second, "reset must not affect a sibling");
		await host.manage("release", "w1");

		// Foreground compaction holds delivery even after a worker's notice becomes durable.
		await host.emit("session_before_compact");
		await host.call("christina_send", { workerId: "w2", message: "before-last-release" });
		const readLastReport = async () => (await host.unread("w2")).filter(event => {
			const payload = JSON.parse(event.message);
			return payload.eventType === "worker_finished" && payload.outputId && !completionsFor("w2").some(notice => notice.outputId === payload.outputId);
		});
		let lastReport = await readLastReport();
		for (let n = 0; n < 50 && !lastReport.length; n++) {
			await delay(30);
			lastReport = await readLastReport();
		}
		assert.equal(lastReport.length, 1);
		const lastOutputId = JSON.parse(lastReport[0].message).outputId;
		const exactUnreadReport = async () => (await host.unread("w2")).filter(event => event.message.includes(lastOutputId));
		const deliveredLastReport = () => completionsFor("w2").filter(event => event.outputId === lastOutputId);
		assert.equal(deliveredLastReport().length, 0);
		// The report is durable before the worker's idle probe finishes. Retry
		// only the pre-dispatch busy refusal; release must still enforce it.
		for (let attempt = 0; ; attempt++) {
			try {
				assert.equal((await host.manage("release", "w2")).details.aliveCount, 0);
				break;
			} catch (error) {
				if (attempt >= 50 || !(error instanceof Error) || !error.message.includes("Worker has active, queued, or pending work")) throw error;
				await delay(30);
			}
		}
		assert.deepEqual(await host.roster(), releasedPair);
		assert.deepEqual(await exactUnreadReport(), lastReport);
		assert.equal(await readReport("w2", lastOutputId), "before-last-release");
		assert.equal(deliveredLastReport().length, 0);
		await host.emit("session_compact_failed"); // Clear the hold without emitting an unrelated success reminder.
		for (let n = 0; n < 50 && !deliveredLastReport().length; n++) await delay(30);
		assert.equal(deliveredLastReport().length, 1, "releasing the last worker must not discard its pending notice");

		await host.close("reload");
		host = await open("reload");
		assert.deepEqual(await host.roster(), releasedPair, "retained reload must keep zero live workers");
		assert.deepEqual(await exactUnreadReport(), lastReport);
		assert.equal(await readReport("w2", lastOutputId), "before-last-release");
		await host.close("quit");
		host = await open("startup");
		assert.deepEqual(await host.roster(), releasedPair, "cold reopen must not start archived workers");
		assert.deepEqual(await exactUnreadReport(), lastReport);
		assert.equal(await readReport("w2", lastOutputId), "before-last-release");
		assert.deepEqual((await host.unread("w2")).filter(event => event.message.includes(hotOutputId)), hotEvents);
		const noticesBeforeConsume = notices.length;
		await host.call("christina_status", { workerId: "w2", view: "unread", consumeIds: [hotEvents[0].id] });
		assert.ok(!(await host.unread("w2")).some(event => event.id === hotEvents[0].id));
		assert.deepEqual(notices.slice(noticesBeforeConsume), [], "neither reading nor consuming unread events re-delivers them");
		await host.manage("wake", "w2");
		assert.equal((await host.identity("w2")).session, second.session);
		assert.equal((await host.manage("release", "w2")).details.aliveCount, 0, "last release also works after an explicit wake");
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
		assert.equal((await host.manage("create")).details.workerId, "w1");
		const ephemeralW1 = await host.identity("w1");
		assert.equal((await host.manage("create")).details.workerId, "w2");
		const ephemeralW2 = await host.identity("w2");
		const oldPrompt = promptSession.prompt("old preflight");
		await host.close("reload");
		promptSession.prompt = (text: string) => new Promise<void>(resolve => { settlePrompt.set(text, resolve); });
		try {
			host = await open("reload", true, false, { promptSession });
			assert.deepEqual(await host.identity("w1"), ephemeralW1);
			assert.deepEqual(await host.identity("w2"), ephemeralW2, "a retained reload keeps both original worker processes");
			const newPrompt = promptSession.prompt("new preflight");
			settlePrompt.get("old preflight")!();
			await oldPrompt;
			await host.emit("agent_start");
			await host.emit("agent_settled");
			const beforeOverlap = completionsFor("w2").length;
			await host.call("christina_send", { workerId: "w2", message: "overlapping-preflight" });
			await delay(250);
			assert.equal(completionsFor("w2").length, beforeOverlap);
			settlePrompt.get("new preflight")!();
			await newPrompt;
			for (let n = 0; n < 50 && completionsFor("w2").length === beforeOverlap; n++) await delay(30);
			assert.equal(await readReport("w2", completionsFor("w2").at(-1)!.outputId!), "overlapping-preflight");
		} finally { for (const resolve of settlePrompt.values()) resolve(); }

		// An unavailable tool or a failed activation on reload is not a final exit.
		const shuttingDown = getSharedLifecycle().fleet!;
		const parkedNotice = attachWorkerId("w1", {
			eventType: "worker_finished",
			elapsedSeconds: 1,
			hasTextOutput: false,
			summary: "parked-pre-bind-notice",
			nextActions: [{ tool: "christina_status", args: { workerId: "w1", view: "tree" } }],
		});
		shuttingDown.hold([parkedNotice]);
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
			assert.deepEqual(parked.notices, [parkedNotice]);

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
			host = await open("reload", true);
			assert.equal(getSharedLifecycle().lateReload, undefined, "only committed activation consumes the handoff");
			assert.deepEqual(await host.roster(), releasedPair, "parked handoff reopens archives without launching workers");
			const replayed = () => notices.flatMap(raw => parseWakeupBatch(raw).events).filter(event =>
				"summary" in event && event.summary === parkedNotice.summary,
			);
			for (let n = 0; n < 50 && !replayed().length; n++) await delay(30);
			assert.deepEqual(replayed(), [parkedNotice], "the parked notice is replayed once, with its structured payload intact");
			await host.manage("wake", "w2");
			assert.equal((await host.identity("w2")).session, ephemeralW2.session);
		} finally { confirmStop(); }

		await host.close("reload");
		host = await open("reload", true, true);
		await host.close("reload");
		host = await open("reload", true);
		assert.deepEqual(await host.roster(), releasedPair, "a blocked tool loadout must not cause a worker to restart on retry");
		await host.manage("wake", "w2");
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
		assert.deepEqual(await host.roster(), emptyRoster, "re-enabling must not restore membership from the purged ephemeral handoff");
		assert.equal((await host.manage("create")).details.workerId, "w1");
		assert.notEqual((await host.identity("w1")).session, ephemeralW1.session);
		await host.close("quit");

		const persisted = managers[0].getEntries();
		persisted.push(stateEntry(false));
		const starts = t.mock.method(ChristinaWorkerManager.prototype, "startReady");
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
			const opening = host.pressShortcut(() => { shortcutModelReads++; });
			host.usePanel("\r");
			await opening;
			for (let n = 0; n < 50 && !persisted.at(-1)?.data.enabled; n++) await delay(30);
			assert.equal(persisted.at(-1)?.data.enabled, true);
			assert.deepEqual(await host.roster(), { aliveCount: 0, workers: [...releasedPair.workers, ["w3", "released"]] });
			assert.equal(starts.mock.callCount(), 0, "manual activation must commit without a worker handshake");

			liveModelId = "model-at-wake";
			sampledModels.length = 0;
			await host.manage("wake", "w1");
			assert.equal(shortcutModelReads, 0, "explicit wake uses the live runner, not the shortcut snapshot");
			assert.deepEqual(new Set(sampledModels), new Set(["model-at-wake"]));
			assert.equal(starts.mock.callCount(), 1);
			await host.close("quit");

			persisted.length = 0;
			saveChristinaPreferences({ defaultEnabled: true });
			host = await open("startup");
			const releasedArchive = { aliveCount: 0, workers: [...releasedPair.workers, ["w3", "released"]] };
			assert.deepEqual(await host.roster(), releasedArchive);
			assert.deepEqual(persisted, [stateEntry(true)]);
			await host.close("reload");
			host = await open("reload");
			assert.deepEqual(await host.roster(), releasedArchive);
			assert.equal(starts.mock.callCount(), 1, "default activation and its reload must not call startReady");
		} finally {
			starts.mock.restore();
			saveChristinaPreferences({ defaultEnabled: false });
		}

		const fail = t.mock.method(ChristinaWorkerManager.prototype, "startReady", async () => {
			throw new Error("worker refused test startup");
		});
		try {
			await assert.rejects(() => host.manage("wake", "w1"), /worker refused test startup/);
			assert.match(await host.summary("w1"), /worker refused test startup/);
			await host.close("reload");
			host = await open("reload");
			assert.equal((await host.roster()).aliveCount, 0);
			assert.equal(fail.mock.callCount(), 1, "reload must not retry a failed explicit launch");
			assert.match(await host.summary("w1"), /worker refused test startup/);
		} finally { fail.mock.restore(); }
		await host.call("christina_control", { workerId: "w1", action: "restart" });
		assert.equal((await host.roster()).aliveCount, 1, "explicit recovery remains available after launch failure");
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
