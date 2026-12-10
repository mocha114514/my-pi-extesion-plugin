import type { WorkerSnapshot } from "./worker/index.ts";

export type ChristinaRosterRow = {
	workerId: string;
	name?: string;
	state: "live" | "released" | "starting" | "crashed" | "releasing";
	/** Retained even when a failed constructor could not provide a snapshot. */
	startupError?: string;
	snapshot?: WorkerSnapshot;
};
