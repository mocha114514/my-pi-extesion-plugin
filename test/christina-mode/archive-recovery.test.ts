import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildWorkerSessionKey } from "../../mpep/christina-mode/paths.ts";
import { linkPrivateArchive } from "../../mpep/christina-mode/storage-fs.ts";
import { recordedBranchProof } from "../../mpep/christina-mode/worker/archive-active-branch.ts";
import { loadWorkerMeta } from "../../mpep/christina-mode/worker/manager-meta.ts";
import { validateReleaseIdentity } from "../../mpep/christina-mode/worker/release-guard.ts";
import {
	createWorkerSessionFile, discoverOrphanSession, ensureSessionMatchesCwd, findExistingSessionFile, inspectLegacyForkRecovery,
	REBASE_COMPLETE_FILE, verifyReopenableWorkerArchive, workerArchiveMatchesActiveBranch,
} from "../../mpep/christina-mode/worker/session-files.ts";
import { canonicalizeFsPath, META_FILE } from "../../mpep/christina-mode/worker/types.ts";

function slot(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-archive-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function header(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" })}\n`;
}

const row = `${JSON.stringify({ type: "session_info", id: "row-1", parentId: null, name: "keep" })}\n`;

function proveRecordedMessage(message: unknown): boolean {
	const proof = recordedBranchProof();
	proof.visit({ type: "message", id: "system", parentId: null, message });
	proof.visit({ type: "message", id: "user", parentId: "system", message: { role: "user", content: "continue" } });
	return proof.complete();
}

test("recorded branch proof accepts Pi 1.9 system messages and normalizable empty content", () => {
	const prompt = { role: "system", content: "Base instructions", timestamp: 0 } satisfies SystemMessage;
	const update = {
		...prompt,
		content: [{ type: "text", text: "More instructions" }],
		sections: { current: "Current section", obsolete: null },
		toolsAdded: [{ name: "fixture", description: "Offline tool", parameters: { type: "object" },
			constrainedSampling: { type: "json_schema", strict: "prefer" } }],
		toolsRemoved: [{ name: "obsolete" }],
	} satisfies SystemMessage;
	assert.equal(proveRecordedMessage(prompt), true);
	assert.equal(proveRecordedMessage(update), true);
	assert.equal(proveRecordedMessage({ role: "system", timestamp: 0 }), true);
	assert.equal(proveRecordedMessage({ ...prompt, content: null }), true);
});

test("recorded branch proof rejects malformed Pi 1.9 system messages on the active path", () => {
	const base = { role: "system", content: "prompt", timestamp: 0 };
	const tool = { name: "fixture", description: "Offline tool", parameters: { type: "object" } };
	const malformed = {
		"missing timestamp": { role: "system", content: "prompt" },
		"string timestamp": { ...base, timestamp: "0" },
		"non-text content": { ...base, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
		"invalid text block": { ...base, content: [{ type: "text", text: 17 }] },
		"invalid section": { ...base, sections: { instructions: 17 } },
		"invalid toolsAdded container": { ...base, toolsAdded: {} },
		"missing tool parameters": { ...base, toolsAdded: [{ name: tool.name, description: tool.description }] },
		"invalid sampling config": { ...base, toolsAdded: [{ ...tool, constrainedSampling: { type: "json_schema", strict: true } }] },
		"invalid tool reference": { ...base, toolsRemoved: [{ id: "fixture" }] },
	};
	for (const [reason, message] of Object.entries(malformed)) {
		assert.equal(proveRecordedMessage(message), false, reason);
	}
});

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

test("release checks every active parent and supports a final entry larger than 8 MiB", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const root = { type: "custom", id: "root", parentId: null, data: 1 };
	const middle = { type: "custom", id: "middle", parentId: "root", data: 2 };
	const tip = { type: "custom", id: "tip", parentId: "middle", data: "a".repeat(8 * 1024 * 1024 + 1) };
	const entries = [root, middle, tip];
	const write = (...rows: typeof entries) => fs.writeFileSync(file, header("abc", dir) + rows.map(row => JSON.stringify(row) + "\n").join(""));
	write(...entries);
	assert.equal(workerArchiveMatchesActiveBranch(file, "abc", entries, "tip"), true);
	write(root, tip); // Same last ID and parent link, but Pi cannot walk through the missing middle.
	assert.equal(workerArchiveMatchesActiveBranch(file, "abc", entries, "tip"), false);
	write(root, { ...middle, data: 3 }, tip);
	assert.equal(workerArchiveMatchesActiveBranch(file, "abc", entries, "tip"), false);
});

test("release and exact wake apply the same header byte boundary", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const withoutPadding = { type: "session", version: 3, id: "abc", cwd: dir, padding: "" };
	const fill = 1024 * 1024 - Buffer.byteLength(JSON.stringify(withoutPadding) + "\n");
	const write = (n: number) => fs.writeFileSync(file, JSON.stringify({ ...withoutPadding, padding: "x".repeat(n) }) + "\n");
	write(fill);
	assert.equal(validateReleaseIdentity(dir, { sessionId: "abc", sessionFile: file }).empty, false);
	assert.equal(findExistingSessionFile(dir, "abc", true, file).file, file);
	write(fill + 1);
	assert.throws(() => validateReleaseIdentity(dir, { sessionId: "abc", sessionFile: file }), /not safely archived/);
	assert.equal(findExistingSessionFile(dir, "abc", true, file).recoveryBlocked, true);
});

