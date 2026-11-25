import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { ChristinaLifecycleLock } from "../../mpep/christina-mode/worker/locks.ts";
import {
	createWorkerSessionFile, discoverOrphanSession, findExistingSessionFile, verifyCompleteWorkerArchive, verifyReopenableWorkerArchive,
} from "../../mpep/christina-mode/worker/session-files.ts";
import { WORKER_LEASE_DIR } from "../../mpep/christina-mode/worker/types.ts";

function slot(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-publication-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const moduleUrl = (file: string) => new URL(`../../mpep/christina-mode/worker/${file}.ts`, import.meta.url).href;

function crashAfterLink(dir: string, id: string, lease: string): string {
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import assert from "node:assert/strict";
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { ChristinaLifecycleLock } from ${JSON.stringify(moduleUrl("locks"))};
		import { createWorkerSessionFile } from ${JSON.stringify(moduleUrl("session-files"))};
		const [dir, id, lease] = process.argv.slice(1);
		assert.ok(new ChristinaLifecycleLock(lease).acquireOwnership().ok);
		const link = fs.linkSync;
		fs.linkSync = (from, to) => {
			link(from, to);
			process.exit(73);
		};
		syncBuiltinESMExports();
		createWorkerSessionFile(dir, id, dir);
	`, "--", dir, id, lease], { cwd: dir, encoding: "utf8", timeout: 15_000 });
	assert.ifError(result.error);
	assert.equal(result.status, 73, result.stderr);

	const stage = fs.readdirSync(dir).find(name => name.startsWith(".session-header-"));
	assert.ok(stage);
	return path.join(dir, stage);
}

for (const lookup of ["exact", "unpinned"] as const) {
	test("a process exit after linking a new header is recovered by " + lookup + " wake", (t) => {
		const dir = slot(t);
		const id = "new-session";
		const file = path.join(dir, id + ".jsonl");
		const pin = lookup === "exact" ? file : undefined;
		const lease = path.join(dir, WORKER_LEASE_DIR);
		const staged = crashAfterLink(dir, id, lease);
		const before = fs.lstatSync(file, { bigint: true });
		const bytes = fs.readFileSync(file);
		assert.equal(before.nlink, 2n);
		assert.equal(fs.lstatSync(staged, { bigint: true }).ino, before.ino);
		assert.deepEqual(findExistingSessionFile(dir, id, false, pin), { pendingRecovery: true });
		assert.deepEqual(discoverOrphanSession(dir), { sessionId: id, cwd: dir, pendingRecovery: true });
		assert.ok(fs.existsSync(staged), "read-only discovery must not finish publication");
		assert.equal(fs.lstatSync(file).nlink, 2);
		assert.equal(verifyCompleteWorkerArchive(file, id), false);
		assert.equal(verifyReopenableWorkerArchive(dir, file, id), false);

		const recovery = new ChristinaLifecycleLock(lease);
		assert.ok(recovery.acquireOwnership().ok);
		try {
			assert.deepEqual(findExistingSessionFile(dir, id, true, pin), { file });
			assert.equal(verifyReopenableWorkerArchive(dir, file, id), true);
			assert.equal(fs.existsSync(staged), false);
			const after = fs.lstatSync(file, { bigint: true });
			assert.equal(after.ino, before.ino);
			assert.equal(after.nlink, 1n);
			assert.deepEqual(fs.readFileSync(file), bytes);
			assert.deepEqual(findExistingSessionFile(dir, id, false, pin), { file });
		} finally { assert.ok(recovery.releaseOwnership()); }
	});
}

test("wake does not adopt checkpoints, unrelated staging files, extra links, or linked history", (t) => {
	const dir = slot(t);
	const id = "new-session";
	const file = createWorkerSessionFile(dir, id, dir);
	const candidate = path.join(dir, ".session-header-" + randomUUID() + ".tmp");
	const checkpoint = path.join(dir, ".release-" + randomUUID() + ".tmp");
	const recovery = new ChristinaLifecycleLock(path.join(dir, WORKER_LEASE_DIR));
	assert.ok(recovery.acquireOwnership().ok);
	const reject = (links: number) => {
		for (const pin of [file, undefined]) {
			assert.equal(findExistingSessionFile(dir, id, false, pin).recoveryBlocked, true);
			assert.equal(findExistingSessionFile(dir, id, true, pin).recoveryBlocked, true);
		}
		assert.match(discoverOrphanSession(dir)?.reason ?? "", /ambiguous/);
		assert.equal(fs.lstatSync(file).nlink, links);
		assert.ok(fs.existsSync(candidate));
	};
	try {
		fs.copyFileSync(file, candidate);
		fs.linkSync(file, checkpoint);
		reject(2);
		assert.ok(fs.existsSync(checkpoint));

		fs.unlinkSync(candidate);
		fs.linkSync(file, candidate);
		reject(3);
		assert.ok(fs.existsSync(checkpoint));
		fs.unlinkSync(checkpoint);
		fs.appendFileSync(file, '{"type":"session_info","id":"entry","parentId":null,"name":"keep"}\n');
		reject(2);
	} finally { assert.ok(recovery.releaseOwnership()); }
});

test("an unpinned or orphan lookup cannot choose a linked header over a same-ID live file", (t) => {
	const dir = slot(t);
	const id = "new-session";
	const file = createWorkerSessionFile(dir, id, dir);
	const candidate = path.join(dir, ".session-header-" + randomUUID() + ".tmp");
	fs.linkSync(file, candidate);
	fs.copyFileSync(file, path.join(dir, "another_" + id + ".jsonl"));
	assert.match(findExistingSessionFile(dir, id).reason ?? "", /multiple worker transcripts/i);
	assert.match(discoverOrphanSession(dir)?.reason ?? "", /ambiguous/);
	const recovery = new ChristinaLifecycleLock(path.join(dir, WORKER_LEASE_DIR));
	assert.ok(recovery.acquireOwnership().ok);
	try {
		assert.match(findExistingSessionFile(dir, id, true).reason ?? "", /multiple worker transcripts/i);
		assert.ok(fs.existsSync(candidate));
		assert.equal(fs.lstatSync(file).nlink, 2);
	} finally { assert.ok(recovery.releaseOwnership()); }
});

test("exclusive wake still rejects a competing rebase generation after unlinking the staging header", (t) => {
	const dir = slot(t);
	const id = "new-session";
	const file = createWorkerSessionFile(dir, id, dir);
	const candidate = path.join(dir, ".session-header-" + randomUUID() + ".tmp");
	const backup = file + ".rebased-1.bak";
	const header = fs.readFileSync(file, "utf8");
	const prior = header + '{"type":"session_info","id":"entry","parentId":null,"name":"keep"}\n';
	fs.writeFileSync(backup, prior);
	fs.linkSync(file, candidate);
	assert.deepEqual(findExistingSessionFile(dir, id, false, file), { pendingRecovery: true });
	const recovery = new ChristinaLifecycleLock(path.join(dir, WORKER_LEASE_DIR));
	assert.ok(recovery.acquireOwnership().ok);
	try {
		assert.match(findExistingSessionFile(dir, id, true, file).reason ?? "", /complete rebase generation/);
		assert.equal(fs.existsSync(candidate), false);
		assert.equal(fs.lstatSync(file).nlink, 1);
		assert.equal(fs.readFileSync(file, "utf8"), header);
		assert.equal(fs.readFileSync(backup, "utf8"), prior);
		assert.equal(verifyReopenableWorkerArchive(dir, file, id), false);
	} finally { assert.ok(recovery.releaseOwnership()); }
});

test("exclusive wake immediately removes only its own prefix stage after a torn first owner write", (t) => {
	const dir = slot(t);
	const id = "prefix-session";
	const file = createWorkerSessionFile(dir, id, dir);
	const prefix = fs.readFileSync(file, "utf8");
	const source = `${prefix}{"type":"message"`;
	fs.writeFileSync(file, source);
	const prefixNamespace = `.prefix-copy-${createHash("sha256").update(id).digest("hex")}-`;
	const foreign = path.join(dir, `${prefixNamespace}${randomUUID()}`);
	fs.mkdirSync(foreign);
	fs.writeFileSync(path.join(foreign, "owner.json"), "unknown");

	const write = fs.writeFileSync;
	const interrupt = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
		const [target, data, options] = args;
		if (typeof target === "number" && typeof data === "string" && data.includes('"sourceDigest"')) {
			write(target, data.slice(0, 10), options);
			throw new Error("torn first prefix owner write");
		}
		return write(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.match(findExistingSessionFile(dir, id, true, file).reason ?? "", /torn first prefix owner write/);
	} finally {
		interrupt.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(prefixNamespace)), [path.basename(foreign)]);
	assert.equal(fs.readFileSync(path.join(foreign, "owner.json"), "utf8"), "unknown");
	assert.equal(fs.readFileSync(file, "utf8"), source);
	const recovered = findExistingSessionFile(dir, id, true, file).file;
	assert.ok(recovered);
	assert.equal(fs.readFileSync(recovered, "utf8"), prefix);
});
