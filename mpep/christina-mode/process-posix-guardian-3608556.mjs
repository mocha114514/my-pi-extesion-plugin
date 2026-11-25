import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
// Live foregrounds loaded from 3608556 still spawn this unversioned path.
import { readPosixProcessTable } from "./process-posix-guardian-legacy-table.mjs";

const [dir, command, ...args] = process.argv.slice(2);
const file = name => join(dir, name);
const pgid = process.pid; // The foreground spawns this process detached (setsid before exec).
const owner = new Socket({ fd: 3, readable: true, writable: false });
let ownerGone = false;
let writerExited = false;
let writerStatus = 1;
let authorized = false;
let cancelled = false;
let termAt;
let lastScan = -Infinity;

// The group anchor survives its own SIGTERM so it alone may escalate to
// SIGKILL. A foreground with a stale numerical PGID never sends signals.
process.on("SIGTERM", beginStop);
owner.on("end", ownerClosed);
owner.on("error", ownerClosed);
owner.resume();

const env = { ...process.env, MPEP_CHRISTINA_PROCESS_SCOPE: `posix:${pgid}` };
delete env.NODE_OPTIONS;
if (env.MPEP_CHRISTINA_POSIX_NODE_OPTIONS !== undefined) env.NODE_OPTIONS = env.MPEP_CHRISTINA_POSIX_NODE_OPTIONS;
delete env.MPEP_CHRISTINA_POSIX_NODE_OPTIONS;

// Keep the real writer PID and its RPC stdio. The shell reads its gate from
// a separate descriptor and closes it before exec; no RPC byte is consumed.
const writer = spawn("/bin/sh", ["-c", [
	'IFS= read -r gate <&3 && [ "$gate" = G ] || exit 125',
	"exec 3<&-",
	'exec "$@"',
].join("\n"), "mpep-christina-writer", command, ...args], { env, stdio: [0, 1, 2, "pipe"] });
const gate = writer.stdio[3];
gate.on("error", fail);
writer.once("error", fail);
writer.once("exit", code => {
	writerExited = true; // libuv has reaped this direct child, not its orphans.
	writerStatus = code ?? 1;
	tick();
});
if (writer.pid !== undefined) {
	fs.writeFileSync(file("pid.tmp"), String(writer.pid), { flag: "wx" });
	fs.renameSync(file("pid.tmp"), file("pid"));
}
setInterval(tick, 25);

function ownerClosed() {
	ownerGone = true;
	beginStop();
}

function fail(error) {
	process.stderr.write(`Christina POSIX guardian: ${error.message}\n`);
	if (writer.pid === undefined) writerExited = true;
	beginStop();
}

function beginStop() {
	cancelled = true;
	if (!authorized) gate.destroy();
}

function discardOwnerState() {
	if (!ownerGone) return;
	for (const name of ["pid.tmp", "pid", "go", "stop", "force"]) {
		try { fs.unlinkSync(file(name)); } catch { /* Private control files only. */ }
	}
	try { fs.rmdirSync(dir); } catch { /* The foreground may have removed it. */ }
}

function tick() {
	const force = fs.existsSync(file("force"));
	if (force || fs.existsSync(file("stop"))) beginStop();
	if (!cancelled && !writerExited && !authorized && fs.existsSync(file("go"))) {
		authorized = true;
		gate.end("G\n");
	}
	if (!cancelled && !writerExited) return;

	const now = performance.now();
	if (writerExited && now - lastScan >= 100) {
		lastScan = now;
		const snapshot = readPosixProcessTable();
		if (snapshot?.rows.get(pgid)?.pgid === pgid && ![...snapshot.rows.values()].some(row =>
			row.pgid === pgid && row.pid !== pgid && row.pid !== snapshot.scannerPid && !row.zombie)) {
			// Only live members are in scope. A reparented zombie is not
			// evidence of live work and only its OS parent can reap it.
			discardOwnerState();
			process.exit(writerStatus);
		}
	}
	if (force || (termAt !== undefined && now - termAt >= 750)) {
		discardOwnerState();
		process.kill(-pgid, "SIGKILL"); // Includes the anchor; the foreground verifies drain.
	} else if (termAt === undefined && (authorized || writerExited)) {
		termAt = now;
		process.kill(-pgid, "SIGTERM");
	}
}
