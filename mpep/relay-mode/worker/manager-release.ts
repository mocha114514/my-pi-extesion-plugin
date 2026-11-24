import type { RelayRpcClient } from "../rpc-client.ts";
import type { ReleaseRefusal } from "./release-guard.ts";

export type ReleaseOutcome = "closed" | "unknown" | ReleaseRefusal;

export interface IdleReleaseAttempt {
	nonce: string;
	disturbed: boolean;
	shutdownConfirmed: boolean;
	resumeSettlement?: boolean;
	resumeCompaction?: boolean;
	refuse?: (refusal: ReleaseRefusal) => void;
}

/** A quit receipt plus RPC closure alone does not prove the writer tree drained. */
export function drainedReleaseExit(client: RelayRpcClient, code: number | null, attempt: IdleReleaseAttempt): boolean {
	return code === 0 && client.hasExited() && client.isProcessConfirmedDead() && attempt.shutdownConfirmed;
}

export function requestGuardedRelease(client: RelayRpcClient, attempt: IdleReleaseAttempt, message: string): Promise<ReleaseOutcome> {
	const timeout = 15_000;
	return new Promise(resolve => {
		let acknowledged = false;
		let refusal: ReleaseRefusal | undefined;
		const detach = client.onExit(code => finish(drainedReleaseExit(client, code, attempt) && !refusal ? "closed" : "unknown"));
		const timer = setTimeout(() => finish("unknown"), timeout);
		const finish = (outcome: ReleaseOutcome) => {
			if (!attempt.refuse) return;
			attempt.refuse = undefined;
			detach();
			clearTimeout(timer);
			resolve(outcome);
		};
		attempt.refuse = receipt => {
			refusal = receipt;
			if (acknowledged && !attempt.shutdownConfirmed) finish(receipt);
		};
		// Refusal requires both its receipt and the completed RPC. During a clean
		// shutdown the process may exit before acknowledging the prompt.
		void client.sendWithTimeout({ type: "prompt", message }, timeout).then(() => {
			acknowledged = true;
			if (refusal && !attempt.shutdownConfirmed) finish(refusal);
		}, () => {
			// The transport rejects pending requests before publishing its exit event.
			// Let that event decide whether an observed exit was clean.
			if (!client.hasExited()) finish("unknown");
		});
	});
}