test("a published checkpoint with a stranded staging link cannot be reopened", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const unlink = fs.unlinkSync;
	const preventCleanup = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
		if (path.basename(String(target)).startsWith(".release-")) throw new Error("checkpoint staging link stranded");
		return unlink(target);
	});
	syncBuiltinESMExports();
	try {
		const discard = linkPrivateArchive(file, header("abc", dir), ".release-");
		assert.equal(fs.lstatSync(file).nlink, 2);
		assert.throws(() => validateReleaseIdentity(dir, { sessionId: "abc", sessionFile: file }), /not safely archived/);
		assert.equal(findExistingSessionFile(dir, "abc", true, file).recoveryBlocked, true);
		assert.equal(discard(), true);
		assert.equal(fs.existsSync(file), false);
	} finally { preventCleanup.mock.restore(); syncBuiltinESMExports(); }
});

test("a valid but shortened live file cannot outrank a complete rebase backup", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const backup = `${file}.rebased-1.bak`;
	const original = header("abc", dir) + row + `${JSON.stringify({ type: "custom", id: "tip", parentId: "row-1" })}\n`;
	const shortened = header("abc", dir) + row;
	fs.writeFileSync(file, shortened);
	fs.writeFileSync(backup, original);
	assert.match(findExistingSessionFile(dir, "abc", true, file).reason ?? "", /conflicts with a complete rebase generation/);
	assert.equal(verifyReopenableWorkerArchive(dir, file, "abc"), false);
	assert.equal(fs.readFileSync(file, "utf8"), shortened);
	assert.equal(fs.readFileSync(backup, "utf8"), original);
});

test("a torn tail is recovered only after the complete prefix covers every competing generation", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "abc.jsonl");
	const backup = `${saved}.rebased-1.bak`;
	const staged = stage(dir, path.basename(saved), "abc");
	const original = header("abc", dir) + row;
	const tip = JSON.stringify({ type: "session_info", id: "tip", parentId: "row-1", name: "latest" });
	const torn = original + tip.slice(0, -1);
	fs.writeFileSync(saved, torn);
	fs.writeFileSync(backup, original);
	fs.writeFileSync(staged, original + tip + "\n");
	const marker = path.join(path.dirname(staged), REBASE_COMPLETE_FILE);
	fs.writeFileSync(marker, JSON.stringify({ target: path.basename(saved), entries: 2 }));
	assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /conflicts with a complete rebase generation/);
	assert.equal(fs.readFileSync(saved, "utf8"), torn);
	assert.equal(fs.readFileSync(staged, "utf8"), original + tip + "\n");
	assert.equal(fs.readFileSync(backup, "utf8"), original);
	assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith("recovered-")), []);

	fs.unlinkSync(staged);
	fs.unlinkSync(marker);
	fs.writeFileSync(backup, original.replace("keep", "competitor"));
	assert.match(findExistingSessionFile(dir, "abc", true, saved).reason ?? "", /conflicts with a complete rebase generation/);
	fs.writeFileSync(backup, original);
	const found = findExistingSessionFile(dir, "abc", true, saved);
	assert.ok(found.file && found.file !== saved);
	assert.equal(fs.readFileSync(found.file, "utf8"), original);
	assert.equal(fs.readFileSync(saved, "utf8"), torn);
	assert.equal(fs.readFileSync(backup, "utf8"), original);
});

