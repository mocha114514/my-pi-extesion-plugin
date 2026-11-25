import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { formatLatestTurns, formatNodeDetail, formatTreeIndex } from "../../mpep/christina-mode/tree.ts";

import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { openTreeChannel, TREE_CHANNEL_PREFIX, type VerifiedTree } from "../../mpep/christina-mode/worker/tree-protocol.ts";

const targetId = "entry";
const oldSession = "old-session";
const newSession = "new-session";
const oldInstance = "old-binding";
const newInstance = "new-binding";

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
	assert.ok(first.includes(`christina_status({ ${idArg}, view: "tree", includeTools: true, offset: 1, limit: 1 })`));
	assert.match(formatTreeIndex(workerId, tree, "leaf", true, 1, 1), /\[tool\] toolResult/);
	assert.doesNotMatch(formatTreeIndex(workerId, tree, "leaf", false, 1, 1), /\[tool\] toolResult/);
	const nodePage = formatNodeDetail(workerId, tree, entryId, 0, 500);
	assert.ok(nodePage.includes(`christina_status({ ${idArg}, view: "node", entryId: ${JSON.stringify(entryId)}, offset: 500 })`));
	const latest = formatLatestTurns(workerId, messages, 2, 250);
	assert.ok(latest.includes(`christina_status({ ${idArg}, view: "tree" })`));
	assert.ok(latest.includes(`christina_status({ ${idArg}, view: "node", entryId:`));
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
	const bashSaveFailure = {
		role: "bashExecution",
		command: "seq 10000",
		output: "1\n2",
		exitCode: 0,
		truncated: true,
		fullOutputError: "ENOSPC: no space left on device",
	};
	const shellSaveFailure = formatNodeDetail("w1", [node("bash-err", bashSaveFailure)], "bash-err");
	assert.match(shellSaveFailure, /Output truncated by worker\.\nFull output not saved: ENOSPC: no space left on device/);
	const toolBody = formatNodeDetail("w1", tree, "tool");
	assert.match(toolBody, /\[Image omitted\]/);
	assert.doesNotMatch([revised, shell, toolBody, formatLatestTurns("w1", [bash, tool])].join("\n"), /CONTEXT_IMAGE_PAYLOAD|BASH_BASE64_PAYLOAD/);
});
test("tree and node render persisted system updates without adding them to latest conversation turns", () => {
	const system = {
		role: "system", content: `base instructions ${"x".repeat(100)}`, sections: { environment: "local environment" },
		toolsAdded: [{ name: "initial_lookup", description: "HIDDEN_INITIAL_DESCRIPTION" }],
	};
	const user = { role: "user", content: "Please proceed" };
	const update = {
		role: "system", content: [], sections: { environment: null, workspace: "revised workspace" },
		toolsAdded: [{ name: "inspect", description: "Historical description", parameters: {
			properties: {
				pass: { type: "string", format: "password", default: "RAW_SCHEMA_PASSWORD" },
				keep: { type: "number", default: 123 },
				attachment: { type: "string", contentEncoding: "base64", default: "ENCODED_SCHEMA_EXAMPLE" },
			},
			examples: [{ input: { type: "image", data: "ATTACHMENT_SCHEMA_EXAMPLE" } }],
		}, constrainedSampling: false }],
		toolsRemoved: [{ name: "old_tool", parameters: { extra: "REMOVED_FIELDS" } }],
	};
	const assistant = { role: "assistant", content: "Done" };
	const tree = [node("system", system, [node("user", user, [node("update", update, [node("done", assistant)])])])];
	const outline = formatTreeIndex("w1", tree, "done");
	assert.match(outline, /\[system\] system: base instructions[^\n]*Tools added: initial_lookup/);
	assert.match(outline, /\[update\] system: Removed system prompt section "environment"/);
	assert.match(formatNodeDetail("w1", tree, "system"), /Role: system[\s\S]*base instructions[\s\S]*"environment":[\s\S]*local environment/);
	const latest = formatLatestTurns("w1", [system, user, update, assistant], 1);
	const detail = formatNodeDetail("w1", tree, "update");
	assert.match(detail, /revised workspace[\s\S]*Tools added: inspect[\s\S]*Tools removed: old_tool/);
	assert.match(detail, /Historical description[\s\S]*"default": "\[Sensitive value omitted\]"[\s\S]*"default": 123[\s\S]*"constrainedSampling": false/);
	assert.match(detail, /\[Base64 data omitted\][\s\S]*\[Image omitted\]/);
	assert.doesNotMatch(detail, /RAW_SCHEMA_PASSWORD|REMOVED_FIELDS|ENCODED_SCHEMA_EXAMPLE|ATTACHMENT_SCHEMA_EXAMPLE/);
	assert.doesNotMatch(outline, /Historical description|RAW_SCHEMA_PASSWORD|constrainedSampling|HIDDEN_INITIAL_DESCRIPTION/);
	assert.match(latest, /^\[USER\][\s\S]*\[WORKER\]/);
	assert.doesNotMatch(latest, /\[SYSTEM\]|base instructions|revised workspace/);
});

