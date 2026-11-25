/** Cancel the caller's wait without cancelling the shared operation it is waiting on. */
export async function waitWithSignal<T>(work: Promise<T>, signal?: AbortSignal, canCancel = () => true): Promise<T> {
	if (!signal) return work;
	if (signal.aborted && canCancel()) {
		void work.catch(() => undefined);
		throw signal.reason;
	}
	let cancel!: () => void;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			cancel = () => { if (canCancel()) reject(signal.reason); };
			signal.addEventListener("abort", cancel, { once: true });
		})]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** A cancelled queued item releases its reservation immediately, without overtaking any running item. */
export class WorkerMutationQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private count = 0;
	get size(): number { return this.count; }

	async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		this.count++;
		let started = false;
		let reserved = true;
		const release = () => {
			if (!reserved) return;
			reserved = false;
			this.count--;
		};
		const run = this.tail.then(async () => {
			try {
				signal?.throwIfAborted();
				started = true;
				return await fn();
			} finally {
				release();
			}
		});
		this.tail = run.catch(() => undefined);
		// Only queued work is rejected here. Once started, its own protocol owns cancellation.
		let cancel!: () => void;
		try {
			return await Promise.race([run, new Promise<never>((_, reject) => {
				cancel = () => {
					if (started) return;
					release();
					reject(signal?.reason);
				};
				signal?.addEventListener("abort", cancel, { once: true });
			})]);
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}
}
