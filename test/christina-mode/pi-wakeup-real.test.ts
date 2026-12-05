import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

const EARLIER = "\n\nEarlier extension text";
const LATER = "\n\nLater extension text";
const NOTICE_TYPE = "mpep-christina-notice";

function textOf(messages: Message[]): string {
	return messages.flatMap(message => typeof message.content === "string" ? [message.content]
		: message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n");
}

test("real Pi 0.85.1 removes only Christina's stale system insertion on its idle wakeup", {
	skip: VERSION !== "0.85.1", timeout: 10_000,
}, async t => {
	const root = mkdtempSync(join(tmpdir(), "christina-pi-wakeup-"));
	const cwd = process.cwd();
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousWorker = process.env.MPEP_CHRISTINA_WORKER;
	let closeSession: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await closeSession?.(); }
		finally {
			process.chdir(cwd);
			if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgent;
			if (previousWorker === undefined) delete process.env.MPEP_CHRISTINA_WORKER;
			else process.env.MPEP_CHRISTINA_WORKER = previousWorker;
			rmSync(root, { recursive: true, force: true });
		}
	});
	process.chdir(root);
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.MPEP_CHRISTINA_WORKER;

	const { default: christina } = await import("../../mpep/christina-mode/index.ts");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground-lifecycle.ts");
	const { buildRosterReadyEvent } = await import("../../mpep/christina-mode/protocol.ts");
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true,
		noThemes: true, noContextFiles: true, systemPrompt: "Fixture base system prompt",
		extensionFactories: [
			pi => { pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + EARLIER })); },
			christina,
			pi => { pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + LATER })); },
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const sessionManager = SessionManager.inMemory(root);
	sessionManager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models-store.json"), refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("anthropic", "synthetic-offline-test-key");
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, resourceLoader, sessionManager, modelRuntime,
		model: getModel("anthropic", "claude-sonnet-4-6"), settingsManager: SettingsManager.inMemory(),
	});
	const shared = getSharedLifecycle();
	let releaseStream: (() => void) | undefined;
	closeSession = async () => {
		releaseStream?.();
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { session.dispose(); }
		await Promise.all(shared.retiringFleets.values());
	};

	const requests: Array<{ prompt: string | undefined; text: string }> = [];
	const errors: string[] = [];
	let holdNext = false;
	// Replace only the provider transport: Pi still runs its real prompt,
	// extension runner, context transform, queues and settlement events.
	session.agent.streamFunction = (model, context) => {
		requests.push({ prompt: context.systemPrompt, text: textOf(context.messages) });
		const response = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant", content: [{ type: "text", text: "offline" }],
			api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		const finish = () => {
			releaseStream = undefined;
			response.push({ type: "done", reason: "stop", message });
		};
		if (holdNext) {
			holdNext = false;
			releaseStream = finish;
		} else finish();
		return response;
	};
	await session.bindExtensions({
		mode: "tui", uiContext: { setWidget() {}, notify() {} } as unknown as ExtensionUIContext,
		onError: error => errors.push(`${error.event}: ${error.error}`),
	});
	assert.ok(shared.fleet, errors.join("\n"));
	const fleet = shared.fleet;
	const waitForWakeup = () => {
		const settled = new Promise<void>(resolve => {
			const stop = session.subscribe(event => {
				if (event.type !== "agent_settled") return;
				stop();
				resolve();
			});
		});
		fleet.hold([buildRosterReadyEvent(["w1"])]);
		fleet.commitBinding();
		return settled;
	};

	await session.prompt("first user prompt");
	const first = requests[0]!;
	assert.match(first.prompt!, /<Christina_mode>/);
	assert.ok(first.prompt!.endsWith(LATER));
	assert.equal(session.systemPrompt, first.prompt, "legacy Pi leaves the completed turn's prompt in agent state");

	// This unrelated custom run never goes through Christina's wake callback.
	await session.sendCustomMessage({ customType: "other", content: "unrelated", display: false }, { triggerTurn: true });
	assert.equal(requests[1]?.prompt, first.prompt);

	await waitForWakeup();
	const wakeup = requests[2]!;
	const policyStart = first.prompt!.indexOf(EARLIER) + EARLIER.length;
	const policyEnd = first.prompt!.length - LATER.length;
	assert.equal(wakeup.prompt, first.prompt!.slice(0, policyStart) + LATER);
	assert.match(wakeup.text, /wakeup_batch/);
	assert.ok(wakeup.text.includes(first.prompt!.slice(policyStart + 2, policyEnd)), "current policy is in request-only context");
	assert.equal(sessionManager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === NOTICE_TYPE
		&& typeof entry.content === "string" && entry.content.startsWith("<christina-mode-wakeup-policy>")), false);

	// During a real user run the same wake helper queues steering, leaving the
	// live system override (and its policy) intact on the continuation.
	holdNext = true;
	const second = session.prompt("second user prompt");
	await t.waitFor(() => assert.ok(releaseStream));
	const steered = waitForWakeup();
	await t.waitFor(() => assert.ok(session.agent.hasQueuedMessages()));
	releaseStream!();
	await second;
	await steered;
	assert.equal(requests[3]?.prompt, first.prompt);
	assert.equal(requests[4]?.prompt, first.prompt);
	assert.match(requests[4]!.text, /wakeup_batch/);
	assert.deepEqual(errors, []);
});
