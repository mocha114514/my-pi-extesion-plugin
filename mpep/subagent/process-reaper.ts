import { type ChildProcess, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readLinuxStartClock } from "./posix-lease-identity.ts";
import { type PosixProcessSupervisor } from "./posix-process-supervisor.ts";
import { type WindowsProcessJob } from "./windows-process-job.ts";

export { recoverWindowsProcessTree, type WindowsProcessTree } from "./windows-process-job.ts";

const WINDOWS_ROOT = process.env.SystemRoot || "C:\\Windows";
const PS_BIN = ["/bin/ps", "/usr/bin/ps"].find((file) => fs.existsSync(file));
const LINUX_PROC = process.platform === "linux" && fs.existsSync("/proc/self/stat");
const NATIVE_POSIX = process.platform === "linux" || process.platform === "darwin";
const POSIX_ID_PREFIX = "ps-utc:";
const LINUX_ID_PREFIX = "proc:"; // Raw ticks are only for this reader's own snapshots.
const LINUX_SCOPED_ID_PREFIX = "proc-time-v1:";
const linuxScopedId = /^proc-time-v1:([0-9a-f]{64}):(0|[1-9]\d*)$/;
const PROCESS_POLL_MS = 50;
const FORCE_EXIT_MS = 1_000;

interface UnixProcess {
	pid: number;
	ppid: number;
	pgid: number;
	startId: string;
	ended: boolean;
	threads?: number;
}

function errno(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function pidMayBeAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Access denied or an unknown probe failure is not evidence of exit.
		return errno(error) !== "ESRCH";
	}
}

function readLinuxProcess(pid: number): UnixProcess | undefined {
	let stat: string;
	try {
		stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if (errno(error) === "ENOENT" || errno(error) === "ESRCH") return undefined;
		throw error;
	}
	// The parenthesized comm can itself contain a space, newline, or ')'.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
	const [state, ppid, pgid] = fields;
	const startTicks = fields[19]; // Field 22; fields here start with field 3 (state).
	if (!state || !/^\d+$/.test(startTicks ?? "")) throw new Error(`Invalid /proc stat for PID ${pid}`);
	return {
		pid, ppid: Number(ppid), pgid: Number(pgid), startId: LINUX_ID_PREFIX + startTicks,
		ended: /^[ZXx]$/.test(state), threads: /^\d+$/.test(fields[17] ?? "") ? Number(fields[17]) : undefined,
	};
}

/** Call only after proving this is the lease owner's Linux PID view. This
 * observes the host, not its writer, process group, or supervised tree. */
export function linuxZombieOwner(pid: number): boolean {
	if (!LINUX_PROC || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
	try {
		const row = readLinuxProcess(pid);
		// A zombie thread-group leader can still have live sibling threads.
		return row?.ended === true && row.threads === 1;
	} catch { return false; }
}

function readPs(...selection: string[]): UnixProcess[] {
	if (!PS_BIN) throw new Error("Cannot inspect child processes: ps is unavailable");
	const out = execFileSync(PS_BIN, [...selection, "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "state=", "-o", "lstart="], {
		encoding: "utf8",
		timeout: 500,
		// The same PID must have the same identifier across parent/child locales and time zones.
		env: { ...process.env, PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
	});
	return out.trim().split("\n").flatMap((line) => {
		const row = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/);
		if (!row) return [];
		const [, pid, ppid, pgid, state, started] = row;
		return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startId: POSIX_ID_PREFIX + started.trim(), ended: /^[ZXx]/.test(state) }];
	});
}

function readUnixProcess(pid: number): UnixProcess | undefined {
	if (LINUX_PROC) return readLinuxProcess(pid);
	try {
		return readPs("-p", String(pid)).find((row) => row.pid === pid);
	} catch (error) {
		if (!pidMayBeAlive(pid)) return undefined;
		throw error;
	}
}

function readUnixProcesses(): UnixProcess[] {
	if (!LINUX_PROC) return readPs("-e");
	const rows: UnixProcess[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			const row = readLinuxProcess(Number(name));
			if (row) rows.push(row);
		} catch (error) {
			// A restricted procfs can hide other users' processes. Missing known
			// PIDs are checked separately rather than treated as exited.
			if (errno(error) !== "EACCES" && errno(error) !== "EPERM") throw error;
		}
	}
	return rows;
}

function windowsStartIdCommand(pid: number): [string, string[]] {
	return [path.join(WINDOWS_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
		"-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
	]];
}

function parseWindowsStartId(out: string): string | undefined {
	const startId = out.trim();
	return /^\d+$/.test(startId) ? startId : undefined;
}

