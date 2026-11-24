import { createHmac, timingSafeEqual } from "node:crypto";

// A diagnostic complements the non-clean native receipt; it never grants
// drain or a successful writer exit. Preserve the full Windows DWORD.
export const WINDOWS_WRITER_EXIT_RECEIPT_MAX_BYTES = 10 + 1 + 64;

export function decodeWindowsWriterExitReceipt(receipt: string, key: Buffer): number | null {
	const match = /^([1-9][0-9]{0,9}):([0-9a-f]{64})$/.exec(receipt);
	if (!match || match[0] !== receipt) return null;
	const code = Number(match[1]);
	if (code > 0xffffffff) return null;
	const expected = createHmac("sha256", key).update(match[1]).digest();
	return timingSafeEqual(expected, Buffer.from(match[2], "hex")) ? code : null;
}
