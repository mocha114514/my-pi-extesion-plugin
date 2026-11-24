const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

function codePointBoundary(text: string, offset: number): number {
	const before = text.charCodeAt(offset - 1);
	const after = text.charCodeAt(offset);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? offset - 1 : offset;
}

/** Page positions are UTF-16 indices; measured bytes belong to the rendered slice.
 * Measure only bounded candidates, including when the original body is very long. */
export function pageHistoryText(
	text: string,
	requestedOffset: number,
	budget: number,
	measure = utf8Bytes,
) {
	const start = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
	const offset = codePointBoundary(text, Math.min(text.length, start));
	let lower = offset;
	// Both UTF-8 and JSON string content cost at least one byte per code unit.
	let upper = Math.min(text.length, offset + Math.max(0, budget));
	while (lower < upper) {
		const middle = Math.ceil((lower + upper) / 2);
		const end = codePointBoundary(text, middle);
		if (measure(text.slice(offset, end)) <= budget) lower = middle;
		else upper = middle - 1;
	}
	const end = codePointBoundary(text, lower);
	return { offset, end, nextOffset: end < text.length ? end : undefined, text: text.slice(offset, end) };
}
