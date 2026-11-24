/**
 * Deletion-approval request broker for the symbiotic relay worker.
 *
 * Captures `delete-guard` RPC `select` prompts from the worker, deduplicates by
 * `toolCallId`, tracks pending approval entries, and forwards explicit
 * foreground approve/deny decisions or cancellations back over JSONL-RPC.
 */

import { randomUUID } from "node:crypto";
import {
	DELETE_APPROVAL_PREFIX,
	decodeDeleteRequest,
	type DeleteApprovalDecision,
} from "../../shared/delete-approval.ts";
import type { RpcUIResponder } from "../rpc-client.ts";
import type { PendingApprovalEntry, PendingWorkerApproval } from "./types.ts";

interface ApprovalEntry extends PendingApprovalEntry {
	submitting?: true;
	/** A timed-out write is neither a retryable question nor proof that the worker resumed. */
	awaitingTerminalEvidence?: true;
	uncertainDelivery?: WorkerApprovalDelivery;
}

export type SubmittedWorkerApproval = PendingWorkerApproval & {
	delivery: "submitted_not_acknowledged";
};

export interface WorkerApprovalDelivery {
	requestId: string;
	decision: DeleteApprovalDecision["decision"];
	attemptedAt: number;
	delivery: "submission_unknown" | "submitted_not_acknowledged";
	awaitingWorker?: true;
}

export class WorkerApprovalBroker {
	private pending = new Map<string, ApprovalEntry>();
	private deliveries: WorkerApprovalDelivery[] = [];
	private seenCalls = new Set<string>();
	private pendingRevision = 0;

	get size(): number {
		return this.pending.size;
	}

	/** Changes even when a request arrives and clears during one asynchronous probe. */
	get revision(): number {
		return this.pendingRevision;
	}

	private remove(requestId: string): void {
		if (this.pending.delete(requestId)) this.pendingRevision++;
	}

	clearSeen(): void {
		this.seenCalls.clear();
	}

	list(): PendingWorkerApproval[] {
		return [...this.pending.values()].filter(entry => !entry.awaitingTerminalEvidence).map(entry => entry.data);
	}

	/** All submissions are non-retryable. A still-fenced write is also visible
	 * even if it fell outside the recent history while other approvals completed. */
	listDeliveries(): WorkerApprovalDelivery[] {
		const visible = new Map(this.deliveries.map(entry => [entry.requestId, { ...entry }]));
		for (const entry of this.pending.values()) {
			if (entry.uncertainDelivery) visible.set(entry.data.requestId, { ...entry.uncertainDelivery, awaitingWorker: true });
		}
		return [...visible.values()];
	}

	private recordDelivery(entry: WorkerApprovalDelivery): void {
		this.deliveries.push(entry);
		if (this.deliveries.length > 20) this.deliveries.shift();
	}

	tryCaptureDeletePrompt(
		message: Record<string, unknown>,
		respond: RpcUIResponder,
	): PendingWorkerApproval | undefined {
		if (
			message.method !== "select" ||
			typeof message.title !== "string" ||
			!message.title.startsWith(DELETE_APPROVAL_PREFIX)
		) {
			return undefined;
		}

		const request = decodeDeleteRequest(message.title);
		if (
			!request ||
			this.seenCalls.has(request.toolCallId) ||
			!Array.isArray(message.options) ||
			message.options.length !== 2 ||
			message.options[0] !== "deny" ||
			message.options[1] !== "approve" ||
			message.timeout !== undefined
		) {
			return undefined;
		}

		this.seenCalls.add(request.toolCallId);
		const requestId = randomUUID();
		const data: PendingWorkerApproval = {
			requestId,
			requestedAt: Date.now(),
			request,
		};
		this.pending.set(requestId, { data, respond });
		this.pendingRevision++;
		return data;
	}

	async decide(
		requestId: string,
		decision: DeleteApprovalDecision["decision"],
		reason: string,
		isWorkerAlive: boolean,
		signal?: AbortSignal,
	): Promise<SubmittedWorkerApproval> {
		if (signal?.aborted) throw new Error("Approval tool call was cancelled; no decision was submitted.");
		if ((decision !== "approve" && decision !== "deny") || !reason.trim()) {
			throw new Error("Approval decisions require approve/deny and a non-empty reason.");
		}
		const entry = this.pending.get(requestId);
		if (!entry || !isWorkerAlive) {
			throw new Error(`Unknown or expired approval request: ${requestId}`);
		}
		if (entry.awaitingTerminalEvidence) throw new Error(`Submission of approval request ${requestId} is unconfirmed; do not resend it.`);
		if (entry.submitting) throw new Error(`A decision for approval request ${requestId} is already being submitted.`);
		entry.submitting = true;
		const attempt = { requestId, decision, attemptedAt: Date.now() };
		try {
			let written: boolean;
			try {
				written = await entry.respond({ value: JSON.stringify({ decision, reason } satisfies DeleteApprovalDecision) });
			} catch (error) {
				const evidence = { ...attempt, delivery: "submission_unknown" as const };
				this.recordDelivery(evidence);
				if (this.pending.get(requestId) === entry) {
					entry.awaitingTerminalEvidence = true;
					entry.uncertainDelivery = evidence;
					this.pendingRevision++;
				}
				throw new Error(`Submission of approval request ${requestId} is unconfirmed; do not resend it. Inspect the worker.`, { cause: error });
			}
			if (!written) throw new Error(`Approval request ${requestId} was not submitted (worker unreachable).`);
			// The write can race a worker-side abort. Neither a successful write nor a
			// subsequent tool-end event proves that Pi accepted this decision.
			this.recordDelivery({ ...attempt, delivery: "submitted_not_acknowledged" });
			return { ...entry.data, delivery: "submitted_not_acknowledged" };
		} finally {
			// An uncertain write keeps the mutation gate closed until the matching
			// tool ends, Pi cancels the prompt, or the client is retired.
			if (!entry.awaitingTerminalEvidence) this.remove(requestId);
		}
	}

	cancel(toolCallId?: string): boolean {
		let removedAny = false;
		for (const [id, entry] of this.pending) {
			const request = entry.data.request;
			if (toolCallId !== undefined && request.toolCallId !== toolCallId && request.parentToolCallId !== toolCallId) {
				continue;
			}
			this.remove(id);
			if (!entry.submitting) void entry.respond({ cancelled: true }).catch(() => undefined);
			removedAny = true;
		}
		return removedAny;
	}
}
