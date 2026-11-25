import { basename, isAbsolute, resolve } from "node:path";
import type { Writable } from "node:stream";
import type { ChristinaProcessSpec } from "./process-containment.ts";

export const POSIX_CHRISTINA_STATE_FILES = ["writer", "writer.tmp", "drained", "drained.tmp"] as const;
const MAX_PACKET_BYTES = 8 * 1024 * 1024;

export function posixChristinaTempPrefix(tempRoot: string): string {
	// The supervisor uses the writer's cwd, not the foreground's cwd.
	return resolve(tempRoot, "mpep-christina-group-");
}

export function encodePosixChristinaBootstrap(spec: ChristinaProcessSpec, dir: string, receiptKey: string): string {
	const env = { ...spec.env };
	delete env.MPEP_CHRISTINA_PROCESS_SCOPE;
	delete env.MPEP_CHRISTINA_POSIX_NODE_OPTIONS;
	const packet = JSON.stringify({ dir, receiptKey, command: spec.command, args: spec.args, env }) + "\n";
	if (Buffer.byteLength(packet) > MAX_PACKET_BYTES) throw new Error("POSIX christina bootstrap exceeds the private channel limit.");
	return packet;
}

export function readPosixChristinaWriter(raw: string, supervisorPid: number | undefined): number {
	const pid = Number(raw);
	if (!Number.isInteger(pid) || raw !== String(pid) || pid <= 1 || pid > 0x7fffffff || pid === supervisorPid) {
		throw new Error("Invalid POSIX christina writer PID announcement.");
	}
	return pid;
}

export function matchesPosixChristinaDrain(
	raw: string, supervisorPid: number | undefined, writerPid: number | undefined, receiptKey: string,
): boolean {
	if (supervisorPid === undefined) return false;
	return raw === `${supervisorPid}:${writerPid ?? "empty"}:${receiptKey}`;
}

interface ControlPipe extends Writable { unref?: () => void }

export function requirePosixChristinaPipes(stdin: unknown, stdout: unknown, stderr: unknown, owner: unknown, force: unknown): {
	owner: ControlPipe;
	force: ControlPipe;
} {
	function writable(pipe: unknown): pipe is ControlPipe {
		const candidate = pipe as ControlPipe | null | undefined;
		return !!candidate && !candidate.destroyed && typeof candidate.write === "function" &&
			typeof candidate.on === "function" && typeof candidate.destroy === "function";
	}
	function readable(pipe: unknown): boolean {
		const candidate = pipe as (NodeJS.ReadableStream & { destroyed?: boolean }) | null | undefined;
		return !!candidate && !candidate.destroyed && typeof candidate.on === "function" && typeof candidate.read === "function";
	}
	if (!writable(stdin) || !readable(stdout) || !readable(stderr) || !writable(owner) || !writable(force) ||
		new Set([stdin, stdout, stderr, owner, force]).size !== 5) {
		throw new Error("POSIX christina supervisor is missing required stdio pipes.");
	}
	return { owner, force };
}

export function choosePosixChristinaInterpreter(
	platform: NodeJS.Platform,
	hostNode: string | undefined,
	usableNode: (path: string, runningHost: boolean) => string | undefined,
): string {
	// A standalone/embedded Pi binary is not a Node script runner. Do not
	// execute a candidate from the project's cwd, the writer env or PATH.
	const installed = platform === "linux" ? ["/usr/bin/node", "/usr/local/bin/node", "/usr/bin/nodejs"] :
		platform === "darwin" ? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node", "/usr/bin/node"] : [];
	if (installed.length && hostNode && isAbsolute(hostNode) && /^node(?:js)?$/.test(basename(hostNode))) {
		const interpreter = usableNode(hostNode, true);
		if (interpreter) return interpreter;
	}
	for (const candidate of installed) {
		const interpreter = usableNode(candidate, false);
		if (interpreter) return interpreter;
	}
	throw new Error("POSIX christina containment requires a trusted local Node.js with process.execve support.");
}
