import { randomUUID } from "node:crypto";
import { RpcDeliveryUnknownError, type RelayRpcClient } from "../rpc-client.ts";
import { RELAY_COMPACT_PREFIX } from "./types.ts";
import { waitWithSignal } from "./manager-queue.ts";

export const COMPACT_COMMAND = "mpep-relay-compact-idle";

interface CompactAttempt {
	nonce: string;
	client: RelayRpcClient;
	receipt?: string;
	acknowledged: boolean;
	complete: (outcome: string) => void;
}

/** A caller may stop waiting; only correlated terminal evidence or retirement opens the mutation gate. */
export class WorkerCompaction {
	private attempt?: CompactAttempt;
	get pending(): boolean { return this.attempt !== undefined; }

	notify(client: RelayRpcClient, message: string): void {
		const op = this.attempt;
		const prefix = `${RELAY_COMPACT_PREFIX}${op?.nonce}:`;
		if (!op || op.client !== client || !message.startsWith(prefix)) return;
		const receipt = message.slice(prefix.length);
		if (receipt !== "ok" && receipt !== "busy" && !receipt.startsWith("err:")) return;
		op.receipt ??= receipt;
		this.finishIfAcknowledged(op);
	}

	private finishIfAcknowledged(op: CompactAttempt): void {
		if (this.attempt !== op || !op.receipt || !op.acknowledged) return;
		this.attempt = undefined;
		op.complete(op.receipt);
	}

	retire(): void {
		const op = this.attempt;
		this.attempt = undefined;
		op?.complete("err:Worker stopped before compaction was confirmed.");
	}

	async dispatch(client: RelayRpcClient, unknown: () => Error, signal?: AbortSignal): Promise<string> {
		signal?.throwIfAborted();
		if (this.attempt) throw unknown();
		const nonce = randomUUID();
		let complete!: (outcome: string) => void;
		const done = new Promise<string>(resolve => { complete = resolve; });
		const op: CompactAttempt = { nonce, client, complete, acknowledged: false };
		this.attempt = op;
		const prompt = client.prompt(`/${COMPACT_COMMAND} ${nonce}`, undefined).then(() => {
			op.acknowledged = true;
			this.finishIfAcknowledged(op);
			if (!op.receipt && this.attempt === op) throw unknown();
			return done;
		}, (error: unknown) => {
			if (error instanceof RpcDeliveryUnknownError) throw unknown();
			if (this.attempt === op) this.attempt = undefined;
			throw error;
		});
		try {
			const timeout = AbortSignal.timeout(180_000);
			return await waitWithSignal(Promise.race([done, prompt]), signal ? AbortSignal.any([signal, timeout]) : timeout);
		} catch (error) {
			if (this.attempt === op) throw unknown();
			throw error;
		}
	}
}
