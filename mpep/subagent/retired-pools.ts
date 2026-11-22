/** Only the original pool may stop its clients and release their writer leases. */
export interface RetiredPool {
	reapInBackground(): Promise<boolean>;
	reapBeforeExit(): void;
}

const retryDelay = 5_000;

/** One queue per host process, including across extension reloads. A failed stop
 * is retried on a timer, never by a context hook or a foreground tool call. */
class RetirementQueue {
	private readonly pending = new Set<RetiredPool>();
	private timer?: NodeJS.Timeout;
	private running = false;
	private exiting = false;

	add(pool: RetiredPool): void {
		if (this.exiting) {
			pool.reapBeforeExit();
			return;
		}
		this.pending.add(pool);
		this.schedule(0);
	}

	private schedule(delay: number): void {
		if (this.running || this.timer || !this.pending.size || this.exiting) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.drain();
		}, delay).unref();
	}

	private async drain(): Promise<void> {
		this.running = true;
		try {
			for (const pool of [...this.pending]) {
				if (this.exiting) return;
				try {
					if (await pool.reapInBackground()) this.pending.delete(pool);
				} catch { /* Keep the actual handles for a later attempt. */ }
			}
		} finally {
			this.running = false;
			this.schedule(retryDelay);
		}
	}

	/** No promise continuation is guaranteed to execute in a Node exit listener. */
	beforeExit(): void {
		if (this.exiting) return;
		this.exiting = true;
		clearTimeout(this.timer);
		for (const pool of this.pending) pool.reapBeforeExit();
		this.pending.clear();
	}
}

const slot = Symbol.for("mpep.subagent.retirement-queue.v1");
const host = globalThis as typeof globalThis & { [slot]?: RetirementQueue };
function queue(): RetirementQueue {
	if (!host[slot]) {
		const created = new RetirementQueue();
		host[slot] = created;
		// Keep the exit fallback even if the extension is disposed or disabled.
		process.once("exit", () => created.beforeExit());
	}
	return host[slot];
}

export function enqueueRetiredPool(pool: RetiredPool): void {
	queue().add(pool);
}

export function flushRetiredPoolsBeforeExit(): void {
	host[slot]?.beforeExit();
}
