import type { ChildProcess } from "node:child_process";
import { launchPosixChristinaProcess } from "./process-posix.ts";
import { launchWindowsChristinaProcess } from "./process-windows.ts";

export interface ChristinaProcessSpec {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface ChristinaProcessContainment {
	/** The writer owns RPC stdio; the christina guardian owns the transport exit status. */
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

export function launchChristinaProcess(spec: ChristinaProcessSpec): ChristinaProcessContainment {
	return process.platform === "win32" ? launchWindowsChristinaProcess(spec) : launchPosixChristinaProcess(spec);
}
