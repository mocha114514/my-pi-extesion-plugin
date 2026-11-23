export type WriterRecovery = "confirmed" | "blocked" | "retryable" | "draining";

const TRANSIENT_CODES = new Set([
	"EAGAIN", "EINTR", "EIO", "EBUSY", "EACCES", "EPERM",
	"EMFILE", "ENFILE", "ESTALE", "ETIMEDOUT", "ENOSPC",
]);

/** Native storage helpers can wrap errors more than once. Match explicit I/O codes,
 * not error messages, and do not loop on cyclic or shared causes. A retry allows a
 * new probe; it never counts as evidence of a drained writer or a writable mailbox. */
export function isTransientStorageError(error: unknown): boolean {
	const pending: unknown[] = [error];
	const seen = new Set<object>();
	while (pending.length) {
		const next = pending.pop();
		if (next === null || typeof next !== "object" || seen.has(next)) continue;
		seen.add(next);
		if ("code" in next && typeof next.code === "string" && TRANSIENT_CODES.has(next.code)) return true;
		if ("cause" in next) pending.push(next.cause);
		if (next instanceof AggregateError) {
			for (const member of next.errors) pending.push(member);
		}
	}
	return false;
}

/** Only an unconfirmed native overwrite denial is eligible for a bounded re-probe.
 * A wrapper can preserve that receipt, but an aggregate's permanent sibling
 * must not acquire retry authority from it. This is not evidence of contention. */
export function isAmbiguousWindowsReplaceError(error: unknown): boolean {
	type Classification = "ambiguous" | "transient" | "permanent";
	const classified = new Map<object, Classification>();
	function classify(next: unknown): Classification {
		if (next === null || typeof next !== "object") return "permanent";
		const known = classified.get(next);
		if (known) return known;
		// A cycle is not a usable receipt; memoize completed branches for shared causes.
		classified.set(next, "permanent");
		const children: unknown[] = next instanceof AggregateError ? [...next.errors] : [];
		if ("cause" in next && next.cause !== undefined) children.push(next.cause);
		let result: Classification = "permanent";
		if (children.length) {
			result = "transient";
			for (const child of children) {
				const state = classify(child);
				if (state === "permanent") return state;
				if (state === "ambiguous") result = state;
			}
		} else if ("operation" in next && "win32Errno" in next && next.win32Errno === 5 &&
			"contentionErrno" in next && next.contentionErrno === null) {
			if (next.operation === "MoveFileExW" && "replace" in next && next.replace === true) result = "ambiguous";
		} else if ("code" in next && typeof next.code === "string" && TRANSIENT_CODES.has(next.code)) {
			result = "transient";
		}
		classified.set(next, result);
		return result;
	}
	return classify(error) === "ambiguous";
}

/** Missing or malformed proof is not a transient receipt read failure. */
export function writerReceiptFailure(error: unknown): "blocked" | "retryable" {
	return isTransientStorageError(error) ? "retryable" : "blocked";
}