/** Query the OS for a PID's start ID, scoped to the procfs reader's clock on Linux. */
export function readProcessStartId(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		if (process.platform !== "win32") {
			const startId = readUnixProcess(pid)?.startId;
			if (!startId || !LINUX_PROC) return startId;
			// Version even unscoped ticks so older readers do not treat them as raw proc IDs.
			const clock = readLinuxStartClock() ?? "unknown";
			return `${LINUX_SCOPED_ID_PREFIX}${clock}:${startId.slice(LINUX_ID_PREFIX.length)}`;
		}
		const [command, args] = windowsStartIdCommand(pid);
		return parseWindowsStartId(execFileSync(command, args, {
			encoding: "utf8", timeout: 2_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
		}));
	} catch {
		return undefined;
	}
}

let selfStartId: string | undefined;

export function getSelfStartId(): string | undefined {
	// Do not reuse Linux ticks or clock evidence from a previous read.
	if (process.platform === "linux") return readProcessStartId(process.pid);
	return selfStartId ??= readProcessStartId(process.pid);
}

/** A mismatch proves reuse only when both start IDs are comparable. */
export function processStartIdsProveReuse(previous: string, current: string): boolean {
	if (process.platform === "linux") {
		const old = linuxScopedId.exec(previous);
		const now = linuxScopedId.exec(current);
		return !!old && !!now && old[1] === now[1] && old[2] !== now[2];
	}
	if (process.platform !== "win32" && previous.split(":", 1)[0] !== current.split(":", 1)[0]) return false;
	return previous !== current;
}

export function isProcessInstanceAlive(pid: number, startId?: string): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	if (!pidMayBeAlive(pid)) return false;
	if (!startId) return true;
	// Legacy Linux ticks lack reader clock evidence; legacy ps strings used local time.
	if (process.platform === "linux" ? !linuxScopedId.test(startId) :
		process.platform !== "win32" && !startId.startsWith(POSIX_ID_PREFIX)) return true;
	const current = readProcessStartId(pid);
	return current ? !processStartIdsProveReuse(startId, current) : pidMayBeAlive(pid);
}

const syncWait = new Int32Array(new SharedArrayBuffer(4));

/** OS evidence belongs to the spawned process, not to the lifetime of its stdio. */
export class OwnedProcessReaper {
	private readonly child: ChildProcess;
	private rootStartId: string | undefined;
	private readonly known = new Map<number, string>();
	private ownedGroup: number | undefined;
	private confirmed = false;
	private readonly windowsJob: WindowsProcessJob | undefined;
	private readonly posixSupervisor: PosixProcessSupervisor | undefined;

	constructor(
		child: ChildProcess,
		windowsJob?: WindowsProcessJob,
		posixSupervisor?: PosixProcessSupervisor,
	) {
		this.child = child;
		this.posixSupervisor = posixSupervisor;
		this.windowsJob = windowsJob;
		const pid = child.pid;
		if (pid === undefined || process.platform === "win32" || NATIVE_POSIX || this.posixSupervisor) return;
		try {
			this.rememberRoot(readUnixProcess(pid));
		} catch {
			// Try again at the first shutdown snapshot while the child is still owned.
		}
	}

	private rootExited(): boolean {
		return this.child.exitCode !== null || this.child.signalCode !== null;
	}

	private rememberRoot(row: UnixProcess | undefined): void {
		if (this.rootStartId || this.rootExited() || row?.ppid !== process.pid) return;
		this.rootStartId = row.startId;
		this.known.set(row.pid, row.startId);
		if (row.pgid === row.pid) this.ownedGroup = row.pgid;
	}

	private inspectUnix(): { live: UnixProcess[]; unverified: boolean } {
		const pid = this.child.pid!;
		const table = readUnixProcesses();
		const byPid = new Map<number, UnixProcess>();
		const byParent = new Map<number, UnixProcess[]>();
		for (const row of table) {
			byPid.set(row.pid, row);
			const siblings = byParent.get(row.ppid);
			if (siblings) siblings.push(row);
			else byParent.set(row.ppid, [row]);
		}
		if (!byPid.has(process.pid)) throw new Error("Cannot verify child processes: process table omitted this host");
		const root = byPid.get(pid);
		this.rememberRoot(root);

		const owned = new Map<number, UnixProcess>();
		let unverified = false;
		for (const [knownPid, startId] of this.known) {
			const row = byPid.get(knownPid);
			if (row?.startId === startId) owned.set(knownPid, row);
			else if (!row && pidMayBeAlive(knownPid)) unverified = true;
			else this.known.delete(knownPid);
		}
		const remember = (row: UnixProcess) => {
			if (row.pid === process.pid || row.pid === pid || owned.has(row.pid)) return;
			// A child cannot predate its parent. This also rejects stale parentage
			// if /proc entries were sampled across a fork and PID reuse.
			const parent = owned.get(row.ppid);
			if (LINUX_PROC && parent && BigInt(row.startId.slice(LINUX_ID_PREFIX.length)) <
				BigInt(parent.startId.slice(LINUX_ID_PREFIX.length))) return;
			owned.set(row.pid, row);
			this.known.set(row.pid, row.startId);
		};

		const originalGroup = this.ownedGroup;
		const anchored = originalGroup !== undefined && [...owned.values()].some((row) => row.pgid === originalGroup);
		if (anchored) {
			// Detachment created this group. An identity-verified member still
			// in it anchors orphan discovery; the PGID alone never authorizes a signal.
			for (const row of table) if (row.pgid === originalGroup) remember(row);
		} else if (!(root?.pgid === pid && this.rootStartId && root.startId !== this.rootStartId)) {
			unverified ||= table.some((row) => row.pgid === pid && !row.ended && !owned.has(row.pid));
		}
		const queue = [...owned.values()];
		for (let i = 0; i < queue.length; i++) {
			for (const descendant of byParent.get(queue[i]!.pid) ?? []) {
				const size = owned.size;
				remember(descendant);
				if (owned.size !== size) queue.push(descendant);
			}
		}
		if (!root && !this.rootExited() && pidMayBeAlive(pid)) unverified = true;
		if (root && !root.ended && !this.rootStartId && !this.rootExited()) unverified = true;
		return { live: [...owned.values()].filter((row) => !row.ended), unverified };
	}

