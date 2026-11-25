export const POSIX_CHRISTINA_TERM_GRACE_MS = 750;
export const POSIX_CHRISTINA_UNKNOWN_GRACE_MS = 1_000;

export function posixChristinaStopAction({ pinned, released, writerExited, force, termAt, now }) {
	if (!pinned) return;
	if (!released && writerExited) return "reap";
	if (force || (termAt !== undefined && now - termAt >= POSIX_CHRISTINA_TERM_GRACE_MS)) return "kill";
	if (termAt === undefined) return released ? "term" : "close";
}

// After reaping, the old numeric PGID is only suitable for presence probes.
// Only ESRCH proves absence; an incomplete observation is not evidence.
export function inspectPosixChristinaGroup(pgid, probe = process.kill) {
	if (!Number.isInteger(pgid) || pgid <= 1 || pgid > 0x7fffffff) return "unknown";
	try {
		return probe(-pgid, 0) === true ? "present" : "unknown";
	} catch (error) {
		return error?.code === "ESRCH" ? "absent" : "unknown";
	}
}
