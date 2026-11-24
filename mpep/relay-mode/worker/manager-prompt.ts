import { RpcDeliveryUnknownError, type RelayRpcClient, type RpcEvent } from "../rpc-client.ts";
import { sanitizeControlText } from "./types.ts";

// A responsive get_state is not proof that Pi will acknowledge a particular prompt.
const PROMPT_ACK_TIMEOUT_MS = 30_000;

interface PromptDispatchInput {
	client: RelayRpcClient;
	trimmed: string;
	mode: "prompt" | "steer" | "followUp";
	signal: AbortSignal;
	statusCall(): string;
	isCurrent(): boolean;
	lateRejection(error: unknown): void;
	refreshSession(): Promise<void>;
}

/** Tracks the foreground wait, separate from the RPC transport's remote mutation fence. */
export class WorkerPrompt {
	onError?: (event: RpcEvent, formatted: string) => boolean;
	onNotify?: (level: string, message: string) => void;
	inflight?: { startedAt: number; abort: (reason: Error) => void };

	async dispatch(input: PromptDispatchInput): Promise<string> {
		const { client, trimmed, mode, signal } = input;
		// Pi's RPC `prompt` with streamingBehavior atomically starts if idle or
		// steers/queues if busy, avoiding TOCTOU races between state check and send.
		const streamingBehavior: "steer" | "followUp" = mode === "steer" ? "steer" : "followUp";
		const commandMatch = trimmed.match(/^\/([^\s]+)/);
		const commandName = commandMatch?.[1];
		let result: { disposition?: unknown } | undefined;
		let capturedExtError: string | undefined;
		const capturedNotices: Array<{ level: string; message: string }> = [];
		const waiter = (event: RpcEvent, errMsg: string): boolean => {
			if (!commandName) return false;
			if (event.event !== "command") return false;
			if (typeof event.extensionPath === "string" && event.extensionPath !== `command:${commandName}`) {
				return false;
			}
			if (!capturedExtError) capturedExtError = errMsg;
			return true;
		};
		const notifyWaiter = (level: string, notifyMsg: string) => {
			capturedNotices.push({ level, message: notifyMsg });
		};
		const dispatchController = new AbortController();
		let dispatchError: Error | undefined;
		const onOuterAbort = () => dispatchController.abort();
		signal.throwIfAborted();
		signal.addEventListener("abort", onOuterAbort, { once: true });
		const dispatchMonitor = {
			startedAt: Date.now(),
			abort: (reason: Error) => {
				if (!dispatchError) dispatchError = reason;
				dispatchController.abort();
			},
		};
		this.inflight = dispatchMonitor;
		this.onError = waiter;
		this.onNotify = notifyWaiter;
		try {
			result = await client.prompt(trimmed, streamingBehavior, dispatchController.signal, PROMPT_ACK_TIMEOUT_MS, error => {
				if (input.isCurrent()) input.lateRejection(error);
			}) as { disposition?: unknown } | undefined;
			const disposition = typeof result?.disposition === "string" ? result.disposition : undefined;
			if ((disposition === "handled" || (disposition === undefined && commandName !== undefined)) && !capturedExtError) {
				// Give stdout event delivery a brief tick to surface any `extension_error`
				// or `notify` emitted alongside an immediately handled extension slash command
				// (including Pi 0.85.1 where `disposition` is omitted).
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		} catch (error) {
			const unknown = dispatchError ?? (error instanceof RpcDeliveryUnknownError ? error : undefined);
			if (unknown) {
				throw new Error(
					`${unknown.message} Prompt delivery is unknown. Do not resend it; inspect ${input.statusCall()} or explicitly restart the worker.`,
					{ cause: unknown },
				);
			}
			throw error;
		} finally {
			signal.removeEventListener("abort", onOuterAbort);
			if (this.inflight === dispatchMonitor) {
				this.inflight = undefined;
			}
			if (this.onError === waiter) {
				this.onError = undefined;
			}
			if (this.onNotify === notifyWaiter) {
				this.onNotify = undefined;
			}
		}
		if (capturedExtError) {
			throw new Error(`Worker extension command failed: ${capturedExtError}`);
		}
		const disposition = typeof result?.disposition === "string" ? result.disposition : undefined;
		const noticesSuffix = capturedNotices.length > 0
			? `\n${capturedNotices.map((n) => `[${n.level}] ${sanitizeControlText(n.message, 500)}`).join("\n")}`
			: "";

		if (disposition === "handled" || (disposition === undefined && commandName !== undefined)) {
			// Extension slash commands (e.g. ctx.newSession()) can switch the worker's
			// active session without starting an agent turn on both Pi 1.5.2 (`handled`)
			// and Pi 0.85.1 (omitted disposition); refresh only session state (skipping
			// turn stats so an in-flight streaming turn is not double-counted when
			// `turn_end` later fires).
			if (input.isCurrent() && client.alive) {
				await Promise.race([
					input.refreshSession(),
					new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
				]);
			}
		}
		if (disposition === "handled") {
			return `Handled by a worker extension (check ${input.statusCall()} if it started a background turn).${noticesSuffix}`;
		}
		if (disposition === "queued") {
			return mode === "steer"
				? "Steering message injected into the active worker run."
				: "Worker is busy, so the message was queued as a follow-up.";
		}
		if (disposition === "started") {
			return "Message dispatched to the worker. You will be notified automatically upon completion, error, approval request, or silence threshold.";
		}
		return (mode === "steer"
			? `Steering delivery accepted by the worker (check ${input.statusCall()} if no background run started).`
			: `Prompt accepted by the worker (you will be notified when a run finishes; check ${input.statusCall()} if it was handled immediately as a slash command).`) + noticesSuffix;
	}
}
