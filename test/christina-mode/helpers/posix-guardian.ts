// These directly executed scripts have no TypeScript declarations. Describe only
// the exports exercised by the tests and load the actual scripts, not stubs.
interface StopState {
	pinned: boolean;
	released: boolean;
	writerExited: boolean;
	force: boolean;
	termAt: number | undefined;
	now: number;
}

interface PinnedWriter {
	pid: number;
	released: boolean;
	control: Int32Array;
	closeGate(): void;
	observeExit(pid: number): "exited" | "live" | "unknown";
	signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
	now(): number;
	pause(flags: number): void;
	observationMs: number;
}

export const { FORCE, STOP, stopPinnedPosixChristinaWriter }: {
	FORCE: number;
	STOP: number;
	stopPinnedPosixChristinaWriter(writer: PinnedWriter): void;
} = await import(new URL("../../../mpep/christina-mode/process-posix-guardian-pin.mjs", import.meta.url).href);

export const { POSIX_CHRISTINA_TERM_GRACE_MS, POSIX_CHRISTINA_UNKNOWN_GRACE_MS, inspectPosixChristinaGroup, posixChristinaStopAction }: {
	POSIX_CHRISTINA_TERM_GRACE_MS: number;
	POSIX_CHRISTINA_UNKNOWN_GRACE_MS: number;
	inspectPosixChristinaGroup(pgid: number, probe?: (pid: number, signal: 0) => boolean): "present" | "absent" | "unknown";
	posixChristinaStopAction(state: StopState): "reap" | "kill" | "term" | "close" | undefined;
} = await import(new URL("../../../mpep/christina-mode/process-posix-proof.mjs", import.meta.url).href);