	/** Preserve the tree while the leader still exists, before abort or callbacks. */
	capture(): void {
		if (this.confirmed || this.child.pid === undefined || process.platform === "win32" || NATIVE_POSIX || this.posixSupervisor) return;
		try {
			this.inspectUnix();
		} catch {
			// A later confirmation must still inspect successfully before reporting exit.
		}
	}

	private signalUnix(row: UnixProcess, signal: "SIGTERM" | "SIGKILL"): void {
		const current = readUnixProcess(row.pid);
		if (!current || current.ended || current.startId !== row.startId) return;
		try {
			process.kill(row.pid, signal);
		} catch (error) {
			if (errno(error) !== "ESRCH") throw error;
		}
	}

	hasConfirmedExit(): boolean {
		if (this.confirmed || this.child.pid === undefined) return true;
		try {
			if (this.posixSupervisor) return this.posixSupervisor.hasConfirmedExit();
			if (process.platform === "win32") return this.windowsJob?.hasConfirmedExit(this.child) ?? false;
			if (NATIVE_POSIX) return false; // A PID/PGID snapshot cannot replace a native drain receipt.
			const { live, unverified } = this.inspectUnix();
			return live.length === 0 && !unverified;
		} catch {
			return false;
		}
	}

	async stop(): Promise<void> {
		if (this.hasConfirmedExit()) return;
		if (this.posixSupervisor) {
			await this.posixSupervisor.stop();
			this.confirmed = true;
			return;
		}
		if (this.windowsJob) {
			await this.windowsJob.stop(this.child);
			this.confirmed = true;
			return;
		}
		if (NATIVE_POSIX) throw new Error("Cannot verify an uncontained POSIX RPC process");
		if (process.platform !== "win32") {
			try {
				const leader = this.inspectUnix().live.find((row) => row.pid === this.child.pid);
				if (leader) {
					// Give Pi's handler a chance to close its own tool processes first.
					this.signalUnix(leader, "SIGTERM");
					const deadline = performance.now() + 1_500;
					while (performance.now() < deadline) {
						await delay(100);
						if (this.hasConfirmedExit()) return;
					}
				}
			} catch {
				// Still attempt the forced pass; it reports any remaining failure.
			}
		}
		this.force();
	}

	/** Force and confirm exit with a bounded wait, including during parent exit. */
	force(): void {
		const pid = this.child.pid;
		if (this.confirmed || pid === undefined) return;
		if (this.posixSupervisor) {
			this.posixSupervisor.force();
			this.confirmed = true;
			return;
		}
		if (process.platform === "win32") {
			if (!this.windowsJob) throw new Error("Cannot verify an uncontained Windows RPC process");
			this.windowsJob.force(this.child);
		} else {
			if (NATIVE_POSIX) throw new Error("Cannot verify an uncontained POSIX RPC process");
			const deadline = performance.now() + FORCE_EXIT_MS;
			let signalError: unknown;
			for (;;) {
				const { live, unverified } = this.inspectUnix();
				if (live.length === 0 && !unverified) break;
				if (live.length === 0 || performance.now() >= deadline) {
					const remaining = live.map((row) => row.pid).join(", ");
					const detail = remaining ? `; still live: ${remaining}` : "; ownership could not be verified";
					throw new Error(`Cannot confirm exit of subagent tree rooted at PID ${pid}${detail}`, { cause: signalError });
				}
				for (const row of live) {
					try {
						this.signalUnix(row, "SIGKILL");
					} catch (error) {
						signalError = error; // Continue cleaning the other verified descendants.
					}
				}
				Atomics.wait(syncWait, 0, 0, PROCESS_POLL_MS);
			}
		}
		this.confirmed = true;
	}
}
