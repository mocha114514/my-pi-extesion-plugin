import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { finishDrop, prepareDrop, reapOrphanDrop, retireDrop } from "../../mpep/subagent/drop-storage.ts";
import { DropStorage } from "../../mpep/subagent/durable-storage.ts";

async function fixture(t: TestContext, populate?: (dir: string) => void) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mpep-drop-repair-")));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	const storage = new DropStorage();
	t.after(async () => {
		try { await storage.close(); }
		finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	const cache = path.join(root, "mpep-cache", "subagent");
	const dir = path.join(cache, "sessions", "main", "worker");
	const leaseDir = path.join(cache, "leases", "main", "worker");
	for (const directory of [dir, leaseDir]) fs.mkdirSync(directory, { recursive: true });
	fs.writeFileSync(path.join(dir, "mailbox"), "old payload");
	populate?.(dir);
	const drop = await prepareDrop(dir, leaseDir, storage);
	retireDrop(dir, drop, leaseDir);
	const pending = path.join(leaseDir, `.drop-proof-${drop.nonce}`);
	return { dir, leaseDir, storage, drop, pending, drained: `${pending}.drained` };
}

function isolatedRoot(leaseDir: string): string {
	const holders = fs.readdirSync(leaseDir).filter(name => name.startsWith(".retired-isolation-"));
	assert.equal(holders.length, 1);
	return path.join(leaseDir, holders[0], "retired");
}

test("a replacement arriving at the public retirement name during deletion is left untouched", async t => {
	const { dir, leaseDir, storage, drop } = await fixture(t);
	const rm = fs.rmSync;
	let replaced = false;
	const fault = t.mock.method(fs, "rmSync", (...args: Parameters<typeof fs.rmSync>) => {
		if (!replaced && String(args[0]).endsWith(`${path.sep}mailbox`)) {
			fs.mkdirSync(drop.retired);
			fs.writeFileSync(path.join(drop.retired, "mailbox"), "replacement payload");
			replaced = true;
		}
		return rm(...args);
	});
	syncBuiltinESMExports();
	try { await finishDrop(dir, drop, leaseDir, storage); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(replaced, true);
	assert.equal(fs.readFileSync(path.join(drop.retired, "mailbox"), "utf8"), "replacement payload");
	assert.equal(fs.readdirSync(leaseDir).some(name => name.startsWith(".retired-isolation-")), false);
});

test("a retirement move that isolates a different directory must not delete it", async t => {
	const { dir, leaseDir, storage, drop } = await fixture(t);
	const rename = fs.renameSync;
	const parked = path.join(path.dirname(dir), "parked-original");
	const fault = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (from === drop.retired) {
			rename(from, parked);
			fs.mkdirSync(drop.retired);
			fs.writeFileSync(path.join(drop.retired, "mailbox"), "different directory");
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try { await assert.rejects(finishDrop(dir, drop, leaseDir, storage), /lost its isolated anchor/); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(fs.readFileSync(path.join(parked, "mailbox"), "utf8"), "old payload");
	assert.equal(fs.readFileSync(path.join(isolatedRoot(leaseDir), "mailbox"), "utf8"), "different directory");
});

test("loss of the public retirement name before its next barrier is recoverable through the proof", async t => {
	const { dir, leaseDir, storage, drop, pending, drained } = await fixture(t);
	const sync = storage.sync.bind(storage);
	const fault = t.mock.method(storage, "sync", async (...dirs: string[]) => {
		if (!fs.existsSync(drop.retired)) throw new Error("interrupted after isolation move");
		return sync(...dirs);
	});
	try { await assert.rejects(finishDrop(dir, drop, leaseDir, storage), /interrupted after isolation move/); }
	finally { fault.mock.restore(); }
	assert.equal(fs.existsSync(drop.retired), false);
	assert.equal(fs.existsSync(pending), true);
	assert.equal(fs.existsSync(drained), true);
	assert.equal(fs.readFileSync(path.join(isolatedRoot(leaseDir), "mailbox"), "utf8"), "old payload");
	await reapOrphanDrop(dir, drop.nonce, leaseDir, storage);
	assert.deepEqual(fs.readdirSync(leaseDir), []);
});

test("a drained isolated directory cannot consume newly present contents on replay", async t => {
	const { dir, leaseDir, storage, drop, pending, drained } = await fixture(t);
	const rmdir = fs.rmdirSync;
	const fault = t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof fs.rmdirSync>) => {
		if (String(args[0]).endsWith(`${path.sep}retired`)) throw new Error("interrupted after marker unlink");
		return rmdir(...args);
	});
	syncBuiltinESMExports();
	try { await assert.rejects(finishDrop(dir, drop, leaseDir, storage), /interrupted after marker unlink/); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	const isolated = isolatedRoot(leaseDir);
	assert.equal(fs.existsSync(pending), false);
	assert.equal(fs.existsSync(drained), true);
	assert.equal(fs.existsSync(path.join(isolated, ".drop-anchor")), true);
	const unexpected = path.join(isolated, "unexpected");
	fs.writeFileSync(unexpected, "stay");
	await assert.rejects(reapOrphanDrop(dir, drop.nonce, leaseDir, storage), /acquired new contents/);
	assert.equal(fs.readFileSync(unexpected, "utf8"), "stay");
	fs.unlinkSync(unexpected);
	await reapOrphanDrop(dir, drop.nonce, leaseDir, storage);
	assert.deepEqual(fs.readdirSync(leaseDir), []);
});

test("isolated drop removes raw POSIX names without decoding them", { skip: process.platform === "win32" }, async t => {
	const { dir, leaseDir, storage, drop } = await fixture(t, dir => {
		const raw = Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]);
		fs.mkdirSync(raw);
		fs.writeFileSync(Buffer.concat([raw, Buffer.from([0x2f, 0xfe])]), "raw nested payload");
		fs.writeFileSync(path.join(dir, "\ufffd"), "UTF-8 lookalike");
	});
	await finishDrop(dir, drop, leaseDir, storage);
	assert.equal(fs.existsSync(drop.retired), false);
	assert.deepEqual(fs.readdirSync(leaseDir), []);
});
