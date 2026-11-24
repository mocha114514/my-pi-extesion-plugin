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
	private readonly now: () => number;

	constructor(abandon: () => void, timeout = 60_000, confirmationGrace = timeout, now = () => performance.now()) {
		this.abandon = abandon;
		this.now = now;
		this.deadline = this.now() + timeout;
		this.confirmationDeadline = this.deadline + confirmationGrace;
		this.arm();
	}

	private nextDeadline(): number {
		return this.candidates.size ? this.confirmationDeadline : this.deadline;
	}

	private expire(): void {
		if (this.done) return;
		this.finish();
		this.abandon();
	}

	/** A deferred timer callback cannot retroactively extend ownership. */
	expireIfDue(): void {
		if (!this.done && this.now() >= this.nextDeadline()) this.expire();
	}

	private arm(): void {
		if (this.done) return;
		clearTimeout(this.timer);
		const remaining = this.nextDeadline() - this.now();
		this.timer = setTimeout(() => this.expire(), Math.max(0, Math.ceil(remaining)));
		this.timer.unref?.();
	}

	arrive(token: symbol): void {
		this.expireIfDue();
		if (this.done || this.candidates.has(token)) return;
		this.candidates.add(token);
		if (this.candidates.size === 1) this.arm();
	}

	identify(token: symbol, matches: boolean): void {
		this.expireIfDue();
		if (this.done) return;
		if (matches) this.finish();
		else if (this.candidates.delete(token) && !this.candidates.size) {
			this.expireIfDue();
			this.arm();
		}
	}

	finish(): void {
		this.done = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.candidates.clear();
	}
}
