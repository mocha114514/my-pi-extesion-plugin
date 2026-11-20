import { RelayRoster } from "./roster.ts";
import { RelayRosterStore } from "./roster-store.ts";
import type { RelayWorkerHooks, RelayWorkerManager } from "./worker/index.ts";

interface FleetBinding {
	make(id: string, hooks: RelayWorkerHooks): RelayWorkerManager;
	wake(message: string): void;
	changed(): void;
}

/** A hot reload replaces the UI and ExtensionAPI, not the RPC pipes. Keeping the
 * fleet alive also preserves in-flight approvals, running turns and follow-ups.
 * No callback may call the retired extension while the new one is being loaded. */
export class FleetSession {
	readonly roster: RelayRoster;
	private binding?: FleetBinding;
	private readonly notices: string[] = [];
	private retired = false;
	private handoffTimer?: ReturnType<typeof setTimeout>;

	readonly key: string;
	readonly ephemeral: boolean;
	readonly store: RelayRosterStore;

	static open(key: string, ephemeral: boolean, launchCwd: string,
		options: Parameters<typeof RelayRosterStore.open>[2], binding: FleetBinding): FleetSession {
		const store = RelayRosterStore.open(key, launchCwd, options);
		try {
			return new FleetSession(key, ephemeral, store, binding);
		} catch (error) {
			store.close();
			throw error;
		}
	}

	private constructor(key: string, ephemeral: boolean, store: RelayRosterStore, binding: FleetBinding) {
		this.key = key;
		this.ephemeral = ephemeral;
		this.store = store;
		this.binding = binding;
		this.roster = new RelayRoster(store, (id) => {
			if (!this.binding) throw new Error("Relay roster is reloading; retry once the session is ready.");
			const manager = this.binding.make(id, {
				onWakeup: (message) => {
					if (this.retired || !this.roster.owns(id, manager)) return;
					const tagged = `[Relay ${id}] ${message}`;
					if (this.binding) this.binding.wake(tagged);
					else this.notices.push(tagged);
				},
				onStateChange: () => this.binding?.changed(),
			});
			return manager;
		}, () => this.binding?.changed());
	}

	detach(onAbandoned?: () => void, timeout = 60_000): void {
		this.binding = undefined;
		this.cancelHandoffTimer();
		if (onAbandoned) {
			// Removing or failing to load an extension produces no matching bind.
			this.handoffTimer = setTimeout(onAbandoned, timeout);
			this.handoffTimer.unref?.();
		}
	}

	private cancelHandoffTimer(): void {
		if (this.handoffTimer) clearTimeout(this.handoffTimer);
		this.handoffTimer = undefined;
	}

	takeNotices(): string[] { return this.notices.splice(0); }

	/** Transfer any notices already waiting for foreground compaction/tree navigation. */
	hold(notices: readonly string[]): void { this.notices.push(...notices); }

	bind(binding: FleetBinding): void {
		this.cancelHandoffTimer();
		this.binding = binding;
		for (const notice of this.takeNotices()) binding.wake(notice);
		binding.changed();
	}

	retire(): RelayWorkerManager[] {
		this.retired = true;
		this.detach();
		this.notices.length = 0;
		this.roster.retire();
		return this.roster.managers();
	}
}
