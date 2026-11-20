import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { legacyWorkerDir, mainSessionDir, sessionsDir, workerDir } from "../../mpep/relay-mode/paths.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import {
	cleanupPreservedEphemeralWorkerDir,
	recordEphemeralRosterCleanupOnExit,
	recoverEphemeralRosterCleanup,
} from "../../mpep/relay-mode/worker/disposal.ts";

const moduleUrl = (file: string) => new URL(`../../mpep/relay-mode/${file}`, import.meta.url).href;
const disposalImport = `import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit,
	recoverEphemeralRosterCleanup } from ${JSON.stringify(moduleUrl("worker/disposal.ts"))};`;

async function stop(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill();
	await exited;
}

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-relay-cleanup-"));
	const cwd = path.join(root, "project");
	const agent = path.join(root, "agent");
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	fs.mkdirSync(cwd);
	const stores: RelayRosterStore[] = [];
	const children: ChildProcess[] = [];
	t.after(async () => {
		try {
			for (const child of children) await stop(child);
			for (const store of stores) store.close();
		} finally {
			if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldAgent;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return {
		root, cwd, agent,
		open(key: string) {
			const store = RelayRosterStore.open(key, cwd, { cwd });
			stores.push(store);
			return store;
		},
		async worker() {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { cwd, stdio: "ignore" });
			children.push(child);
			await once(child, "spawn");
			assert.ok(child.pid);
			return child;
		},
		foreground(code: string, ...args: string[]) {
			const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", cwd, ...args], {
				cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agent }, encoding: "utf8", timeout: 5_000,
			});
			assert.ifError(child.error);
			assert.equal(child.status, 0, child.stderr);
		},
	};
}

function writeHistory(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "history.jsonl");
	fs.writeFileSync(file, "history");
	return file;
}

test("a new foreground recovers an exited roster only after every published slot writer dies", async (t) => {
	const f = fixture(t);
	const key = "ephemeral-exited-foreground";
	const a = await f.worker();
	const b = await f.worker();
	const unrelated = writeHistory(mainSessionDir("ephemeral-not-marked", f.cwd));
	const saved = writeHistory(mainSessionDir("saved-session", f.cwd));
	const unclaimedArchive = writeHistory(path.join(sessionsDir(f.cwd), ".retired-774f1db5-f549-4d69-b81f-f6d9026978d7"));
	const projectFile = writeHistory(f.cwd);

	f.foreground(`
		import assert from "node:assert/strict";
		import * as fs from "node:fs";
		import * as path from "node:path";
		import { workerDir } from ${JSON.stringify(moduleUrl("paths.ts"))};
		import { RelayRosterStore } from ${JSON.stringify(moduleUrl("roster-store.ts"))};
		import { RelayLifecycleLock } from ${JSON.stringify(moduleUrl("worker/locks.ts"))};
		import { WORKER_LEASE_DIR } from ${JSON.stringify(moduleUrl("worker/types.ts"))};
		${disposalImport}
		const [cwd, key, a, b] = process.argv.slice(1);
		const store = RelayRosterStore.open(key, cwd, { cwd });
		for (const id of [store.allocate(), store.allocate(), store.allocate(), store.allocate()]) {
			const dir = workerDir(key, id, cwd);
			if (id !== "w4") fs.writeFileSync(path.join(dir, "history.jsonl"), id);
			if (id === "w1") fs.symlinkSync(cwd, path.join(dir, "cwd-link"), "junction");
			if (id === "w2" || id === "w3") {
				const writer = new RelayLifecycleLock(path.join(dir, WORKER_LEASE_DIR));
				assert.ok(writer.acquireOwnership().ok);
				assert.ok(writer.updateLockWorkerPid(Number(id === "w2" ? a : b)));
			}
		}
		process.on("exit", () => {
			assert.equal(cleanupPreservedEphemeralWorkerDir(key, cwd), false);
			assert.ok(recordEphemeralRosterCleanupOnExit(key, cwd));
		});
		process.exit(0);
	`, key, String(a.pid), String(b.pid));

	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w2", f.cwd), "history.jsonl"), "utf8"), "w2");
	await stop(a);
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w3", f.cwd), "history.jsonl"), "utf8"), "w3");
	assert.ok(fs.existsSync(workerDir(key, "w4", f.cwd)), "never-started slot remains until the whole roster can retire");
	await stop(b);

	// Point recovery at a different cache home first; it must not search for jobs elsewhere.
	process.env.PI_CODING_AGENT_DIR = path.join(f.root, "other-agent");
	try {
		recoverEphemeralRosterCleanup(f.cwd);
	} finally {
		process.env.PI_CODING_AGENT_DIR = f.agent;
	}
	assert.ok(fs.existsSync(mainSessionDir(key, f.cwd)));
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(mainSessionDir(key, f.cwd)), false);
	for (const file of [unrelated, saved, unclaimedArchive, projectFile]) {
		assert.equal(fs.readFileSync(file, "utf8"), "history");
	}
});

