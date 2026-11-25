import { createRequire } from "node:module";
import * as path from "node:path";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectPiRuntime } from "./pi-runtime.ts";
import { installMcpOwnership, type McpChildOwnership } from "./release-mcp.ts";

export interface ReleaseRuntime {
	pendingNextTurn(ctx: ExtensionContext): boolean | undefined;
	ownsMcpChild: McpChildOwnership;
}

interface IdleProbe {
	manager: ExtensionContext["sessionManager"];
	pending?: boolean;
}
interface IdleObserver {
	probe?: IdleProbe;
	patched: WeakSet<object>;
}

// Pi can reload this module while retaining the patched AgentSession prototype.
// The wrapper and every new runtime must consult the same process-local probe.
const observerKey = Symbol.for("mpep.christina.release.idle-observer.v1");
const carrier = process as NodeJS.Process & { [observerKey]?: IdleObserver };
const observer = carrier[observerKey] ??= { patched: new WeakSet<object>() };

function installIdleProbe(proto: object | undefined): void {
	try {
		if (!proto || observer.patched.has(proto)) return;
		const idle = Object.getOwnPropertyDescriptor(proto, "isIdle");
		const getIdle = idle?.get;
		if (!getIdle || !idle.configurable) return;
		Object.defineProperty(proto, "isIdle", {
			...idle,
			get(this: { sessionManager: ExtensionContext["sessionManager"]; _pendingNextTurnMessages?: unknown }) {
				// Observe only the queue length on the actual session behind this context.
				// In particular, no extension registration order or message contents matter.
				const activeProbe = observer.probe;
				if (activeProbe && this.sessionManager === activeProbe.manager) {
					const queue = this._pendingNextTurnMessages;
					if (Array.isArray(queue)) activeProbe.pending = activeProbe.pending === true || queue.length !== 0;
				}
				return getIdle.call(this);
			},
		});
		observer.patched.add(proto);
	} catch { /* Incompatible host: leave the queue proof unknown. */ }
}

/** Called only in the christina worker. Probe the live Pi session even if another extension queued first. */
export function workerReleaseRuntime(): ReleaseRuntime {
	// Pi's extension loader provides the actual SDK class in source and in the
	// standalone binary. A foreign class cannot report a live context's queue.
	installIdleProbe(AgentSession?.prototype);
	const { activeCli, root } = inspectPiRuntime();
	const dist = activeCli?.kind === "node-dist" || activeCli?.kind === "bun-dist";
	if (dist && root && activeCli.bundle) {
		// A native ESM extension can resolve the unbundled SDK of the same
		// installation. Observe the proven bundle too, not an arbitrary argv path.
		try {
			const host = createRequire(activeCli.file);
			installIdleProbe(host("./index.js").AgentSession?.prototype);
		} catch { /* The live context must still witness the actual queue. */ }
	}
	return {
		pendingNextTurn(ctx) {
			const probe: IdleProbe = { manager: ctx.sessionManager };
			const prior = observer.probe;
			observer.probe = probe;
			try {
				return ctx.isIdle() ? probe.pending : undefined;
			} catch {
				return undefined;
			} finally {
				observer.probe = prior;
			}
		},
		// The queue and MCP ownership have independent proof requirements. No
		// source/standalone path evidence means no MCP exemptions there.
		ownsMcpChild: dist && root ? installMcpOwnership(root, activeCli.bundle) : () => false,
	};
}
