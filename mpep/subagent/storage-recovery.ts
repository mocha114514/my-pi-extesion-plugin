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

/** Missing or malformed proof is not a transient receipt read failure. */
export function writerReceiptFailure(error: unknown): "blocked" | "retryable" {
	return isTransientStorageError(error) ? "retryable" : "blocked";
}
