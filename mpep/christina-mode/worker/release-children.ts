import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { confirmPosixChristinaTopology, readPosixProcessTable, type PosixProcessTable } from "../process-posix-table.mjs";
import { windowsManagedChristinaMembers, type WindowsProcessInstances } from "../process-windows.ts";
import {
	readWindowsNativeScan, WINDOWS_RELEASE_BUDGET_MS, windowsNativeScanCapability,
	type WindowsNativeScan, type WindowsScanRow,
} from "../process-windows-scan.ts";
import type { McpChildOwnership } from "./release-mcp.ts";

type ChildStatus = "clear" | "children" | "unverified";

export interface ReleaseProcesses {
	/** Live members of this christina Job/group (excluding the writer and its guardian). */
	managed: number[];
	/** Direct children, even if they are outside the managed group. */
	direct: number[];
	/** Verified child-to-parent edges within the release scope. */
	parents?: ReadonlyMap<number, number>;
	/** Separate group members mapped to their live direct leader, if there is one. */
	transportGroupWork?: ReadonlyMap<number, number | undefined>;
	/** Direct console processes that failed the dedicated console check. */
	unexemptable?: number[];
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
	const managed = pgid === undefined ? [] : live.filter(row => row.pgid === pgid && row.pid !== anchor).map(row => row.pid);
	const parentScope = new Set([...managed, ...direct.map(row => row.pid)]);
	const managedSet = new Set(managed);
	// Remember observed transport groups even if their leader has exited.
	const groups = new Set(kind === "diagnostic" ? undefined : posixGroups?.(rows));
	const leaders = new Set(direct.filter(row => row.pgid === row.pid && row.pgid !== pgid).map(row => row.pid));
	for (const leader of leaders) groups.add(leader);
	const transportGroupWork = new Map<number, number | undefined>();
	const parents = new Map<number, number>();
	for (const { pid, ppid, pgid: group } of live) {
		if (pid !== group && groups.has(group)) transportGroupWork.set(pid, leaders.has(group) ? group : undefined);
		if (ppid !== writerPid && parentScope.has(ppid) && (managedSet.has(pid) || transportGroupWork.has(pid))) {
			parents.set(pid, ppid);
		}
	}
	return {
		managed,
		direct: direct.map(row => row.pid),
		...(parents.size ? { parents } : {}),
		...(transportGroupWork.size ? { transportGroupWork } : {}),
	};
}

