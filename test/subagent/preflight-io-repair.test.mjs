import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { identifyPreflightDirectory, removePreflightDirectory } from "../../mpep/subagent/extension-preflight-assets.ts";
import { preflightRemoteExtension, UnconfirmedPreflightStop } from "../../mpep/subagent/extension-preflight.ts";
import { claimInstanceLease } from "../../mpep/subagent/lease.ts";
import { instanceDir, instanceLeaseDir } from "../../mpep/subagent/paths.ts";
import { stampStartupDirectory } from "../../mpep/subagent/startup-directory.ts";

const nativeFs = createRequire(import.meta.url)("node:fs");
const windows = process.platform === "win32";
const supported = windows || process.platform === "linux" || process.platform === "darwin";
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function sandbox(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "mpep-preflight-io-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const mkdir = (...parts) => {
		const dir = join(root, ...parts);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	const agentDir = mkdir("agent");
	const temporary = mkdir("tmp");
	const cwd = mkdir("project");
	for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, TMP: temporary, TEMP: temporary, TMPDIR: temporary, PI_OFFLINE: undefined })) {
		const previous = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	const session = `v3-${"a".repeat(64)}`;
	const mailbox = instanceDir(session, "fixture");
	fs.mkdirSync(mailbox, { recursive: true });
	return { root, mkdir, agentDir, temporary, cwd, mailbox, leaseDir: instanceLeaseDir(session, "fixture") };
}

function ownedLease(dir) {
	const claim = claimInstanceLease(dir);
	if ("foreignOwner" in claim) assert.fail(JSON.stringify(claim.foreignOwner));
	return claim.lease;
}

function endFixtureOwner(t, slot) {
	const pid = 123_456;
	json(slot, { pid, host: hostname(), token: randomUUID() });
	const kill = process.kill;
	t.mock.method(process, "kill", (observed, ...args) => {
		if (observed === pid) throw Object.assign(new Error("Fixture owner exited"), { code: "ESRCH" });
		return kill(observed, ...args);
	});
}

function journalFile(receipt) {
	return `${receipt.replace(/\.posix$/, "")}.json`;
}

function ownerSlot(receipt) {
	return join(dirname(receipt), "owner.json");
}

function tree() {
	return { kind: windows ? "windows-job" : "posix-supervisor", token: randomUUID() };
}

test("preflight deletion retries only its detached directory", (t) => {
	const { mkdir } = sandbox(t);
	const path = mkdir("mpep-extension-preflight-fixture");
	const asset = identifyPreflightDirectory(path);
	const isolated = `${path}.cleanup-${asset.cleanupToken}`;
	const remove = nativeFs.rmSync;
	const mock = t.mock.method(nativeFs, "rmSync", (target, options) => {
		if (target === isolated) throw Object.assign(new Error("Fixture directory is busy"), { code: "EBUSY" });
		return remove(target, options);
	});
	syncBuiltinESMExports();
	try { assert.throws(() => removePreflightDirectory(asset), { code: "EBUSY" }); }
	finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.ok(fs.existsSync(isolated));
	assert.ok(!fs.existsSync(path));
	fs.mkdirSync(path);
	const untouched = join(path, "keep.txt");
	fs.writeFileSync(untouched, "replacement");
	removePreflightDirectory(asset);
	assert.equal(fs.readFileSync(untouched, "utf8"), "replacement");
	assert.ok(!fs.existsSync(isolated));
});

test("preflight deletion verifies the isolated directory again after detaching it", (t) => {
	const { mkdir } = sandbox(t);
	const path = mkdir("mpep-extension-preflight-fixture");
	const asset = identifyPreflightDirectory(path);
	const replacement = mkdir("replacement");
	fs.writeFileSync(join(replacement, "keep.txt"), "unrelated");
	const isolated = `${path}.cleanup-${asset.cleanupToken}`;
	const rename = nativeFs.renameSync;
	const mock = t.mock.method(nativeFs, "renameSync", (from, to) => {
		rename(from, to);
		if (from === path && to === isolated) {
			rename(isolated, `${path}.moved`);
			rename(replacement, isolated);
		}
	});
	syncBuiltinESMExports();
	try { assert.throws(() => removePreflightDirectory(asset), /Cannot verify detached preflight directory/); }
	finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(fs.readFileSync(join(isolated, "keep.txt"), "utf8"), "unrelated");
	assert.ok(fs.existsSync(`${path}.moved`));
});

test("Windows cleanup does not detach a directory on inode evidence alone", { skip: !windows }, (t) => {
	const { mkdir } = sandbox(t);
	const path = mkdir("mpep-extension-preflight-fixture");
	const asset = identifyPreflightDirectory(path);
	const { dev, ino } = asset.identity;
	assert.throws(() => removePreflightDirectory({ ...asset, identity: { dev, ino } }), /Cannot verify preflight directory/);
	assert.ok(fs.existsSync(path));
	assert.ok(!fs.existsSync(`${path}.cleanup-${asset.cleanupToken}`));
});

