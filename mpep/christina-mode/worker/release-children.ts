import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { confirmPosixChristinaTopology, readPosixProcessTable, type PosixProcessTable } from "../process-posix-table.mjs";
import { windowsManagedChristinaMembers, type WindowsProcessInstances } from "../process-windows.ts";
import type { McpChildOwnership } from "./release-mcp.ts";

type ChildStatus = "clear" | "children" | "unverified";

export interface ReleaseProcesses {
	/** Live members of this christina Job/group (excluding the writer and its guardian). */
	managed: number[];
	/** Direct children, even if they are outside the managed group. */
	direct: number[];
	/** Other live members of a separate stdio transport process group. */
	transportGroupWork?: number[];
}

export function probePosixReleaseProcesses(
	{ kind, rows, scannerPid }: PosixProcessTable, writerPid: number, scope: string | undefined,
	posixGroups?: McpChildOwnership["posixGroups"],
): ReleaseProcesses | undefined {
	const writer = rows.get(writerPid);
	if (!writer || writer.zombie || writerPid === scannerPid) return;
	if (scannerPid !== undefined && rows.get(scannerPid)?.ppid !== writerPid) return;
	let pgid: number | undefined;
	let anchor = writerPid;
	if (scope !== undefined) {
		if (kind === "diagnostic") return;
		if (scope.startsWith("posix-v2:")) {
			// The current supervisor is outside the writer's group. Do not
			// subtract any other live group member based on its ancestry.
			pgid = confirmPosixChristinaTopology(rows, scope, writerPid, kind);
			if (pgid === undefined) return;
		} else {
			const guardianPid = Number(/^posix:([1-9]\d{0,9})$/.exec(scope)?.[1]);
			if (!(guardianPid > 1 && guardianPid <= 0x7fffffff) || guardianPid === writerPid) return;
			const guardian = rows.get(guardianPid);
			// The legacy layout has one shared process group, led by the guardian.
			if (!guardian || guardian.zombie || writer.ppid !== guardianPid ||
				writer.pgid !== guardianPid || guardian.pgid !== guardianPid) return;
			pgid = anchor = guardianPid;
		}
	}
	const live = [...rows.values()].filter(row => !row.zombie && row.pid !== writerPid && row.pid !== scannerPid);
	const direct = live.filter(row => row.ppid === writerPid);
	// Only a visibility-checked table may retire a detached transport group.
	const groups = new Set(kind === "diagnostic" ? undefined : posixGroups?.(rows));
	for (const row of direct) if (row.pgid === row.pid && row.pgid !== pgid) groups.add(row.pgid);
	const transportGroupWork = live.filter(row => groups.has(row.pgid) && row.pid !== row.pgid).map(row => row.pid);
	return {
		managed: pgid === undefined ? [] : live.filter(row => row.pgid === pgid && row.pid !== anchor).map(row => row.pid),
		direct: direct.map(row => row.pid),
		...(transportGroupWork.length ? { transportGroupWork } : {}),
	};
}

function windowsChildQuery(parent: number, managed: WindowsProcessInstances): string {
	// Read command lines only for relevant conhosts. Bracket the second
	// CIM lookup with full-resolution native process creation times: its
	// executable and command must belong to one known process instance.
	return [
		"$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
		"function Get-ChristinaStart($id) { (Get-Process -Id $id).StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture) }",
		`$managed = @(${[...managed.keys()].join(",")})`,
		`$p=@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parent} OR Name = 'conhost.exe'" ` +
			"-Property ProcessId,ParentProcessId,Name | Where-Object { " +
			`$_.ParentProcessId -eq ${parent} -or $_.ParentProcessId -eq $PID -or $_.ProcessId -in $managed } | ForEach-Object {`,
		"  $row=@{ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId}",
		"  if ($_.Name -eq 'conhost.exe') { try {",
		"    $id=$_.ProcessId; $start=Get-ChristinaStart $id",
		"    $c=Get-CimInstance Win32_Process -Filter ('ProcessId = {0}' -f $id) -Property ParentProcessId,Name,ExecutablePath,CommandLine",
		"    if ($c.Name -eq 'conhost.exe' -and $c.ParentProcessId -eq $row.ParentProcessId -and $start -eq (Get-ChristinaStart $id)) {",
		"      $row.ExecutablePath=$c.ExecutablePath; $row.ConsoleCommand=$c.CommandLine; $row.ConsoleStarted=$start",
		"    }",
		"  } catch { } }",
		"  $row",
		"})",
		"ConvertTo-Json -Compress -InputObject $p",
	].join("\n");
}

