import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ChristinaProcessContainment, ChristinaProcessSpec } from "./process-containment.ts";
import {
	choosePosixChristinaInterpreter,
	encodePosixChristinaBootstrap,
	encodePosixChristinaHandshake,
	matchesPosixChristinaDrain,
	POSIX_CHRISTINA_RESULT_RETRY,
	POSIX_CHRISTINA_STATE_FILES,
	posixChristinaControlFd,
	posixChristinaTempPrefix,
	readPosixChristinaResult,
	readPosixChristinaWriter,
	requirePosixChristinaPipes,
} from "./process-posix-control-v3.ts";

const guardian = fileURLToPath(new URL("./process-posix-guardian-v3.mjs", import.meta.url));
const syncWait = new Int32Array(new SharedArrayBuffer(4));
const pollMs = 25;
const stopMs = 4_000;

function usableLocalNode(path: string): string | undefined {
	try {
		const executable = fs.realpathSync(path);
		if (!fs.statSync(executable).isFile()) return;
		fs.accessSync(executable, fs.constants.X_OK);
		// Resolve and probe the executable on disk, even for process.execPath.
		// The foreground's running image may differ after an in-place upgrade.
		// Never execute files or traverse directories writable by another account.
		const uid = process.geteuid?.();
		for (let entry = executable; ; entry = dirname(entry)) {
			const stat = fs.statSync(entry);
			if ((stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) !== 0) return;
			if (dirname(entry) === entry) break;
		}
		const probe = spawnSync(executable, ["-e", [
			'if (process.release.name === "node" && !process.versions.bun && !process.versions.electron && !process.versions.deno &&',
			'    !require("node:sea").isSea() && typeof process.execve === "function") process.stdout.write("christina-node");',
		].join("\n")], {
			cwd: dirname(executable), env: {}, encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 4096,
		});
		if (!probe.error && probe.status === 0 && probe.stdout === "christina-node" && !probe.stderr) return executable;
	} catch { /* Not a usable Node runtime. */ }
}

