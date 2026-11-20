import type { WorkerSnapshot } from "./worker/index.ts";

export type RelayRosterRow = {
	workerId: string;
	state: "live" | "released" | "starting" | "crashed" | "releasing";
	snapshot?: WorkerSnapshot;
};