test("outline previews find meaningful text past long whitespace without false truncation", () => {
	const padding = " \t\u2003\n".repeat(4_096);
	const entry = node("text", { role: "user", content: [
		{ type: "text", text: padding }, { type: "text", text: `${padding}first${padding}second${padding}` },
		{ type: "text", text: "third" },
	] });
	const plain = { ...node("plain", { role: "assistant", content: `${padding}plain text${padding}` }), label: `${padding}label` };
	const clipped = node("clip", { role: "user", content: `${padding}${"x".repeat(86)}😀${"y".repeat(12)}` });
	const attachment = node("data", { role: "user", content: `${padding}data:image/png;base64,RAW_BASE64` });
	const outline = formatTreeIndex("w1", [entry, plain, clipped, attachment], "clip");
	assert.match(outline, /\[text\] user: first second third\n/);
	assert.match(outline, /\[plain\] assistant \[label: label\]: plain text\n/);
	assert.match(outline, /\[clip\] user: x{86}\.\.\.  <-- current/);
	assert.match(outline, /\[data\] user: \[Base64 data omitted\]/);
	assert.doesNotMatch(outline, /RAW_BASE64/);
});

const tree = [{ entry: { id: targetId, type: "message", message: { role: "user", content: "same draft" } }, children: [] }];

function readFixture() {
	const rpc = new ChristinaRpcClient(".", []);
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
	let snapshot: VerifiedTree = { tree, leafId: targetId, sessionId: oldSession, instanceId: oldInstance };
	const channel = await openTreeChannel(() => snapshot);
	t.after(() => channel.close());
	f.announce(channel);
	assert.deepEqual(await f.fetchTree(), snapshot);
	// No get_state sampling and no second read of tree ownership.
	snapshot = { ...snapshot, sessionId: newSession, instanceId: newInstance };
	assert.deepEqual(await f.fetchTree(), snapshot);
	assert.deepEqual(f.notifications, []);
});

test("absent, closed and reloaded channels fail closed without writing any prompt", async (t) => {
	const f = readFixture();
	await assert.rejects(f.fetchTree(), /read-only tree channel is unavailable/);
	const original = await openTreeChannel(() => ({ tree, leafId: targetId, sessionId: oldSession, instanceId: oldInstance }));
	f.announce(original);
	original.close();
	await assert.rejects(f.fetchTree(), /channel is unavailable or was interrupted/);
	const reloaded = await openTreeChannel(() => ({ tree, leafId: null, sessionId: oldSession, instanceId: newInstance }));
	t.after(() => reloaded.close());
	f.announce(reloaded);
	assert.deepEqual(await f.fetchTree(), { tree, leafId: null, sessionId: oldSession, instanceId: newInstance });
	await assert.rejects(f.rpc.getVerifiedTree(AbortSignal.abort()), /inspection was cancelled/);
	assert.deepEqual(f.notifications, []);
});

test("read-only tree transport honors toJSON keys and omission semantics without re-running callbacks", async (t) => {
	const calls: string[] = [];
	const callable = Object.assign(() => undefined, { toJSON(key: string) { return `function:${key}`; } });
	const meta = {
		omit: { toJSON: () => undefined },
		omitSymbol: { toJSON: () => Symbol("omitted") },
		omitFunction: { toJSON: () => () => "omitted" },
		callable,
		date: new Date(0),
		array: [,
			{ toJSON: () => undefined },
			{ toJSON: () => Symbol("omitted") },
			{ toJSON: () => () => "omitted" },
			{ toJSON: (key: string) => `array:${key}` },
		],
		stateful: {
			toJSON(key: string) {
				calls.push(key);
				return { count: calls.length, toJSON: () => assert.fail("do not transform a replacement twice") };
			},
		},
	};
	const entry = { id: targetId, toJSON(key: string) { calls.push(key); return { id: this.id, meta }; } };
	const f = readFixture();
	const channel = await openTreeChannel(() => ({
		sessionId: oldSession, instanceId: oldInstance, leafId: targetId, tree: [{ entry, children: [] }],
	}));
	t.after(() => channel.close());
	f.announce(channel);
	assert.deepEqual((await f.fetchTree()).tree, [{ entry: { id: targetId, meta: {
		callable: "function:callable", date: "1970-01-01T00:00:00.000Z",
		array: [null, null, null, null, "array:4"], stateful: { count: 2 },
	} }, children: [] }]);
	assert.deepEqual(calls, ["entry", "stateful"]);
});

