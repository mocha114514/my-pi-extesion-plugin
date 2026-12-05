import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { buildNodePageData, buildTreeIndexData, formatNodeDetail, formatTreeIndex, formatTreeToolPage } from "../../mpep/christina-mode/tree.ts";

import { pageUtf16Text } from "../../mpep/christina-mode/history-text-page.ts";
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
	const messages = [
		{ role: "user", content: "A long beginning. ".repeat(80) },
		{ role: "toolResult", toolName: "read", content: "output" },
		{ role: "assistant", content: "Done" },
	];
	const tree = [node(entryId, messages[0]!, [node("tool", messages[1]!, [node("leaf", messages[2]!)])])];
	const snapshot = { tree, leafId: "leaf", sessionId: oldSession, instanceId: oldInstance };
	const first = formatTreeToolPage(workerId, snapshot, { includeTools: true, limit: 1 }).data;
	assert.deepEqual(first.pagination, {
		hasMore: true,
		nextOffset: 1,
		nextAction: {
			tool: "christina_status",
			args: { workerId, view: "tree", includeTools: true, offset: 1, limit: 1, treeRevision: first.treeRevision },
		},
	});
	const withTools = formatTreeToolPage(workerId, snapshot, {
		includeTools: true, offset: 1, limit: 1, treeRevision: first.treeRevision,
	}).data;
	assert.equal(withTools.entries.some((entry: { entryId: string; role?: string }) => entry.entryId === "tool" && entry.role === "toolResult"), true);
	const withoutTools = JSON.parse(formatTreeIndex(workerId, tree, "leaf", false, 1, 1));
	assert.equal(withoutTools.entries.some((entry: { entryId: string }) => entry.entryId === "tool"), false);

	const nodePage = JSON.parse(formatNodeDetail(workerId, tree, entryId, 0, 500));
	assert.equal(nodePage.entryId, entryId);
	assert.equal(typeof nodePage.page.nextOffset, "number");
	assert.ok(nodePage.page.nextOffset > 0 && nodePage.page.nextOffset <= 500);
	assert.deepEqual(nodePage.page.nextAction, {
		tool: "christina_status",
		args: { workerId, view: "node", entryId, offset: nodePage.page.nextOffset, nodeRevision: nodePage.nodeRevision },
	});
});

test("node inspection describes attachments without exposing payloads", () => {
	const image = { type: "image", data: "RAW_BASE64_SENTINEL", mimeType: "image/png" };
	const other = { type: "audio", data: "RAW_AUDIO_SENTINEL" };
	const messages = [
		{ role: "user", content: [image] },
		{ role: "toolResult", toolName: "view", content: [image, { type: "text", text: "tool caption" }] },
		{ role: "custom", content: [other] },
		{ role: "assistant", content: [{ type: "text", text: "assistant caption" }, image] },
	];
	const tree = messages.map((message, index) => node(String(index), message));
	const rawBodies = messages.map((_, index) => formatNodeDetail("w1", tree, String(index)));
	const bodies = rawBodies.map((body) => JSON.parse(body));
	assert.equal(bodies[0].role, "user");
	assert.match(bodies[0].content, /Role: user\n\n\[Image omitted\]/);
	assert.match(bodies[1].content, /\[Image omitted\]\ntool caption/);
	assert.match(bodies[2].content, /\[Non-text content omitted\]/);
	assert.match(bodies[3].content, /assistant caption\n\[Image omitted\]/);

	assert.doesNotMatch(rawBodies.join("\n"), /RAW_BASE64_SENTINEL|RAW_AUDIO_SENTINEL/);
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

	const outline = JSON.parse(formatTreeIndex("w1", tree, "tool"));
	assert.equal(outline.entries[0].type, "context_edit");
	assert.match(outline.entries[0].preview, /replace context content for entry original/);

	const rawRevised = formatNodeDetail("w1", tree, "edit");
	const revised = JSON.parse(rawRevised);
	assert.match(revised.content, /Target Entry ID: original[\s\S]*original entry remains in history[\s\S]*\[Image omitted\]\nreplacement text/);
	const omitted = JSON.parse(formatNodeDetail("w1", tree, "omit"));
	assert.match(omitted.content, /omitted from model context/);

	const rawShell = formatNodeDetail("w1", tree, "bash");
	const shell = JSON.parse(rawShell);
	assert.match(shell.content, /\$ printf safe\n\[Base64 data omitted\]\nExit code: 7\nCancelled by worker\.\nOutput truncated by worker\.\nExcluded from model context\./);

	const bashSaveFailure = {
		role: "bashExecution",
		command: "seq 10000",
		output: "1\n2",
		exitCode: 0,
		truncated: true,
		fullOutputError: "ENOSPC: no space left on device",
	};
	const shellSaveFailure = JSON.parse(formatNodeDetail("w1", [node("bash-err", bashSaveFailure)], "bash-err"));
	assert.match(shellSaveFailure.content, /Output truncated by worker\.\nFull output not saved: ENOSPC: no space left on device/);

	const rawToolBody = formatNodeDetail("w1", tree, "tool");
	const toolBody = JSON.parse(rawToolBody);
	assert.match(toolBody.content, /\[Image omitted\]/);
	assert.doesNotMatch([rawRevised, rawShell, rawToolBody].join("\n"), /CONTEXT_IMAGE_PAYLOAD|BASH_BASE64_PAYLOAD/);
});

