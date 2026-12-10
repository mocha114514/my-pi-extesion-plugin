import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchChristinaProcess, type ChristinaProcessContainment } from "../../mpep/christina-mode/process-containment.ts";

const options = { skip: process.platform !== "win32", timeout: 25_000 };
const root = fileURLToPath(new URL("../../", import.meta.url));
const christinaDir = "mpep/christina-mode";

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(join(tmpdir(), "christina-windows-startup-"));
	const entry = join(dir, "writer.mjs");
	fs.writeFileSync(entry, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("writer-ran-" + process.pid, "");
createInterface({ input: process.stdin }).on("line", line => {
	const { id, type } = JSON.parse(line);
	console.log(JSON.stringify({ id, type: "response", command: type, success: true, data: { pid: process.pid } }));
});
`);
	const agent = join(dir, "pi");
	fs.mkdirSync(agent);
	const isolated = {
		TEMP: dir, TMP: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1", OPENAI_API_KEY: "synthetic-christina-startup-key",
	};
	const previous = Object.keys(isolated).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, isolated);
	const launches: ChristinaProcessContainment[] = [];
	t.after(async () => {
		try {
			for (const control of launches) {
				const { proc } = control;
				if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) continue;
				const closed = once(proc, "close");
				await control.stop().catch(() => proc.kill());
				await closed;
			}
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});
	return {
		dir, entry,
		launch(launch = launchChristinaProcess, command = process.execPath) {
			const control = launch({ command, args: [entry], cwd: dir, env: process.env });
			launches.push(control);
			let stdout = "", stderr = "";
			control.proc.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
			control.proc.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
			return { control, closed: once(control.proc, "close"), stdout: () => stdout, stderr: () => stderr };
		},
		writerRan(pid: number) { return fs.existsSync(join(dir, `writer-ran-${pid}`)); },
	};
}

function assertNonCleanDrain(control: ChristinaProcessContainment, code: number | null): void {
	assert.ok(typeof code === "number" && code > 1, "startup failed but the helper returned a native receipt");
	assert.equal(control.confirmed(), true);
	assert.equal(control.writerExitCode!(code), null, "drain must not synthesize a writer exit");
	assert.equal(control.writerExitCode!(0), null, "an unauthenticated zero is not a writer exit");
}

function assertSuspendedWriterDrained(f: ReturnType<typeof fixture>, pid: number): void {
	assert.ok(Number.isSafeInteger(pid) && pid > 0, "CreateProcess must have returned a real writer PID");
	assert.equal(f.writerRan(pid), false, "the writer never passed the authorization gate");
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the exact suspended writer is gone");
}

test("Windows CreateProcess failure returns authenticated non-clean drain", options, async t => {
	const f = fixture(t);
	const { control, closed, stderr } = f.launch(launchChristinaProcess, join(f.dir, "no-such-writer.exe"));
	await assert.rejects(control.waitForWriter(), /did not register a writer/);
	const [code, signal] = await closed;
	assert.equal(signal, null);
	assert.match(stderr(), /Windows christina supervision failed: System\.ComponentModel\.Win32Exception[\s\S]*MpepChristinaJobV2\.Launch\(/);
	assertNonCleanDrain(control, code);
	await control.stop();
});

test("Windows PID publication failure drains the real suspended writer", options, async t => {
	const f = fixture(t);
	let jobDir = "";
	const mkdtemp = fs.mkdtempSync;
	// Provision the collision before the helper spawns. Only the fixture's local
	// filesystem setup is intercepted; File.Move and Job drain run natively.
	const seed = t.mock.method(fs, "mkdtempSync", (prefix: string) => {
		jobDir = mkdtemp(prefix);
		fs.mkdirSync(join(jobDir, "pid"));
		fs.writeFileSync(join(jobDir, "writer-exit"), `37:${"0".repeat(64)}`);
		return jobDir;
	});
	syncBuiltinESMExports();
	const { control, closed, stderr } = (() => {
		try { return f.launch(); }
		finally { seed.mock.restore(); syncBuiltinESMExports(); }
	})();
	let pid = 0;
	control.proc.prependOnceListener("exit", () => {
		// Read the unpublished announcement before the owner removes its state.
		try { pid = Number(fs.readFileSync(join(jobDir, "pid.tmp"), "utf8")); }
		catch { /* The assertion below reports a missing CreateProcess result. */ }
	});
	const [code, signal] = await closed;
	assert.equal(signal, null);
	assert.match(stderr(), /Windows christina supervision failed: System\.IO\.IOException/);
	assertSuspendedWriterDrained(f, pid);
	assertNonCleanDrain(control, code);
	await control.stop();
});

test("Windows RPC can restart after its PID publisher rejects a suspended launch", options, async t => {
	const f = fixture(t);
	const { ChristinaRpcClient, setChristinaPiEntryForTest } = await import("../../mpep/christina-mode/rpc-client.ts");
	const restore = setChristinaPiEntryForTest(f.entry);
	const client = new ChristinaRpcClient(f.dir, []);
	try {
		const failure = new Error("fixture PID publisher refused the lease");
		let rejectedPid = 0;
		await assert.rejects(client.start(pid => { rejectedPid = pid; throw failure; }), error => error === failure);
		assertSuspendedWriterDrained(f, rejectedPid);
		assert.equal(client.isProcessConfirmedDead(), true);
		await client.start();
		assert.deepEqual(await client.send({ type: "get_state" }), { pid: client.pid() });
	} finally {
		try { await client.gracefulStop(1_000, 1_000); }
		finally { restore(); }
	}
});

async function assertMemberReply(dir: string, pid: number, pidOnly: boolean): Promise<void> {
	const nonce = randomUUID();
	fs.writeFileSync(join(dir, "members-request"), `${nonce}:${pid}`, { flag: "wx" });
	const member = pidOnly ? "[1-9]\\d{0,9}" : "[1-9]\\d{0,9}@[1-9]\\d{0,18}";
	const deadline = performance.now() + 2_000;
	while (performance.now() < deadline) {
		try {
			const reply = fs.readFileSync(join(dir, "members-response"), "utf8");
			assert.match(reply, new RegExp(`^${nonce}:${member}(?:,${member})*\\n$`));
			const members = reply.slice(nonce.length + 1, -1).split(",");
			assert.ok(members.some(entry => entry.split("@")[0] === String(pid)), "the reply includes the real writer");
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await delay(25);
	}
	assert.fail(`The native helper did not answer the membership request for ${pid}`);
}

test("resident 3608556 and b31dc5f Windows launchers use the upgraded on-disk helpers", options, async t => {
	const f = fixture(t);
	const fromGit = (baseline: string, name: string) => execFileSync("git", ["show", `${baseline}:${christinaDir}/${name}`], {
		cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
	});
	const launcherName = "process-windows.ts";
	const legacyHelper = "process-windows-job.cs";
	const exitDecoder = "process-windows-exit.ts";
	const installed = join(f.dir, "installed");
	fs.mkdirSync(installed);
	const launcherFile = join(installed, launcherName);
	const url = pathToFileURL(launcherFile).href;
	const launchers: Array<{ version: string; launch: typeof launchChristinaProcess }> = [];
	for (const version of ["3608556", "b31dc5f"]) {
		let archivedLauncher: Buffer;
		try { archivedLauncher = fromGit(version, launcherName); }
		catch { t.skip(`The ${version} Git baseline is unavailable.`); return; }
		fs.writeFileSync(launcherFile, archivedLauncher);
		fs.writeFileSync(join(installed, legacyHelper), fromGit(version, legacyHelper));
		if (version === "b31dc5f") fs.writeFileSync(join(installed, exitDecoder), fromGit(version, exitDecoder));
		const { launchWindowsChristinaProcess: launch } = await import(`${url}?resident=${version}`);
		launchers.push({ version, launch });
	}

	// Both historical modules are already loaded from this same install path.
	// Neither has started its native helper before the on-disk replacement.
	for (const name of [launcherName, legacyHelper, "process-windows-job-v2.cs", exitDecoder, "process-windows-scan.ts"]) {
		fs.copyFileSync(join(root, christinaDir, name), join(installed, name));
	}
	const { launchWindowsChristinaProcess: current } = await import(`${url}?updated`);
	launchers.push({ version: "current", launch: current });

	for (const { version, launch } of launchers) {
		const pidOnly = version === "3608556";
		const { control, closed, stdout, stderr } = f.launch(launch);
		const pid = await control.waitForWriter();
		assert.equal(f.writerRan(pid), false);
		const jobDirs = fs.readdirSync(f.dir).filter(name => name.startsWith("mpep-christina-job-"));
		assert.equal(jobDirs.length, 1);
		const jobDir = join(f.dir, jobDirs[0]);
		assert.equal(fs.existsSync(join(jobDir, "creating")), pidOnly);
		const nativeMarker = join(jobDir, "scan-v1");
		if (version === "current") assert.equal(fs.readFileSync(nativeMarker, "utf8"), `native-v1:${pid}\n`);
		else assert.equal(fs.existsSync(nativeMarker), false, "historical launchers do not opt into the native scan");
		control.authorizeWriter();
		await assertMemberReply(jobDir, pid, pidOnly);
		control.proc.stdin!.end('{"type":"get_state","id":"upgrade"}\n');
		const [code, signal] = await closed;
		assert.equal(signal, null);
		assert.deepEqual(JSON.parse(stdout()).data, { pid }, stderr());
		assert.equal(control.confirmed(), true);
		if (pidOnly) {
			assert.equal(code, 0, "the five-argument caller receives the writer's raw status");
		} else {
			assert.notEqual(code, 0, "a clean receipt is not the helper's raw zero");
			assert.equal(control.writerExitCode!(code), 0);
		}

		// The two old synchronous paths poll a marker (3608556) or compile
		// MpepChristinaJob.PrintExitCode (b31dc5f); current compiles the V2 source.
		if (process.versions.bun && !pidOnly) continue;
		const cancelled = f.launch(launch);
		const suspendedPid = await cancelled.control.waitForWriter();
		cancelled.control.force();
		assert.equal(cancelled.control.confirmed(), true, `${version} verified before Node delivers exit`);
		const [cancelCode] = await cancelled.closed;
		assertSuspendedWriterDrained(f, suspendedPid);
		if (pidOnly) assert.equal(cancelCode, 1);
		else assertNonCleanDrain(cancelled.control, cancelCode);
	}
});