export function launchPosixChristinaProcess(spec: ChristinaProcessSpec): ChristinaProcessContainment {
	const hostNode = process.release.name === "node" && !process.versions.bun &&
		!process.versions.electron && !process.versions.deno ? process.execPath : undefined;
	const interpreter = choosePosixChristinaInterpreter(process.platform, hostNode, usableLocalNode);
	const receiptKey = randomBytes(32).toString("hex");
	const dir = fs.mkdtempSync(posixChristinaTempPrefix(tmpdir()));
	const file = (name: string) => join(dir, name);
	const cleanup = () => {
		for (const name of POSIX_CHRISTINA_STATE_FILES) {
			try { fs.unlinkSync(file(name)); } catch { /* The supervisor may have removed it. */ }
		}
		try { fs.rmdirSync(dir); } catch { /* Private result state only. */ }
	};
	let proc: ChildProcess | undefined;
	let control: ReturnType<typeof requirePosixChristinaPipes>;
	let bootstrap: string;
	try {
		bootstrap = encodePosixChristinaBootstrap(spec);
		const handshake = encodePosixChristinaHandshake(dir, receiptKey);
		// Neither the helper's argv nor its startup environment contains any
		// writer input. The small receipt handshake is sent before returning a
		// handle, independently of how long the writer bootstrap takes to send.
		proc = spawn(interpreter, [guardian], {
			cwd: spec.cwd, env: {}, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
		});
		control = requirePosixChristinaPipes(proc.stdin, proc.stdout, proc.stderr, proc.stdio?.[3], proc.stdio?.[4]);
		if (proc.pid !== undefined) {
			posixChristinaControlFd(control.force);
			if (fs.writeSync(posixChristinaControlFd(control.owner), handshake) !== handshake.length) {
				throw new Error("POSIX christina supervisor handshake was not sent.");
			}
		}
	} catch (error) {
		// No writer bootstrap was sent, so partially exposed pipes cannot start a writer.
		proc?.on("error", () => {});
		for (const pipe of new Set([proc?.stdin, proc?.stdout, proc?.stderr, ...(proc?.stdio ?? [])])) {
			pipe?.on("error", () => {});
			if (pipe && "destroy" in pipe && typeof pipe.destroy === "function") pipe.destroy();
		}
		cleanup();
		throw error;
	}
	const supervisor = proc;
	const { owner, force } = control;
	let writerPid: number | undefined;
	let authorized = false;
	let stopping = false;
	let finished = false;
	let forced = false;
	let drained = false;
	let settled = false;

	function readResult(name: "writer" | "drained") {
		return readPosixChristinaResult(file(name), name);
	}

	function confirmReceipt(): boolean | typeof POSIX_CHRISTINA_RESULT_RETRY {
		const result = readResult("drained");
		if (result === POSIX_CHRISTINA_RESULT_RETRY) return result;
		if (typeof result !== "string") return false;
		const announced = writerPid ?? readResult("writer");
		if (announced === POSIX_CHRISTINA_RESULT_RETRY) return announced;
		if (announced === null) return false;
		try {
			const pid = typeof announced === "string" ? readPosixChristinaWriter(announced, supervisor.pid) : announced;
			return matchesPosixChristinaDrain(result, supervisor.pid, pid, receiptKey);
		} catch { return false; }
	}

	function confirmed(): boolean {
		if (settled) return drained;
		const result = drained || (finished && supervisor.pid === undefined) || confirmReceipt();
		if (result === POSIX_CHRISTINA_RESULT_RETRY) return false;
		drained = result;
		if (finished) {
			// On EMFILE (including reading the writer announcement), retain both
			// files even after exit so a later caller can still authenticate them.
			settled = true;
			cleanup();
		}
		return drained;
	}

	function finish(): void {
		if (finished) return;
		finished = true;
		confirmed();
		owner.destroy();
		force.destroy();
	}

	function closeAuthorization(): void {
		stopping = true;
		owner.destroy();
	}
	owner.on("error", closeAuthorization);
	force.on("error", () => {
		stopping = true;
		force.destroy(); // Preserve the owner channel for a graceful-stop receipt.
	});
	owner.unref?.();
	force.unref?.();
	supervisor.once("exit", finish);
	supervisor.on("error", () => { if (supervisor.pid === undefined) finish(); });
	setImmediate(() => {
		if (stopping || finished || supervisor.pid === undefined) return;
		try { owner.write(bootstrap, error => { if (error) closeAuthorization(); }); }
		catch { closeAuthorization(); }
	});

	function requestStop(immediate: boolean): void {
		if (finished || drained) return;
		const first = !stopping;
		stopping = true; // Close the authorization path before touching either pipe.
		if (immediate ? forced : !first) return;
		try {
			// A distinct byte on the otherwise idle channel outruns a large
			// bootstrap and does not need the foreground JS loop to flush it.
			const sent = fs.writeSync(posixChristinaControlFd(force), immediate ? "F" : "S") === 1;
			if (sent) {
				forced ||= immediate;
				return;
			}
		} catch { /* A broken control socket is not a forced stop. */ }
		force.destroy(); // Channel loss asks only for graceful stop.
	}

	function requireDrain(): void {
		if (!confirmed()) throw new Error("POSIX christina group did not confirm live-member drain.");
	}

	return {
		proc: supervisor,
		async waitForWriter() {
			const deadline = performance.now() + 5_000;
			while (!stopping && !finished && performance.now() < deadline) {
				const announcement = readResult("writer");
				if (typeof announcement === "string") return writerPid = readPosixChristinaWriter(announcement, supervisor.pid);
				if (announcement === null) throw new Error("Invalid POSIX christina writer PID announcement.");
				await delay(pollMs);
			}
			throw new Error("POSIX christina supervisor stopped before registering a writer.");
		},
		authorizeWriter() {
			if (stopping || finished || drained || owner.destroyed || authorized || writerPid === undefined) {
				throw new Error("POSIX christina writer authorization was cancelled or no registered writer is available.");
			}
			authorized = true;
			try {
				owner.write("G", error => { if (error) closeAuthorization(); });
			} catch (error) {
				closeAuthorization();
				throw error;
			}
		},
		async stop() {
			requestStop(false);
			const deadline = performance.now() + stopMs;
			while (!confirmed() && !settled && performance.now() < deadline) await delay(pollMs);
			requireDrain();
		},
		force() {
			requestStop(true);
			const deadline = performance.now() + stopMs;
			while (!confirmed() && !settled && performance.now() < deadline) Atomics.wait(syncWait, 0, 0, pollMs);
			requireDrain();
		},
		confirmed,
	};
}
