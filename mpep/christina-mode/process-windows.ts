import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ChristinaProcessContainment, ChristinaProcessSpec } from "./process-containment.ts";
import { decodeWindowsWriterExitReceipt, WINDOWS_WRITER_EXIT_RECEIPT_MAX_BYTES } from "./process-windows-exit.ts";
import { WINDOWS_SCAN_FILES, WINDOWS_SCAN_KEY_ENV, type WindowsProcessInstances } from "./process-windows-scan.ts";

export type { WindowsProcessInstances } from "./process-windows-scan.ts";

const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
// Resident 3608556 and b31dc5f launchers keep using the unversioned helper
// after an in-place update. Both commands in the current launcher use V2.
const source = fileURLToPath(new URL("./process-windows-job-v2.cs", import.meta.url));
const writerExitFile = "writer-exit";
const stateFiles = ["pid.tmp", "pid", "go", "stop", writerExitFile, "members-request", "members-response.tmp", "members-response", ...WINDOWS_SCAN_FILES];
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
	if (!/^[1-9]\d{0,18}$/.test(measured)) throw new Error("Cannot verify the Windows christina owner's identity.");
	return ownerStart = measured;
}

/** Ask the owner of the exact anonymous Job for PID and native FILETIME pairs. */
export function windowsManagedChristinaMembers(dir: string, releaseDeadline = Infinity): WindowsProcessInstances | undefined {
	if (!isAbsolute(dir)) return;
	const request = join(dir, "members-request");
	const response = join(dir, "members-response");
	const nonce = randomUUID();
	const deadline = Math.min(releaseDeadline, performance.now() + 1_500);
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
				if (extra !== undefined || !list) return;
				const members = new Map<number, string>();
				for (const entry of list.split(",")) {
					const pair = /^([1-9]\d{0,9})@([1-9]\d{0,18})$/.exec(entry);
					if (!pair) return;
					const pid = Number(pair[1]);
					if (pid > 0x7fffffff || members.has(pid)) return;
					members.set(pid, pair[2]);
				}
				if (members.delete(process.pid)) return members;
				return;
			}
		} catch (error) {
			// The helper may still be consuming a prior request or renaming
			// the response. Only a matching nonce is membership evidence.
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") return;
		}
		const remaining = deadline - performance.now();
		if (remaining > 0) Atomics.wait(syncWait, 0, 0, Math.min(pollMs, remaining));
	}
}

