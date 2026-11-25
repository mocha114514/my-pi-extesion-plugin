import { randomUUID } from "node:crypto";
import { RpcDeliveryUnknownError, type ChristinaRpcClient } from "../rpc-client.ts";
import { CHRISTINA_COMPACT_PREFIX, sanitizeControlText } from "./types.ts";
import { waitWithSignal } from "./manager-queue.ts";

export const COMPACT_COMMAND = "mpep-christina-compact-idle";
const COMPACT_TIMEOUT_MS = 180_000;

type CompactOutcome = { kind: "completed"; receipt: string } | { kind: "rejected"; error: unknown } | { kind: "retired" };

interface CompactAttempt {
	nonce: string;
	client: ChristinaRpcClient;
	receipt?: string;
	acknowledged: boolean;
	localWait: AbortController;
	onCompacted?(): void;
	outcome?: CompactOutcome;
	complete(): void;
}

/** A caller may stop waiting; only correlated terminal evidence or retirement opens the mutation gate. */
export class WorkerCompaction {
	private attempt?: CompactAttempt;
	private lastOutcome?: string;
	get pending(): boolean { return this.attempt !== undefined; }

	snapshot(): { pending: boolean; lastOutcome?: string } {
		const pending = this.pending;
		return this.lastOutcome === undefined ? { pending } : { pending, lastOutcome: this.lastOutcome };
	}

	notify(client: ChristinaRpcClient, message: string): void {
		const op = this.attempt;
		if (!op || op.client !== client) return;
		const prefix = `${CHRISTINA_COMPACT_PREFIX}${op.nonce}:`;
		if (!message.startsWith(prefix)) return;
		const receipt = message.slice(prefix.length);
		if (receipt !== "ok" && receipt !== "busy" && !receipt.startsWith("err:")) return;
		op.receipt ??= receipt;
		this.finishIfAcknowledged(op);
	}

	private finishIfAcknowledged(op: CompactAttempt): void {
		if (this.attempt !== op || !op.receipt || !op.acknowledged) return;
		this.finish(op, { kind: "completed", receipt: op.receipt }, sanitizeControlText(op.receipt, 220));
	}

	private finish(op: CompactAttempt, outcome: CompactOutcome, lastOutcome: string): void {
		op.outcome = outcome;
		this.attempt = undefined;
		this.lastOutcome = lastOutcome;
		op.complete();
		if (outcome.kind === "completed" && outcome.receipt === "ok") {
			try { op.onCompacted?.(); }
			catch { /* A stats refresh cannot change a known compaction outcome. */ }
		}
	}

	/** Pipe failure can interrupt the caller even after ACK, but says nothing about the writer. */
	disconnect(client: ChristinaRpcClient): void {
		const op = this.attempt;
		if (op?.client === client) op.localWait.abort();
	}

	/** Reset commits a new session only after the old writer has drained. */
	clearLastOutcome(): void {
		this.lastOutcome = undefined;
	}

	/** A drain observer must pass the client whose writer was confirmed dead. */
	retire(client = this.attempt?.client): void {
		const op = this.attempt;
		if (!op || op.client !== client) return;
		this.finish(op, { kind: "retired" }, "unknown: Worker stopped before compaction was confirmed.");
	}

	async dispatch(client: ChristinaRpcClient, unknown: () => Error, signal?: AbortSignal, onCompacted?: () => void): Promise<string> {
		signal?.throwIfAborted();
		if (this.attempt) throw unknown();
		const nonce = randomUUID();
		let complete!: () => void;
		const done = new Promise<void>(resolve => { complete = resolve; });
		const op: CompactAttempt = { nonce, client, complete, acknowledged: false, localWait: new AbortController(), onCompacted };
		this.attempt = op;
		const acknowledge = () => {
			op.acknowledged = true;
			this.finishIfAcknowledged(op);
		};
		const reject = (error: unknown) => {
			if (this.attempt !== op || error instanceof RpcDeliveryUnknownError) return;
			const detail = error instanceof Error ? error.message : String(error);
			this.finish(op, { kind: "rejected", error }, `err:${sanitizeControlText(detail, 216)}`);
		};
		const timeout = AbortSignal.timeout(COMPACT_TIMEOUT_MS);
		const waitSignal = AbortSignal.any([op.localWait.signal, timeout, ...(signal ? [signal] : [])]);
		// Cancellation releases the local RPC waiter (and its stdout reference),
		// not the attempt. The transport still routes correlated late replies.
		const prompt = client.prompt(
			`/${COMPACT_COMMAND} ${nonce}`, undefined, waitSignal, undefined, reject, acknowledge, acknowledge,
		).then(() => {
			// Older client adapters may only report timely ACKs via the promise.
			acknowledge();
			return done;
		}, (error: unknown) => {
			reject(error);
			throw error;
		});
		await waitWithSignal(Promise.race([done, prompt]), waitSignal, () => this.attempt === op).catch(() => undefined);
		// A cancellation and terminal evidence can arrive in the same tick. The
		// attempt, not the ordering of promise callbacks, owns any known outcome.
		if (op.outcome?.kind === "completed") return op.outcome.receipt;
		if (op.outcome?.kind === "rejected") throw op.outcome.error;
		throw unknown();
	}
}