test("tree and node render persisted system updates", () => {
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

	const rawOutline = formatTreeIndex("w1", tree, "done");
	const outline = JSON.parse(rawOutline);
	assert.equal(outline.entries[0].entryId, "system");
	assert.equal(outline.entries[0].role, "system");
	assert.match(outline.entries[0].preview, /^base instructions/);
	assert.deepEqual(outline.entries[0].toolChanges, ["Tools added: initial_lookup"]);
	assert.equal(outline.entries[2].entryId, "update");
	assert.match(outline.entries[2].preview, /Removed system prompt section "environment"/);
	assert.deepEqual(outline.entries[2].toolChanges, ["Tools added: inspect", "Tools removed: old_tool"]);

	const systemDetail = JSON.parse(formatNodeDetail("w1", tree, "system"));
	assert.match(systemDetail.content, /Role: system[\s\S]*base instructions[\s\S]*"environment":[\s\S]*local environment/);

	const rawDetail = formatNodeDetail("w1", tree, "update");
	const detail = JSON.parse(rawDetail);
	assert.match(detail.content, /revised workspace[\s\S]*Tools added: inspect[\s\S]*Tools removed: old_tool/);
	assert.match(detail.content, /Historical description[\s\S]*"default": "\[Sensitive value omitted\]"[\s\S]*"default": 123[\s\S]*"constrainedSampling": false/);
	assert.match(detail.content, /\[Base64 data omitted\][\s\S]*\[Image omitted\]/);
	assert.doesNotMatch(rawDetail, /RAW_SCHEMA_PASSWORD|REMOVED_FIELDS|ENCODED_SCHEMA_EXAMPLE|ATTACHMENT_SCHEMA_EXAMPLE/);
	assert.doesNotMatch(rawOutline, /Historical description|RAW_SCHEMA_PASSWORD|constrainedSampling|HIDDEN_INITIAL_DESCRIPTION/);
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
	const rawOutline = formatTreeIndex("w1", [entry, plain, clipped, attachment], "clip");
	const outline = JSON.parse(rawOutline);
	assert.equal(outline.entries[0].preview, "first second third");
	assert.equal(outline.entries[1].label, "label");
	assert.equal(outline.entries[1].preview, "plain text");
	assert.equal(outline.entries[2].isLeaf, true);
	assert.equal(outline.entries[2].preview, `${"x".repeat(86)}...`);
	assert.equal(outline.entries[3].preview, "[Base64 data omitted]");
	assert.doesNotMatch(rawOutline, /RAW_BASE64/);
});

test("tree tool enforces the final JSON byte cap while retaining the leaf and exact continuation", () => {
	const wide = '\u202e"'.repeat(80);
	const roots = Array.from({ length: 105 }, (_, index) => ({
		...node(String(index), { role: "user", content: wide }),
		label: wide,
	}));
	const leaf = node("leaf", { role: "toolResult", toolName: wide.repeat(1_000), content: "current leaf" });
	const snapshot = { tree: [...roots, leaf], leafId: "leaf", sessionId: oldSession, instanceId: oldInstance };
	assert.equal(buildTreeIndexData("w1", snapshot.tree, "leaf").entries.length, 100);

	const reviewed: string[] = [];
	let offset = 0;
	let treeRevision: string | undefined;
	do {
		const { text, data } = formatTreeToolPage("w1", snapshot, { offset, treeRevision });
		assert.ok(Buffer.byteLength(text) <= 24 * 1024);
		assert.deepEqual(JSON.parse(text).data, data);
		assert.equal(data.sessionId, oldSession);
		assert.equal(data.instanceId, oldInstance);
		assert.equal(data.leafId, "leaf");
		assert.equal(data.offset, offset);
		assert.equal((data.leafEntry ?? data.entries.find((row) => row.isLeaf))?.entryId, "leaf");
		assert.ok(data.entries.length > 0);
		reviewed.push(...data.entries.map(({ entryId }) => entryId));
		treeRevision ??= data.treeRevision;
		assert.equal(data.treeRevision, treeRevision);
		if (!data.pagination.hasMore) break;
		const next = data.pagination.nextOffset!;
		assert.equal(next, offset + data.entries.length);
		assert.deepEqual(data.pagination.nextAction?.args, {
			workerId: "w1", view: "tree", includeTools: false, offset: next, limit: 100, treeRevision,
		});
		offset = next;
	} while (offset < snapshot.tree.length);
	assert.ok(offset > 0, "the escaped rows need more than one page");
	assert.deepEqual(reviewed, snapshot.tree.map(({ entry }) => entry.id));
});

