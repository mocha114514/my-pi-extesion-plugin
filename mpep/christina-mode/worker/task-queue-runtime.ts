import { createRequire } from "node:module";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectPiRuntime } from "./pi-runtime.ts";

type Delivery = "steer" | "followUp";
type QueueMethod = (message: object, ...args: unknown[]) => unknown;
type WorkerAgent = Record<Delivery, QueueMethod> & { followUpMode: string };
type LiveSession = { sessionManager: ExtensionContext["sessionManager"]; agent?: WorkerAgent };
type Probe = { manager: LiveSession["sessionManager"]; agent?: WorkerAgent };

const key = Symbol.for("mpep.christina.worker.task-queue.v1");
const carrier = process as NodeJS.Process & {
	[key]?: {
		probe?: Probe;
		prototypes: WeakSet<object>;
		agents: WeakSet<object>;
		deliveries: WeakMap<object, Delivery>;
	};
};
const shared = carrier[key] ??= { prototypes: new WeakSet(), agents: new WeakSet(), deliveries: new WeakMap() };

/** Only used inside a worker. The same context witness as idle-release identifies
 * the live session, including when a bundled CLI has its own copy of the SDK. */
function observeSession(proto: object | undefined): void {
	if (!proto || shared.prototypes.has(proto)) return;
	const idle = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const getIdle = idle?.get;
	if (!idle?.configurable || !getIdle) return;
	Object.defineProperty(proto, "isIdle", {
		...idle,
		get(this: LiveSession) {
			const probe = shared.probe;
			if (probe && probe.manager === this.sessionManager) probe.agent = this.agent;
			return getIdle.call(this);
		},
	});
	shared.prototypes.add(proto);
}

function configureAgent(agent: WorkerAgent): boolean {
	try {
		if (!shared.agents.has(agent)) {
			const steer = agent.steer;
			const followUp = agent.followUp;
			if (typeof steer !== "function" || typeof followUp !== "function" ||
				(agent.followUpMode !== "all" && agent.followUpMode !== "one-at-a-time")) return false;
			const mark = (kind: Delivery, method: QueueMethod) => function (this: WorkerAgent, message: object, ...args: unknown[]) {
				if (message && typeof message === "object") shared.deliveries.set(message, kind);
				return method.call(this, message, ...args);
			};
			Object.defineProperties(agent, {
				steer: { value: mark("steer", steer), configurable: true, writable: true },
				followUp: { value: mark("followUp", followUp), configurable: true, writable: true },
			});
			shared.agents.add(agent);
		}
		// The RPC set_follow_up_mode command calls the SettingsManager and writes
		// to shared preferences. Set only the live worker agent's queue instead.
		agent.followUpMode = "one-at-a-time";
		return agent.followUpMode === "one-at-a-time";
	} catch {
		return false;
	}
}

export function installWorkerTaskQueue() {
	observeSession(AgentSession?.prototype);
	const { activeCli, root } = inspectPiRuntime();
	if (root && activeCli?.bundle && (activeCli.kind === "node-dist" || activeCli.kind === "bun-dist")) {
		try {
			const host = createRequire(activeCli.file);
			observeSession(host("./index.js").AgentSession?.prototype);
		} catch { /* A foreign prototype cannot witness the live context. */ }
	}
	return {
		configure(ctx: ExtensionContext): boolean {
			const prior = shared.probe;
			const probe: Probe = { manager: ctx.sessionManager };
			shared.probe = probe;
			try { ctx.isIdle(); }
			catch { return false; }
			finally { shared.probe = prior; }
			return !!probe.agent && configureAgent(probe.agent);
		},
		delivery(message: object): Delivery | undefined {
			return shared.deliveries.get(message);
		},
	};
}
