import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodePosixChristinaBootstrap, encodePosixChristinaHandshake } from "../../mpep/christina-mode/process-posix-control-v3.ts";
import { launchPosixChristinaProcess } from "../../mpep/christina-mode/process-posix.ts";

const supported = ["linux", "darwin"].includes(process.platform) && typeof process.execve === "function";
const options = { skip: !supported, timeout: 15_000 };
const launcher = new URL("../../mpep/christina-mode/process-posix.ts", import.meta.url).href;
const guardian = new URL("../../mpep/christina-mode/process-posix-guardian-v3.mjs", import.meta.url);
const legacy = new URL("../../mpep/christina-mode/process-posix-guardian.mjs", import.meta.url);
const holdWriter = `
	const fs = require('node:fs');
	process.on('SIGTERM', () => { fs.writeFileSync('term', '1'); process.exit(0); });
	fs.writeFileSync('started', String(process.pid));
	setTimeout(() => process.exit(97), 12_000);
`;

function fixture(t: TestContext, base = tmpdir()) {
	const dir = fs.mkdtempSync(join(base, "christina-posix-test-"));
	const agent = join(dir, "pi");
	fs.mkdirSync(agent);
	const env = { HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: agent, OPENAI_API_KEY: "christina-posix-synthetic" };
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { dir, env, spec: { command: process.execPath, args: ["-e", holdWriter], cwd: dir, env } };
}

function watch(proc: ChildProcess) {
	let output = "";
	proc.stdout?.on("data", chunk => { output += chunk.toString(); });
	proc.stderr?.on("data", chunk => { output += chunk.toString(); });
	const exited = once(proc, "exit");
	return { exited, output: () => output };
}

async function eventually(check: () => boolean) {
	const deadline = performance.now() + 5_000;
	while (!check()) {
		assert.ok(performance.now() < deadline, "fixture checkpoint was not reached");
		await delay(15);
	}
}

test("POSIX immediate synchronous force authenticates empty without submitting the large writer packet", options, async t => {
	const f = fixture(t);
	const control = launchPosixChristinaProcess({ ...f.spec, env: { ...f.env, PAD: "x".repeat(7 * 1024 * 1024) } });
	const { exited } = watch(control.proc);
	control.force();
	assert.ok(control.confirmed());
	assert.deepEqual(await exited, [125, null]);
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
});

test("POSIX force byte skips TERM, whereas closing just the stop channel requests TERM and preserves proof", options, async t => {
	const f = fixture(t);
	for (const explicit of [false, true]) {
		const control = launchPosixChristinaProcess(f.spec);
		const { exited, output } = watch(control.proc);
		await control.waitForWriter();
		control.authorizeWriter();
		await eventually(() => fs.existsSync(join(f.dir, "started")));
		if (explicit) control.force();
		else (control.proc.stdio[4] as import("node:stream").Duplex).destroy();
		assert.deepEqual(await exited, [explicit ? 1 : 0, null], output());
		assert.ok(control.confirmed());
		assert.equal(fs.existsSync(join(f.dir, "term")), !explicit);
		fs.unlinkSync(join(f.dir, "started"));
		fs.rmSync(join(f.dir, "term"), { force: true });
	}
});

test("POSIX production receipt reads reject symlinks, oversized files and an unopened FIFO without blocking", options, async t => {
	const f = fixture(t);
	const control = launchPosixChristinaProcess(f.spec);
	const { exited } = watch(control.proc);
	await control.waitForWriter();
	const name = fs.readdirSync(f.dir).find(name => name.startsWith("mpep-christina-group-"));
	assert.ok(name);
	const dir = join(f.dir, name);
	const receipt = join(dir, "drained");
	fs.symlinkSync(join(dir, "writer"), receipt);
	assert.equal(control.confirmed(), false);
	fs.unlinkSync(receipt);
	fs.writeFileSync(receipt, "x".repeat(1024), { mode: 0o600 });
	assert.equal(control.confirmed(), false);
	fs.unlinkSync(receipt);
	assert.equal(spawnSync("mkfifo", [receipt], { env: { PATH: "/bin:/usr/bin" } }).status, 0);
	assert.equal(control.confirmed(), false);
	fs.unlinkSync(receipt);
	await control.stop();
	await exited;
	assert.ok(control.confirmed());
});

test("POSIX synchronous Worker construction failure emits the authenticated empty receipt", options, async t => {
	const f = fixture(t);
	const key = "a".repeat(64);
	// Fault only the construction at the OS-thread boundary; run the same
	// versioned helper, parser, worker-start branch and receipt publisher.
	const source = `
		import { createRequire, syncBuiltinESMExports } from 'node:module';
		const require = createRequire(process.cwd() + '/fixture.mjs');
		require('node:worker_threads').Worker = class {
			constructor() { throw Object.assign(new Error('fixture thread exhaustion'), { code: 'ERR_WORKER_INIT_FAILED' }); }
		};
		syncBuiltinESMExports();
		await import(${JSON.stringify(guardian.href)});
	`;
	const proc = spawn(process.execPath, ["--input-type=module", "-e", source], {
		cwd: f.dir, env: f.env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
	});
	const { exited, output } = watch(proc);
	const owner = proc.stdio[3] as import("node:stream").Duplex;
	owner.on("error", () => { /* The helper may close its half once it publishes. */ });
	owner.write(encodePosixChristinaHandshake(f.dir, key));
	owner.write(encodePosixChristinaBootstrap(f.spec));
	assert.deepEqual(await exited, [126, null], output());
	assert.equal(fs.readFileSync(join(f.dir, "drained"), "utf8"), `${proc.pid}:empty:${key}`);
	assert.equal(fs.existsSync(join(f.dir, "writer")), false);
	assert.equal(fs.existsSync(join(f.dir, "started")), false);
});

