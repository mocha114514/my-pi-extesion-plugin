import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RelayProcessContainment, RelayProcessSpec } from "./process-containment.ts";

const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const source = fileURLToPath(new URL("./process-windows-job.cs", import.meta.url));
const stateFiles = ["creating", "pid.tmp", "pid", "go", "stop", "drained", "members-request", "members-response.tmp", "members-response"];
const pollMs = 25;
const stopMs = 4_000;
const syncWait = new Int32Array(new SharedArrayBuffer(4));

// Match Node's CreateProcess argv quoting, not PowerShell or cmd escaping.
function quote(arg: string): string {
	if (arg && !/[\s"]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

let ownerStart: string | undefined;

function windowsOwnerStart(): string {
	if (ownerStart) return ownerStart;
	// FILETIME is compared against the native creation time on the retained
	// owner handle, so a reused PID cannot become this Job's new owner.
	const measured = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
		`(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], {
		encoding: "utf8", timeout: 3_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	if (!/^[1-9]\d{0,18}$/.test(measured)) throw new Error("Cannot verify the Windows relay owner's identity.");
	return ownerStart = measured;
}

/** Ask the owner of the exact anonymous Job, without inheriting another Job handle. */
export function windowsManagedRelayMembers(dir: string): number[] | undefined {
	if (!isAbsolute(dir)) return;
	const request = join(dir, "members-request");
	const response = join(dir, "members-response");
	const nonce = randomUUID();
	const deadline = performance.now() + 1_500;
	let sent = false;
	while (performance.now() < deadline) {
		try {
			if (!sent) {
				// Only the helper consumes and removes a request. Otherwise
				// Windows sharing violations can leave a stale mailbox behind.
				fs.writeFileSync(request, `${nonce}:${process.pid}`, { flag: "wx" });
				sent = true;
			}
			const reply = fs.readFileSync(response, "utf8");
			if (!reply.endsWith("\n")) return;
			const [token, list, extra] = reply.slice(0, -1).split(":");
			if (token === nonce) {
				if (extra !== undefined || !list || !/^[1-9]\d{0,9}(?:,[1-9]\d{0,9})*$/.test(list)) return;
				const pids = list.split(",").map(Number);
				if (pids.includes(process.pid) && pids.every(pid => pid <= 0x7fffffff) && new Set(pids).size === pids.length) {
					return pids.filter(pid => pid !== process.pid);
				}
				return;
			}
		} catch (error) {
			// The helper may still be consuming a prior request or renaming
			// the response. Only a matching nonce is membership evidence.
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") return;
		}
		Atomics.wait(syncWait, 0, 0, pollMs);
	}
}

export function launchWindowsRelayProcess(spec: RelayProcessSpec): RelayProcessContainment {
	const start = windowsOwnerStart();
	const commandLine = [spec.command, ...spec.args].map(quote).join(" ");
	if (commandLine.length > 32_766 || commandLine.includes("\0")) {
		throw new Error("Invalid Windows relay writer command line.");
	}
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-relay-job-"));
	const file = (name: string) => join(dir, name);
	const cleanup = () => {
		for (const name of stateFiles) {
			try { fs.unlinkSync(file(name)); } catch { /* The helper may already have removed it. */ }
		}
		try { fs.rmdirSync(dir); } catch { /* Private state only. */ }
	};

	const command = [
		"$ErrorActionPreference = 'Stop'",
		"$source = $env:MPEP_RELAY_JOB_SOURCE; $env:MPEP_RELAY_JOB_SOURCE = $null",
		"$dir = $env:MPEP_RELAY_JOB_DIR; $env:MPEP_RELAY_JOB_DIR = $null",
		"$app = $env:MPEP_RELAY_JOB_APP; $env:MPEP_RELAY_JOB_APP = $null",
		"$line = $env:MPEP_RELAY_JOB_LINE; $env:MPEP_RELAY_JOB_LINE = $null",
		"Add-Type -LiteralPath $source",
		"$env:MPEP_RELAY_PROCESS_SCOPE = 'win32:' + $dir",
		`exit ([MpepRelayJob]::Run(${process.pid}, ${start}, $dir, $app, $line))`,
	].join("; ");
	let proc;
	try {
		proc = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
			cwd: spec.cwd,
			env: {
				...spec.env,
				MPEP_RELAY_JOB_SOURCE: source,
				MPEP_RELAY_JOB_DIR: dir,
				MPEP_RELAY_JOB_APP: spec.command,
				MPEP_RELAY_JOB_LINE: commandLine,
			},
			// Windows PowerShell needs ordinary console startup. If libuv's job
			// kills the helper on owner death, its own job handle closes as well.
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		cleanup();
		throw error;
	}

	let stopped = false;
	let finished = false;
	let drained = false;
	const confirmed = () => {
		if (!finished && !drained) drained = fs.existsSync(file("drained"));
		return proc.pid === undefined || drained;
	};
	const finish = () => {
		// An exited helper that did not begin CreateProcess cannot have a
		// writer. Otherwise only native Job accounting can confirm drain.
		drained = confirmed() || !fs.existsSync(file("creating"));
		finished = true;
		cleanup();
	};
	proc.once("exit", finish);
	proc.once("error", () => { if (proc.pid === undefined) finish(); });

	const requestStop = () => {
		if (stopped || confirmed() || finished) return;
		stopped = true;
		try {
			fs.writeFileSync(file("stop"), "", { flag: "wx" });
		} catch (error) {
			// Terminate via libuv's retained process handle, never by looking up
			// its PID. The anonymous job closes even if we cannot verify drain.
			proc.kill();
			throw error;
		}
	};
	const requireDrain = () => {
		if (confirmed()) return;
		if (!finished) proc.kill(); // Closing the last job handle still enforces termination.
		throw new Error("Windows relay job did not confirm process-tree drain.");
	};

	return {
		proc,
		async waitForWriter() {
			const deadline = performance.now() + 15_000;
			while (!stopped && !finished && performance.now() < deadline) {
				try {
					const raw = fs.readFileSync(file("pid"), "utf8");
					const pid = Number(raw);
					if (/^[1-9]\d{0,9}$/.test(raw) && pid <= 0x7fffffff) return pid;
					throw new Error("Invalid Windows relay writer PID announcement.");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				await delay(pollMs);
			}
			throw new Error("Windows relay job did not register a writer.");
		},
		authorizeWriter() {
			if (stopped || finished || confirmed()) throw new Error("Windows relay writer authorization was cancelled.");
			fs.writeFileSync(file("go"), "", { flag: "wx" });
		},
		async stop() {
			requestStop();
			const deadline = performance.now() + stopMs;
			while (!confirmed() && !finished && performance.now() < deadline) await delay(pollMs);
			requireDrain();
		},
		force() {
			requestStop();
			const deadline = performance.now() + stopMs;
			while (!confirmed() && !finished && performance.now() < deadline) Atomics.wait(syncWait, 0, 0, pollMs);
			requireDrain();
		},
		confirmed,
	};
}
