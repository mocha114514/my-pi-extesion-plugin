export const POSIX_CHRISTINA_TERM_GRACE_MS = 750;

export function posixChristinaStopAction({ pinned, released, writerExited, force, termAt, now }) {
	if (!pinned) return;
	if (!released && writerExited) return "reap";
	if (force || (termAt !== undefined && now - termAt >= POSIX_CHRISTINA_TERM_GRACE_MS)) return "kill";
	if (termAt === undefined) return released ? "term" : "close";
}

// Mirror the supervisor's post-reap check. A release snapshot is useful for
// locating live work, but must never turn an occupied PGID into a drain receipt.
export function posixChristinaGroupDrained(pgid, probe = process.kill) {
	if (!Number.isInteger(pgid) || pgid <= 1 || pgid > 0x7fffffff) return false;
	try {
		probe(-pgid, 0);
		return false;
	} catch (error) {
		return error?.code === "ESRCH";
	}
}
