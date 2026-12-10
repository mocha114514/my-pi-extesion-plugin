export const WORKER_SLOT_FILE = "slot.json";
export const MAX_WORKER_NAME_LENGTH = 40;

export function normalizeWorkerName(value: unknown): string {
	if (typeof value !== "string") throw new Error("Invalid worker name: create requires a name.");
	// Check before trimming so surrounding line breaks or controls are rejected, not hidden.
	if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/u.test(value)) {
		throw new Error("Invalid worker name: line breaks, terminal controls, and bidirectional controls are not allowed.");
	}
	const name = value.trim();
	if (!name || [...name].length > MAX_WORKER_NAME_LENGTH) {
		throw new Error(`Invalid worker name: use 1–${MAX_WORKER_NAME_LENGTH} Unicode code points.`);
	}
	return name;
}

/** Match NFC names with locale-independent Unicode case folding. */
export function workerNameMatcher(name: string): (candidate: string) => boolean {
	const literal = [...name.normalize("NFC")].map(char => `\\u{${char.codePointAt(0)!.toString(16)}}`).join("");
	const pattern = new RegExp(`^${literal}$`, "iu");
	return candidate => pattern.test(candidate.normalize("NFC"));
}

export function formatWorkerLabel(workerId: string, name?: string): string {
	return name ? (workerId ? `${name} (${workerId})` : name) : workerId;
}
