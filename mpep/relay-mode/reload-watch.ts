/** Loading an extension factory does not prove foreground ownership. Allow
 * slow host hooks a grace period, but give the entire handoff one hard deadline
 * that no candidate (or succession of candidates) can move. */
export class ReloadWatch {
	private timer?: ReturnType<typeof setTimeout>;
	private readonly candidates = new Set<symbol>();
	private done = false;
	private readonly deadline: number;
	private readonly confirmationDeadline: number;
	private readonly abandon: () => void;

	constructor(abandon: () => void, timeout = 60_000, confirmationGrace = timeout) {
		this.abandon = abandon;
		this.deadline = performance.now() + timeout;
		this.confirmationDeadline = this.deadline + confirmationGrace;
		this.arm();
	}

	private arm(): void {
		if (this.done) return;
		clearTimeout(this.timer);
		const remaining = (this.candidates.size ? this.confirmationDeadline : this.deadline) - performance.now();
		this.timer = setTimeout(() => { this.finish(); this.abandon(); }, Math.max(0, remaining));
		this.timer.unref?.();
	}

	arrive(token: symbol): void {
		if (this.done || this.candidates.has(token)) return;
		this.candidates.add(token);
		if (this.candidates.size === 1) this.arm();
	}

	identify(token: symbol, matches: boolean): void {
		if (this.done) return;
		if (matches) this.finish();
		else if (this.candidates.delete(token) && !this.candidates.size) this.arm();
	}

	finish(): void {
		this.done = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.candidates.clear();
	}
}
