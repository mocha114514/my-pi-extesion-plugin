export interface PosixProcessRow {
	pid: number;
	ppid: number;
	pgid: number;
	zombie: boolean;
}
export function readPosixProcessTable(): { rows: Map<number, PosixProcessRow>; scannerPid: number } | undefined;
