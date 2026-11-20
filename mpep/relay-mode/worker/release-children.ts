import { ChildProcess, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import type { ChildCommand, McpSpec } from "./release-mcp.ts";

type ChildStatus = "clear" | "children" | "unverified";
interface Child { pid: number; line?: string }
export const windowsChildQuery = (parent: number): string =>
	"$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
	`$p=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent}' -Property ProcessId,CommandLine | ` +
	"Select-Object ProcessId,CommandLine); ConvertTo-Json -Compress -InputObject $p";

export function windowsChildren(output: string): Child[] | undefined {
	const rows: unknown = JSON.parse(output);
	if (!Array.isArray(rows) || !rows.every(row => row && Number.isSafeInteger(row.ProcessId) && row.ProcessId > 0)) return;
	return rows.map(row => ({ pid: row.ProcessId, line: typeof row.CommandLine === "string" ? row.CommandLine : undefined }));
}

export function posixChildren(output: string, parent: number): Child[] | undefined {
	const children: Child[] = [];
	for (const line of output.replace(/\n$/, "").split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)(?:[ \t]+(.*))?$/.exec(line);
		if (!match) return;
		if (Number(match[2]) === parent) children.push({ pid: Number(match[1]), line: match[3] });
	}
	return children;
}

function posixArgv(pid: number): readonly string[] | undefined {
	if (process.platform === "linux") {
		const raw = readFileSync(`/proc/${pid}/cmdline`);
		if (!raw.length || raw.at(-1) !== 0) return;
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.subarray(0, -1)).split("\0");
	}
	// BSD/macOS ps only exposes a display string: ["a b"] and ["a", "b"] look identical.
	// Pi retains the live Node ChildProcess for stdio. Without its original argv, do not guess.
	const handles = (process as NodeJS.Process & { _getActiveHandles?(): unknown[] })._getActiveHandles?.();
	return handles?.find((child): child is ChildProcess => child instanceof ChildProcess &&
		child.pid === pid && child.exitCode === null && child.signalCode === null)?.spawnargs;
}

export function classifyChildren(
	children: Child[] | undefined,
	scannerPid: number,
	getSpecs: () => McpSpec[],
	getArgv?: (pid: number) => readonly string[] | undefined,
): ChildStatus {
	if (!children?.some(child => child.pid === scannerPid) || new Set(children.map(c => c.pid)).size !== children.length) {
		return "unverified";
	}
	const others = children.filter(child => child.pid !== scannerPid);
	if (!others.length) return "clear";
	const remaining = getSpecs().slice();
	for (const { pid, line } of others) {
		if (!line || !remaining.length) return "children";
		try {
			const child: ChildCommand = { line, argv: getArgv?.(pid) };
			const index = remaining.findIndex(matches => matches(child));
			if (index < 0) return "children";
			remaining.splice(index, 1);
		} catch {
			return "children";
		}
	}
	return "clear";
}

export function childStatus(getSpecs: () => McpSpec[]): ChildStatus {
	const options = { encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 } as const;
	try {
		const windows = process.platform === "win32";
		const root = process.env.SystemRoot;
		const ps = windows
			? root && path.isAbsolute(root) && path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
			: ["/bin/ps", "/usr/bin/ps"].find(existsSync);
		if (!ps) return "unverified";
		const args = windows ? ["-NoProfile", "-NonInteractive", "-Command", windowsChildQuery(process.pid)]
			: process.platform === "linux" ? ["-ww", "--ppid", String(process.pid), "-o", "pid=,ppid=,args="]
			: ["-ww", "-axo", "pid=,ppid=,args="];
		const scan = spawnSync(ps, args, options);
		if (scan.error || scan.status !== 0 || !scan.pid) return "unverified";
		const children = windows ? windowsChildren(scan.stdout) : posixChildren(scan.stdout, process.pid);
		return classifyChildren(children, scan.pid, getSpecs, windows ? undefined : posixArgv);
	} catch {
		// Diagnostics from either scanner can contain credentials. Never forward them.
		return "unverified";
	}
}