for (const version of [1, 2]) {
	test(`Pi's first v${version} rewrite preserves the verified backup generation`, (t) => {
		const dir = slot(t);
		const file = path.join(dir, "abc.jsonl");
		const backup = `${file}.rebased-1.bak`;
		const timestamp = "2026-01-01T00:00:00.000Z";
		const entries = [
			{ type: "message", timestamp, message: { role: "user", content: "keep the payload", timestamp: 1 } },
			{ type: "compaction", timestamp, summary: "summary", tokensBefore: 7,
				...(version === 1 ? { firstKeptEntryIndex: 1 } : { firstKeptEntryId: "e0" }) },
			{ type: "message", timestamp, message: { role: "hookMessage", customType: "fixture", content: "keep the hook", display: false, timestamp: 2 } },
		].map((entry, i) => version === 1 ? entry : { ...entry, id: `e${i}`, parentId: i ? `e${i - 1}` : null });
		const body = entries.map(entry => ` ${JSON.stringify(entry)} \r\n`).join("");
		const original = JSON.stringify({ type: "session", version, id: "abc", cwd: path.join(dir, "old"), timestamp }) + "\n" + body;
		fs.writeFileSync(backup, original);
		fs.writeFileSync(file, original.replace(JSON.stringify(path.join(dir, "old")), JSON.stringify(dir)));
		assert.deepEqual(findExistingSessionFile(dir, "abc", true, file), { file });

		const pi = SessionManager.open(file, dir);
		assert.deepEqual(pi.buildSessionContext().messages.map(message => message.role), ["compactionSummary", "user", "custom"]);
		const migrated = fs.readFileSync(file, "utf8");
		assert.equal(JSON.parse(migrated.split("\n")[0]!).version, 3);
		assert.deepEqual(findExistingSessionFile(dir, "abc", true, file), { file });
		assert.equal(verifyReopenableWorkerArchive(dir, file, "abc"), true);

		fs.writeFileSync(file, migrated.replace("keep the payload", "different payload"));
		assert.match(findExistingSessionFile(dir, "abc", true, file).reason ?? "", /conflicts with a complete rebase generation/);
		assert.equal(verifyReopenableWorkerArchive(dir, file, "abc"), false);
		assert.equal(fs.readFileSync(backup, "utf8"), original);
	});
}

test("wake and release only read receipts that can compete with the exact archive", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const original = header("abc", dir) + row;
	fs.writeFileSync(file, original);
	const otherStage = stage(dir, "other.jsonl", "other");
	const otherMarker = path.join(path.dirname(otherStage), REBASE_COMPLETE_FILE);
	let ownMarker: string | undefined;
	const read = fs.readFileSync;
	const unreadable = t.mock.method(fs, "readFileSync", (name: fs.PathOrFileDescriptor, ...args: unknown[]) => {
		if (name === otherMarker || name === ownMarker) throw new Error(`unreadable rebase receipt: ${name}`);
		return Reflect.apply(read, fs, [name, ...args]);
	});
	syncBuiltinESMExports();
	try {
		const identity = { sessionId: "abc", sessionFile: file };
		const assertReopens = () => {
			assert.deepEqual(findExistingSessionFile(dir, "abc", true, file), { file });
			assert.deepEqual(validateReleaseIdentity(dir, identity), { ...identity, empty: false });
		};
		// Even a published foreign stage whose receipt stands alone cannot own a nonexistent A backup.
		const otherFile = path.join(dir, "other.jsonl");
		fs.renameSync(otherStage, otherFile);
		assertReopens();
		// With an A backup, B's staged filename still rules B out before reading its receipt.
		fs.renameSync(otherFile, otherStage);
		fs.writeFileSync(`${file}.rebased-1.bak`, original);
		assertReopens();
		const ownStage = stage(dir, "abc.jsonl", "abc");
		ownMarker = path.join(path.dirname(ownStage), REBASE_COMPLETE_FILE);
		assert.match(findExistingSessionFile(dir, "abc", true, file).reason ?? "", /unreadable rebase receipt/);
		assert.throws(() => validateReleaseIdentity(dir, identity), /unreadable rebase receipt/);
	} finally { unreadable.mock.restore(); syncBuiltinESMExports(); }
});