test("cold election keeps installer assets until the original journal proves drain", { skip: !supported, timeout: 30_000 }, (t) => {
	const { leaseDir, temporary, mailbox } = sandbox(t);
	const lease = ownedLease(leaseDir);
	const scratch = identifyPreflightDirectory(fs.mkdtempSync(join(temporary, "mpep-extension-preflight-")));
	const checkout = join(mailbox, `.preflight-${randomUUID()}`);
	fs.mkdirSync(checkout);
	const journal = lease.preparePreflight(tree(), [scratch, identifyPreflightDirectory(checkout)]);
	journal.start();
	journal.spawned(123);
	const stored = readJson(journalFile(journal.receipt));
	assert.deepEqual(stored.assets.map(asset => asset.kind), ["scratch", "mailbox"]);
	assert.ok(stored.assets.every(asset => !("path" in asset)));
	assert.throws(() => lease.release(), /unfinished installer preflights/);
	endFixtureOwner(t, ownerSlot(journal.receipt));

	let restore = () => {};
	if (windows) {
		const lstat = nativeFs.lstatSync;
		const mock = t.mock.method(nativeFs, "lstatSync", (file, options) => {
			if (file === `${journal.receipt}.drained`) throw Object.assign(new Error("Fixture receipt is busy"), { code: "EBUSY" });
			return lstat(file, options);
		});
		syncBuiltinESMExports();
		restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
	} else {
		fs.writeFileSync(journal.receipt, Buffer.from([82, 71, 0, 65, 1])); // Ready, go, not drained, armed, version 1.
	}
	try {
		const blocked = claimInstanceLease(leaseDir);
		assert.ok("foreignOwner" in blocked);
		assert.equal(blocked.foreignOwner.preflight, true);
		assert.equal(blocked.foreignOwner.writerReceiptRetry, true);
		assert.ok(fs.existsSync(scratch.path));
		assert.ok(fs.existsSync(checkout));
	} finally { restore(); }

	if (windows) fs.writeFileSync(`${journal.receipt}.drained`, "");
	else fs.writeFileSync(journal.receipt, Buffer.from([82, 71, 68, 65, 1]));
	const next = ownedLease(leaseDir);
	assert.ok(!fs.existsSync(scratch.path));
	assert.ok(!fs.existsSync(checkout));
	next.release();
});

test("cold cleanup does not accept an absolute asset path from storage", { skip: !supported, timeout: 20_000 }, (t) => {
	const { leaseDir, mkdir } = sandbox(t);
	const lease = ownedLease(leaseDir);
	const journal = lease.preparePreflight(tree(), []);
	journal.start();
	journal.drained([]);
	const outside = identifyPreflightDirectory(mkdir("unrelated", "mpep-extension-preflight-fixture"));
	const file = journalFile(journal.receipt);
	json(file, { ...readJson(file), assets: [outside] }); // An unsupported, path-bearing record.
	endFixtureOwner(t, ownerSlot(journal.receipt));
	const blocked = claimInstanceLease(leaseDir);
	assert.ok("foreignOwner" in blocked);
	assert.equal(blocked.foreignOwner.preflight, true);
	assert.ok(fs.existsSync(outside.path));
});

test("preflight cannot authorize settings from a replaced project directory", async (t) => {
	const { cwd, agentDir, mailbox } = sandbox(t);
	const workingDirectory = { path: cwd, identity: stampStartupDirectory(fs.statSync(cwd, { bigint: true })) };
	fs.renameSync(cwd, `${cwd}.old`);
	fs.mkdirSync(cwd);
	await assert.rejects(preflightRemoteExtension("npm:requested@1.0.0", {
		cwd, agentDir, instanceDir: mailbox, projectTrusted: true, workingDirectory,
		preparePreflight: () => assert.fail("Must not register an installer for a replaced project directory"),
	}), /Cannot verify package preflight directory/);
});

test("authorized npm settings are snapshotted and a handed-off checkout survives a failed journal close", { skip: !supported, timeout: 55_000 }, async (t) => {
	const { root, cwd, mkdir, agentDir, mailbox, leaseDir } = sandbox(t);
	const lease = ownedLease(leaseDir);
	const script = join(root, "npm.mjs");
	const seen = join(root, "npm.txt");
	const settings = join(mkdir("project", ".pi"), "settings.json");
	const configure = (label) => json(settings, { npmCommand: [process.execPath, script, seen, label] });
	configure("approved");
	fs.writeFileSync(script, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [seen, label, , , ...args] = process.argv.slice(2);
const pkg = join(args[args.indexOf('--prefix') + 1], 'node_modules', 'requested');
mkdirSync(pkg, { recursive: true });
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '1.0.0', pi: { extensions: ['./entry.ts'] } }));
writeFileSync(join(pkg, 'entry.ts'), 'export default () => {}');
writeFileSync(seen, label);
`);
	let receipt;
	let checkout;
	const result = await preflightRemoteExtension("npm:requested@1.0.0", {
		cwd, agentDir, instanceDir: mailbox, mailbox: { dir: mailbox }, projectTrusted: true, deferHandoff: true,
		workingDirectory: { path: cwd, identity: stampStartupDirectory(fs.statSync(cwd, { bigint: true })) },
		preparePreflight: (identity, assets) => {
			const journal = lease.preparePreflight(identity, assets);
			receipt = journal.receipt;
			checkout = assets[1].path;
			return {
				...journal,
				spawned(pid) { journal.spawned(pid); configure("changed after registration"); },
				finish() { throw new Error("Fixture journal close failed"); },
			};
		},
	});
	assert.equal(fs.readFileSync(seen, "utf8"), "approved");
	assert.equal(result.extensions.length, 1);
	const journal = journalFile(receipt);
	assert.equal(readJson(journal).state, "drained");
	assert.ok(readJson(journal).assets.some(asset => asset.kind === "mailbox"));
	assert.throws(() => result.pendingAsset.publish(), UnconfirmedPreflightStop);
	assert.deepEqual(readJson(journal).assets, []);
	assert.ok(fs.existsSync(join(checkout, "completion.json")));
	assert.throws(() => result.pendingAsset.discard(), /Fixture journal close failed/);
	assert.ok(fs.existsSync(result.startupSource), "live rollback must leave the cache intact");

	endFixtureOwner(t, ownerSlot(receipt));
	const recovered = ownedLease(leaseDir);
	assert.ok(fs.existsSync(result.startupSource), "cold recovery must leave the cache intact");
	recovered.release();
});
