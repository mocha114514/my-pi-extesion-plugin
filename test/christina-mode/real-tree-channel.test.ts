import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ChristinaRpcClient, setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";

const piRoot = process.env.MPEP_CHRISTINA_TEST_PI_ROOT ?? fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent/", import.meta.url));
const cli = resolve(piRoot, process.env.MPEP_CHRISTINA_TEST_PI_ENTRY ?? "dist/bundle/cli.js");

// The two archives have identical entries, IDs, timestamps and leaf, but distinct
// session headers. A digest over entries alone cannot distinguish these inputs.
test("real Pi rebinds the read-only tree channel on switch between byte-identical branches", {
	skip: !existsSync(cli) && "Pi CLI is unavailable", timeout: 60_000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "christina-real-tree-"));
	const agent = join(root, "agent");
	mkdirSync(agent);
	const argv = process.argv;
	process.argv = [process.execPath, cli];
	const restoreEntry = setChristinaPiEntryForTest(cli);
	const keepAlive = setInterval(() => {}, 1_000);
	const timestamp = "2026-01-01T00:00:00.000Z";
	const thinking = { type: "thinking_level_change", id: "00001111", parentId: null, timestamp, thinkingLevel: "off" };
	const record = {
		type: "message", id: "abcd1234", parentId: thinking.id, timestamp,
		message: { role: "user", content: "identical fixture entry", timestamp: Date.parse(timestamp) },
	};
	const files = [randomUUID(), randomUUID()].map(id => {
		const file = join(root, `${id}.jsonl`);
		const contents = [JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp }), JSON.stringify(thinking), JSON.stringify(record), ""].join("\n");
		writeFileSync(file, contents);
		return { id, file, contents };
	});
	const entry = fileURLToPath(new URL("../../mpep/christina-mode/index.ts", import.meta.url));
	const client = new ChristinaRpcClient(root, ["--mode", "rpc", "--no-extensions", "-e", entry, "--session", files[0].file], {
		PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", MPEP_CHRISTINA_WORKER: "1",
	});
	let turns = 0;
	client.onEvent(event => { if (event.type === "agent_start") turns++; });
	try {
		await client.start();
		const first = await client.getVerifiedTree();
		assert.equal(first.sessionId, files[0].id);
		assert.equal(first.leafId, record.id);
		assert.equal(first.tree.length, 1);
		assert.ok(first.instanceId);
		const bindings = new Set([first.instanceId]);
		for (const target of [files[1], files[0]]) {
			const switched = await client.send({ type: "switch_session", sessionPath: target.file }, 10_000);
			assert.notEqual((switched as { cancelled?: boolean }).cancelled, true);
			const verified = await client.getVerifiedTree();
			assert.equal(verified.sessionId, target.id);
			assert.ok(verified.instanceId);
			assert.ok(!bindings.has(verified.instanceId), "returning to the same archive creates a new binding");
			bindings.add(verified.instanceId);
			assert.equal(verified.leafId, first.leafId);
			assert.deepEqual(verified.tree, first.tree);
		}
		assert.equal(turns, 0, "tree reads must never dispatch model input");
		for (const archive of files) assert.equal(readFileSync(archive.file, "utf8"), archive.contents);
	} finally {
		try {
			await client.gracefulStop();
			for (let i = 0; i < 100 && (!client.hasExited() || !client.isProcessConfirmedDead()); i++) await delay(30);
			assert.ok(client.hasExited() && client.isProcessConfirmedDead(), "the guardian and its writer must have stopped");
		} finally {
			clearInterval(keepAlive);
			restoreEntry();
		process.argv = argv;
			rmSync(root, { recursive: true, force: true });
		}
	}
});
