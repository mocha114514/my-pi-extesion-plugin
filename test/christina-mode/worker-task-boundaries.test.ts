import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { decodeWorkerTaskBoundary, registerWorkerTaskBoundaries, type WorkerTaskBoundary } from "../../mpep/christina-mode/worker/task-boundaries.ts";

// Use a real Pi agent/session and a local synthetic stream. Same-text inputs must
// remain distinguishable, and two pending follow-ups need independent turns.
test("real Pi worker splits follow-ups, does not split steers, and leaves shared queue preferences intact", { timeout: 10_000 }, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "christina-task-runtime-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const settingsManager = SettingsManager.inMemory({ followUpMode: "all", steeringMode: "all" });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [registerWorkerTaskBoundaries],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, model: getModel("openai", "gpt-4o"),
		sessionManager: SessionManager.inMemory(cwd), noTools: "all",
	});
	t.after(() => session.dispose());
	const boundaries: WorkerTaskBoundary[] = [];
	await session.bindExtensions({
		mode: "rpc",
		uiContext: { notify(message: string) {
			const boundary = decodeWorkerTaskBoundary(message);
			if (boundary) boundaries.push(boundary);
		} } as ExtensionUIContext,
		onError: err => assert.fail(String(err.error)),
	});
	assert.equal(session.agent.followUpMode, "one-at-a-time");
	assert.equal(session.agent.steeringMode, "all");
	assert.equal(settingsManager.getFollowUpMode(), "all");
	session.modelRuntime.setRuntimeApiKey("openai", "fixture-local-stream-only");
	const firstRequest = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const requests: number[] = [];
	let settlements = 0;
	session.subscribe(event => { if (event.type === "agent_settled") settlements++; });
	session.agent.streamFunction = (model, context) => {
		const turns = context.messages.filter(message => message.role === "user").length;
		requests.push(turns);
		const stream = createAssistantMessageEventStream();
		void (async () => {
			if (requests.length === 1) {
				firstRequest.resolve();
				await resume.promise;
			}
			stream.push({ type: "done", reason: "stop", message: {
				role: "assistant", content: [{ type: "text", text: `turn ${turns}` }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
		})();
		return stream;
	};
	const initial = session.prompt("initial");
	void initial.catch(firstRequest.reject);
	try {
		await firstRequest.promise;
		await session.followUp("identical queued input");
		await session.steer("identical queued input");
		await session.followUp("identical queued input");
	} finally {
		resume.resolve();
		await initial;
	}
	assert.deepEqual(requests, [1, 2, 3, 4]);
	assert.equal(settlements, 1);
	assert.deepEqual(boundaries, ["start", "followUp", "followUp"].map(kind => ({ kind, sessionId: session.sessionId })));
});
