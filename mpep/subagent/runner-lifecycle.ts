import { registerSigintCleanup } from "../shared/sigint.ts";
import { flushRetiredPoolsBeforeExit } from "./retired-pools.ts";

interface HostHooks {
	runners: Set<() => void>;
	detach(): void;
}

const slot = Symbol.for("mpep.subagent.active-runner-hooks.v1");
const host = globalThis as typeof globalThis & { [slot]?: HostHooks };

/** One host exit hook, but one independently removable membership per Pi runner. */
export function attachRunner(retire: () => void): () => void {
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
	return () => {
		if (!hooks.runners.delete(retire) || hooks.runners.size || host[slot] !== hooks) return;
		hooks.detach();
		delete host[slot];
	};
}