export function probeWindowsReleaseProcesses(
	output: string, systemRoot: string, writerPid: number, scannerPid: number,
	before: WindowsProcessInstances, after: WindowsProcessInstances,
): ReleaseProcesses | undefined {
	if (scannerPid === writerPid || scannerPid <= 0) return;
	let rows: unknown;
	try { rows = JSON.parse(output); } catch { return; }
	if (!Array.isArray(rows)) return;
	const host = path.win32.join(systemRoot, "System32", "conhost.exe").toLowerCase();
	const prefix = `\\??\\${host} `;
	const direct: number[] = [];
	const managed = new Map(after);
	const seen = new Set<number>();
	let scannerSeen = false;
	for (const row of rows) {
		const pid = row?.ProcessId;
		const parent = row?.ParentProcessId;
		if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || seen.has(pid) ||
			!Number.isInteger(parent) || parent < 0 || parent > 0x7fffffff) return;
		seen.add(pid);
		if (pid === scannerPid) {
			scannerSeen = parent === writerPid;
			// The scanner has exited before the second Job sample. A PID in
			// that sample must never be subtracted using this old CIM row.
			continue;
		}
		const command = typeof row.ConsoleCommand === "string" ? row.ConsoleCommand.toLowerCase() : "";
		const start = row.ConsoleStarted;
		const instance = after.get(pid);
		// Exempt only the system image's internal handle-only form and only
		// for the exact instance, not a replacement in the final Job snapshot.
		if (typeof start === "string" && /^[1-9]\d{0,18}$/.test(start) &&
			typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase() === host &&
			command.startsWith(prefix) && /^0x[0-9a-f]+$/.test(command.slice(prefix.length))) {
			if (instance === start) managed.delete(pid);
			// A replacement keeps its Job membership and cannot inherit the
			// old console's parent relationship or exemption.
			continue;
		}
		// A direct child can qualify for the MCP exception. Do not grant that
		// exception to a newly observed/reused Job PID based on an old CIM row.
		if (parent === writerPid && (instance === undefined || instance === before.get(pid))) direct.push(pid);
	}
	if (!scannerSeen) return;
	return { managed: [...managed.keys()], direct };
}

export function probeReleaseProcesses(posixGroups?: McpChildOwnership["posixGroups"]): ReleaseProcesses | undefined {
	const scope = process.env.MPEP_CHRISTINA_PROCESS_SCOPE;
	// A real christina worker without a registered scope cannot prove that its
	// direct children are the only remaining processes. Standalone probes
	// may still check ordinary children without claiming a managed scope.
	if (scope === undefined && process.env.MPEP_CHRISTINA_WORKER === "1") return;
	if (process.platform !== "win32") {
		const table = readPosixProcessTable();
		return table && probePosixReleaseProcesses(table, process.pid, scope, posixGroups);
	}

	const root = process.env.SystemRoot;
	if (!root || !path.isAbsolute(root) || (scope !== undefined && !scope.startsWith("win32:"))) return;
	const jobDir = scope?.slice("win32:".length);
	const beforeScan = jobDir === undefined ? new Map<number, string>() : windowsManagedChristinaMembers(jobDir);
	if (!beforeScan) return;
	const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const args = ["-NoProfile", "-NonInteractive", "-Command", windowsChildQuery(process.pid, beforeScan)];
	const scan = spawnSync(powershell, args, {
		encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
	});
	if (scan.error || scan.status !== 0 || !scan.pid || scan.stderr.trim()) return;
	// Include managed work started during the slower CIM scan. Join it to
	// that scan only where the process instance can still be identified.
	const afterScan = jobDir === undefined ? new Map<number, string>() : windowsManagedChristinaMembers(jobDir);
	return afterScan && probeWindowsReleaseProcesses(scan.stdout, root, process.pid, scan.pid, beforeScan, afterScan);
}

export function classifyReleaseProcesses(processes: ReleaseProcesses | undefined, ownsMcpChild: (pid: number) => boolean): ChildStatus {
	if (!processes) return "unverified";
	if (processes.transportGroupWork?.length) return "children";
	const direct = new Set(processes.direct);
	for (const pid of new Set([...processes.managed, ...direct])) {
		// Only an exact directly owned MCP transport is exempt. Other Job or
		// group members, including MCP grandchildren, are not implicitly owned.
		if (!direct.has(pid) || !ownsMcpChild(pid)) return "children";
	}
	return "clear";
}

/** Synchronous final process check used by the worker's graceful release guard. */
export function childStatus(ownsMcpChild: McpChildOwnership): ChildStatus {
	try {
		return classifyReleaseProcesses(probeReleaseProcesses(ownsMcpChild.posixGroups), ownsMcpChild);
	} catch {
		return "unverified";
	}
}