test("unversioned POSIX helper still runs the 3608556 argv, filesystem gate and scope protocol", options, async t => {
	const f = fixture(t);
	const probe = "require('node:fs').writeFileSync('scope', process.env.MPEP_CHRISTINA_PROCESS_SCOPE); process.exit(37);";
	const proc = spawn(process.execPath, [fileURLToPath(legacy), f.dir, process.execPath, "-e", probe], {
		cwd: f.dir, env: f.env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"],
	});
	const { exited, output } = watch(proc);
	await eventually(() => fs.existsSync(join(f.dir, "pid")));
	assert.equal(fs.existsSync(join(f.dir, "scope")), false);
	fs.writeFileSync(join(f.dir, "go"), "", { flag: "wx" });
	assert.deepEqual(await exited, [37, null], output());
	assert.equal(fs.readFileSync(join(f.dir, "scope"), "utf8"), `posix:${proc.pid}`);
});

test("resident POSIX launchers start gated writers through the upgraded helper on disk", options, async t => {
	const f = fixture(t);
	const repo = fileURLToPath(new URL("../../", import.meta.url));
	const relative = "mpep/christina-mode";
	for (const version of ["3608556", "b31dc5f"]) {
		const installed = join(f.dir, version);
		fs.mkdirSync(installed);
		const files = ["process-posix.ts", version === "3608556" ? "process-posix-table.mjs" : "process-posix-control.ts"];
		for (const file of files) {
			let source: Buffer;
			try {
				source = execFileSync("git", ["show", `${version}:${relative}/${file}`], {
					cwd: repo, stdio: ["ignore", "pipe", "pipe"],
				});
			} catch {
				t.skip(`The ${version} Git baseline is unavailable.`);
				return;
			}
			fs.writeFileSync(join(installed, file), source);
		}
		const resident = await import(pathToFileURL(join(installed, files[0]!)).href);
		// Only the foreground is resident. Its yet-to-be-started helper and every
		// private dependency come from the current installation at this same path.
		for (const file of fs.readdirSync(join(repo, relative)).filter(name => /^process-posix-guardian.*\.mjs$/.test(name))) {
			fs.copyFileSync(join(repo, relative, file), join(installed, file));
		}
		const control = resident.launchPosixChristinaProcess({ ...f.spec, args: ["-e",
			"process.stdin.once('data', () => process.exit(0)); console.log(process.env.MPEP_CHRISTINA_PROCESS_SCOPE);"],
		});
		const { exited, output } = watch(control.proc);
		try {
			const pid = await control.waitForWriter();
			assert.equal(output(), "", "legacy foreground has not authorized the writer");
			control.authorizeWriter();
			control.proc.stdin.end("probe\n");
			const [code, signal] = await exited;
			assert.equal(signal, null, output());
			assert.equal(code, 0, output());
			const marker = version === "3608556" ? `posix:${control.proc.pid}` : `posix-v2:${pid}:${control.proc.pid}`;
			assert.ok(output().includes(marker), output());
			assert.ok(control.confirmed(), "the resident launcher must recognize its own drain proof");
		} finally {
			if (control.proc.exitCode === null && control.proc.signalCode === null) await control.stop();
		}
	}
});

