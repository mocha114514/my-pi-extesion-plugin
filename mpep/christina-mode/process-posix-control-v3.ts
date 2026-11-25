import * as fs from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { Writable } from "node:stream";
import type { ChristinaProcessSpec } from "./process-containment.ts";

export const POSIX_CHRISTINA_STATE_FILES = ["writer", "writer.tmp", "drained", "drained.tmp"] as const;
const MAX_HANDSHAKE_BYTES = 8 * 1024;
const MAX_PACKET_BYTES = 8 * 1024 * 1024;
const RESULT_BYTES = { writer: 10, drained: 10 + 1 + 10 + 1 + 64 } as const;

export function posixChristinaTempPrefix(tempRoot: string): string {
	// The supervisor uses the writer's cwd, not the foreground's cwd.
	return resolve(tempRoot, "mpep-christina-group-");
}

export function encodePosixChristinaHandshake(dir: string, receiptKey: string): Buffer {
	const header = Buffer.from(JSON.stringify({ dir, receiptKey }) + "\n");
	if (header.length > MAX_HANDSHAKE_BYTES) throw new Error("POSIX christina handshake exceeds the private channel limit.");
	return header;
}

export function encodePosixChristinaBootstrap(spec: ChristinaProcessSpec): string {
	const env = { ...spec.env };
	delete env.MPEP_CHRISTINA_PROCESS_SCOPE;
	delete env.MPEP_CHRISTINA_POSIX_NODE_OPTIONS;
	const packet = JSON.stringify({ command: spec.command, args: spec.args, env }) + "\n";
	if (Buffer.byteLength(packet) > MAX_PACKET_BYTES) throw new Error("POSIX christina bootstrap exceeds the private channel limit.");
	return packet;
}

export const POSIX_CHRISTINA_RESULT_RETRY = Symbol("POSIX christina result temporarily unreadable");

// undefined = not published, null = invalid, RETRY = no observation. Check
// the opened FD rather than validating a path and then opening it again.
export function readPosixChristinaResult(path: string, name: keyof typeof RESULT_BYTES): string | null | undefined | typeof POSIX_CHRISTINA_RESULT_RETRY {
	const limit = RESULT_BYTES[name];
	const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW, O_NOCTTY } = fs.constants;
	let fd: number | undefined;
	try {
		fd = fs.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_NOCTTY);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.nlink !== 1 ||
			(stat.mode & 0o077) !== 0 || stat.size < 1 || stat.size > limit) return null;
		const data = Buffer.alloc(limit + 1);
		let size = 0;
		while (size < data.length) {
			const bytes = fs.readSync(fd, data, size, data.length - size, null);
			if (bytes === 0) break;
			size += bytes;
		}
		if (size !== stat.size || size > limit || data.subarray(0, size).some(byte => byte > 0x7f)) return null;
		return data.toString("ascii", 0, size);
	} catch (error) {
		switch ((error as NodeJS.ErrnoException).code) {
			case "ENOENT": return undefined;
			case "EAGAIN": case "EINTR": case "EMFILE": case "ENFILE": return POSIX_CHRISTINA_RESULT_RETRY;
			default: return null;
		}
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

// ChildProcess stdio uses a POSIX socketpair. Writes of the small handshake
// and independent stop bytes cannot be deferred to the foreground JS loop.
export function posixChristinaControlFd(pipe: ControlPipe): number {
	const fd = (pipe as ControlPipe & { _handle?: { fd?: number } })._handle?.fd;
	if (fd === undefined || !Number.isInteger(fd) || fd < 3 || !fs.fstatSync(fd).isSocket()) {
		throw new Error("POSIX christina supervisor is missing a synchronous control socket.");
	}
	return fd;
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
	usableNode: (path: string) => string | undefined,
): string {
	// A standalone/embedded Pi binary is not a Node script runner. Do not
	// execute a candidate from the project's cwd, the writer env or PATH.
	const installed = platform === "linux" ? ["/usr/bin/node", "/usr/local/bin/node", "/usr/bin/nodejs"] :
		platform === "darwin" ? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node", "/usr/bin/node"] : [];
	if (installed.length && hostNode && isAbsolute(hostNode) && /^node(?:js)?$/.test(basename(hostNode))) {
		const interpreter = usableNode(hostNode);
		if (interpreter) return interpreter;
	}
	for (const candidate of installed) {
		const interpreter = usableNode(candidate);
		if (interpreter) return interpreter;
	}
	throw new Error("POSIX christina containment requires a trusted local Node.js with process.execve support.");
}
