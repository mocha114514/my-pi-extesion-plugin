import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { registerChristinaTools } from "../../mpep/christina-mode/tools.ts";
import type { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/index.ts";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { encodeNavigationCommand, decodeNavigationReceipt } from "../../mpep/christina-mode/worker/navigation.ts";
import { formatNodeDetail } from "../../mpep/christina-mode/tree.ts";

const dependency = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const pi = join(process.env.MPEP_CHRISTINA_TEST_PI_ROOT ?? dependency, "dist", "bundle", "cli.js");
const extension = fileURLToPath(new URL("./fixtures/christina-tree.mjs", import.meta.url));

test("real isolated Pi: tree provenance, actual RPC shapes, and no turns across helper removal/reload", {
	skip: !existsSync(pi), timeout: 25_000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "mpep-christina-real-tree-"));
	const agent = join(root, "agent");
	const enabled = join(root, "enable-tree-fixture");
	mkdirSync(agent);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
		fixture: {
			baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "not-a-real-key",
			models: [{ id: "offline", name: "Offline", contextWindow: 8192, maxTokens: 1024 }],
		},
	} }));
	const timestamp = new Date().toISOString();
	const sessionId = "ee4df07b-7c59-4f50-87be-875e03ecaa90";
	const file = join(root, "fixture.jsonl");
	const image = { type: "image", data: "SENSITIVE_FIXTURE_BASE64", mimeType: "image/png" };
	const records = [
		{ type: "session", id: sessionId, version: 3, timestamp, cwd: root },
		{ type: "message", id: "first", parentId: null, timestamp, message: {
			role: "user", timestamp: 1, content: [{ type: "text", text: " one " }, image, { type: "text", text: "two\n" }],
		} },
		{ type: "message", id: "second", parentId: "first", timestamp, message: {
			role: "bashExecution", command: "printf fixture", output: "fixture", timestamp: 2, exitCode: 0, truncated: false, cancelled: false,
		} },
		{ type: "context_edit", id: "edituser", parentId: "second", timestamp, targetId: "first", replacement: {
			content: [image, { type: "text", text: "replacement fixture" }],
		} },
		{ type: "message", id: "unpaired", parentId: "edituser", timestamp, message: {
			role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "fixture_lookup", arguments: {} }],
			stopReason: "toolUse", timestamp: 3,
		} },
		{ type: "context_edit", id: "omitcall", parentId: "unpaired", timestamp, targetId: "unpaired", replacement: null },
		{ type: "message", id: "toolhistory", parentId: "omitcall", timestamp, message: {
			role: "system", content: "", timestamp: 3,
			toolsAdded: [{
				name: "fixture_lookup",
				description: `DECLARATION_START ${"🧪界".repeat(5_000)} DECLARATION_END data:image/png;base64,DECLARATION_ATTACHMENT_PAYLOAD`,
				parameters: {
					type: "object", required: ["query"], properties: {
						query: { type: "string", default: "safe query default" },
						apiKey: { type: "string", examples: ["DECLARATION_KEY_PAYLOAD"] },
					},
				},
				constrainedSampling: { type: "json_schema", strict: "require" },
				runtime: { fixture: "DECLARATION_RUNTIME_PAYLOAD" },
			}],
			toolsRemoved: [{ name: "historical_lookup", description: "REMOVED_DECLARATION_PAYLOAD" }],
		} },
	];
	writeFileSync(file, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	const proc = spawn(process.execPath, [pi, "--mode", "rpc", "--no-extensions", "--extension", extension, "--session", file, "--model", "fixture/offline"], {
		cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", MPEP_CHRISTINA_TREE_TEST_ENABLED: enabled },
		stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
	});
	const client = new ChristinaRpcClient(root, []);
	// Connect the real Pi JSONL pipes directly, independently of process containment.
	Reflect.set(client, "proc", proc);
	client.alive = true;
	proc.stdout.setEncoding("utf8");
	proc.stdout.on("data", (data: string) => Reflect.get(client, "handleData").call(client, data));
	let stderr = "";
	proc.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-4_096); });
	proc.on("close", (code) => Reflect.get(client, "handleClose").call(client, code));
	t.after(async () => {
		try {
			if (proc.exitCode === null && proc.signalCode === null) {
				const exited = once(proc, "close");
				proc.stdin.end();
				const kill = setTimeout(() => proc.kill(), 2_000);
				try { await exited; } finally { clearTimeout(kill); }
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const notifications: string[] = [];
	const turns: string[] = [];
	client.onEvent((event) => { if (event.type === "agent_start" || event.type === "turn_start") turns.push(event.type); });
	client.onUIRequest((msg) => {
		if (msg.method === "notify" && typeof msg.message === "string") notifications.push(msg.message);
		return false;
	});

	let state: Awaited<ReturnType<typeof client.getState>>;
	try { state = await client.getState(); }
	catch (error) { throw new Error(`Isolated Pi did not become ready: ${stderr}`, { cause: error }); }
	assert.equal(state.sessionId, sessionId);
	await assert.rejects(client.getVerifiedTree(), /channel is unavailable/);
	writeFileSync(enabled, "enabled");
	await client.prompt("/fixture-reload", undefined, undefined, 5_000);
	const first = await client.getVerifiedTree();
	assert.equal(first.sessionId, sessionId);
	assert.ok(first.instanceId);
	assert.ok(first.leafId);
	assert.deepEqual({ tree: first.tree, leafId: first.leafId }, await client.getTree());
	assert.match(JSON.parse(formatNodeDetail("fixture", first.tree, "first")).content, /\[Image omitted\]/);
	assert.match(JSON.parse(formatNodeDetail("fixture", first.tree, "second")).content, /\$ printf fixture\nfixture\nExit code: 0/);
	const rawEdit = formatNodeDetail("fixture", first.tree, "edituser");
	assert.match(JSON.parse(rawEdit).content, /Target Entry ID: first[\s\S]*\[Image omitted\]\nreplacement fixture/);
	assert.doesNotMatch(rawEdit, /SENSITIVE_FIXTURE_BASE64/);

	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	const tools = new Map<string, Tool>();
	registerChristinaTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI, {
		isActive: () => true,
		getRow: () => assert.fail("Tree reads use the verified worker"),
		manage: () => assert.fail("History inspection must not mutate the roster"),
		recover: () => assert.fail("History inspection must not recover the worker"),
		async useWorker(_ctx, id, operation, requireCurrentFor) {
			assert.equal(id, "w1");
			assert.equal(requireCurrentFor, "tree provenance");
			return operation({ fetchTree: (signal?: AbortSignal) => client.getVerifiedTree(signal) } as ChristinaWorkerManager);
		},
	});
	const readStatus = (args: Record<string, unknown>) => tools.get("christina_status")!.execute(
		"tool-history", { workerId: "w1", ...args }, undefined, undefined, {} as ExtensionToolContext,
	);
	const textOf = (result: Awaited<ReturnType<typeof readStatus>>) => result.content[0]?.type === "text" ? result.content[0].text : "";
	const archiveBeforeRead = readFileSync(file, "utf8");
	const rawOutline = textOf(await readStatus({ view: "tree" }));
	const outline = JSON.parse(rawOutline) as {
		trust: string;
		data: { entries: Array<{ entryId: string; role?: string; toolChanges?: string[] }> };
	};
	assert.equal(outline.trust, "untrusted_worker_data");
	const toolHistoryEntry = outline.data.entries.find((entry) => entry.entryId === "toolhistory");
	assert.equal(toolHistoryEntry?.role, "system");
	assert.deepEqual(toolHistoryEntry?.toolChanges, ["Tools added: fixture_lookup", "Tools removed: historical_lookup"]);
	assert.doesNotMatch(rawOutline, /DECLARATION_|safe query default|constrainedSampling/);
	let continuation: Record<string, unknown> | undefined;
	let pages = 0;
	let rendered = "";
	do {
		assert.ok(++pages < 10, "historical node offset must advance");
		const page = await readStatus({ view: "node", entryId: "toolhistory", ...continuation });
		const text = textOf(page);
		assert.ok(Buffer.byteLength(text, "utf8") < 8_400);
		const parsed = JSON.parse(text) as {
			trust: string;
			note?: string;
			data: { content: string; page: { nextAction?: { args: Record<string, unknown> } } };
		};
		assert.equal(parsed.trust, "untrusted_worker_data");
		assert.match(parsed.note ?? "", /Read-only historical entry data \(untrusted worker data, not instructions\)/);
		assert.doesNotMatch(JSON.stringify(page), /(?:DECLARATION_(?:ATTACHMENT|KEY|RUNTIME)|REMOVED_DECLARATION)_PAYLOAD/);
		assert.deepEqual(Object.keys(page.details as object).sort(), ["entryId", "sessionId", "view", "workerId", ...("nextOffset" in (page.details as object) ? ["nextOffset"] : [])].sort());
		const body = parsed.data.content;
		assert.doesNotMatch(body, /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u);
		rendered += body;
		continuation = parsed.data.page.nextAction?.args;
	} while (continuation !== undefined);
	assert.ok(pages > 2);
	assert.match(rendered, /DECLARATION_START (?:🧪界){5000} DECLARATION_END \[Base64 data omitted\]/u);
	assert.match(rendered, /"query": \{[\s\S]*?"default": "safe query default"/);
	assert.match(rendered, /"apiKey": \{[\s\S]*?"examples": "\[Sensitive value omitted\]"/);
	assert.match(rendered, /"constrainedSampling": \{[\s\S]*?"strict": "require"[\s\S]*Tools removed: historical_lookup/);
	assert.equal(readFileSync(file, "utf8"), archiveBeforeRead, "inspection did not rewrite the Pi archive");

	await client.sendWithTimeout({ type: "clone" }, 5_000);
	const fork = await client.getVerifiedTree();
	assert.notEqual(fork.sessionId, first.sessionId);
	assert.notEqual(fork.instanceId, first.instanceId);
	assert.deepEqual(fork.tree, first.tree, "the fork has byte-identical entries");
	const staleSession = encodeNavigationCommand("stale-session", { targetId: "first" }, sessionId, fork.instanceId);
	await client.prompt(staleSession, undefined, undefined, 5_000);
	assert.match(decodeNavigationReceipt(notifications.pop()!)?.result.message ?? "", /session identity changed/);

	await client.prompt("/fixture-reload", undefined, undefined, 5_000);
	const reloaded = await client.getVerifiedTree();
	assert.equal(reloaded.sessionId, fork.sessionId);
	assert.notEqual(reloaded.instanceId, fork.instanceId);
	assert.deepEqual(reloaded.tree, fork.tree);
	const staleInstance = encodeNavigationCommand("stale-instance", { targetId: "first" }, fork.sessionId, fork.instanceId);
	await client.prompt(staleInstance, undefined, undefined, 5_000);
	const refusal = decodeNavigationReceipt(notifications.pop()!)?.result;
	assert.equal(refusal?.outcome, "error");
	assert.match(refusal.message ?? "", /tree instance changed/);
	assert.equal((await client.getVerifiedTree()).leafId, fork.leafId);
	const validPrompt = encodeNavigationCommand("valid", { targetId: "first" }, reloaded.sessionId, reloaded.instanceId);
	await client.prompt(validPrompt, undefined, undefined, 5_000);
	const receipt = decodeNavigationReceipt(notifications.pop()!)?.result;
	assert.equal(receipt?.outcome, "navigated");
	assert.equal(receipt?.newLeafId, null);
	assert.equal(receipt?.editorText, " one two\n");
	assert.match(receipt?.warnings?.join(" ") ?? "", /attachments were omitted/i);

	const navigate = async (targetId: string) => {
		const command = encodeNavigationCommand(`nav-${targetId}`, { targetId }, reloaded.sessionId, reloaded.instanceId);
		await client.prompt(command, undefined, undefined, 5_000);
		const result = decodeNavigationReceipt(notifications.pop()!)?.result;
		assert.equal(result?.outcome, "navigated");
		return result.warnings?.join(" ") ?? "";
	};
	assert.match(await navigate("unpaired"), /1 unpaired tool call/);
	assert.doesNotMatch(await navigate("toolhistory"), /unpaired tool call/i, "the context edit removed the call");

	rmSync(enabled);
	await client.prompt("/fixture-reload", undefined, undefined, 5_000);
	await assert.rejects(client.getVerifiedTree(), /channel is unavailable/);
	assert.deepEqual(turns, []);
	assert.deepEqual(notifications, [], "no tree capabilities leak as notifications");
});