export function launchWindowsChristinaProcess(spec: ChristinaProcessSpec): ChristinaProcessContainment {
	const start = windowsOwnerStart();
	const commandLine = [spec.command, ...spec.args].map(quote).join(" ");
	if (commandLine.length > 32_766 || commandLine.includes("\0")) {
		throw new Error("Invalid Windows christina writer command line.");
	}
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-christina-job-"));
	const file = (name: string) => join(dir, name);
	const cleanup = () => {
		for (const name of stateFiles) {
			try { fs.unlinkSync(file(name)); } catch { /* The helper may already have removed it. */ }
		}
		try { fs.rmdirSync(dir); } catch { /* Private state only. */ }
	};

	// Only the native supervisor's exit status proves drain. Separate random
	// receipts distinguish a writer exit of zero from every non-clean drain;
	// a file can provide diagnostics, never either of those proofs.
	const drainCode = randomInt(0x10000000, 0x7fffffff);
	let cleanDrainCode: number;
	do { cleanDrainCode = randomInt(0x10000000, 0x7fffffff); } while (cleanDrainCode === drainCode);
	const writerExitKey = randomBytes(32);
	const scanKey = randomBytes(32);
	const legacyRun = `[MpepChristinaJobV2]::Run(${process.pid}, ${start}, $dir, $app, $line, $drainCode, $cleanCode, $exitKey`;
	const command = [
		"$ErrorActionPreference = 'Stop'",
		"$drainCode = [int]$env:MPEP_CHRISTINA_JOB_DRAIN_CODE; $env:MPEP_CHRISTINA_JOB_DRAIN_CODE = $null",
		"$cleanCode = [int]$env:MPEP_CHRISTINA_JOB_CLEAN_CODE; $env:MPEP_CHRISTINA_JOB_CLEAN_CODE = $null",
		"$exitKey = $env:MPEP_CHRISTINA_JOB_EXIT_KEY; $env:MPEP_CHRISTINA_JOB_EXIT_KEY = $null",
		"$source = $env:MPEP_CHRISTINA_JOB_SOURCE; $env:MPEP_CHRISTINA_JOB_SOURCE = $null",
		"$dir = $env:MPEP_CHRISTINA_JOB_DIR; $env:MPEP_CHRISTINA_JOB_DIR = $null",
		"$app = $env:MPEP_CHRISTINA_JOB_APP; $env:MPEP_CHRISTINA_JOB_APP = $null",
		"$line = $env:MPEP_CHRISTINA_JOB_LINE; $env:MPEP_CHRISTINA_JOB_LINE = $null",
		"Add-Type -LiteralPath $source",
		"$env:MPEP_CHRISTINA_PROCESS_SCOPE = 'win32:' + $dir",
		// A resident launcher can see a different on-disk helper during upgrade.
		`if ([MpepChristinaJobV2].GetMethods() | Where-Object { $_.Name -eq 'Run' -and $_.GetParameters().Length -eq 9 }) { exit (${legacyRun}, $env:${WINDOWS_SCAN_KEY_ENV})) }`,
		`$env:${WINDOWS_SCAN_KEY_ENV} = $null; exit (${legacyRun}))`,
	].join("; ");
	let proc;
	try {
		proc = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
			cwd: spec.cwd,
			env: {
				...spec.env,
				MPEP_CHRISTINA_JOB_SOURCE: source,
				MPEP_CHRISTINA_JOB_DIR: dir,
				MPEP_CHRISTINA_JOB_APP: spec.command,
				MPEP_CHRISTINA_JOB_LINE: commandLine,
				MPEP_CHRISTINA_JOB_DRAIN_CODE: String(drainCode),
				MPEP_CHRISTINA_JOB_CLEAN_CODE: String(cleanDrainCode),
				MPEP_CHRISTINA_JOB_EXIT_KEY: writerExitKey.toString("base64"),
				[WINDOWS_SCAN_KEY_ENV]: scanKey.toString("hex"),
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

	const helperPid = proc.pid || undefined;
	let stopped = false;
	let finished = false;
	let receipt: { helperCode: number; writerCode: number | null } | undefined;
	const confirmed = () => helperPid === undefined || receipt !== undefined;

	function readWriterExitCode(): number | null {
		try {
			const diagnostic = file(writerExitFile);
			const stat = fs.lstatSync(diagnostic);
			if (!stat.isFile() || stat.size > WINDOWS_WRITER_EXIT_RECEIPT_MAX_BYTES) return null;
			const fd = fs.openSync(diagnostic, "r");
			try {
				const buffer = Buffer.alloc(WINDOWS_WRITER_EXIT_RECEIPT_MAX_BYTES + 1);
				const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
				if (size < buffer.length) return decodeWindowsWriterExitReceipt(buffer.toString("utf8", 0, size), writerExitKey);
			} finally { fs.closeSync(fd); }
		} catch { /* An unavailable diagnostic does not invalidate native drain. */ }
		return null;
	}

	function observeHelperExit(code: number | null): void {
		if (receipt || (code !== cleanDrainCode && code !== drainCode)) return;
		receipt = { helperCode: code, writerCode: code === cleanDrainCode ? 0 : readWriterExitCode() };
	}

	const finish = (code: number | null, signal?: NodeJS.Signals | null) => {
		if (finished) return;
		if (!signal) observeHelperExit(code);
		finished = true;
		cleanup();
	};
	proc.once("exit", finish);
	proc.on("error", () => {
		// A failed native wait can report through "error" instead of "exit".
		// Kill errors, in contrast, leave the ChildProcess live.
		if (helperPid === undefined || proc.exitCode !== null || proc.signalCode !== null) finish(null);
	});

	function waitForNativeExit(pid: number): void {
		// This runs before Node can deliver "exit". Windows does not reuse a
		// PID until the last process handle closes, and libuv still holds the
		// original handle until it delivers that event on this thread.
		const query = `$ErrorActionPreference = 'Stop'; Add-Type -LiteralPath $env:MPEP_CHRISTINA_JOB_SOURCE; ` +
			`[MpepChristinaJobV2]::PrintExitCode(${pid}, ${stopMs})`;
		try {
			const code = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", query], {
				encoding: "utf8", timeout: stopMs + 3_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, MPEP_CHRISTINA_JOB_SOURCE: source },
			}).trim();
			if (code === String(cleanDrainCode) || code === String(drainCode)) observeHelperExit(Number(code));
		} catch { /* The retained process did not provide a receipt. */ }
	}

	const requestStop = () => {
		if (stopped || confirmed() || finished) return;
		stopped = true;
		try {
			fs.writeFileSync(file("stop"), "", { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
			// Terminate via libuv's retained process handle, never by looking up
			// its PID. The anonymous job closes even if we cannot verify drain.
			proc.kill();
			throw error;
		}
	};
	const requireDrain = () => {
		if (confirmed()) return;
		if (!finished) proc.kill(); // Closing the last job handle still enforces termination.
		throw new Error("Windows christina Job did not confirm that its managed processes drained.");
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
					throw new Error("Invalid Windows christina writer PID announcement.");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				await delay(pollMs);
			}
			throw new Error("Windows christina job did not register a writer.");
		},
		authorizeWriter() {
			if (stopped || finished || confirmed()) throw new Error("Windows christina writer authorization was cancelled.");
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
			if (confirmed()) return;
			// Bun's ChildProcess shim does not establish the libuv handle
			// lifetime used by the synchronous verification path. Leave the
			// native helper running so it can still report asynchronously.
			if (process.versions.bun && !finished) throw new Error("Windows christina job drain is awaiting native exit status.");
			if (!finished && helperPid !== undefined) waitForNativeExit(helperPid);
			requireDrain();
		},
		confirmed,
		writerExitCode(helperCode) {
			return receipt?.helperCode === helperCode ? receipt.writerCode : null;
		},
	};
}
