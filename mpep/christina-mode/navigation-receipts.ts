import { randomUUID } from "node:crypto";
import { MAX_NAVIGATION_RECEIPT_BYTES, type NavigationResult } from "./worker/navigation.ts";

export type NavigationResultWithReceipt = NavigationResult & { receiptId?: string };

const MAX_ENTRIES = 16;
const MAX_BYTES = MAX_NAVIGATION_RECEIPT_BYTES;

/** Only correlated terminal results enter this cache. One store belongs to one manager. */
export class NavigationReceiptStore<Client extends object> {
	private scope?: { client: Client; generation: number; sessionId: string };
	private readonly entries = new Map<string, Buffer>();
	private byteLength = 0;
	private late?: { receiptId: string; receivedAt: number };

	clear(): void {
		this.scope = undefined;
		this.entries.clear();
		this.byteLength = 0;
		this.late = undefined;
	}

	bind(client: Client, generation: number, sessionId: string): void {
		const scope = this.scope;
		if (scope?.client === client && scope.generation === generation && scope.sessionId === sessionId) return;
		this.clear();
		this.scope = { client, generation, sessionId };
	}

	record(client: Client, generation: number, result: NavigationResult, late: boolean): string | undefined {
		const scope = this.scope;
		if (scope?.client !== client || scope.generation !== generation || scope.sessionId !== result.sessionId) return;
		const payload = Buffer.from(JSON.stringify(result), "utf8");
		if (payload.byteLength > MAX_BYTES) return;
		for (const [id, oldest] of this.entries) {
			if (this.entries.size < MAX_ENTRIES && this.byteLength + payload.byteLength <= MAX_BYTES) break;
			this.entries.delete(id);
			this.byteLength -= oldest.byteLength;
			if (this.late?.receiptId === id) this.late = undefined;
		}
		const receiptId = randomUUID();
		this.entries.set(receiptId, payload);
		this.byteLength += payload.byteLength;
		if (late) this.late = { receiptId, receivedAt: Date.now() };
		return receiptId;
	}

	has(receiptId: string): boolean {
		return this.entries.has(receiptId);
	}

	read(receiptId: string): NavigationResult | undefined {
		const payload = this.entries.get(receiptId);
		return payload ? JSON.parse(payload.toString("utf8")) as NavigationResult : undefined;
	}

	latestLate() {
		const late = this.late;
		if (!late) return;
		const result = this.read(late.receiptId);
		return result && { ...late, result };
	}
}
