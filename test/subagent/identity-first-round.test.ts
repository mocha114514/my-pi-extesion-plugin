import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DiscoveryRetry } from "../../mpep/subagent/discovery-retry.ts";
import { claimInstanceLease } from "../../mpep/subagent/lease.ts";
import { migrateLegacyMainSession } from "../../mpep/subagent/main-session-migration.ts";
import {
	instanceDir, instanceLeaseDir, legacyV2MainSessionKey, mainSessionIdentity, mainSessionKey,
	mainSessionStorageKey, sessionsDir,
} from "../../mpep/subagent/paths.ts";
import { getPosixLeaseIdentity } from "../../mpep/subagent/posix-lease-identity.ts";

function fixture(t: TestContext): string {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-subagent-identity-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});
	return root;
}

test("a file-backed key binds its main ID and the native path", (t) => {
	const root = fixture(t);
	const real = path.join(root, "real");
	const alias = path.join(root, "alias");
	fs.mkdirSync(real);
	fs.symlinkSync(real, alias, "junction");
	const main = path.join(real, "Main.jsonl");
	const alternate = path.join(real, "main.jsonl");
	const key = mainSessionKey(main, root, "main-id");
	// The relative path is interpreted by the host even when the session cwd differs.
	assert.equal(mainSessionKey(path.relative(process.cwd(), path.join(alias, "Main.jsonl")), alias, "main-id"), key);
	fs.writeFileSync(main, "");
	assert.equal(mainSessionIdentity(main, alias, "main-id").path, fs.realpathSync.native(main));
	assert.equal(mainSessionKey(main, alias, "main-id"), key);
	assert.notEqual(mainSessionKey(main, root, "new-id"), key);
	try { fs.writeFileSync(alternate, "", { flag: "wx" }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		assert.equal(mainSessionKey(alternate, root, "main-id"), key);
		return;
	}
	assert.notEqual(mainSessionKey(alternate, root, "main-id"), key);
});

test("only a proven and idle v2 mailbox moves; old lease paths stay fenced", (t) => {
	const root = fixture(t);
	const identity = mainSessionIdentity("main.jsonl", root, "main-id");
	const v2Key = legacyV2MainSessionKey(identity);
	const newKey = mainSessionStorageKey(identity);
	const writeMailbox = (dir: string, id: string, mainSession?: unknown) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
			id, sessionId: identity.sessionId, // Even this coincidence is not parent evidence.
			agent: "test", task: "", status: "kept", createdAt: 1, updatedAt: 1, mainSession,
		}));
		fs.writeFileSync(path.join(dir, "result.md"), id);
	};
	writeMailbox(path.join(sessionsDir(), identity.sessionId, "no-proof"), "no-proof");
	writeMailbox(path.join(sessionsDir(), identity.sessionId, "no-fence"), "no-fence", identity);
	writeMailbox(instanceDir(v2Key, "bare"), "bare");
	writeMailbox(instanceDir(v2Key, "cold"), "cold", identity);
	writeMailbox(instanceDir(v2Key, "conflict"), "conflict", identity);
	writeMailbox(instanceDir(newKey, "conflict"), "conflict", identity);
	writeMailbox(instanceDir(v2Key, "foreign"), "foreign", { ...identity, sessionId: "another-main" });
	const source = instanceDir(v2Key, "move");
	const destination = instanceDir(newKey, "move");
	writeMailbox(source, "move", identity);
	const leaseDir = instanceLeaseDir(v2Key, "move");
	const active = claimInstanceLease(leaseDir);
	assert.ok("lease" in active);
	const moduleURL = new URL("../../mpep/subagent/main-session-migration.ts", import.meta.url).href;
	// A different host process cannot migrate under our live lease. Use the
	// current test process's TS loader, without inheriting any test-runner flags.
	const fromOtherProcess = () => {
		const script = `import { migrateLegacyMainSession } from ${JSON.stringify(moduleURL)};
console.log(JSON.stringify(migrateLegacyMainSession(${JSON.stringify(identity)}, "move")));`;
		const child = spawnSync(process.execPath, [
			...process.execArgv.filter(arg => !arg.startsWith("--test")), "--input-type=module", "--eval", script,
		], { env: process.env, encoding: "utf8", timeout: 15_000 });
		assert.equal(child.status, 0, child.stderr || String(child.error));
		return JSON.parse(child.stdout);
	};
	assert.deepEqual(fromOtherProcess(), [{ layout: "v2", key: "move", state: "busy" }]);
	active.lease.assertHeld();
	assert.equal(fs.existsSync(source), true);
	assert.equal(fs.existsSync(destination), false);
	active.lease.release();

	// Simulate restart after the durable fence but before the payload rename.
	const sealing = claimInstanceLease(leaseDir);
	assert.ok("lease" in sealing);
	sealing.lease.sealForMigration(newKey);
	sealing.lease.release();
	assert.deepEqual(fromOtherProcess(), [{ layout: "v2", key: "move", state: "migrated" }]);
	const results = migrateLegacyMainSession(identity);
	assert.deepEqual(results.filter(result => result.state === "migrated").map(result => result.key).sort(), ["cold"]);
	assert.deepEqual(results.filter(result => result.state === "unproven").map(result => result.key).sort(), ["bare", "foreign", "no-proof"]);
	assert.ok(results.some(result => result.key === "conflict" && result.state === "conflict"));
	assert.ok(results.some(result => result.key === "no-fence" && result.state === "unfenced"));
	assert.equal(fs.existsSync(instanceDir(v2Key, "conflict")), true);
	assert.equal(fs.existsSync(instanceDir(newKey, "no-fence")), false);
	assert.equal(fs.readFileSync(path.join(destination, "result.md"), "utf8"), "move");
	assert.equal(fs.existsSync(source), false);
	const fenced = claimInstanceLease(leaseDir);
	assert.ok("foreignOwner" in fenced);
	assert.equal(fenced.foreignOwner.migrationTarget, newKey);
	assert.deepEqual(migrateLegacyMainSession(identity, "move"), []);
});