async function verifyDriver(command: string, args: string[], f: ReturnType<typeof fixture>) {
	const child = spawn(command, args, { cwd: f.dir, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
	const { exited, output } = watch(child);
	assert.deepEqual(await exited, [0, null], output());
}

test("POSIX foreground EMFILE at helper exit preserves receipt files for an actual retry", options, async t => {
	const f = fixture(t);
	const spec = { ...f.spec, args: ["-e", holdWriter + `process.stdin.once('data', () => process.exit(37));`] };
	const driver = `
		import assert from 'node:assert/strict';
		import { once } from 'node:events';
		import * as fs from 'node:fs';
		import { setTimeout as delay } from 'node:timers/promises';
		import { launchPosixChristinaProcess } from ${JSON.stringify(launcher)};
		const control = launchPosixChristinaProcess(${JSON.stringify(spec)});
		control.proc.stdout.resume();
		control.proc.stderr.pipe(process.stderr);
		await control.waitForWriter();
		control.authorizeWriter();
		while (!fs.existsSync('started')) await delay(10);
		const dir = fs.readdirSync('.').find(name => name.startsWith('mpep-christina-group-'));
		const files = [];
		function saturate() {
			try { for (;;) files.push(fs.openSync('/dev/null', 'r')); }
			catch (error) { assert.equal(error.code, 'EMFILE'); }
		}
		// libuv can free a pipe on the way to exit; fill it before the
		// containment's own exit listener attempts to read the final receipt.
		control.proc.prependOnceListener('exit', () => {
			saturate();
			assert.ok(fs.statSync(dir + '/drained').isFile());
			assert.throws(() => fs.openSync(dir + '/drained', 'r'), { code: 'EMFILE' });
		});
		try {
			saturate();
			assert.equal(control.confirmed(), false);
			const exited = once(control.proc, 'exit');
			control.proc.stdin.write('exit');
			assert.deepEqual(await exited, [37, null]);
			assert.ok(fs.statSync(dir + '/drained').isFile(), 'EMFILE destroyed the retryable receipt');
			for (const fd of files.splice(0)) fs.closeSync(fd);
			assert.equal(control.confirmed(), true);
			assert.equal(fs.existsSync(dir), false);
		} finally { for (const fd of files) fs.closeSync(fd); }
	`;
	await verifyDriver("/bin/sh", ["-c", 'ulimit -n 96 && exec "$@"', "mpep-test", process.execPath, "--input-type=module", "-e", driver], f);
});

const python = "/usr/bin/python3";
test("POSIX post-reap proof survives the foreground stop deadline while a real group zombie remains", {
	...options, skip: !supported || process.platform !== "linux" || !fs.existsSync(python),
}, async t => {
	const f = fixture(t);
	const writer = `
		const { spawn } = require('node:child_process');
		const fs = require('node:fs');
		const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setTimeout(() => {}, 12000)']);
		child.stdout.once('data', () => fs.writeFileSync('descendant', String(child.pid)));
	`;
	const driver = `
		import assert from 'node:assert/strict';
		import { once } from 'node:events';
		import * as fs from 'node:fs';
		import { setTimeout as delay } from 'node:timers/promises';
		import { launchPosixChristinaProcess } from ${JSON.stringify(launcher)};
		const control = launchPosixChristinaProcess(${JSON.stringify({ ...f.spec, args: ["-e", writer] })});
		control.proc.stdout.resume();
		control.proc.stderr.pipe(process.stderr);
		const exit = once(control.proc, 'exit');
		const pid = await control.waitForWriter();
		control.authorizeWriter();
		while (!fs.existsSync('descendant')) await delay(10);
		const descendant = Number(fs.readFileSync('descendant', 'utf8'));
		const start = performance.now();
		await assert.rejects(control.stop(), /did not confirm/);
		const elapsed = performance.now() - start;
		assert.ok(elapsed >= 3900 && elapsed < 6000, 'foreground stop must use its bounded wait');
		assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the direct writer has already been reaped');
		assert.match(fs.readFileSync('/proc/' + descendant + '/stat', 'utf8'), new RegExp('\\\\) Z ' + process.ppid + ' ' + pid + ' '));
		assert.equal(control.confirmed(), false);
		assert.equal(control.proc.exitCode, null, 'guardian abandoned the post-reap observation');
		fs.writeFileSync('release-reaper', '1');
		assert.deepEqual(await exit, [1, null]);
		assert.equal(control.confirmed(), true);
	`;
	// Adopt the writer's descendant but deliberately withhold waitpid so its
	// real zombie holds the old PGID past both the reap and foreground budgets.
	const reaper = `
import ctypes, os, subprocess, sys, time
assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
child = subprocess.Popen(sys.argv[1:])
deadline = time.monotonic() + 11
while child.poll() is None and time.monotonic() < deadline:
    if os.path.exists('release-reaper'):
        with open('descendant') as file:
            descendant = int(file.read())
        try:
            os.waitpid(descendant, os.WNOHANG)
        except ChildProcessError:
            pass
    time.sleep(0.02)
if child.poll() is None:
    child.kill()
sys.exit(child.wait())
`;
	await verifyDriver(python, ["-I", "-c", reaper, process.execPath, "--input-type=module", "-e", driver], f);
});

const trustedRuntimeDir = process.env.MPEP_TEST_TRUSTED_RUNTIME_DIR;
test("POSIX probes the replacement executable on disk instead of borrowing the running Node image", {
	...options, skip: !supported || !trustedRuntimeDir,
}, async t => {
	const f = fixture(t, trustedRuntimeDir);
	const path = join(f.dir, "node");
	const proof = join(f.dir, "probe");
	fs.writeFileSync(path, `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(proof)}\nexit 126\n`, { mode: 0o700 });
	const original = process.execPath;
	let control: ReturnType<typeof launchPosixChristinaProcess> | undefined;
	try {
		process.execPath = path;
		try { control = launchPosixChristinaProcess(f.spec); }
		catch (error) { assert.match(String(error), /trusted local Node/); }
	} finally { process.execPath = original; }
	if (control) {
		const { exited } = watch(control.proc);
		control.force();
		await exited;
	}
	assert.equal(fs.readFileSync(proof, "utf8"), "-e");
});
