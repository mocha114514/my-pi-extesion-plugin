import assert from "node:assert/strict";
import test from "node:test";
import { formatLatestTurns, formatNodeDetail, formatTreeIndex } from "../../mpep/relay-mode/tree.ts";

import { RelayRpcClient } from "../../mpep/relay-mode/rpc-client.ts";
import { openTreeChannel, TREE_CHANNEL_PREFIX, type VerifiedTree } from "../../mpep/relay-mode/worker/tree-protocol.ts";

const targetId = "entry";
const oldSession = "old-session";
const newSession = "new-session";

function node(id: string, message: Record<string, unknown>, children: unknown[] = []) {
	return { entry: { id, type: "message", message }, children };
}

test("inspection follow-ups keep the worker, outline filter, and page size", () => {
	const workerId = 'worker"quoted';
	const entryId = 'entry"quoted';
	const idArg = `workerId: ${JSON.stringify(workerId)}`;
	const messages = [
		{ role: "user", content: "A long beginning. ".repeat(80) },
		{ role: "toolResult", toolName: "read", content: "output" },
		{ role: "assistant", content: "Done" },
	];
	const tree = [node(entryId, messages[0]!, [node("tool", messages[1]!, [node("leaf", messages[2]!)])])];
	const first = formatTreeIndex(workerId, tree, "leaf", true, 0, 1);
	assert.ok(first.includes(`relay_status({ ${idArg}, view: "tree", includeTools: true, offset: 1, limit: 1 })`));
	assert.match(formatTreeIndex(workerId, tree, "leaf", true, 1, 1), /\[tool\] toolResult/);
	assert.doesNotMatch(formatTreeIndex(workerId, tree, "leaf", false, 1, 1), /\[tool\] toolResult/);
	const nodePage = formatNodeDetail(workerId, tree, entryId, 0, 500);
	assert.ok(nodePage.includes(`relay_status({ ${idArg}, view: "node", entryId: ${JSON.stringify(entryId)}, offset: 500 })`));
	const latest = formatLatestTurns(workerId, messages, 2, 250);
	assert.ok(latest.includes(`relay_status({ ${idArg}, view: "tree" })`));
	assert.ok(latest.includes(`relay_status({ ${idArg}, view: "node", entryId:`));
});

test("node and latest inspection describe attachments without exposing payloads", () => {
	const image = { type: "image", data: "RAW_BASE64_SENTINEL", mimeType: "image/png" };
	const other = { type: "audio", data: "RAW_AUDIO_SENTINEL" };
	const messages = [
		{ role: "user", content: [image] },
		{ role: "toolResult", toolName: "view", content: [image, { type: "text", text: "tool caption" }] },
		{ role: "custom", content: [other] },
		{ role: "assistant", content: [{ type: "text", text: "assistant caption" }, image] },
	];
	const tree = messages.map((message, index) => node(String(index), message));
	const bodies = messages.map((_, index) => formatNodeDetail("w1", tree, String(index)));
	assert.match(bodies[0]!, /Role: user\n\n\[Image omitted\]/);
	assert.match(bodies[1]!, /\[Image omitted\]\ntool caption/);
	assert.match(bodies[2]!, /\[Non-text content omitted\]/);
	assert.match(bodies[3]!, /assistant caption\n\[Image omitted\]/);
	const latest = formatLatestTurns("w1", messages);
	assert.match(latest, /\[USER\]\n\[Image omitted\]/);
	assert.match(latest, /\[CUSTOM\]\n\[Non-text content omitted\]/);
	assert.match(latest, /assistant caption\n\[Image omitted\]/);
	assert.doesNotMatch([...bodies, latest].join("\n"), /RAW_BASE64_SENTINEL|RAW_AUDIO_SENTINEL/);
});

