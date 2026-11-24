import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installMcpOwnership } from "./release-mcp.ts";

export interface ReleaseRuntime {
	pendingNextTurn(ctx: ExtensionContext): boolean | undefined;
	ownsMcpChild(pid: number): boolean;
}

// Resolve the executable actually running the worker, not a possibly different Pi
// installation resolved by the extension loader. Never consult user settings here.
function findPi(): { root: string; entry: string } | undefined {
	try {
		const entry = fs.realpathSync(process.argv[1]!);
		let root = path.dirname(entry);
		if (path.basename(root) === "bundle") root = path.dirname(root);
		if (path.basename(root) !== "dist") return;
		root = path.dirname(root);
		const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
		if (pkg.name === "@earendil-works/pi-coding-agent" || pkg.name === "@mariozechner/pi-coding-agent") return { root, entry };
	} catch { /* An unsupported launcher has no quiescence proof. */ }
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
const observerKey = Symbol.for("mpep.relay.release.idle-observer.v1");
const carrier = process as NodeJS.Process & { [observerKey]?: IdleObserver };
const observer = carrier[observerKey] ??= { patched: new WeakSet<object>() };

function installIdleProbe(root: string, entry: string): void {
	try {
		const host = createRequire(path.join(root, "package.json"));
		const api = path.basename(path.dirname(entry)) === "bundle" ? "./dist/bundle/index.js" : "./dist/index.js";
		const proto = host(api).AgentSession?.prototype;
		if (!proto || observer.patched.has(proto)) return;
		const idle = Object.getOwnPropertyDescriptor(proto, "isIdle");
		const getIdle = idle?.get;
		if (!getIdle || !idle.configurable) return;
		Object.defineProperty(proto, "isIdle", {
			...idle,
			get(this: { sessionManager: ExtensionContext["sessionManager"]; _pendingNextTurnMessages?: unknown }) {
				// Observe only the queue length on the actual session behind this context.
				// In particular, no extension registration order or message contents matter.
				if (observer.probe && this.sessionManager === observer.probe.manager) {
					const queue = this._pendingNextTurnMessages;
					if (Array.isArray(queue)) observer.probe.pending = queue.length !== 0;
				}
				return getIdle.call(this);
			},
		});
		observer.patched.add(proto);
	} catch { /* Incompatible host: leave the queue proof unknown. */ }
}

/** Called only in the relay worker. Probe the live Pi session even if another extension queued first. */
export function workerReleaseRuntime(): ReleaseRuntime {
	const host = findPi();
	if (host) installIdleProbe(host.root, host.entry);
	return {
		pendingNextTurn(ctx) {
			const probe: IdleProbe = { manager: ctx.sessionManager };
			const prior = observer.probe;
			observer.probe = probe;
			try {
				ctx.isIdle();
				return probe.pending;
			} finally {
				observer.probe = prior;
			}
		},
		ownsMcpChild: host ? installMcpOwnership(host.root) : () => false,
	};
}
