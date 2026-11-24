import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { readPosixProcessTable } from "../process-posix-table.mjs";
import { windowsManagedRelayMembers } from "../process-windows.ts";

type ChildStatus = "clear" | "children" | "unverified";

export interface ReleaseProcesses {
	/** Live members of this relay Job/group (excluding the writer and its guardian). */
	managed: number[];
	/** Direct children, even if they are outside the managed group. */
	direct: number[];
}
function windowsChildQuery(parent: number, managed: number[]): string {
	return "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
		`$managed = @(${managed.join(",")}); ` +
		`$p=@(Get-CimInstance Win32_Process -Filter \"ParentProcessId = ${parent} OR Name = 'conhost.exe'\" ` +
		"-Property ProcessId,ParentProcessId,Name | Where-Object { " +
		`$_.ParentProcessId -eq ${parent} -or $_.ProcessId -in $managed } | ForEach-Object { ` +
		"$row=@{ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId}; if ($_.Name -eq 'conhost.exe') { " +
		"$c=Get-CimInstance Win32_Process -Filter ('ProcessId = {0}' -f $_.ProcessId) -Property ExecutablePath,CommandLine; " +
		"$row.ExecutablePath=$c.ExecutablePath; $row.ConsoleCommand=$c.CommandLine }; $row }); " +
		"ConvertTo-Json -Compress -InputObject $p";
}

function windowsChildren(output: string, systemRoot: string, writerPid: number): { direct: number[]; consoles: Set<number> } | undefined {
	const rows: unknown = JSON.parse(output);
	if (!Array.isArray(rows)) return;
	const host = path.win32.join(systemRoot, "System32", "conhost.exe").toLowerCase();
	const prefix = `\\??\\${host} `;
	const direct: number[] = [];
	const consoles = new Set<number>();
	const seen = new Set<number>();
	for (const row of rows) {
		const pid = row?.ProcessId;
		if (!Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid) || !Number.isSafeInteger(row.ParentProcessId)) return;
		seen.add(pid);
		// Job membership can include OS console infrastructure as well as
		// user work. Exempt only the system image's internal handle-only form.
		const command = typeof row.ConsoleCommand === "string" ? row.ConsoleCommand.toLowerCase() : "";
		if (typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase() === host &&
			command.startsWith(prefix) && /^0x[0-9a-f]+$/.test(command.slice(prefix.length))) consoles.add(pid);
		else if (row.ParentProcessId === writerPid) direct.push(pid);
	}
	return { direct, consoles };
}

export function probeReleaseProcesses(): ReleaseProcesses | undefined {
	const scope = process.env.MPEP_RELAY_PROCESS_SCOPE;
	// A real relay worker without a registered scope cannot prove that its
	// direct children are the only remaining processes. Standalone probes
	// may still check ordinary children without claiming a managed scope.
	if (scope === undefined && process.env.MPEP_RELAY_WORKER === "1") return;
	if (process.platform !== "win32") {
		const table = readPosixProcessTable();
		if (!table) return;
		const pgid = scope === undefined ? undefined : Number(/^posix:([1-9]\d{0,9})$/.exec(scope)?.[1]);
		if (pgid !== undefined) {
			const self = table.rows.get(process.pid);
			if (!self || self.pgid !== pgid || self.ppid !== pgid || table.rows.get(pgid)?.pgid !== pgid) return;
		}
		const live = [...table.rows.values()].filter(row => !row.zombie && row.pid !== process.pid && row.pid !== table.scannerPid);
		return {
			managed: pgid === undefined ? [] : live.filter(row => row.pgid === pgid && row.pid !== pgid).map(row => row.pid),
			direct: live.filter(row => row.ppid === process.pid).map(row => row.pid),
		};
	}

	const root = process.env.SystemRoot;
	if (!root || !path.isAbsolute(root) || (scope !== undefined && !scope.startsWith("win32:"))) return;
	const jobDir = scope?.slice("win32:".length);
	const beforeScan = jobDir === undefined ? [] : windowsManagedRelayMembers(jobDir);
	if (!beforeScan) return;
	const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const args = ["-NoProfile", "-NonInteractive", "-Command", windowsChildQuery(process.pid, beforeScan)];
	const scan = spawnSync(powershell, args, {
		encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
	});
	if (scan.error || scan.status !== 0 || !scan.pid) return;
	const children = windowsChildren(scan.stdout, root, process.pid);
	if (!children?.direct.includes(scan.pid)) return;
	// Include managed work started during the slower CIM scan. Ignore only
	// console infrastructure identified by that scan and the exited scanner.
	const managed = jobDir === undefined ? [] : windowsManagedRelayMembers(jobDir);
	if (!managed) return;
	return {
		managed: managed.filter(pid => pid !== scan.pid && !children.consoles.has(pid)),
		direct: children.direct.filter(pid => pid !== scan.pid),
	};
}

export function classifyReleaseProcesses(processes: ReleaseProcesses | undefined, ownsMcpChild: (pid: number) => boolean): ChildStatus {
	if (!processes) return "unverified";
	const direct = new Set(processes.direct);
	for (const pid of new Set([...processes.managed, ...direct])) {
		// Only an exact directly owned MCP transport is exempt. Other Job or
		// group members, including MCP grandchildren, are not implicitly owned.
		if (!direct.has(pid) || !ownsMcpChild(pid)) return "children";
	}
	return "clear";
}

/** Synchronous final process check used by the worker's graceful release guard. */
export function childStatus(ownsMcpChild: (pid: number) => boolean): ChildStatus {
	try {
		return classifyReleaseProcesses(probeReleaseProcesses(), ownsMcpChild);
	} catch {
		return "unverified";
	}
}
