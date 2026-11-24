const MAX_PROTOCOL_LINE_BYTES = 128; // Both Windows job records are well below this.

/** Bound the line before decoding it. Never parse a suffix of an oversized line as a receipt. */
export function preflightJobLines(line: (value: string) => void, diagnostic: (value: Buffer) => void) {
	const header = Buffer.alloc(MAX_PROTOCOL_LINE_BYTES);
	let used = 0;
	let oversized = false;
	return {
		push(chunk: Buffer) {
			for (let offset = 0; offset < chunk.length;) {
				const newline = chunk.indexOf(0x0a, offset);
				const end = newline < 0 ? chunk.length : newline;
				const length = end - offset;
				if (!oversized && used + length > header.length) {
					diagnostic(header.subarray(0, used));
					used = 0;
					oversized = true;
				}
				if (oversized) diagnostic(chunk.subarray(offset, newline < 0 ? end : end + 1));
				else {
					chunk.copy(header, used, offset, end);
					used += length;
					if (newline >= 0) line(header.toString("utf8", 0, header[used - 1] === 0x0d ? used - 1 : used));
				}
				if (newline < 0) break;
				used = 0;
				oversized = false;
				offset = end + 1;
			}
		},
		finish() {
			// A truncated record is diagnostic only, never authorization.
			if (used > 0) diagnostic(header.subarray(0, used));
			used = 0;
		},
	};
}