test("successive interrupted rebase stages recover and retire only their own backups", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const oldBackup = `${file}.rebased-1.bak`;
	const original = header("abc", dir) + row;
	fs.writeFileSync(file, original);
	fs.writeFileSync(oldBackup, original);
	const meta = { sessionId: "abc", cwd: dir, createdAt: 0, updatedAt: 0 };
	for (const name of ["next", "last"]) {
		const cwd = path.join(dir, name);
		fs.mkdirSync(cwd);
		const rename = fs.renameSync;
		const interrupt = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (to === file) throw new Error("interrupted rebase swap and rollback");
			return rename(from, to);
		});
		syncBuiltinESMExports();
		try { assert.throws(() => ensureSessionMatchesCwd(dir, file, cwd, meta), /interrupted rebase/); }
		finally { interrupt.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(fs.existsSync(file), false);
		const activeBackup = fs.readdirSync(dir).find(entry => entry.endsWith(".bak") && entry !== path.basename(oldBackup));
		assert.ok(activeBackup);
		if (name === "last") {
			const unlink = fs.unlinkSync;
			const interruptCleanup = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
				if (target === path.join(dir, activeBackup)) throw new Error("interrupted rebase retirement");
				return unlink(target);
			});
			syncBuiltinESMExports();
			try { assert.match(findExistingSessionFile(dir, "abc", true, file).reason ?? "", /interrupted rebase retirement/); }
			finally { interruptCleanup.mock.restore(); syncBuiltinESMExports(); }
			assert.equal(fs.existsSync(file), true, "the stage was published before backup retirement");
		}
		assert.deepEqual(findExistingSessionFile(dir, "abc", true, file), { file });
		assert.equal(fs.existsSync(path.join(dir, activeBackup)), false);
		assert.equal(fs.readFileSync(file, "utf8"), header("abc", canonicalizeFsPath(cwd)) + row);
		assert.equal(fs.readFileSync(oldBackup, "utf8"), original);
	}
});

