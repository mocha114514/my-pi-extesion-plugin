import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSigintCleanup } from "../shared/sigint.ts";
import { flushRetiredPoolsBeforeExit } from "./retired-pools.ts";

interface HostHooks {
	runners: Set<() => void>;
	detach(): void;
}

const slot = Symbol.for("mpep.subagent.active-runner-hooks.v1");
const host = globalThis as typeof globalThis & { [slot]?: HostHooks };

/** SDK AgentSession.dispose() invalidates its runner without emitting session_shutdown.
 * Resolve the exact session through the context's synchronous isIdle binding, and
 * observe only that runner. CLI or alternate hosts still have normal shutdown hooks. */
function watchInvalidation(context: ExtensionContext, retire: () => void): (() => void) | undefined {
	const proto = AgentSession.prototype;
	const descriptor = Object.getOwnPropertyDescriptor(proto, "isIdle");
	if (!descriptor?.configurable || !descriptor.get) return;
	const get = descriptor.get;
	let runner: AgentSession["extensionRunner"] | undefined;
	try {
		const manager = context.sessionManager;
		// The temporary getter never survives a yield or a failed context lookup.
		Object.defineProperty(proto, "isIdle", { ...descriptor, get(this: AgentSession) {
			if (this.sessionManager === manager) runner = this.extensionRunner;
			return get.call(this);
		} });
		try { context.isIdle(); }
		finally { Object.defineProperty(proto, "isIdle", descriptor); }
	} catch { return; }
	if (!runner || typeof runner.invalidate !== "function") return;
	const exact = runner;
	const original = exact.invalidate;
	const own = Object.getOwnPropertyDescriptor(exact, "invalidate");
	const wrapped: typeof original = function (this: typeof exact, ...args) {
		try { return original.apply(this, args); }
		finally {
			// A synchronous SDK dispose must still finish if resource cleanup fails.
			if (this === exact) try { retire(); } catch { /* Pool retirement is best-effort on teardown. */ }
		}
	};
	try { exact.invalidate = wrapped; }
	catch { return; }
	return () => {
		if (exact.invalidate !== wrapped) return;
		if (own) Object.defineProperty(exact, "invalidate", own);
		else Reflect.deleteProperty(exact, "invalidate");
	};
}

/** One host exit hook, but one independently removable membership per Pi runner. */
export function attachRunner(retire: () => void, context: ExtensionContext): () => void {
	let hooks = host[slot];
	if (!hooks) {
		const runners = new Set<() => void>();
		const retireAll = () => {
			for (const callback of [...runners]) {
				try { callback(); } catch { /* One broken runner must not skip another runner's exit cleanup. */ }
			}
		};
		const finish = () => {
			retireAll();
			flushRetiredPoolsBeforeExit();
		};
		const sigterm = () => {
			process.off("SIGTERM", sigterm);
			retireAll();
			// Pi's own SIGTERM handler owns its graceful shutdown, if present.
			const external = process.listeners("SIGTERM").some(fn => !String(fn).includes("emitter.count"));
			if (!external) {
				flushRetiredPoolsBeforeExit();
				process.kill(process.pid, "SIGTERM");
			}
		};
		const unregisterSigint = registerSigintCleanup(finish);
		process.on("exit", finish);
		process.on("SIGTERM", sigterm);
		hooks = host[slot] = {
			runners,
			detach() {
				process.off("exit", finish);
				process.off("SIGTERM", sigterm);
				unregisterSigint();
			},
		};
	}
	hooks.runners.add(retire);
	const unwatch = watchInvalidation(context, retire);
	return () => {
		unwatch?.();
		if (!hooks.runners.delete(retire) || hooks.runners.size || host[slot] !== hooks) return;
		hooks.detach();
		delete host[slot];
	};
}
