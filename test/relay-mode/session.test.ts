import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getPiInvocation } from "../../mpep/relay-mode/rpc-client.ts";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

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

test("RPC subprocesses: release/wake, attributed notices, hot handoff and cold reopen", async () => {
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
		const notices: string[] = [];
		const warnings: string[] = [];
		const open = async (reason: string, ephemeral = false, excludeTool = false) => {
			warnings.length = 0;
			const events = new Map<string, (event: object, ctx: ExtensionContext) => Promise<void>>();
			const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> }>();
			let active: string[] = [];
			const api = {
				on: (name: string, listener: (event: object, ctx: ExtensionContext) => Promise<void>) => events.set(name, listener),
				registerShortcut() {},
				registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<never> }) => tools.set(tool.name, tool),
				getActiveTools: () => active,
				setActiveTools: (names: string[]) => { active = names.filter(name => !excludeTool || name !== "relay_control"); },
				sendMessage: (message: { content: string }) => notices.push(message.content),
			};
			const ctx = {
				hasUI: true, mode: "tui", cwd: dir,
				ui: { setWidget() {}, notify: (message: string) => warnings.push(message) },
				sessionManager: {
					getSessionId: () => ephemeral ? "ephemeral-test" : "integration",
					getSessionFile: () => ephemeral ? undefined : join(dir, "foreground.jsonl"),
					getEntries: () => [{ type: "custom", customType: "mpep-relay-mode-state", data: { enabled: true } }],
				},
			} as unknown as ExtensionContext;
			install(api as unknown as ExtensionAPI);
			const close = (reason: string) => events.get("session_shutdown")!({ reason }, ctx);
			shutdown = () => close("quit");
			await events.get("session_start")!({ reason }, ctx);
			if (excludeTool) {
				assert.match(warnings.join("\n"), /required tools are excluded/);
				assert.equal(active.length, 0);
			} else {
				assert.equal(warnings.length, 0, warnings.join("\n"));
				assert.equal(active.length, 5);
			}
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
			return { call, manage, summary, close, identity };
		};

		let host = await open("startup");
		assert.equal((await host.manage("list")).details.aliveCount, 1);
		const first = await host.identity("w1");
		await assert.rejects(() => host.call("relay_send", { workerId: "w1", message: "/mpep-relay-release-idle bypass" }), /reserved worker command/i);
		assert.equal((await host.manage("create")).details.workerId, "w2");
		const second = await host.identity("w2");
		assert.notEqual(first.pid, second.pid);
		await Promise.all(["w1", "w2"].map(workerId => host.call("relay_send", { workerId, message: `report-${workerId}` })));
		for (let n = 0; n < 100 && !["w1", "w2"].every(id => notices.some(notice => notice.includes(`[Relay ${id}]`))); n++) await delay(30);
		for (const id of ["w1", "w2"]) assert.ok(notices.some(notice => notice.includes(`[Relay ${id}]`) && notice.includes(`report-${id}`)), notices.join("\n"));
		await host.manage("release", "w1");
		await assert.rejects(() => host.call("relay_send", { workerId: "w1", message: "must not run" }), /wake/i);

		await host.call("relay_send", { workerId: "w2", message: "during-reload" });
		await host.close("reload");
		// Allow agent_settled confirmation to arrive while neither front end is bound.
		await delay(550);
		assert.ok(!notices.some(notice => notice.includes("during-reload")));
		host = await open("reload");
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

		// An unavailable tool on an intermediate hot reload is not a final exit.
		host = await open("startup", true);
		await host.manage("create");
		const ephemeralW2 = await host.identity("w2");
		await host.close("reload");
		host = await open("reload", true, true);
		await host.close("reload");
		host = await open("reload", true);
		assert.equal((await host.manage("list")).details.aliveCount, 2);
		assert.equal((await host.identity("w2")).session, ephemeralW2.session);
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