test("5477dec fork metadata can relocate a pin, but 3608556 unversioned exact metadata cannot", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl");
	const recordedCwd = path.join(dir, "recorded-cwd");
	const timestamp = "2026-01-01T00:00:01.000Z";
	const fork = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_abc.jsonl`);
	const forkHeader = { type: "session", version: 3, id: "abc", cwd: recordedCwd, timestamp, parentSession: saved };
	fs.writeFileSync(fork, `${JSON.stringify(forkHeader)}\n${row}`);
	const metaFile = path.join(dir, META_FILE);
	const historicalMeta = {
		sessionId: "abc", sessionFile: saved, cwd: recordedCwd, mainSessionFile: path.join(dir, "foreground.jsonl"),
		model: "provider/model", thinking: "off", createdAt: Date.parse("2026-01-01T00:00:00Z"), updatedAt: Date.parse(timestamp) + 1,
	};
	const options = {
		dir, ephemeral: false, cwd: path.join(dir, "requested-cwd"), mainSessionFile: historicalMeta.mainSessionFile,
		creationDefaults: { thinking: "off" }, inheritThinking: "off",
		config: { remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "" },
	};
	for (const [raw, canRelocate] of [
		[historicalMeta, true],
		[{ ...historicalMeta, launchDefaults: { provider: "provider", modelId: "model", thinking: "off" } }, false],
		[{ ...historicalMeta, launchDefaults: {} }, false],
		[{ ...historicalMeta, launchDefaults: null }, false],
		[{ ...historicalMeta, updatedAt: undefined }, false],
		[{ ...historicalMeta, pinFormat: "exact-v1" }, false],
	] as const) {
		const persisted = JSON.stringify(raw);
		fs.writeFileSync(metaFile, persisted);
		const loaded = loadWorkerMeta(options);
		assert.equal(loaded.conflict, undefined);
		assert.equal(loaded.resumed, canRelocate);
		assert.equal(loaded.legacyPinCwd, canRelocate ? recordedCwd : undefined);
		assert.equal(loaded.meta.cwd, options.cwd);
		assert.equal(loaded.meta.sessionFile, saved);
		const lookup = findExistingSessionFile(dir, loaded.meta.sessionId, true, loaded.meta.sessionFile, loaded.legacyPinCwd);
		if (canRelocate) assert.equal(lookup.file, fork);
		else assert.match(lookup.reason ?? "", /exact path/);
		assert.equal(fs.readFileSync(metaFile, "utf8"), persisted);
		assert.equal(fs.existsSync(saved), false);
	}
});

test("a missing pin adopts only a unique verified old forkFrom cwd relocation", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "abc.jsonl");
	const unrelated = path.join(dir, "unrelated.jsonl");
	const writeFork = (timestamp: string, parentSession: string) => {
		const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_abc.jsonl`);
		fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "abc", cwd: dir, timestamp, parentSession }) + "\n" + row);
		return file;
	};
	fs.writeFileSync(unrelated, header("abc", dir));
	const other = writeFork("2026-01-01T00:00:00.000Z", path.join(dir, "unrelated.jsonl"));
	const broken = writeFork("2026-01-01T00:00:00.001Z", saved);
	fs.appendFileSync(broken, JSON.stringify({ type: "custom", id: "tip", parentId: "missing" }) + "\n");
	assert.equal(findExistingSessionFile(dir, "abc", true, saved).recoveryBlocked, true);
	const moved = writeFork("2026-01-01T00:00:01.000Z", saved);
	// A successful legacy fork removed A and its backup. A modern exact pin must
	// not adopt even a same-ID, fork-shaped file; legacy metadata can prove B.
	assert.equal(findExistingSessionFile(dir, "abc", true, saved).recoveryBlocked, true);
	assert.equal(findExistingSessionFile(dir, "abc", true, saved, dir).file, moved);
	const backup = `${saved}.rebased-1.bak`;
	const sourceCwd = path.join(dir, "old-cwd");
	const foreignBytes = header("other", sourceCwd) + row;
	fs.writeFileSync(backup, foreignBytes);
	assert.match(findExistingSessionFile(dir, "abc", true, saved, dir).reason ?? "", /exact path/);
	assert.equal(fs.readFileSync(backup, "utf8"), foreignBytes);
	fs.writeFileSync(backup, header("abc", sourceCwd) + row);
	const open = fs.openSync;
	const unreadable = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
		if (name === unrelated) throw new Error("unrelated transcript must not be opened");
		return Reflect.apply(open, fs, [name, ...args]);
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(findExistingSessionFile(dir, "abc", false, saved, dir), { pendingRecovery: true });
		assert.equal(findExistingSessionFile(dir, "abc", true, saved, dir).file, moved);
		assert.equal(fs.existsSync(saved), false);
		assert.ok(fs.existsSync(other));
		writeFork("2026-01-01T00:00:02.000Z", saved);
		assert.match(findExistingSessionFile(dir, "abc", true, saved, dir).reason ?? "", /Multiple legacy cwd relocations/);
		const differingHistory = header("abc", sourceCwd) + row.replace("keep", "different");
		fs.writeFileSync(backup, differingHistory);
		assert.deepEqual(findExistingSessionFile(dir, "abc", true, saved, dir), { file: saved });
		assert.equal(fs.readFileSync(saved, "utf8"), differingHistory);
	} finally { unreadable.mock.restore(); syncBuiltinESMExports(); }
});

test("a legacy fork can publish B after A's first rename and still recover before metadata is pinned", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "abc.jsonl");
	const sourceCwd = path.join(dir, "source");
	const stageDir = path.join(dir, ".rebase-7-1767225600000");
	const original = header("abc", sourceCwd) + row;
	const backup = `${saved}.rebased-1767225600000.bak`;
	fs.writeFileSync(saved, original);
	const staged = SessionManager.forkFrom(saved, dir, stageDir, { id: "abc" }).getSessionFile()!;
	const file = path.join(dir, path.basename(staged));
	const marker = path.join(stageDir, REBASE_COMPLETE_FILE);
	fs.writeFileSync(marker, JSON.stringify({ target: path.basename(staged), entries: 1 }));
	fs.renameSync(saved, backup);

	const stageBytes = fs.readFileSync(staged, "utf8");
	assert.deepEqual(inspectLegacyForkRecovery(dir, saved, "abc", sourceCwd), { file, stagedFile: staged, sourceBackups: [backup] });
	assert.deepEqual(findExistingSessionFile(dir, "abc", false, saved, sourceCwd), { pendingRecovery: true });
	assert.equal(fs.existsSync(file), false, "inspection cannot publish the stage");
	assert.equal(fs.readFileSync(backup, "utf8"), original);
	assert.deepEqual(findExistingSessionFile(dir, "abc", true, saved), { file: saved }, "an exact pin cannot follow a cross-name stage");
	assert.equal(fs.readFileSync(staged, "utf8"), stageBytes);
	fs.renameSync(saved, backup);

	fs.writeFileSync(file, header("foreign", dir));
	assert.match(findExistingSessionFile(dir, "abc", true, saved, sourceCwd).reason ?? "", /would overwrite/);
	assert.equal(fs.readFileSync(file, "utf8"), header("foreign", dir));
	assert.equal(fs.readFileSync(staged, "utf8"), stageBytes);
	fs.unlinkSync(file);

	assert.equal(findExistingSessionFile(dir, "abc", true, saved, sourceCwd).file, file);
	assert.equal(fs.readFileSync(file, "utf8"), stageBytes);
	assert.equal(fs.existsSync(staged), false);
	assert.equal(fs.existsSync(saved), false);
	assert.equal(fs.readFileSync(backup, "utf8"), original);
	assert.ok(fs.existsSync(marker));
	assert.equal(findExistingSessionFile(dir, "abc", true, saved, sourceCwd).file, file, "retry before the metadata pin follows the published B");
});

