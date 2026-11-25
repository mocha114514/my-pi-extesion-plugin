import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

const pidPattern = /^[1-9]\d{0,9}$/;
const maxPid = 0x7fffffff;
const procMagic = 0x9fa0;
const ps = ["/bin/ps", "/usr/bin/ps"].find(fs.existsSync);

export function parseLinuxPosixStat(raw, expectedPid) {
	return parseLinuxRow(raw, expectedPid, false);
}

function parseLinuxRow(raw, expectedPid, withStartTime) {
	const open = raw.indexOf(" (");
	const close = raw.lastIndexOf(") "); // comm may itself contain spaces, parentheses and newlines.
	if (open < 1 || close <= open || raw.slice(0, open) !== String(expectedPid)) return;
	const fields = raw.slice(close + 2).trim().split(/\s+/);
	const [state, parent, group, session] = fields;
	const counts = [parent, group, session, fields[17]];
	if (!/^[A-Za-z]$/.test(state) || !counts.every(field => /^\d+$/.test(field) && Number(field) <= maxPid)) return;
	const [ppid, pgid, sid, threads] = counts.map(Number);
	if (threads === 0) return;
	// The leader may be a zombie while other threads can still execute/fork.
	const row = { pid: expectedPid, ppid, pgid, sid, zombie: threads === 1 && (state === "Z" || state === "X") };
	if (!withStartTime) return row;
	const startTime = fields[19]; // Field 22: start time in clock ticks since boot.
	if (!/^\d+$/.test(startTime)) return;
	return { ...row, startTime };
}

export function posixProcMountIdentity(mountinfo) {
	let identity;
	for (const line of mountinfo.trim().split("\n")) {
		const [mount, superblock] = line.split(" - ");
		const fields = mount.split(" ");
		const target = fields[4];
		if (!target || !superblock) return;
		if (/^\/proc\/(?:[0-9]+|self|thread-self)(?:\/|$)/.test(target)) return;
		if (target !== "/proc") continue;
		const [type, , options] = superblock.split(" ");
		if (identity !== undefined || fields[3] !== "/" || !fields[5] || type !== "proc" || !options) return;
		const flags = [...fields[5].split(","), ...options.split(",")];
		if (flags.some(flag => /^hidepid(?:=|$)/.test(flag) && flag !== "hidepid=0" && flag !== "hidepid=off")) return;
		identity = line;
	}
	return identity;
}

function linuxMountIdentity() {
	if (fs.statfsSync("/proc").type !== procMagic || fs.readlinkSync("/proc/self") !== String(process.pid)) return;
	// A procfs mounted from an ancestor PID namespace can use different IDs
	// even when one PID happens to match. Require the current namespace's view.
	const status = fs.readFileSync("/proc/self/status", "utf8");
	const pids = /^NSpid:[ \t]+([^\n]+)$/m.exec(status)?.[1].trim().split(/\s+/);
	if (pids?.length !== 1 || pids[0] !== String(process.pid)) return;
	return posixProcMountIdentity(fs.readFileSync("/proc/self/mountinfo", "utf8"));
}

function readLinuxRow(pid) {
	return parseLinuxRow(fs.readFileSync(`/proc/${pid}/stat`, "utf8"), pid, true);
}

export function readLinuxProcessStartTime(pid) {
	if (process.platform !== "linux" || !Number.isInteger(pid) || pid < 1 || pid > maxPid) return;
	try { return readLinuxRow(pid)?.startTime; } catch { return; }
}

function linuxPids() {
	return fs.readdirSync("/proc").filter(entry => pidPattern.test(entry)).map(Number);
}

function linuxProcessTable() {
	try {
		const mount = linuxMountIdentity();
		if (!mount) return;
		const parentPid = process.ppid;
		// /proc is a walk, not an atomic snapshot. An exiting task may fork or
		// reparent work after its entry was listed. Require matching process
		// instances and release-relevant fields in two complete observations,
		// bracketed by a final PID enumeration. Never skip a disappearing row.
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const first = new Map();
				for (const pid of linuxPids()) {
					if (pid > maxPid) return;
					const row = readLinuxRow(pid);
					if (!row) return;
					first.set(pid, row);
				}
				const pids = linuxPids();
				if (pids.length !== first.size || pids.some(pid => !first.has(pid))) continue;
				const rows = new Map();
				for (const pid of pids) {
					const prior = first.get(pid);
					const row = readLinuxRow(pid);
					if (!row) return;
					if (row.startTime !== prior.startTime || row.ppid !== prior.ppid || row.pgid !== prior.pgid ||
						row.sid !== prior.sid || row.zombie !== prior.zombie) break;
					rows.set(pid, row);
				}
				const finalPids = linuxPids();
				if (rows.size !== first.size || finalPids.length !== rows.size || finalPids.some(pid => !rows.has(pid))) continue;
				const writer = rows.get(process.pid);
				if (!writer || writer.zombie || writer.ppid !== parentPid || linuxMountIdentity() !== mount || process.ppid !== parentPid) return;
				return { kind: "linux", rows };
			} catch (error) {
				if (error.code !== "ENOENT" && error.code !== "ESRCH") return;
			}
		}
	} catch {
		return;
	}
}

