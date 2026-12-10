import { WINDOWS_RELEASE_RPC_TIMEOUT_MS } from "../process-windows-scan.ts";
import { ChristinaRpcClient } from "../rpc-client.ts";
import { newReleaseAuthority, RELEASE_PUBLIC_KEY_ENV } from "./release-authority.ts";
import { releaseCommand, type ReleaseIdentity, type ReleaseRefusal } from "./release-guard.ts";

const admissions = new WeakMap<ChristinaRpcClient, ReturnType<typeof newReleaseAuthority>["authorize"]>();

/** Pair the signing authority with the actual client, never with a mutable slot ID. */
export function createManagedRpcClient(cwd: string, args: string[], env: Record<string, string>): ChristinaRpcClient {
	const { publicKey, authorize } = newReleaseAuthority();
	const client = new ChristinaRpcClient(cwd, args, { ...env, [RELEASE_PUBLIC_KEY_ENV]: publicKey });
	admissions.set(client, authorize);
	return client;
}

export function authorizeReleaseCommand(client: ChristinaRpcClient, nonce: string, identity: ReleaseIdentity): string {
	const authorize = admissions.get(client);
	if (!authorize) throw new Error("This worker has no matching release authority; use an explicit restart to upgrade it.");
	return releaseCommand(nonce, identity, authorize(nonce, identity));
}

export type ReleaseOutcome = "closed" | "unknown" | ReleaseRefusal;

export interface IdleReleaseAttempt {
	nonce: string;
	disturbed: boolean;
	shutdownConfirmed: boolean;
	resumeSettlement?: boolean;
	resumeCompaction?: boolean;
	refuse?: (refusal: ReleaseRefusal) => void;
}

/** Require the writer's clean exit and separate drain evidence for the managed Job/process group. */
export function drainedReleaseExit(client: ChristinaRpcClient, writerExitCode: number | null, attempt: IdleReleaseAttempt): boolean {
	return writerExitCode === 0 && client.hasExited() && client.isProcessConfirmedDead() && attempt.shutdownConfirmed;
}

export function requestGuardedRelease(client: ChristinaRpcClient, attempt: IdleReleaseAttempt, message: string): Promise<ReleaseOutcome> {
	// Windows leaves room beyond its 26s scan budget for the archive and clean drain.
	const timeout = process.platform === "win32" ? WINDOWS_RELEASE_RPC_TIMEOUT_MS : 15_000;
	return new Promise(resolve => {
		let acknowledged = false;
		let refusal: ReleaseRefusal | undefined;
		const detach = client.onExit(writerExitCode => {
			finish(drainedReleaseExit(client, writerExitCode, attempt) && !refusal ? "closed" : "unknown");
		});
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
