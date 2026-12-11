import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, createCodemodeExtension, createMcpExtension,
	DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";

const EARLIER = "Earlier extension text";
const LATER = "Later extension text";
// The policy rides in Pi's `addendum` slot (appendSystemPrompt), which Pi renders
// right after the base prompt and before every extension section.
const POLICY_SECTION = "addendum";
const NOTICE_TYPE = "mpep-christina-notice";

function textOf(messages: Message[]): string {
	return messages.flatMap(message => typeof message.content === "string" ? [message.content]
		: message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n");
}

test("real Pi applies Christina policy to an idle wakeup and keeps it when steering a live run", {
	timeout: 10_000,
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
	// Leave the in-memory server connecting, so Pi must list it in mcp_servers
	// rather than folding it into the registered tools in codemode.
	const pendingMcp = createInMemoryTransportPair();
	t.after(() => pendingMcp.server.close());
	await pendingMcp.server.start();
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true,
		noThemes: true, noContextFiles: true, systemPrompt: "Fixture base system prompt",
		extensionFactories: [
			pi => { pi.on("before_agent_start", event => { event.systemPromptOptions.sections.earlier = EARLIER; }); },
			christina,
			createCodemodeExtension({ mode: "only" }),
			createMcpExtension({
				loadConfig: () => ({
					servers: [{ name: "pending-docs", config: { command: "fixture", exposure: "codemode" }, source: "test" }],
					errors: [],
				}),
				createTransport: () => pendingMcp.client,
			}),
			pi => { pi.on("before_agent_start", event => { event.systemPromptOptions.sections.later = LATER; }); },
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

	const requests: Array<{ prompt: string; text: string }> = [];
	const errors: string[] = [];
	let holdNext = false;
	// Replace only the provider transport: Pi still runs its real prompt,
	// extension runner, context transform, queues and settlement events.
	session.agent.streamFunction = (model, context) => {
		requests.push({
			prompt: getCurrentSystemPrompt(context.messages),
			text: textOf(context.messages.filter(message => message.role !== "system")),
		});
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
	const wakeupAndWaitForSettled = (workerId: string) => {
		const settled = new Promise<void>(resolve => {
			const stop = session.subscribe(event => {
				if (event.type !== "agent_settled") return;
				stop();
				resolve();
			});
		});
		fleet.hold([buildRosterReadyEvent([workerId])]);
		fleet.commitBinding();
		return settled;
	};

	await session.prompt("first user prompt");
	const prompt = requests[0]?.prompt;
	assert.ok(prompt);
	assert.match(prompt, /<earlier>\nEarlier extension text\n<\/earlier>/);
	assert.match(prompt, /<addendum>\n\s*<Christina_mode>[\s\S]*?<\/Christina_mode>\s*\n<\/addendum>/);
	assert.ok(prompt.indexOf("<addendum>") < prompt.indexOf("<earlier>"), "the policy precedes every extension section");
	assert.match(prompt, /<codemode>[\s\S]*?<\/codemode>/);
	assert.match(prompt, /<mcp_servers>[\s\S]*?mcp__pending_docs[\s\S]*?<\/mcp_servers>/);
	assert.match(prompt, /<later>\nLater extension text\n<\/later>/);
	assert.doesNotMatch(session.systemPrompt, /<Christina_mode>/, "the policy is not part of Pi's base prompt");

	// Pi runs before_agent_start for an idle custom trigger, just as for user input.
	await session.sendCustomMessage({ customType: "other", content: "unrelated", display: false }, { triggerTurn: true });
	assert.equal(requests[1]?.prompt, prompt);
	await wakeupAndWaitForSettled("idle-worker");
	const wakeup = requests[2]!;
	assert.equal(wakeup.prompt, prompt);
	assert.match(wakeup.text, /wakeup_batch/);
	assert.match(wakeup.text, /Live workers: idle-worker\./);
	assert.doesNotMatch(wakeup.text, /<christina-mode-wakeup-policy>/, "the idle trigger gets policy from the native hook");

	// A wakeup during streaming must steer the existing run rather than start it again.
	holdNext = true;
	const second = session.prompt("second user prompt");
	await t.waitFor(() => assert.ok(releaseStream));
	const steered = wakeupAndWaitForSettled("steered-worker");
	await t.waitFor(() => assert.ok(session.agent.hasQueuedMessages()));
	assert.equal(requests.length, 4, "the wakeup waits for the in-flight provider request");
	releaseStream!();
	await second;
	await steered;
	assert.equal(requests.length, 5);
	assert.equal(requests[3]?.prompt, prompt);
	assert.equal(requests[4]?.prompt, prompt);
	assert.doesNotMatch(requests[3]!.text, /Live workers: steered-worker\./);
	assert.match(requests[4]!.text, /wakeup_batch/);
	assert.match(requests[4]!.text, /Live workers: steered-worker\./);

	const entries = sessionManager.getEntries();
	const wakeupNotices = entries.filter(entry => entry.type === "custom_message" && entry.customType === NOTICE_TYPE &&
		typeof entry.content === "string" && /Live workers: (idle|steered)-worker\./.test(entry.content));
	assert.equal(wakeupNotices.length, 2, "each triggered wakeup is persisted once");
	assert.equal(entries.filter(entry => entry.type === "message" && entry.message.role === "system" &&
		entry.message.sections?.[POLICY_SECTION]).length, 1, "Pi records a section patch, not one full override per request");
	assert.doesNotMatch(JSON.stringify(wakeupNotices), /<christina-mode-wakeup-policy>/, "notices never store an inline policy block");
	assert.deepEqual(errors, []);
});
