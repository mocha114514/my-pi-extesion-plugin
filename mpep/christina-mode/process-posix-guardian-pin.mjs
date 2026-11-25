import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseLinuxPosixStat } from "./process-posix-table.mjs";
import { POSIX_CHRISTINA_UNKNOWN_GRACE_MS, posixChristinaStopAction } from "./process-posix-proof.mjs";

export const AUTHORIZE = 1;
export const STOP = 2;
export const FORCE = 4;
export const OWNER_GONE = 8;

export function inspectPosixChristinaSession(pid, parentPid) {
	// Verify the detached session before opening the gate; for an unreaped
	// child, a zombie row also hints to start shutdown. Neither is drain proof.
	try {
		if (process.platform === "linux") {
			const row = parseLinuxPosixStat(readFileSync(`/proc/${pid}/stat`, "utf8"), pid);
			if (row && row.ppid === parentPid && row.pgid === pid && row.sid === pid) return row.zombie ? "exited" : "live";
		}
		if (process.platform === "darwin") {
			const scan = spawnSync("/bin/ps", ["-p", String(pid), "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="], {
				encoding: "utf8", env: { LC_ALL: "C" }, timeout: 150, killSignal: "SIGKILL", maxBuffer: 4096,
			});
			if (scan.error || scan.status !== 0 || scan.stderr) return "unknown";
			const [child, parent, group, state, extra] = scan.stdout.trim().split(/\s+/);
			if (child === String(pid) && parent === String(parentPid) && group === child && extra === undefined && state) {
				if (state.startsWith("Z")) return "exited";
				if (state.includes("s")) return "live";
			}
		}
	} catch { /* Do not infer topology or exit from an unavailable observation. */ }
	return "unknown";
}

// Call synchronously on the writer's spawning thread, in the same turn as
// opening the gate (or deciding never to open it). libuv reaps this child on
// that thread's loop, not on the guardian's control loop. Do not yield here:
// both positive and negative PIDs are unsafe to signal once reaping resumes.
export function stopPinnedPosixChristinaWriter({ pid, released, control, closeGate, observeExit, signal, now, pause, observationMs }) {
	let stopping = !released;
	let writerExited = false;
	let unknownSince;
	let nextObservation = -Infinity;
	let termAt;
	for (;;) {
		if ((!stopping || !released) && now() >= nextObservation) {
			const observation = observeExit(pid);
			const observedAt = now();
			writerExited = observation === "exited";
			unknownSince = observation === "unknown" ? unknownSince ?? observedAt : undefined;
			nextObservation = observedAt + observationMs;
		}
		const flags = Atomics.load(control, 0);
		// An unknown row is not evidence of exit. But staying pinned without
		// reliable observations indefinitely could conceal a dead writer and
		// leave its descendants running. Stop while the child is still pinned.
		stopping ||= writerExited || (flags & (STOP | FORCE)) !== 0 ||
			(unknownSince !== undefined && now() - unknownSince >= POSIX_CHRISTINA_UNKNOWN_GRACE_MS);
		if (stopping) {
			const action = posixChristinaStopAction({ pinned: true, released, writerExited, force: !!(flags & FORCE), termAt, now: now() });
			switch (action) {
				case "close":
					closeGate();
					termAt = now();
					break;
				case "term":
					signal(-pid, "SIGTERM");
					termAt = now(); // Start grace after the actual TERM attempt, not an earlier observation.
					break;
				case "kill":
					signal(released ? -pid : pid, "SIGKILL");
					return;
				case "reap":
					return;
			}
		}
		pause(flags);
	}
}
