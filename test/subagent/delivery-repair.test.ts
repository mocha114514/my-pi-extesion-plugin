import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ThemeColor } from "@earendil-works/pi-coding-agent";
import extension from "../../mpep/subagent/index.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { renderSubagentResult } from "../../mpep/subagent/render.ts";
import { finalizeOutcome, TOKEN_LIMIT_NOTICE } from "../../mpep/subagent/result-delivery.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

const theme = { fg: (_color: ThemeColor, text: string) => text, bold: (text: string) => text };

test("mailbox payload remains native JSON alongside error and length metadata", () => {
	const output = JSON.stringify({ findings: ["verified", "partial"] }, null, 2);
	const result = finalizeOutcome({ output: "raw prose", problem: "failed after submitting", truncated: true },
		{ state: "submitted", output }, 12);
	assert.deepEqual(result, { output, lastError: "failed after submitting", outputTruncated: true, runEndedAt: 12 });
	assert.deepEqual(JSON.parse(result.output!), { findings: ["verified", "partial"] });
});

test("Pi SDK marks interrupted checks as actual tool errors and direct dispose retires only its runner", async t => {
	const opened: { session: Awaited<ReturnType<typeof createAgentSession>>["session"]; pool: InstancePool }[] = [];
	t.after(async () => {
		for (const { session, pool } of opened) {
			session.dispose();
			await pool.reapInBackground();
		}
	});
	const { root } = sandbox(t);
	const recovered = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	async function open() {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const resources = new DefaultResourceLoader({ cwd: root, agentDir, extensionFactories: [extension],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await resources.reload();
		const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader: resources,
			sessionManager: SessionManager.inMemory(root), noTools: "builtin",
		});
		await session.bindExtensions({ mode: "rpc" });
		const pool = recovered.mock.calls.at(-1)!.this as InstancePool;
		const runner = { session, pool };
		opened.push(runner);
		return runner;
	}
	const one = await open();
	const two = await open();
	const make = (pool: InstancePool, id: string): Instance => ({
		meta: { id, agent: "fixture", sessionId: randomUUID(), dispatchId: randomUUID(), cwd: root,
			task: "fixture", status: "recovered", createdAt: 1000, updatedAt: 2000,
			runStartedAt: 1000, runEndedAt: 2000, unread: true, outputTruncated: true,
			lastError: "Worker was interrupted.\nThis is the full diagnostic.",
		},
		dir: pool.directoryFor(id), displayItems: [], finalOutput: "", usage: emptyUsage(),
	});
	const failed = make(one.pool, "test-interrupted");
	const untouched = make(two.pool, "test-other");
	one.pool.add(failed);
	two.pool.add(untouched);

	const args = { instance: failed.meta.id };
	const check = one.session.getToolDefinition("subagent_check")!;
	const result = await check.execute("check", args, undefined, undefined, one.session.extensionRunner.createToolContext("check", undefined));
	// Exercise the actual agent hook with the fields Pi consumes here, without a provider call.
	const processed = await one.session.agent.afterToolCall!({
		toolCall: { type: "toolCall", id: "check", name: "subagent_check", arguments: args },
		args, result, isError: false,
	} as unknown as Parameters<NonNullable<typeof one.session.agent.afterToolCall>>[0]);
	assert.equal(processed?.isError, true);
	assert.equal(failed.meta.unread, false);
	const expanded = renderSubagentResult(result, { expanded: true }, theme).render(300).join("\n");
	assert.match(expanded, /\[interrupted\]/);
	assert.ok(expanded.includes(TOKEN_LIMIT_NOTICE));
	assert.match(expanded, /startedAt=.*elapsed=1\.0s/);
	assert.match(expanded, /This is the full diagnostic/);
	assert.match(expanded, /resume it first/);

	one.session.dispose();
	assert.equal(one.pool.list().length, 0);
	assert.equal(await one.pool.reapInBackground(), true);
	assert.equal(two.pool.ownershipState(untouched), "owned");
	const listed = await two.session.getToolDefinition("subagent_list")!.execute(
		"list", {}, undefined, undefined, two.session.extensionRunner.createToolContext("list", undefined),
	);
	assert.match(JSON.stringify(listed.content), /test-other/);
});

test("expanded local check renders timing, body and decision instructions exactly once", () => {
	const body = '{"findings": ["test"]}';
	const view = renderSubagentResult({
		content: [{ type: "text", text: `Started: fixture\n${body}` }, { type: "text", text: "REQUIRED: choose keep or drop." }],
		details: { instanceId: "test", agent: "fixture", finalOutput: body, displayItems: [], usage: emptyUsage() },
	}, { expanded: true }, theme).render(200).join("\n");
	assert.match(view, /Started: fixture/);
	assert.match(view, /REQUIRED: choose keep or drop/);
	assert.equal(view.split(body).length, 2);
});