test("context_edit preserves provenance while hiding attachment bytes and Bash shows real result fields", () => {
	const image = { type: "image", data: "CONTEXT_IMAGE_PAYLOAD", mimeType: "image/png" };
	const edit = {
		entry: { id: "edit", type: "context_edit", targetId: "original", replacement: {
			content: [image, { type: "text", text: "replacement text" }],
		} }, children: [],
	};
	const omit = { entry: { id: "omit", type: "context_edit", targetId: "another", replacement: null }, children: [] };
	const bash = { role: "bashExecution", command: "printf safe", output: "BASH_BASE64_PAYLOAD", outputEncoding: "base64",
		exitCode: 7, cancelled: true, truncated: true, excludeFromContext: true };
	const tool = { role: "assistant", content: [{ type: "toolCall", name: "inspect", arguments: { attachments: [image] } }] };
	const tree = [edit, omit, node("bash", bash), node("tool", tool)];
	assert.match(formatTreeIndex("w1", tree, "tool"), /context_edit: replace context content for \[original\]/);
	const revised = formatNodeDetail("w1", tree, "edit");
	assert.match(revised, /Target Entry ID: original[\s\S]*original entry remains in history[\s\S]*\[Image omitted\]\nreplacement text/);
	assert.match(formatNodeDetail("w1", tree, "omit"), /omitted from model context/);
	const shell = formatNodeDetail("w1", tree, "bash");
	assert.match(shell, /\$ printf safe\n\[Base64 data omitted\]\nExit code: 7\nCancelled by worker\.\nOutput truncated by worker\.\nExcluded from model context\./);
	const toolBody = formatNodeDetail("w1", tree, "tool");
	assert.match(toolBody, /\[Image omitted\]/);
	assert.doesNotMatch([revised, shell, toolBody, formatLatestTurns("w1", [bash, tool])].join("\n"), /CONTEXT_IMAGE_PAYLOAD|BASH_BASE64_PAYLOAD/);
});
const tree = [{ entry: { id: targetId, type: "message", message: { role: "user", content: "same draft" } }, children: [] }];

function readFixture() {
	const rpc = new RelayRpcClient(".", []);
	rpc.alive = true;
	const notifications: unknown[] = [];
	rpc.onUIRequest((message) => { notifications.push(message); return true; });
	rpc.prompt = () => assert.fail("A tree read must never send a prompt, including on unsupported workers");
	rpc.getTree = () => assert.fail("A native tree by itself cannot attest its session");
	const announce = (channel: { port: number; token: string }) => Reflect.get(rpc, "handleLine").call(rpc, JSON.stringify({
		type: "extension_ui_request", id: "tree-channel", method: "notify", message: `${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`,
	}));
	const fetchTree = rpc.getVerifiedTree.bind(rpc);
	return { rpc, fetchTree, announce, notifications };
}

test("one worker observation attests the actual session of byte-identical forks", async (t) => {
	const f = readFixture();
	let snapshot: VerifiedTree = { tree, leafId: targetId, sessionId: oldSession };
	const channel = await openTreeChannel(() => snapshot);
	t.after(() => channel.close());
	f.announce(channel);
	assert.deepEqual(await f.fetchTree(), snapshot);
	// No get_state sampling and no second read of tree ownership.
	snapshot = { ...snapshot, sessionId: newSession };
	assert.deepEqual(await f.fetchTree(), snapshot);
	assert.deepEqual(f.notifications, []);
});

test("absent, closed and reloaded channels fail closed without writing any prompt", async (t) => {
	const f = readFixture();
	await assert.rejects(f.fetchTree(), /read-only tree channel is unavailable/);
	const original = await openTreeChannel(() => ({ tree, leafId: targetId, sessionId: oldSession }));
	f.announce(original);
	original.close();
	await assert.rejects(f.fetchTree(), /channel is unavailable or was interrupted/);
	const reloaded = await openTreeChannel(() => ({ tree, leafId: null, sessionId: newSession }));
	t.after(() => reloaded.close());
	f.announce(reloaded);
	assert.deepEqual(await f.fetchTree(), { tree, leafId: null, sessionId: newSession });
	await assert.rejects(f.rpc.getVerifiedTree(AbortSignal.abort()), /inspection was cancelled/);
	assert.deepEqual(f.notifications, []);
});

test("read-only tree transport handles one escaped field larger than 32 MiB", async (t) => {
	const f = readFixture();
	// The emoji straddles the serializer's 16 KiB boundary; the isolated
	// surrogate and the newline must survive byte framing intact as well.
	const text = "x".repeat(16_383) + "😀\ud800\n\"" + "z".repeat(33 * 1024 * 1024);
	const image = { type: "image", mimeType: "image/png", data: text };
	const node = { entry: { id: "huge", type: "message", message: { role: "user", content: [image] } }, children: [] };
	const channel = await openTreeChannel(() => ({ sessionId: oldSession, leafId: "huge", tree: [node] }));
	t.after(() => channel.close());
	f.announce(channel);
	const actual = await f.fetchTree();
	assert.deepEqual(actual, { sessionId: oldSession, leafId: "huge", tree: [node] });
});

test("worker enforces encoded byte bounds before sending a tree", async (t) => {
	const f = readFixture();
	const escapes = "\x00".repeat(33 * 1024 * 1024); // >192 MiB on the JSON wire.
	const node = { entry: { id: "big", info: escapes }, children: [] };
	const channel = await openTreeChannel(() => ({ sessionId: oldSession, leafId: "big", tree: [node] }));
	t.after(() => channel.close());
	f.announce(channel);
	await assert.rejects(f.fetchTree(), /worker tree is malformed or exceeds the inspection budget/i);
});
