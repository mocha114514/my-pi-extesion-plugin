import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installWorkerTaskQueue } from "./task-queue-runtime.ts";

export const TASK_BOUNDARY_PREFIX = "MPEP_CHRISTINA_TASK_BOUNDARY:";

export interface WorkerTaskBoundary {
	kind: "start" | "followUp";
	sessionId: string;
}

export function decodeWorkerTaskBoundary(message: string): WorkerTaskBoundary | undefined {
	if (!message.startsWith(TASK_BOUNDARY_PREFIX) || message.length > TASK_BOUNDARY_PREFIX.length + 1024) return;
	try {
		const value = JSON.parse(message.slice(TASK_BOUNDARY_PREFIX.length)) as Partial<WorkerTaskBoundary>;
		if ((value?.kind === "start" || value?.kind === "followUp") && typeof value.sessionId === "string" &&
			value.sessionId.length > 0 && value.sessionId.length <= 256 && !/[\s\x00-\x1f\x7f]/u.test(value.sessionId)) {
			return { kind: value.kind, sessionId: value.sessionId };
		}
	} catch { /* Invalid internal notices are not worker logs. */ }
}

/** RPC message bodies do not identify the source queue. Tag the original objects
 * in the worker, before their identity disappears at the JSON transport. */
export function registerWorkerTaskBoundaries(pi: ExtensionAPI): void {
	const queue = installWorkerTaskQueue();
	pi.on("session_start", (_event, ctx) => { queue.configure(ctx); });
	pi.on("input", (_event, ctx) => { queue.configure(ctx); });
	pi.on("before_agent_start", (_event, ctx) => { queue.configure(ctx); });
	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "user" || !queue.configure(ctx)) return;
		const delivery = queue.delivery(event.message);
		if (delivery === "steer") return;
		const boundary: WorkerTaskBoundary = {
			kind: delivery ?? "start",
			sessionId: ctx.sessionManager.getSessionId(),
		};
		ctx.ui.notify(TASK_BOUNDARY_PREFIX + JSON.stringify(boundary), "info");
	});
}
