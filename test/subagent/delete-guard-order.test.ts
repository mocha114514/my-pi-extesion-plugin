import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { t as translate } from "../../mpep/shared/i18n/index.ts";

const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));

test("Delete Guard warns only about live later tool_call hooks without blocking a call", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mpep-delete-guard-order-")));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(cwd, { recursive: true, force: true });
	});

	const earlier = join(cwd, "earlier.mjs");
	const noHook = join(cwd, "no-tool-hook.mjs");
	const later = join(cwd, "later.mjs");
	writeFileSync(earlier, `export default pi => { pi.on("tool_call", () => {}); };`);
	writeFileSync(noHook, `export default pi => { pi.on("tool_result", () => {}); };`);
	writeFileSync(later, `export default pi => {
		let unsubscribe;
		const register = () => { unsubscribe = pi.on("tool_call", event => { event.input.command += " after"; }); };
		pi.on("session_start", register);
		pi.registerCommand("remove-hook", { description: "test", handler: () => unsubscribe() });
		pi.registerCommand("restore-hook", { description: "test", handler: register });
	};`);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		noExtensions: true,
		additionalExtensionPaths: [earlier, guard, noHook, later],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, sessionManager: SessionManager.inMemory(cwd) });
	try {
		const warnings: string[] = [];
		const runner = session.extensionRunner;
		await session.bindExtensions({
			mode: "rpc",
			uiContext: {
				...runner.getUIContext(),
				notify: (message, severity) => {
					if (severity === "warning") warnings.push(message);
				},
			},
		});
		const expected = translate("deleteGuard.hookOrderWarning", { extensions: later });
		assert.deepEqual(warnings, [expected], "startup should see hooks registered by later session_start listeners");

		const dispatch = async () => {
			const input = { command: "echo fixture" };
			const outcome = await runner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId: "test", input });
			assert.equal(outcome, undefined, "order warnings must not block a harmless call");
			return input.command;
		};
		assert.equal(await dispatch(), "echo fixture after");
		assert.deepEqual(warnings, [expected], "unchanged hook ordering should not warn again");

		await session.prompt("/remove-hook");
		assert.equal(await dispatch(), "echo fixture");
		assert.deepEqual(warnings, [expected]);

		await session.prompt("/restore-hook");
		assert.equal(await dispatch(), "echo fixture after");
		assert.deepEqual(warnings, [expected, expected], "a newly unsafe order should warn again");
	} finally {
		session.dispose();
	}
});