test("a failed archive removal is durable and only retries the exact detached path", (t) => {
	const f = fixture(t);
	const key = "ephemeral-archive-retry";
	const store = f.open(key);
	const id = store.allocate();
	writeHistory(workerDir(key, id, f.cwd));
	store.close();

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rmSync = mutableFs.rmSync;
	const attempts: string[] = [];
	mutableFs.rmSync = (file, options) => {
		if (typeof file === "string" && path.basename(file).startsWith(".retired-")) {
			attempts.push(file);
			throw Object.assign(new Error("archive temporarily busy"), { code: "EBUSY" });
		}
		return rmSync(file, options);
	};
	syncBuiltinESMExports();
	try {
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(fs.existsSync(mainSessionDir(key, f.cwd)), false);
		assert.equal(attempts.length, 1);
		assert.ok(fs.existsSync(path.join(attempts[0], "workers", id, "history.jsonl")));
		const replacement = f.open(key);
		const replacementFile = writeHistory(workerDir(key, replacement.allocate(), f.cwd));
		replacement.close();
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(attempts.length, 2);
		assert.equal(attempts[1], attempts[0]);
		assert.equal(fs.readFileSync(replacementFile, "utf8"), "history");
	} finally {
		mutableFs.rmSync = rmSync;
		syncBuiltinESMExports();
	}

	f.foreground(`${disposalImport} recoverEphemeralRosterCleanup(process.argv[1]);`);
	assert.equal(fs.existsSync(attempts[0]), false);
	// Recovery in another process must not make this process's pending retry
	// fall back to the replacement at the original path.
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), true);
	assert.equal(fs.readFileSync(path.join(workerDir(key, id, f.cwd), "history.jsonl"), "utf8"), "history");
});

test("a deferred shutdown is superseded when a new lease reopens even the same directory", (t) => {
	const f = fixture(t);
	const key = "ephemeral-reopened";
	const store = f.open(key);
	const id = store.allocate();
	assert.equal(recordEphemeralRosterCleanupOnExit(key, f.cwd), true);
	store.close();

	const replacement = f.open(key);
	const history = writeHistory(workerDir(key, id, f.cwd));
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
	replacement.close();
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});

test("cleanup preserves a legacy persistent worker even under an ephemeral key", (t) => {
	const f = fixture(t);
	const key = "ephemeral-with-persistent-legacy";
	const legacy = legacyWorkerDir(key, f.cwd);
	const history = writeHistory(legacy);
	fs.writeFileSync(path.join(legacy, "meta.json"), JSON.stringify({
		cwd: f.cwd,
		mainSessionFile: path.join(f.cwd, "saved.jsonl"),
	}));
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});

test("cleanup does not follow a substituted sessions directory outside the cache", (t) => {
	const f = fixture(t);
	const key = "ephemeral-outside";
	const sessions = sessionsDir(f.cwd);
	fs.mkdirSync(path.dirname(sessions), { recursive: true });
	fs.symlinkSync(f.cwd, sessions, "junction");
	const history = writeHistory(path.join(f.cwd, key));
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});