test("tree continuations reject changed snapshots, filters and invalid offsets", () => {
	const root = node("root", { role: "user", content: "start" });
	const leaf = node("last", { role: "assistant", content: "a".repeat(300) });
	const snapshot = { tree: [root, leaf], leafId: "last", sessionId: oldSession, instanceId: oldInstance };
	const { data } = formatTreeToolPage("w1", snapshot, { limit: 1 });
	const cursor = { offset: 1, limit: 1, treeRevision: data.treeRevision };
	for (const altered of [
		{ ...snapshot, leafId: null },
		{ ...snapshot, instanceId: newInstance },
		{ ...snapshot, sessionId: newSession },
		{ ...snapshot, tree: [leaf, root] },
		{ ...snapshot, tree: [root, node("last", { role: "assistant", content: "a".repeat(299) + "b" })] },
	]) {
		assert.throws(() => formatTreeToolPage("w1", altered, cursor), /tree revision changed/);
	}
	assert.throws(() => formatTreeToolPage("w1", snapshot, { ...cursor, includeTools: true }), /tree revision changed/);
	assert.throws(() => formatTreeToolPage("w1", snapshot, { offset: 1 }), /requires.*treeRevision/);
	assert.throws(() => formatTreeToolPage("w1", snapshot, { ...cursor, offset: 3 }), /past the end/);
	assert.throws(() => formatTreeToolPage("w1", snapshot, { ...cursor, offset: 0.5 }), /exact offset/);
});

test("node continuations reject stale revisions and do not depend on hidden attachment bytes", () => {
	const make = (data: string, caption: string) => [node("example", {
		role: "user",
		content: [{ type: "image", data }, { type: "text", text: caption }],
	})];
	const caption = "😀" + "\x00".repeat(500) + " end";
	const original = make("raw original", caption);
	const first = buildNodePageData("w1", original, "example", 0, 500);
	const page = first.page!;
	const revision = first.nodeRevision!;
	const offset = page.nextOffset!;
	assert.ok(offset > 0);
	const second = buildNodePageData("w1", make("raw changed", caption), "example", offset, 500, revision);
	const whole = buildNodePageData("w1", original, "example");
	assert.equal(second.page?.offset, offset);
	assert.equal(second.nodeRevision, revision);
	assert.equal(first.content! + second.content!, whole.content!.slice(0, second.page?.end));
	assert.throws(() => buildNodePageData("w1", make("raw original", caption + "!"), "example", offset, 500, revision), /node revision changed/);
	assert.throws(() => buildNodePageData("w1", original, "example", offset, 500), /requires.*nodeRevision/);
	assert.throws(() => buildNodePageData("w1", original, "example", page.totalLength + 1, 500, revision), /past the end/);
	assert.throws(() => buildNodePageData("w1", original, "example", first.content!.indexOf("😀") + 1, 500, revision), /surrogate pair/);
});

test("raw output pages preserve exact UTF-16 positions across the default limit", () => {
	const text = "x".repeat(65_535) + "😀tail\ud800";
	const first = pageUtf16Text(text, 0);
	assert.equal(first.end, 65_535);
	const second = pageUtf16Text(text, first.nextOffset!);
	assert.equal(second.nextOffset, undefined);
	assert.equal(first.text + second.text, text);
	for (const badOffset of [-1, 0.5, Number.NaN, 65_536, text.length + 1]) {
		assert.throws(() => pageUtf16Text(text, badOffset), /exact UTF-16 position/);
	}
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
	const verified = await f.fetchTree();
	assert.deepEqual(verified, snapshot);
	assert.equal(formatTreeToolPage("w1", verified).data.treeRevision, formatTreeToolPage("w1", snapshot).data.treeRevision);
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