function windowsChildQuery(parent: number, managed: WindowsProcessInstances): string {
	// Bracket the shared CIM snapshot with native creation times. Read
	// command lines only for relevant conhosts, in a separately pinned lookup.
	return [
		"$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
		"function Get-ChristinaStart($id) { (Get-Process -Id $id).StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture) }",
		`$managed = @(${[...managed.keys()].join(",")})`,
		"function Read-ChristinaStarts {",
		"  $starts = @{}; foreach ($id in $managed) { try { $starts[[int]$id] = Get-ChristinaStart $id } catch { } }; return $starts",
		"}",
		"$before = Read-ChristinaStarts",
		`$filter = "ParentProcessId = ${parent} OR Name = 'conhost.exe'"`,
		"foreach ($id in $managed) { $filter += ' OR ProcessId = ' + $id }",
		"$rows = @(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,Name)",
		"$after = Read-ChristinaStarts",
		`$p=@($rows | Where-Object { $_.ParentProcessId -eq ${parent} -or $_.ParentProcessId -eq $PID -or $_.ProcessId -in $managed } | ForEach-Object {`,
		"  $id=[int]$_.ProcessId; $row=@{ProcessId=$id; ParentProcessId=$_.ParentProcessId; Name=$_.Name}",
		"  if ($before.ContainsKey($id) -and $before[$id] -ceq $after[$id]) { $row.Started=$before[$id] }",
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
	if (!Number.isInteger(scannerPid) || scannerPid === writerPid || scannerPid <= 0 || scannerPid > 0x7fffffff) return;
	let rows: unknown;
	try { rows = JSON.parse(output); } catch { return; }
	if (!Array.isArray(rows)) return;
	return classifyWindowsRows(rows, systemRoot, writerPid, before, after, scannerPid);
}

function classifyWindowsRows(
	rows: readonly unknown[], systemRoot: string, writerPid: number, before: WindowsProcessInstances,
	after: WindowsProcessInstances, scannerPid?: number, writerStarted?: string,
): ReleaseProcesses | undefined {
	const host = path.win32.join(systemRoot, "System32", "conhost.exe").toLowerCase();
	const prefix = `\\??\\${host} `;
	const direct: number[] = [];
	const unexemptable: number[] = [];
	const parents = new Map<number, number>();
	const managed = new Map(after);
	const seen = new Set<number>();
	const stableJobStart = (pid: number) => {
		const instance = after.get(pid);
		return instance !== undefined && before.get(pid) === instance && /^[1-9]\d{0,18}$/.test(instance) ? instance : undefined;
	};
	// The resident helper is not a child of the writer and spawns no scanner.
	let scannerSeen = scannerPid === undefined;
	for (const value of rows) {
		const row = value as WindowsScanRow | null;
		const pid = row?.ProcessId;
		const parent = row?.ParentProcessId;
		if (!row || pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || seen.has(pid) ||
			parent === undefined || !Number.isInteger(parent) || parent < 0 || parent > 0x7fffffff) return;
		seen.add(pid);
		if (pid === scannerPid) {
			scannerSeen = parent === writerPid;
			// The scanner has exited before the second Job sample. A PID in
			// that sample must never be subtracted using this old CIM row.
			continue;
		}
		const command = typeof row.ConsoleCommand === "string" ? row.ConsoleCommand : "";
		const start = row.ConsoleStarted;
		const instance = after.get(pid);
		// Exempt only the system image's internal handle-only form and only
		// for the exact instance, not a replacement in the final Job snapshot.
		if (typeof start === "string" && /^[1-9]\d{0,18}$/.test(start) &&
			typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase() === host &&
			command.slice(0, prefix.length).toLowerCase() === prefix && /^0x[0-9a-f]+(?![\s\S])/.test(command.slice(prefix.length)) &&
			(writerStarted === undefined || instance === start)) {
			if (instance === start) managed.delete(pid);
			// A replacement keeps its Job membership and cannot inherit the
			// old console's parent relationship or exemption.
			continue;
		}
		const consoleHost = (typeof row.Name === "string" && row.Name.toLowerCase() === "conhost.exe") ||
			(typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase() === host);
		if (parent === writerPid) {
			// A newly observed/inaccessible direct child cannot acquire an MCP
			// exemption via PID alone. Likewise, a stale writer PPID proves no edge.
			if (writerStarted !== undefined && (!row.Started || BigInt(row.Started) <= BigInt(writerStarted) ||
				(instance !== undefined && row.Started !== instance))) {
				direct.push(pid);
				unexemptable.push(pid);
				continue;
			}
			// Keep the existing direct-child proof, but never use an anomalous
			// console process as the root of an exemption.
			if (instance === undefined || instance === before.get(pid)) {
				direct.push(pid);
				if (consoleHost) unexemptable.push(pid);
			}
		} else if (!consoleHost) {
			const started = stableJobStart(pid);
			const parentStarted = stableJobStart(parent);
			// Windows can leave a stale PPID after the parent exits. A replacement
			// that started at or after the child cannot prove this edge.
			if (started !== undefined && row.Started === started && parentStarted !== undefined &&
				BigInt(parentStarted) < BigInt(started)) parents.set(pid, parent);
		}
	}
	if (!scannerSeen) return;
	for (const [pid, parent] of parents) if (!managed.has(parent)) parents.delete(pid);
	return {
		managed: [...managed.keys()], direct,
		...(parents.size ? { parents } : {}),
		...(unexemptable.length ? { unexemptable } : {}),
	};
}

export function probeWindowsNativeReleaseProcesses(proof: WindowsNativeScan, root: string, writerPid: number): ReleaseProcesses | undefined {
	return classifyWindowsRows(proof.rows, root, writerPid, proof.before, proof.after, undefined, proof.writerStarted);
}

export function probeWindowsReleaseScope(
	root: string, writerPid: number, jobDir: string | undefined,
	readMembers = windowsManagedChristinaMembers,
): ReleaseProcesses | undefined {
	const deadline = performance.now() + WINDOWS_RELEASE_BUDGET_MS;
	if (jobDir !== undefined) {
		const capability = windowsNativeScanCapability(jobDir, writerPid);
		if (capability === "invalid") return;
		if (capability === "native") {
			// A helper which advertised this protocol must prove its own scan.
			// Do not hide invalid or unauthenticated responses behind a downgrade.
			for (let attempt = 0; attempt < 2 && performance.now() < deadline; attempt++) {
				const proof = readWindowsNativeScan(jobDir, writerPid, Math.min(deadline, performance.now() + 2_000));
				if (!proof) continue;
				const result = probeWindowsNativeReleaseProcesses(proof, root, writerPid);
				if (result) return result;
			}
			return;
		}
	}
	const sample = () => jobDir === undefined ? new Map<number, string>() : readMembers(jobDir, deadline);
	const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	for (let attempt = 0; attempt < 2 && performance.now() < deadline; attempt++) {
		// The supervisor consumes the request before enumerating the Job. A
		// member exiting mid-sample can leave that nonce unanswered. Restart
		// the whole proof with fresh requests, not an empty or old snapshot.
		const beforeScan = sample();
		if (!beforeScan) continue;
		const timeout = Math.min(12_000, Math.floor(deadline - performance.now() - 1_500));
		if (timeout <= 0) return;
		const args = ["-NoProfile", "-NonInteractive", "-Command", windowsChildQuery(writerPid, beforeScan)];
		const scan = spawnSync(powershell, args, {
			encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024,
		});
		if (scan.error || scan.status !== 0 || !scan.pid || scan.stderr.trim() || performance.now() >= deadline) continue;
		// Include work started during CIM, but join only proven instances.
		const afterScan = sample();
		if (!afterScan || performance.now() >= deadline) continue;
		const processes = probeWindowsReleaseProcesses(scan.stdout, root, writerPid, scan.pid, beforeScan, afterScan);
		if (processes) return processes;
	}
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
	if (jobDir !== undefined && !path.isAbsolute(jobDir)) return;
	return probeWindowsReleaseScope(root, process.pid, jobDir);
}

export function classifyReleaseProcesses(processes: ReleaseProcesses | undefined, ownsMcpChild: (pid: number) => boolean): ChildStatus {
	if (!processes) return "unverified";
	if (processes.unexemptable?.length) return "children";
	const direct = new Set(processes.direct);
	const exempt = new Set([...direct].filter(pid => ownsMcpChild(pid) === true));
	if (exempt.size !== direct.size) return "children";

	// A recorded detached group must still have its live, owned direct leader.
	// A member can seed traversal, but cannot itself become a group leader.
	for (const [pid, leader] of processes.transportGroupWork ?? []) {
		if (leader === undefined || !direct.has(leader) || !exempt.has(leader)) return "children";
		exempt.add(pid);
	}

	const managed = new Set(processes.managed);
	const children = new Map<number, number[]>();
	for (const [pid, parent] of processes.parents ?? []) {
		if (!managed.has(pid) || direct.has(pid)) continue;
		const siblings = children.get(parent);
		if (siblings) siblings.push(pid);
		else children.set(parent, [pid]);
	}
	const pending = [...exempt];
	for (let i = 0; i < pending.length; i++) {
		for (const pid of children.get(pending[i]) ?? []) {
			if (exempt.has(pid)) continue;
			exempt.add(pid);
			pending.push(pid);
		}
	}
	return processes.managed.every(pid => exempt.has(pid)) ? "clear" : "children";
}

/** Synchronous final process check used by the worker's graceful release guard. */
export function childStatus(ownsMcpChild: McpChildOwnership): ChildStatus {
	try {
		return classifyReleaseProcesses(probeReleaseProcesses(ownsMcpChild.posixGroups), ownsMcpChild);
	} catch {
		return "unverified";
	}
}