test("a known mailbox body failure blocks only potentially matching suffixes", (t) => {
	const root = fixture(t);
	const retry = new DiscoveryRetry();
	retry.readDirectory(root);
	const key = "agent-report";
	const identity = { id: "agent-report", sessionId: "child", registered: false };
	const failure = () => { throw Object.assign(new Error("Unreadable body"), { code: "EACCES" }); };
	retry.probe(key, failure, false, () => identity);
	assert.equal(retry.completeForSuffix("other", new Set()), true);
	assert.equal(retry.completeForSuffix("report", new Set()), false);
	assert.equal(retry.completeForSuffix("report", new Set([key])), true);
	assert.deepEqual(retry.pendingSuffixCandidates("report"), [key]);

	retry.probe(key, failure, false); // A new attempt lost the raw binding.
	assert.equal(retry.completeForSuffix("other", new Set()), false);
});

test("a same-view zombie can reach the POSIX receipt without authorizing takeover", { skip: process.platform !== "linux" }, (t) => {
	const root = fixture(t);
	const view = getPosixLeaseIdentity();
	if (!view?.boot || !view.namespace) return t.skip("A verified local procfs PID view is required.");
	const pid = 2_147_483_500;
	let threads = 2;
	const stat = Array<string>(20).fill("0");
	const readFile = fs.readFileSync;
	const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] !== `/proc/${pid}/stat`) return Reflect.apply(readFile, fs, args);
		stat[0] = "Z";
		stat[17] = String(threads);
		stat[19] = "123";
		return `${pid} (ended ) worker) ${stat.join(" ")}`;
	});
	const kill = process.kill;
	t.mock.method(process, "kill", (...args: Parameters<typeof process.kill>) => args[0] === pid ? true : kill(...args));
	syncBuiltinESMExports();
	t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
	const dir = path.join(root, "lease");
	const slot = path.join(dir, ".rolling", "0", "owner.json");
	fs.mkdirSync(path.dirname(slot), { recursive: true });
	const record = { pid, host: hostname(), posixIdentity: view, token: randomUUID() };
	fs.writeFileSync(slot, JSON.stringify(record));
	const token = randomUUID();
	fs.writeFileSync(`${slot}.writer`, JSON.stringify({ state: "spawned", pid, tree: { kind: "posix-supervisor", token } }));
	const receipt = `${slot}.writer-${token}.posix`;
	fs.writeFileSync(receipt, Buffer.from([82, 71, 0, 65, 1])); // R/G/not drained/A, version 1.

	const multithreaded = claimInstanceLease(dir);
	assert.ok("foreignOwner" in multithreaded);
	assert.equal(multithreaded.foreignOwner.unconfirmedReap, undefined);
	threads = 1;
	fs.writeFileSync(slot, JSON.stringify({ ...record, posixIdentity: { ...view, namespace: "f".repeat(64) } }));
	const otherView = claimInstanceLease(dir);
	assert.ok("foreignOwner" in otherView);
	assert.equal(otherView.foreignOwner.unconfirmedReap, undefined);
	fs.writeFileSync(slot, JSON.stringify(record));
	const draining = claimInstanceLease(dir);
	assert.ok("foreignOwner" in draining);
	assert.equal(draining.foreignOwner.unconfirmedReap, true);
	assert.equal(draining.foreignOwner.writerReceiptRetry, true);
	fs.writeFileSync(receipt, Buffer.from([82, 71, 68, 65, 1]));
	const drained = claimInstanceLease(dir);
	assert.ok("lease" in drained);
	drained.lease.release();
});
