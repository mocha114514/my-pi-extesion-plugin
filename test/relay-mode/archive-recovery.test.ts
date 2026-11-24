import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { buildWorkerSessionKey } from "../../mpep/relay-mode/paths.ts";
import { createWorkerSessionFile, discoverOrphanSession, ensureSessionMatchesCwd, findExistingSessionFile, REBASE_COMPLETE_FILE } from "../../mpep/relay-mode/worker/session-files.ts";
import { canonicalizeFsPath } from "../../mpep/relay-mode/worker/types.ts";

function slot(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-relay-archive-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function header(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" })}\n`;
}

const row = `${JSON.stringify({ type: "session_info", id: "row-1", parentId: null, name: "keep" })}\n`;

function stage(dir: string, base: string, id: string): string {
	const stagingDir = fs.mkdtempSync(path.join(dir, ".rebase-"));
	const transcript = path.join(stagingDir, base);
	fs.writeFileSync(transcript, header(id, dir) + row);
	fs.writeFileSync(path.join(stagingDir, REBASE_COMPLETE_FILE), JSON.stringify({ target: base, entries: 1 }));
	return transcript;
}

test("only an exact saved path or its verified same-name backup can wake the archive", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "saved_abc.jsonl");
	const copy = path.join(dir, "other_abc.jsonl");
	const backup = `${saved}.rebased-1.bak`;
	fs.writeFileSync(copy, header("abc", dir) + row.repeat(2));
	assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /exact path/);
	assert.equal(fs.existsSync(saved), false);

	fs.writeFileSync(saved, header("abc2", dir));
	assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /not be verified/);
	assert.equal(fs.readFileSync(saved, "utf8"), header("abc2", dir));
	fs.unlinkSync(saved);

	fs.writeFileSync(backup, header("abc", dir) + row);
	assert.deepEqual(findExistingSessionFile(dir, "abc", true, saved), { file: saved });
	assert.equal(fs.readFileSync(saved, "utf8"), header("abc", dir) + row);
	assert.equal(fs.readFileSync(copy, "utf8"), header("abc", dir) + row.repeat(2));
	assert.equal(findExistingSessionFile(dir, "abc", true).recoveryBlocked, true);
});

test("foreign filename overlaps and artifacts are not recovery evidence for a known ID", (t) => {
	const dir = slot(t);
	const foreignLive = path.join(dir, "abc2.jsonl");
	const foreignBackup = path.join(dir, "old_abc.jsonl.rebased-1.bak");
	fs.writeFileSync(foreignLive, header("abc2", dir));
	fs.writeFileSync(foreignBackup, header("abc2", dir));
	const foreignStage = stage(dir, "stage_abc.jsonl", "abc2");
	assert.deepEqual(findExistingSessionFile(dir, "abc", true), {});
	assert.equal(fs.readFileSync(foreignLive, "utf8"), header("abc2", dir));
	assert.equal(fs.readFileSync(foreignBackup, "utf8"), header("abc2", dir));
	assert.equal(fs.readFileSync(foreignStage, "utf8"), header("abc2", dir) + row);
	fs.writeFileSync(path.join(dir, "different-name.jsonl"), header("abc", dir));
	assert.match(discoverOrphanSession(dir)?.reason ?? "", /ambiguous/);
	assert.equal(findExistingSessionFile(dir, "abc", true).file, path.join(dir, "different-name.jsonl"));
});

test("completed stages do not overwrite an equally named foreign transcript", (t) => {
	const dir = slot(t);
	const foreign = path.join(dir, "abc.jsonl");
	fs.writeFileSync(foreign, header("abc2", dir));
	const ownStage = stage(dir, "abc.jsonl", "abc");
	assert.match(findExistingSessionFile(dir, "abc", true).reason ?? "", /overwrite/);
	assert.equal(fs.readFileSync(foreign, "utf8"), header("abc2", dir));
	assert.equal(fs.readFileSync(ownStage, "utf8"), header("abc", dir) + row);
});

for (const method of ["readdirSync", "lstatSync", "openSync", "readSync"] as const) {
	test(`archive ${method} failure is not damage, absence, or permission to recover elsewhere`, (t) => {
		const dir = slot(t);
		const saved = path.join(dir, "exact_abc.jsonl");
		const backup = `${saved}.rebased-1.bak`;
		const original = header("abc", dir) + row + '{"type":"message"';
		fs.writeFileSync(saved, original);
		fs.writeFileSync(backup, header("abc", dir) + row);
		const initial = fs.readdirSync(dir).sort();
		const actual = fs[method];
		const injected = t.mock.method(fs, method, (...args: unknown[]) => {
			if (method === "readSync" || args[0] === dir || args[0] === saved) {
				throw Object.assign(new Error(`injected ${method} I/O failure`), { code: "EIO" });
			}
			return Reflect.apply(actual, fs, args);
		});
		syncBuiltinESMExports();
		try {
			const result = findExistingSessionFile(dir, "abc", true, method === "readdirSync" ? undefined : saved);
			assert.equal(result.recoveryBlocked, true);
			assert.match(result.reason ?? "", /injected.*I\/O failure/);
		} finally {
			injected.mock.restore();
			syncBuiltinESMExports();
		}
		assert.deepEqual(fs.readdirSync(dir).sort(), initial);
		assert.equal(fs.readFileSync(saved, "utf8"), original);
		assert.equal(fs.readFileSync(backup, "utf8"), header("abc", dir) + row);
	});
}

