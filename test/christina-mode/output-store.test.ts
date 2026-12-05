import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChristinaOutputStore } from "../../mpep/christina-mode/output-store.ts";

function archive(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "christina-outputs-"));
	const w1 = join(root, "workers", "w1");
	const w2 = join(root, "workers", "w2");
	mkdirSync(w1, { recursive: true });
	mkdirSync(w2);
	t.after(() => rmSync(root, { force: true, recursive: true }));
	return { root, w1, w2, store: new ChristinaOutputStore(root) };
}

test("full outputs survive reopening, preserve exact text, and are isolated per slot", t => {
	const { root, store } = archive(t);
	const text = "\n\x1b[31m🚀 raw output\x1b[0m\n".repeat(128);
	const first = store.persist("w1", { text, sessionId: "session-a", completedAt: 123 });
	const second = store.persist("w1", { text: "newest", completedAt: 122 });
	const other = store.persist("w2", { text: "other worker", completedAt: 123 });
	const reopened = new ChristinaOutputStore(root);
	assert.deepEqual(reopened.getOutput("w1", first.outputId), {
		outputId: first.outputId, completedAt: 123, sessionId: "session-a", text,
	});
	assert.equal(first.totalLength, text.length);
	assert.deepEqual(reopened.getLatestOutput("w1"), second);
	assert.deepEqual(reopened.getLatestOutput("w2"), other);
	assert.equal(reopened.getOutput("w2", first.outputId), undefined);
	assert.equal(reopened.getOutput("w1", other.outputId), undefined);
	assert.equal(reopened.getOutput("w1", "../../workers/w2/meta"), undefined);
});

test("outputs require an allocated slot and reject redirected archives and linked reports", t => {
	const { root, w1, w2, store } = archive(t);
	const completion = { text: "report", completedAt: 123 };
	assert.throws(() => store.persist("w3", completion), /existing christina worker slot/i);
	assert.throws(() => store.persist("w1", { ...completion, text: " \n" }), /invalid/i);
	const { outputId } = store.persist("w1", completion);
	const source = join(w1, "outputs", `${outputId}.jsonl`);
	linkSync(source, join(w2, "hardlink.json"));
	assert.throws(() => store.getOutput("w1", outputId), /invalid christina output file/i);
	const redirect = join(root, "workers", "w3");
	symlinkSync(w2, redirect, process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => store.persist("w3", completion), /invalid christina output directory/i);
	assert.throws(() => store.getLatestOutput("w3"), /invalid christina output directory/i);
});
