import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RelayRpcClient } from "../../mpep/relay-mode/rpc-client.ts";
import { encodeNavigationCommand, decodeNavigationReceipt } from "../../mpep/relay-mode/worker/navigation.ts";
import { formatNodeDetail } from "../../mpep/relay-mode/tree.ts";

const dependency = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const pi = join(process.env.MPEP_RELAY_TEST_PI_ROOT ?? dependency, "dist", "bundle", "cli.js");
const extension = fileURLToPath(new URL("./fixtures/relay-tree.mjs", import.meta.url));

test("real isolated Pi: tree provenance, actual RPC shapes, and no turns across helper removal/reload", {
	skip: !existsSync(pi), timeout: 25_000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "mpep-relay-real-tree-"));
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
	];
	writeFileSync(file, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	const proc = spawn(process.execPath, [pi, "--mode", "rpc", "--no-extensions", "--extension", extension, "--session", file, "--model", "fixture/offline"], {
		cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", MPEP_RELAY_TREE_TEST_ENABLED: enabled },
		stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
	});
	const client = new RelayRpcClient(root, []);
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
	assert.match(formatNodeDetail("fixture", first.tree, "first"), /\[Image omitted\]/);
	assert.match(formatNodeDetail("fixture", first.tree, "second"), /\$ printf fixture\nfixture\nExit code: 0/);
	const edit = formatNodeDetail("fixture", first.tree, "edituser");
	assert.match(edit, /Target Entry ID: first[\s\S]*\[Image omitted\]\nreplacement fixture/);
	assert.doesNotMatch(edit, /SENSITIVE_FIXTURE_BASE64/);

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

	rmSync(enabled);
	await client.prompt("/fixture-reload", undefined, undefined, 5_000);
	await assert.rejects(client.getVerifiedTree(), /channel is unavailable/);
	assert.deepEqual(turns, []);
	assert.deepEqual(notifications, [], "no tree capabilities leak as notifications");
});
