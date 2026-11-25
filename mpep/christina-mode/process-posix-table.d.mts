export interface PosixProcessRow {
	pid: number;
	ppid: number;
	pgid: number;
	/** Numeric session ID in Linux procfs. */
	sid?: number;
	/** Linux start time in clock ticks since boot, retained as a decimal string. */
	startTime?: string;
	/** BSD session leadership flag exposed by Darwin ps. */
	sessionLeader?: boolean;
	zombie: boolean;
}
type PosixProcessRows = { rows: ReadonlyMap<number, PosixProcessRow> };
export type PosixProcessTable = PosixProcessRows & (
	| { kind: "linux"; scannerPid?: never }
	| { kind: "darwin"; scannerPid: number }
	// Generic ps output can diagnose direct children but cannot verify a christina scope.
	| { kind: "diagnostic"; scannerPid: number }
);
export function parseLinuxPosixStat(raw: string, expectedPid: number): PosixProcessRow | undefined;
export function readLinuxProcessStartTime(pid: number): string | undefined;
export function posixProcMountIdentity(mountinfo: string): string | undefined;
export function parseDarwinProcessTable(
	stdout: string, scannerPid: number, writerPid: number, parentPid: number, effectiveUid: number,
): Extract<PosixProcessTable, { kind: "darwin" }> | undefined;
export function readPosixProcessTable(): PosixProcessTable | undefined;
export function confirmPosixChristinaTopology(
	rows: ReadonlyMap<number, PosixProcessRow>, scope: string, writerPid: number, kind?: PosixProcessTable["kind"],
): number | undefined;