test("only an incomplete final JSON record is salvaged, including a torn UTF-8 character", (t) => {
	const dir = slot(t);
	const prefix = header("abc", dir) + row;
	const tails = [Buffer.from('{"type":"message","value":fal'), Buffer.from('{"type":"message","text":"😃').subarray(0, -2)];
	for (const [index, partial] of tails.entries()) {
		const saved = path.join(dir, `torn-${index}.jsonl`);
		const original = Buffer.concat([Buffer.from(prefix), partial]);
		fs.writeFileSync(saved, original);
		const found = findExistingSessionFile(dir, "abc", true, saved);
		assert.ok(found.file);
		assert.notEqual(found.file, saved);
		assert.equal(path.dirname(found.file), dir);
		assert.match(found.warning ?? "", /preserved the original unchanged/);
		assert.deepEqual(fs.readFileSync(saved), original);
		assert.equal(fs.readFileSync(found.file, "utf8"), prefix);
	}

	const saved = path.join(dir, "damaged.jsonl");
	for (const damage of ['{"type":"message","value":fl', '{"type":"message"\n', 'not-json']) {
		fs.writeFileSync(saved, prefix + damage);
		const found = findExistingSessionFile(dir, "abc", true, saved);
		assert.equal(found.recoveryBlocked, true);
		assert.equal(found.warning, undefined);
		assert.equal(fs.readFileSync(saved, "utf8"), prefix + damage);
	}
});

test("an interrupted prefix publication or metadata pin recovers the same verified copy", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "exact_abc.jsonl");
	const prefix = header("abc", dir) + row;
	const original = prefix + '{"type":"message"';
	fs.writeFileSync(saved, original);
	const rename = fs.renameSync;
	const interrupt = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (path.basename(String(from)) === "prefix") throw Object.assign(new Error("interrupted prefix publication"), { code: "EIO" });
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /interrupted prefix publication/);
		assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")), [path.basename(saved)]);
	} finally {
		interrupt.mock.restore();
		syncBuiltinESMExports();
	}
	const recovered = findExistingSessionFile(dir, "abc", true, saved).file;
	assert.ok(recovered);
	assert.equal(fs.readFileSync(recovered, "utf8"), prefix);
	// The previous attempt may have died before saving either a new pin or
	// any pin at all. Neither path may produce a different recovered copy.
	assert.equal(findExistingSessionFile(dir, "abc", true, saved).file, recovered);
	assert.equal(findExistingSessionFile(dir, "abc", true).file, recovered);
	assert.deepEqual(findExistingSessionFile(dir, "abc", false), { pendingRecovery: true });
	assert.equal(fs.readFileSync(saved, "utf8"), original);
	fs.writeFileSync(recovered, prefix + row);
	assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /Recovered prefix changed/);
	assert.match(findExistingSessionFile(dir, "abc", true).reason ?? "", /Recovered prefix changed/);
	assert.deepEqual(findExistingSessionFile(dir, "abc", true, recovered), { file: recovered });
});

test("exact startup creation never opens a same-ID hardlink or overwrites an occupied path", (t) => {
	const dir = slot(t);
	const foreign = path.join(dir, "foreign.jsonl");
	fs.writeFileSync(foreign, header("abc", dir) + row);
	fs.linkSync(foreign, path.join(dir, "discoverable-to-pi.jsonl"));
	assert.deepEqual(findExistingSessionFile(dir, "abc", true), {});
	const own = createWorkerSessionFile(dir, "abc", dir);
	assert.equal(own, path.join(dir, "abc.jsonl"));
	assert.equal(JSON.parse(fs.readFileSync(own, "utf8")).id, "abc");
	assert.throws(() => createWorkerSessionFile(dir, "abc", dir), { code: "EEXIST" });
	assert.equal(fs.readFileSync(foreign, "utf8"), header("abc", dir) + row);
});

test("cwd rebase preserves the true parent or its absence and changes only the header cwd", (t) => {
	const dir = slot(t);
	const next = fs.mkdirSync(path.join(dir, "next"), { recursive: true })!;
	const archive = path.join(dir, "abc.jsonl");
	const tail = row.replace(/\n$/, "\r\n") + "\r\n" + row;
	for (const parentSession of [path.join(dir, "real-parent.jsonl"), undefined]) {
		const original = { ...JSON.parse(header("abc", dir)), parentSession, extra: "preserved" };
		fs.writeFileSync(archive, `${JSON.stringify(original)}\r\n${tail}`);
		assert.equal(ensureSessionMatchesCwd(dir, archive, next, { sessionId: "abc", cwd: dir, createdAt: 0, updatedAt: 0 }).file, archive);
		const contents = fs.readFileSync(archive, "utf8");
		const newline = contents.indexOf("\n");
		assert.deepEqual(JSON.parse(contents.slice(0, newline)), { ...JSON.parse(JSON.stringify(original)), cwd: canonicalizeFsPath(next) });
		assert.equal(contents.slice(newline + 1), tail);
	}
});

test("valid JSON without a final newline stays at its exact archive path without a warning", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "abc.jsonl");
	const contents = header("abc", dir) + row;
	fs.writeFileSync(saved, contents.slice(0, -1));
	assert.deepEqual(findExistingSessionFile(dir, "abc", true, saved), { file: saved });
	assert.deepEqual(fs.readdirSync(dir), ["abc.jsonl"]);
	assert.equal(fs.readFileSync(saved, "utf8"), contents);
});

test("POSIX foreground identity retains significant whitespace", { skip: process.platform === "win32" }, (t) => {
	const dir = slot(t);
	const plain = path.join(dir, "main.jsonl");
	const spaced = `${plain} `;
	fs.writeFileSync(plain, "");
	fs.writeFileSync(spaced, "");
	assert.notEqual(buildWorkerSessionKey("main", plain), buildWorkerSessionKey("main", spaced));
	const saved = path.join(dir, " archive _abc.jsonl");
	fs.writeFileSync(saved, header("abc", `${dir} `));
	assert.deepEqual(findExistingSessionFile(dir, "abc", true, saved), { file: saved });
});
