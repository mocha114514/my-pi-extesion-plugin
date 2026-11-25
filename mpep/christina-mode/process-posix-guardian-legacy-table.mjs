import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const ps = ["/bin/ps", "/usr/bin/ps"].find(existsSync);
const columns = ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="];
let stateColumn;

export function readPosixProcessTable() {
	if (!ps) return;
	const choices = stateColumn !== undefined ? [stateColumn] : ["stat=", "s=", null];
	for (const column of choices) {
		const scan = spawnSync(ps, column ? [...columns, "-o", column] : columns, {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C", COLUMNS: "256" },
			timeout: 750,
			maxBuffer: 4 * 1024 * 1024,
		});
		if (scan.error || !scan.pid) return;
		if (scan.status !== 0) continue;
		const rows = new Map();
		const pattern = column ? /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/ : /^(\d+)\s+(\d+)\s+(\d+)$/;
		for (const line of scan.stdout.trim().split("\n")) {
			const match = pattern.exec(line.trim());
			if (!match) return;
			const [pid, ppid, pgid] = match.slice(1, 4).map(Number);
			if (![pid, ppid, pgid].every(n => Number.isSafeInteger(n) && n <= 0x7fffffff) || rows.has(pid)) return;
			rows.set(pid, { pid, ppid, pgid, zombie: match[4]?.startsWith("Z") === true });
		}
		// The probe must be able to observe both itself and its parent; a
		// missing/partial table is not evidence that a process scope is empty.
		if (rows.get(scan.pid)?.ppid !== process.pid || !rows.has(process.pid)) return;
		stateColumn = column;
		return { rows, scannerPid: scan.pid };
	}
}
