import type { ChildProcess } from "node:child_process";
import { launchPosixRelayProcess } from "./process-posix.ts";
import { launchWindowsRelayProcess } from "./process-windows.ts";

export interface RelayProcessSpec {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface RelayProcessContainment {
	/** The writer owns RPC stdio; the relay guardian owns the transport exit status. */
	proc: ChildProcess;
	waitForWriter(): Promise<number>;
	authorizeWriter(): void;
	stop(): Promise<void>;
	force(): void;
	/** Proof about the managed Job/group, not arbitrary former POSIX descendants. */
	confirmed(): boolean;
	/** Decode an observed helper exit into the writer's own code, or null if unavailable. */
	writerExitCode?(helperCode: number | null): number | null;
}

export function launchRelayProcess(spec: RelayProcessSpec): RelayProcessContainment {
	return process.platform === "win32" ? launchWindowsRelayProcess(spec) : launchPosixRelayProcess(spec);
}
