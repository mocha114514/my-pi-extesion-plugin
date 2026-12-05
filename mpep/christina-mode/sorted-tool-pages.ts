import { createHash } from "node:crypto";
import { ChristinaToolError, formatToolSuccessJson, serializeChristinaJson, utf8ByteLength, type ChristinaToolHint } from "./protocol.ts";

export const LIST_BYTES = 16 * 1024;

type Envelope<T> = Parameters<typeof formatToolSuccessJson<T>>[0];

export function withinListBudget<T>(envelope: Envelope<T>): boolean {
	return utf8ByteLength(formatToolSuccessJson(envelope)) <= LIST_BYTES;
}

export function compareKeys(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function listRevision(...parts: unknown[]): string {
	return createHash("sha256").update(serializeChristinaJson(parts)).digest("base64url");
}

export function listPosition(cursor: string | undefined, revision: string): { index: number; offset: number } {
	if (cursor === undefined) return { index: 0, offset: 0 };
	const match = typeof cursor === "string" && /^([A-Za-z0-9_-]{43})\.(\d{1,12})\.(\d{1,12})$/.exec(cursor);
	if (!match || match[1] !== revision) {
		throw new ChristinaToolError("invalid_arguments", "The list cursor is invalid or the list changed. Start again without a cursor.");
	}
	return { index: Number(match[2]), offset: Number(match[3]) };
}

export function listContinuation(revision: string, index: number, offset: number, next: (cursor: string) => ChristinaToolHint) {
	const cursor = `${revision}.${index}.${offset}`;
	return { cursor, nextAction: next(cursor) };
}

