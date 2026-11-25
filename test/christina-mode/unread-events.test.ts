import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mainSessionDir } from "../../mpep/christina-mode/paths.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/unread-events.ts";

function fixture(t: TestContext, key = "unread-events") {
	const root = fs.mkdtempSync(join(tmpdir(), "christina-unread-test-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const archive = mainSessionDir(key, root);
	const rosters: ChristinaRosterStore[] = [];
	t.after(() => {
		try {
			for (const roster of rosters.reverse()) assert.ok(roster.close());
		} finally {
			if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgent;
			fs.rmSync(root, { force: true, recursive: true });
		}
	});
	return {
		root,
		archive,
		file: join(archive, "christina-unread-events.json"),
		open: () => ChristinaUnreadEvents.open(key, root),
		lease: () => {
			const roster = ChristinaRosterStore.open(key, root, { cwd: root });
			rosters.push(roster);
			return roster;
		},
	};
}

test("unread events survive lease reopen and consumption affects only the selected worker and IDs", (t) => {
	const archive = fixture(t);
	const roster = archive.lease();
	const w1 = roster.allocate();
	const w2 = roster.allocate();
	const writer = archive.open();
	const secondHandle = archive.open();
	assert.deepEqual(writer.list(w1), []);
	writer.record(w1, "same message");
	secondHandle.record(w2, "other worker");
	secondHandle.record(w1, "same message");
	const listed = writer.list(w1);
	assert.deepEqual(listed.map((event) => [event.workerId, event.message]), [[w1, "same message"], [w1, "same message"]]);
	assert.ok(listed.every((event) => Number.isSafeInteger(event.createdAt) && event.createdAt > 0));
	assert.notEqual(listed[0]!.id, listed[1]!.id);
	const other = writer.list(w2);
	writer.record(w1, "arrived after list");
	const latest = writer.list(w1).at(-1)!;
	assert.ok(roster.close());
	const reader = archive.open();
	assert.deepEqual(reader.list(w1), [...listed, latest]);
	assert.throws(() => reader.consume(w1, [listed[0]!.id]), /roster lease/);
	archive.lease();
	assert.throws(() => writer.record(w1, "from obsolete owner"), /closed|ownership/);
	const reopened = archive.open();
	reopened.consume(w1, [listed[0]!.id, listed[0]!.id, other[0]!.id, "unknown"]);
	reopened.consume(w1, [listed[0]!.id]);
	assert.deepEqual(archive.open().list(w1), [listed[1], latest]);
	assert.deepEqual(archive.open().list(w2), other);
});

test("a failed snapshot replacement preserves all unread events for retry", (t) => {
	const archive = fixture(t);
	archive.lease();
	const writer = archive.open();
	writer.record("w1", "first");
	writer.record("w1", "second");
	const expected = writer.list("w1");
	const rename = t.mock.method(fs, "renameSync", () => { throw new Error("injected rename failure"); });
	syncBuiltinESMExports();
	try {
		assert.throws(() => writer.consume("w1", expected.map(({ id }) => id)), /injected rename failure/);
		assert.throws(() => writer.record("w1", "failed record"), /injected rename failure/);
		assert.deepEqual(archive.open().list("w1"), expected);
		assert.equal(fs.readdirSync(archive.archive).some((name) => name.endsWith(".tmp")), false);
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
	writer.consume("w1", expected.map(({ id }) => id));
	assert.deepEqual(archive.open().list("w1"), []);
});

test("held stores use their physical paths, not the Pi directory at handle creation", (t) => {
	const first = fixture(t, "physical-archive");
	const owner = first.lease();
	const firstId = owner.allocate();
	process.env.PI_CODING_AGENT_DIR = join(first.root, "other-agent");
	const other = first.lease();
	const otherId = other.allocate();
	const writer = ChristinaUnreadEvents.open(owner);
	const secondWriter = ChristinaUnreadEvents.open(other);
	writer.record(firstId, "first physical archive");
	secondWriter.record(otherId, "second physical archive");
	assert.deepEqual(writer.list(firstId).map(event => event.message), ["first physical archive"]);
	assert.deepEqual(secondWriter.list(otherId).map(event => event.message), ["second physical archive"]);
	assert.match(fs.readFileSync(first.file, "utf8"), /first physical archive/);
	assert.ok(owner.close());
	assert.throws(() => writer.record(firstId, "stale writer"), /closed|ownership/);
});

test("listing pages survives acknowledgment and continues long bodies with exact IDs and offsets", (t) => {
	const archive = fixture(t);
	const writer = ChristinaUnreadEvents.open(archive.lease());
	const long = "x".repeat(11_999) + "😀" + "末".repeat(25_000);
	writer.persist([
		{ id: "first-full-uuid", workerId: "w1", message: "first", createdAt: 1 },
		{ id: "long-full-uuid", workerId: "w1", message: long, createdAt: 2 },
		{ id: "last-full-uuid", workerId: "w1", message: "last", createdAt: 3 },
		{ id: "another-worker", workerId: "w2", message: "foreign", createdAt: 3 },
	]);
	const first = writer.listUnreadPage("w1", { limit: 1 });
	assert.deepEqual(first.events.map(event => event.id), ["first-full-uuid"]);
	writer.consume("w1", [first.events[0].id]);
	const beginning = writer.listUnreadPage("w1", { cursor: first.nextCursor, limit: 1 });
	assert.deepEqual(beginning, writer.listUnreadPage("w1", { cursor: "long-full-uuid", offset: 0, limit: 1 }));
	assert.equal(beginning.nextOffset, 11_999, "don't split the surrogate pair at the page limit");
	let message = "";
	let page = beginning;
	while (true) {
		const [event] = page.events;
		assert.equal(event.id, "long-full-uuid");
		assert.equal(event.offset, message.length);
		assert.equal(event.totalLength, long.length);
		message += event.message;
		if (!event.truncated) break;
		page = writer.listUnreadPage("w1", { cursor: page.nextCursor, offset: page.nextOffset, limit: 1 });
	}
	assert.equal(message, long);
	assert.deepEqual(writer.listUnreadPage("w1", { cursor: page.nextCursor }).events.map(event => event.id), ["last-full-uuid"]);
	writer.consume("w1", ["long-full-uuid"]);
	const next = writer.listUnreadPage("w1", { cursor: beginning.nextCursor, offset: beginning.nextOffset });
	assert.equal(next.events[0].id, "last-full-uuid");
	assert.equal(next.events[0].offset, 0);
	assert.throws(() => writer.listUnreadPage("w2", { cursor: first.nextCursor }), /cursor/i);
	assert.throws(() => writer.listUnreadPage("w1", { cursor: "another-worker" }), /event ID/i);
});

test("publication recovery never resurrects an event consumed by a predecessor before journal cleanup", (t) => {
	const archive = fixture(t);
	const owner = archive.lease();
	const writer = ChristinaUnreadEvents.open(owner);
	const incoming = { id: "legacy-stable-occurrence", workerId: "w1", message: "once", createdAt: 1 };
	const journal = join(archive.archive, "christina-unread-pending.json");
	const receipts = join(archive.archive, "christina-unread-receipts.json");
	const renameSync = fs.renameSync;
	const rename = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
		if (args[1] === receipts) throw new Error("injected post-commit receipt failure");
		renameSync(...args);
	});
	syncBuiltinESMExports();
	try {
		writer.persist([incoming]);
		assert.deepEqual(writer.list("w1"), [incoming]);
		const { publication } = JSON.parse(fs.readFileSync(journal, "utf8"));
		assert.ok(publication);
		assert.equal(fs.existsSync(join(archive.archive, publication)), false);
		// The predecessor honors the v1 snapshot but does not know the journal.
		const replacement = join(archive.archive, "predecessor.tmp");
		fs.writeFileSync(replacement, "[]");
		fs.renameSync(replacement, archive.file);
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(owner.close());
	const successor = ChristinaUnreadEvents.open(archive.lease());
	successor.persist([incoming]);
	assert.deepEqual(successor.list("w1"), []);
	assert.equal(fs.existsSync(journal), false);
});

test("unsafe paths and corrupt snapshots fail closed instead of replacing pending data", (t) => {
	const archive = fixture(t, "../not-a-path");
	archive.lease();
	const writer = archive.open();
	assert.throws(() => writer.record("../w1", "invalid worker"), /worker ID/);
	const outside = join(archive.root, "outside");
	fs.mkdirSync(outside);
	const linkedArchive = mainSessionDir("linked-archive", archive.root);
	fs.symlinkSync(outside, linkedArchive, "junction");
	assert.throws(() => ChristinaUnreadEvents.open("linked-archive", archive.root).list("w1"), /archive directory/);

	const external = join(outside, "events.json");
	fs.writeFileSync(external, "[]");
	fs.linkSync(external, archive.file);
	assert.throws(() => writer.list("w1"), /event file/);
	assert.throws(() => writer.record("w1", "must not replace a linked file"), /event file/);
	assert.equal(fs.readFileSync(external, "utf8"), "[]");
	fs.unlinkSync(archive.file);

	const corrupt = '[{"id":"pending","workerId":"w1","message":"pending","createdAt":0},null]';
	fs.writeFileSync(archive.file, corrupt);
	assert.throws(() => writer.record("w1", "must not discard corrupt data"), /event data/);
	assert.throws(() => writer.consume("w1", ["pending"]), /event data/);
	assert.equal(fs.readFileSync(archive.file, "utf8"), corrupt);
});
