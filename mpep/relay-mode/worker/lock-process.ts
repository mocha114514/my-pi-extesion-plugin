import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPidAlive, type OwnerLock } from "./types.ts";

export type LockRecord = OwnerLock & {
	pidBirth?: string;
	foregroundBirth?: string;
	workerBirth?: string;
};

export function validLockPid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function processBirth(pid: number): string | undefined {
	try {
		if (process.platform === "linux") {
			const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const namespace = fs.readlinkSync("/proc/self/ns/pid");
			const clock = fs.readlinkSync("/proc/self/ns/time");
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			// The comm field may contain spaces or closing parentheses. Field 22
			// is the start tick, measured in this boot and reader's time namespace.
			const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			if (/^[a-f0-9-]{36}$/.test(boot) && /^\d+$/.test(start)) return `linux:${boot}:${namespace}:${clock}|${start}`;
		} else if (process.platform === "win32" && process.env.SystemRoot) {
			const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
			const result = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command",
				`(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], {
				encoding: "utf8", windowsHide: true, timeout: 1500,
			});
			const start = result.stdout?.trim();
			if (result.status === 0 && start && /^\d+$/.test(start)) return `win32|${start}`;
		} else if (process.platform === "darwin") {
			const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
				encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 1000,
			});
			const start = result.stdout?.trim();
			if (result.status === 0 && start) return `darwin|${start}`;
		}
	} catch {
		// A restricted or unavailable OS probe is not proof of PID reuse.
	}
	return undefined;
}

let ownBirth: string | null | undefined;

function birth(pid: number): string | undefined {
	if (pid !== process.pid) return processBirth(pid);
	if (ownBirth === undefined) ownBirth = processBirth(pid) ?? null;
	return ownBirth ?? undefined;
}

function birthDomain(witness: unknown): string | undefined {
	if (typeof witness !== "string") return undefined;
	if (/^win32\|[1-9]\d*$/.test(witness)) return "win32";
	if (/^darwin\|[A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d+ \d\d:\d\d:\d\d \d{4}$/.test(witness)) return "darwin";
	const linux = /^(linux:[a-f0-9-]{36}:pid:\[\d+\]:time:\[\d+\])\|\d+$/.exec(witness);
	return linux?.[1];
}

export function lockProcessFields(pid: number, foregroundPid?: number, workerPid?: number) {
	const births = new Map<number, string | undefined>();
	for (const candidate of [pid, foregroundPid, workerPid]) {
		if (validLockPid(candidate) && !births.has(candidate)) births.set(candidate, birth(candidate));
	}
	return {
		pid,
		foregroundPid,
		workerPid,
		pidBirth: births.get(pid),
		foregroundBirth: foregroundPid === undefined ? undefined : births.get(foregroundPid),
		workerBirth: workerPid === undefined ? undefined : births.get(workerPid),
	};
}

type ProcessProbe = { isAlive: (pid: number) => boolean; birth: (pid: number) => string | undefined };
const OS_PROCESS_PROBE: ProcessProbe = { isAlive: isPidAlive, birth };

export function liveLockPid(record: Partial<LockRecord>, probe = OS_PROCESS_PROBE): number | undefined {
	const observed = new Map<number, string | undefined>();
	const entries = [
		[record.foregroundPid, record.foregroundBirth],
		[record.workerPid, record.workerBirth],
		[record.pid, record.pidBirth],
	] as const;
	for (const [pid, expected] of entries) {
		if (!validLockPid(pid) || !probe.isAlive(pid)) continue;
		const domain = birthDomain(expected);
		if (!domain) return pid;
		if (!observed.has(pid)) observed.set(pid, probe.birth(pid));
		const current = observed.get(pid);
		if (birthDomain(current) !== domain || current === expected) return pid;
	}
	return undefined;
}