test("legacy fork and fallback backup must carry a Pi-loadable active message", (t) => {
	const dir = slot(t);
	const saved = path.join(dir, "abc.jsonl");
	const backup = `${saved}.rebased-1.bak`;
	const timestamp = "2026-01-01T00:00:01.000Z";
	const fork = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_abc.jsonl`);
	const corrupt = `${JSON.stringify({ type: "message", id: "active", parentId: null, timestamp })}\n`;
	const forkBytes = `${JSON.stringify({ type: "session", version: 3, id: "abc", cwd: dir, timestamp, parentSession: saved })}\n${corrupt}`;
	fs.writeFileSync(fork, forkBytes);
	assert.throws(() => SessionManager.open(fork, dir).buildSessionContext(), TypeError);
	assert.equal(findExistingSessionFile(dir, "abc", true, saved, dir).recoveryBlocked, true);
	const backupBytes = header("abc", path.join(dir, "source")) + corrupt;
	fs.writeFileSync(backup, backupBytes);
	assert.equal(findExistingSessionFile(dir, "abc", true, saved, dir).recoveryBlocked, true);
	assert.equal(fs.existsSync(saved), false);
	assert.equal(fs.readFileSync(backup, "utf8"), backupBytes);
	assert.equal(fs.readFileSync(fork, "utf8"), forkBytes);
});

test("a torn new header write never exposes the reset transcript path", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "new-id.jsonl");
	const write = fs.writeFileSync;
	const interrupt = t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, body: string, options: fs.WriteFileOptions) => {
		if (typeof target === "number") {
			write(target, body.slice(0, 10), options);
			assert.equal(fs.existsSync(file), false);
			throw new Error("interrupted header write");
		}
		return write(target, body, options);
	});
	syncBuiltinESMExports();
	try { assert.throws(() => createWorkerSessionFile(dir, "new-id", dir), /interrupted header write/); }
	finally { interrupt.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(fs.existsSync(file), false);
	assert.equal(createWorkerSessionFile(dir, "new-id", dir), file);
});

test("exclusive wake cleans only the owned unpublished prefix copy", (t) => {
	const dir = slot(t);
	const file = path.join(dir, "abc.jsonl");
	const prefix = header("abc", dir) + row;
	fs.writeFileSync(file, prefix + '{"type":"message"');
	const rename = fs.renameSync;
	const interrupt = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (path.basename(String(from)).startsWith(".prefix-copy-")) throw new Error("interrupted before intent publication");
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try { assert.match(findExistingSessionFile(dir, "abc", true, file).reason ?? "", /before intent publication/); }
	finally { interrupt.mock.restore(); syncBuiltinESMExports(); }
	const stage = fs.readdirSync(dir).find(name => name.startsWith(".prefix-copy-"));
	assert.ok(stage);
	const owned = path.join(dir, stage);
	const foreign = path.join(dir, stage.slice(0, -36) + randomUUID());
	fs.mkdirSync(foreign);
	fs.writeFileSync(path.join(foreign, "owner.json"), JSON.stringify({ id: "foreign", source: "abc.jsonl" }));
	fs.writeFileSync(path.join(foreign, "prefix"), "foreign bytes");
	findExistingSessionFile(dir, "abc", false, file);
	assert.equal(fs.existsSync(owned), true);
	const result = findExistingSessionFile(dir, "abc", true, file);
	assert.ok(result.file);
	assert.equal(fs.readFileSync(result.file, "utf8"), prefix);
	assert.equal(fs.existsSync(owned), false);
	assert.equal(fs.readFileSync(path.join(foreign, "prefix"), "utf8"), "foreign bytes");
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
