import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mainSessionDir } from "../../mpep/relay-mode/paths.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { RelayUnreadEvents } from "../../mpep/relay-mode/unread-events.ts";

function fixture(t: TestContext, key = "unread-events") {
	const root = fs.mkdtempSync(join(tmpdir(), "relay-unread-test-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const archive = mainSessionDir(key, root);
	const rosters: RelayRosterStore[] = [];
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
		file: join(archive, "relay-unread-events.json"),
		open: () => RelayUnreadEvents.open(key, root),
		lease: () => {
			const roster = RelayRosterStore.open(key, root, { cwd: root });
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

test("unsafe paths and corrupt snapshots fail closed instead of replacing pending data", (t) => {
	const archive = fixture(t, "../not-a-path");
	archive.lease();
	const writer = archive.open();
	assert.throws(() => writer.record("../w1", "invalid worker"), /worker ID/);
	const outside = join(archive.root, "outside");
	fs.mkdirSync(outside);
	const linkedArchive = mainSessionDir("linked-archive", archive.root);
	fs.symlinkSync(outside, linkedArchive, "junction");
	assert.throws(() => RelayUnreadEvents.open("linked-archive", archive.root).list("w1"), /archive directory/);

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
