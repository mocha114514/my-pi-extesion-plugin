/** Parent-side lifetime of one tree mutation. A caller's wait and the worker's mutation can end separately. */
import { randomUUID } from "node:crypto";
import type { ChristinaRpcClient } from "../rpc-client.ts";
import {
	encodeNavigationCommand,
	type NavigationRequest,
	type NavigationResult,
} from "./navigation.ts";

export class NavigationDispatch {
	readonly nonce = randomUUID();
	phase: "pending" | "unknown" = "pending";
	private client?: ChristinaRpcClient;
	private readonly sessionId: string;
	private readonly instanceId: string;
	private readonly controller = new AbortController();
	private readonly done: Promise<NavigationResult>;
	private resolve!: (result: NavigationResult) => void;
	private timer?: ReturnType<typeof setTimeout>;
	private removeAbortListener?: () => void;
	private finished = false;
	private received = false;
	readonly request: NavigationRequest;
	private readonly onChange: () => void;
	private readonly onFinish: () => void;

	constructor(request: NavigationRequest, sessionId: string, instanceId: string, onChange: () => void, onFinish: () => void) {
		this.request = request;
		this.sessionId = sessionId;
		this.instanceId = instanceId;
		this.onChange = onChange;
		this.onFinish = onFinish;
		this.done = new Promise((resolve) => { this.resolve = resolve; });
	}

	private unknown(message: string): NavigationResult {
		return { outcome: "unknown", targetId: this.request.targetId, sessionId: this.sessionId, message };
	}

	/** Stop waiting locally, but keep the manager's mutation gate until a correlated receipt or teardown. */
	private uncertain(reason: string): void {
		if (this.finished || this.received || this.phase === "unknown") return;
		this.phase = "unknown";
		this.stopWaiting();
		this.onChange();
		this.resolve(this.unknown(`${reason} Delivery or final position is unknown. Do not resend. Inspect christina_status; wait for a late receipt or explicitly restart the worker.`));
	}

	private stopWaiting(): void {
		clearTimeout(this.timer);
		this.removeAbortListener?.();
		// This only releases the local RPC request. It does not abort Pi's session or summary.
		this.controller.abort();
	}

	finish(result: NavigationResult): void {
		if (this.finished) return;
		this.finished = true;
		this.stopWaiting();
		this.onFinish();
		this.resolve(result);
	}

	retire(): void {
		this.finish(this.unknown("Worker was stopped or replaced before navigation could be confirmed. Inspect the active worker's tree."));
	}

	dispatch(client: ChristinaRpcClient, signal?: AbortSignal): Promise<NavigationResult> {
		if (this.finished) return this.done;
		if (signal?.aborted) {
			this.finish({ outcome: "cancelled", targetId: this.request.targetId, sessionId: this.sessionId, message: "Navigation was cancelled before dispatch." });
			return this.done;
		}
		const command = encodeNavigationCommand(this.nonce, this.request, this.sessionId, this.instanceId);
		this.client = client;
		const budgetMs = this.request.summarize ? 180_000 : 15_000;
		this.timer = setTimeout(() => this.uncertain("Navigation timed out."), budgetMs);
		const onAbort = () => this.uncertain("Navigation wait was cancelled.");
		signal?.addEventListener("abort", onAbort, { once: true });
		this.removeAbortListener = () => signal?.removeEventListener("abort", onAbort);
		// Both supported Pi generations emit notify before the prompt response. A success response
		// alone is not proof of navigation: Pi also acknowledges failed extension command handlers.
		void client.prompt(command, undefined, this.controller.signal).then(
			() => this.uncertain("Worker acknowledged the prompt without a matching navigation receipt."),
			(error: unknown) => this.uncertain(`Navigation RPC failed: ${error instanceof Error ? error.message : String(error)}.`),
		);
		return this.done;
	}

	/** Claim the terminal notification before async reconciliation. Duplicate or stale replies cannot unlock us. */
	claim(client: ChristinaRpcClient, nonce: string, result: NavigationResult): boolean {
		if (this.finished || this.received || this.client !== client || this.nonce !== nonce ||
			result.targetId !== this.request.targetId || result.sessionId !== this.sessionId) return false;
		this.received = true;
		this.stopWaiting();
		return true;
	}
}