function parsePsRows(stdout, darwin) {
	if (!stdout.endsWith("\n")) return;
	const rows = new Map();
	const users = new Map();
	// Apple ps can omit the Mach run-state character (a literal space),
	// but still prints the BSD zombie/session flags and pads STAT to width 4.
	// Preserve this padding: a UID followed by nothing is an incomplete row.
	const format = darwin
		? /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(-?\d+) (?:([HIRSTUZ?][NXLsEV+<]*| [NXLsEV+<]+) *| {4})$/
		: /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\S+)[ \t]*$/;
	for (const line of stdout.slice(0, -1).split("\n")) {
		const match = format.exec(line);
		if (!match) return;
		const [pid, ppid, pgid] = match.slice(1, 4).map(Number);
		if (![pid, ppid, pgid].every(n => Number.isSafeInteger(n) && n <= maxPid) || (darwin && pid === 0) || rows.has(pid)) return;
		const state = match[darwin ? 5 : 4] ?? "";
		const row = { pid, ppid, pgid, zombie: state.startsWith("Z") };
		if (darwin) {
			const uid = Number(match[4]);
			// Some Darwin ps builds render high unsigned UIDs (e.g. nobody) as signed.
			if (!Number.isSafeInteger(uid) || uid < -0x80000000 || uid > 0xffffffff) return;
			users.set(pid, uid >>> 0);
			row.sessionLeader = state.includes("s");
		}
		rows.set(pid, row);
	}
	return { rows, users };
}

export function parseDarwinProcessTable(stdout, scannerPid, writerPid, parentPid, effectiveUid) {
	if (scannerPid <= 1 || writerPid <= 1 || scannerPid === writerPid || scannerPid === parentPid) return;
	const parsed = parsePsRows(stdout, true);
	if (!parsed) return;
	const { rows, users } = parsed;
	const init = rows.get(1);
	const writer = rows.get(writerPid);
	const scanner = rows.get(scannerPid);
	// Darwin ps -A uses KERN_PROC_ALL, not the caller's UID/TTY list. PID 1
	// and the actual caller/child identities are required visibility checks.
	// '?' or a blank run state means Mach thread details were unavailable,
	// not that the BSD row was hidden. Both forms still identify zombies.
	if (!init || init.zombie || init.ppid !== 0 || users.get(1) !== 0 ||
		!writer || writer.zombie || writer.ppid !== parentPid || users.get(writerPid) !== effectiveUid ||
		!scanner || scanner.zombie || scanner.ppid !== writerPid || scanner.pgid !== writer.pgid ||
		users.get(scannerPid) !== effectiveUid) return;
	return { kind: "darwin", rows, scannerPid };
}

export function readPosixProcessTable() {
	if (process.platform === "linux") return linuxProcessTable();
	if (process.platform === "win32") return;
	const darwin = process.platform === "darwin";
	const binary = darwin ? "/bin/ps" : ps;
	if (!binary) return;
	if (darwin) {
		try {
			const file = fs.statSync(binary);
			if (!file.isFile() || file.uid !== 0 || (file.mode & 0o022) !== 0) return;
		} catch { return; }
	}
	const parentPid = process.ppid;
	const columns = ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="];
	if (darwin) columns.push("-o", "uid=");
	const scan = spawnSync(binary, [...columns, "-o", "stat="], {
		encoding: "utf8",
		env: { LC_ALL: "C", COLUMNS: "256" },
		timeout: 750,
		maxBuffer: 4 * 1024 * 1024,
	});
	// Darwin ps can print a sysctl failure to stderr and still exit zero.
	if (scan.error || !scan.pid || scan.status !== 0 || scan.stderr.trim() || process.ppid !== parentPid) return;
	if (darwin) return parseDarwinProcessTable(scan.stdout, scan.pid, process.pid, parentPid, process.geteuid());

	const parsed = parsePsRows(scan.stdout, false);
	if (parsed?.rows.get(scan.pid)?.ppid !== process.pid || !parsed.rows.has(process.pid)) return;
	return { kind: "diagnostic", rows: parsed.rows, scannerPid: scan.pid };
}

// posix-v2:<writer session/group leader>:<outside supervisor session leader>.
// For worker release only. Never a drain receipt or permission to signal a PID.
export function confirmPosixChristinaTopology(rows, scope, writerPid, kind = "linux") {
	const match = /^posix-v2:([1-9]\d{0,9}):([1-9]\d{0,9})$/.exec(scope);
	if (!match || Number(match[1]) !== writerPid || writerPid <= 1 || writerPid > maxPid) return;
	const supervisorPid = Number(match[2]);
	if (supervisorPid <= 1 || supervisorPid > maxPid || supervisorPid === writerPid) return;
	const writer = rows.get(writerPid);
	const supervisor = rows.get(supervisorPid);
	if (!writer || writer.zombie || writer.ppid !== supervisorPid || writer.pgid !== writerPid ||
		!supervisor || supervisor.zombie || supervisor.pgid !== supervisorPid || supervisor.ppid === writerPid) return;
	if (kind === "darwin") {
		// Darwin's sess column is a kernel address, not a numeric SID. The
		// 's' in stat identifies session leaders without exposing that pointer.
		if (!writer.sessionLeader || !supervisor.sessionLeader) return;
		for (const row of rows.values()) {
			if (row.pgid === writerPid && row.pid !== writerPid && row.sessionLeader) return;
		}
	} else if (kind === "linux") {
		if (writer.sid !== writerPid || supervisor.sid !== supervisorPid) return;
		for (const row of rows.values()) {
			if (row.pgid === writerPid && row.sid !== writerPid) return;
		}
	} else return;
	return writerPid;
}