test("read-only tree transport does not reapply toJSON to a returned function", async (t) => {
	const calls: string[] = [];
	const replacement = Object.assign(() => 1, {
		toJSON() { calls.push("replacement"); return 1; },
	});
	const callable = Object.assign(() => replacement, {
		toJSON(key: string) { calls.push(key); return replacement; },
	});
	const entry = { id: targetId, array: [callable], omitted: callable };
	const expected = JSON.parse(JSON.stringify(entry));
	assert.deepEqual(expected, { id: targetId, array: [null] });
	assert.deepEqual(calls.splice(0), ["0", "omitted"]);

	const f = readFixture();
	const channel = await openTreeChannel(() => ({
		sessionId: oldSession, instanceId: oldInstance, leafId: targetId, tree: [{ entry, children: [] }],
	}));
	t.after(() => channel.close());
	f.announce(channel);
	assert.deepEqual((await f.fetchTree()).tree, [{ entry: expected, children: [] }]);
	assert.deepEqual(calls, ["0", "omitted"]);
});

test("tree provenance refuses a worker snapshot without an instance identifier", async (t) => {
	const f = readFixture();
	const legacySnapshot = { tree, leafId: targetId, sessionId: oldSession };
	const channel = await openTreeChannel(() => legacySnapshot as VerifiedTree);
	t.after(() => channel.close());
	f.announce(channel);
	await assert.rejects(f.fetchTree(), /worker tree is malformed/i);
});

test("tree reader refuses an authenticated legacy identity header", async (t) => {
	const token = "ab".repeat(32);
	const bytes = Buffer.from(`${JSON.stringify([oldSession, null])}\n`);
	const manifest = `${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`;
	const legacy = createServer((socket) => {
		socket.on("readable", () => {
			const request = socket.read(64) as Buffer | null;
			if (!request) return;
			const mac = createHmac("sha256", Buffer.from(token, "hex"))
				.update(`manifest:${manifest}`).update(request.subarray(0, 32)).digest("hex");
			socket.end(Buffer.concat([Buffer.from(`${manifest}:${mac}\n`), bytes]));
		});
	});
	legacy.listen({ host: "127.0.0.1", port: 0 });
	await once(legacy, "listening");
	t.after(() => legacy.close());
	const address = legacy.address();
	assert.ok(address && typeof address !== "string");
	const f = readFixture();
	f.announce({ port: address.port, token });
	await assert.rejects(f.fetchTree(), /Invalid worker tree identity/);
	assert.deepEqual(f.notifications, []);
});

test("read-only tree transport handles one escaped field larger than 32 MiB", async (t) => {
	const f = readFixture();
	// The emoji straddles the serializer's 16 KiB boundary; the isolated
	// surrogate and the newline must survive byte framing intact as well.
	const text = "x".repeat(16_383) + "😀\ud800\n\"" + "z".repeat(33 * 1024 * 1024);
	const image = { type: "image", mimeType: "image/png", data: text };
	const node = { entry: { id: "huge", type: "message", message: { role: "user", content: [image] } }, children: [] };
	const snapshot: VerifiedTree = { sessionId: oldSession, instanceId: oldInstance, leafId: "huge", tree: [node] };
	const channel = await openTreeChannel(() => snapshot);
	t.after(() => channel.close());
	f.announce(channel);
	assert.deepEqual(await f.fetchTree(), snapshot);
});

test("worker enforces encoded byte bounds before sending a tree", async (t) => {
	const f = readFixture();
	const escapes = "\x00".repeat(33 * 1024 * 1024); // >192 MiB on the JSON wire.
	const node = { entry: { id: "big", info: escapes }, children: [] };
	const channel = await openTreeChannel(() => ({ sessionId: oldSession, instanceId: oldInstance, leafId: "big", tree: [node] }));
	t.after(() => channel.close());
	f.announce(channel);
	await assert.rejects(f.fetchTree(), /worker tree is malformed or exceeds the inspection budget/i);
});
