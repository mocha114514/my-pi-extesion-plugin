import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

const baseline = "5477dec6ce39a38ca530412891598b3ab8e9bb36";
const root = new URL("../../", import.meta.url);
const relay = new URL("mpep/relay-mode/", root);
const tag = `?upgrade-from=${baseline}`;

/** Load the actual previous implementation into a separate ESM identity, without
 * checking out, modifying, or copying any part of the developer's worktree. Both
 * generations share the real Pi SDK and the same process-wide ownership slots.
 */
async function loadBaseline(): Promise<ExtensionFactory> {
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			const found = next(specifier, context);
			if (context.parentURL?.endsWith(tag) && found.url.startsWith(relay.href) && !found.url.includes("?")) {
				return { ...found, url: found.url + tag };
			}
			return found;
		},
		load(url, context, next) {
			if (!url.startsWith(relay.href) || !url.endsWith(tag)) return next(url, context);
			const relative = url.slice(root.href.length, -tag.length);
			const source = execFileSync("git", ["show", `${baseline}:${relative}`], {
				cwd: fileURLToPath(root), encoding: "utf8", windowsHide: true,
			});
			return { shortCircuit: true, format: "module-typescript", source };
		},
	});
	try { return (await import(new URL(`index.ts${tag}`, relay).href)).default; }
	finally { hooks.deregister(); }
}

test("Pi SDK reload takes over live archived slots from the actual 5477dec plugin", { timeout: 90_000 }, async (t) => {
	try {
		execFileSync("git", ["cat-file", "-e", `${baseline}:mpep/relay-mode/index.ts`], {
			cwd: fileURLToPath(root), stdio: "ignore", windowsHide: true,
		});
	} catch {
		t.skip("The Git baseline is not available in this source distribution.");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "relay-sdk-upgrade-"));
	const savedArgv = process.argv;
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const offline = process.env.PI_OFFLINE;
	const workerRole = process.env.MPEP_RELAY_WORKER;
	const keepAlive = setInterval(() => {}, 1_000);
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	delete process.env.MPEP_RELAY_WORKER;
	process.argv = [process.execPath, fileURLToPath(new URL("./fixtures/rpc-worker.mjs", import.meta.url))];
	let close: (() => Promise<void>) | undefined;
	try {
		const { createAgentSession, DefaultResourceLoader, SessionManager } = await import("@earendil-works/pi-coding-agent");
		let install = await loadBaseline();
		const loader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true,
			noThemes: true, noContextFiles: true, extensionFactories: [pi => install(pi)],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const sessionManager = SessionManager.create(dir, dir);
		sessionManager.appendCustomEntry("mpep-relay-mode-state", { enabled: true });
		const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager });
		close = async () => {
			try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { session.dispose(); }
		};
		const errors: string[] = [];
		const notices: string[] = [];
		await session.bindExtensions({
			mode: "tui", uiContext: { setWidget() {}, notify(message: string) { notices.push(message); } } as unknown as ExtensionUIContext,
			onError: error => errors.push(`${error.event}: ${error.error}`),
		});
		const call = async (name: string, args: Record<string, unknown>) => {
			const runner = session.extensionRunner;
			const definition = runner.getToolDefinition(name);
			assert.ok(definition && session.getActiveToolNames().includes(name), `Expected active tool ${name}: ${[...errors, ...notices].join("; ")}`);
			const result = await definition.execute("upgrade-check", args, undefined, undefined, runner.createContext());
			return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
		};
		const slot = async (id: string) => {
			const text = await call("relay_status", { workerId: id, view: "summary" });
			const sessionId = /^Session ID: (.+)$/m.exec(text)?.[1];
			const writer = /Model: test\/pid-(\d+)/.exec(text)?.[1];
			assert.ok(sessionId && writer, text);
			return { sessionId, writer };
		};
		await call("relay_worker", { action: "create" });
		const before = await Promise.all([slot("w1"), slot("w2")]);
		assert.notEqual(before[0].sessionId, before[1].sessionId);
		const oldRunner = session.extensionRunner;
		install = (await import("../../mpep/relay-mode/index.ts")).default;
		await session.reload();
		assert.notEqual(session.extensionRunner, oldRunner, "the host really replaced the extension runner");
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.deepEqual(errors, []);
		const after = await Promise.all([slot("w1"), slot("w2")]);
		assert.deepEqual(after.map(slot => slot.sessionId), before.map(slot => slot.sessionId));
		// A compatibility handoff may preserve a writer or replace it after a
		// confirmed stop. It must not lose its transcript or leave two writers.
		for (const [i, prior] of before.entries()) {
			if (after[i].writer !== prior.writer) assert.throws(() => process.kill(Number(prior.writer), 0), { code: "ESRCH" });
		}
		assert.match(await call("relay_worker", { action: "list" }), /w2/);
		await assert.rejects(call("relay_status", { workerId: "w2", view: "tree" }), /previous relay runtime.*tree provenance/i);
		await assert.rejects(call("relay_worker", { workerId: "w2", action: "release" }), /cannot prove managed release/i);
		assert.deepEqual(await slot("w2"), after[1], "unsupported proofs do not disturb the old writer");
		await call("relay_control", { workerId: "w2", action: "restart" });
		const upgraded = await slot("w2");
		assert.equal(upgraded.sessionId, before[1].sessionId, "explicit upgrade reopens the original archive");
		assert.notEqual(upgraded.writer, after[1].writer);
		assert.throws(() => process.kill(Number(after[1].writer), 0), { code: "ESRCH" });
		assert.deepEqual(await slot("w1"), after[0], "upgrading one slot never replaces its peer");
		await call("relay_worker", { workerId: "w2", action: "release" });
		await call("relay_worker", { workerId: "w2", action: "wake" });
		assert.equal((await slot("w2")).sessionId, upgraded.sessionId);
	} finally {
		try { await close?.(); }
		finally {
			clearInterval(keepAlive);
			process.argv = savedArgv;
			for (const [key, value] of [["PI_CODING_AGENT_DIR", agentDir], ["PI_OFFLINE", offline], ["MPEP_RELAY_WORKER", workerRole]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
