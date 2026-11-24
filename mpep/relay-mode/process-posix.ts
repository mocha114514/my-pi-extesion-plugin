import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RelayProcessContainment, RelayProcessSpec } from "./process-containment.ts";
import {
	choosePosixRelayInterpreter,
	encodePosixRelayBootstrap,
	matchesPosixRelayDrain,
	POSIX_RELAY_STATE_FILES,
	posixRelayTempPrefix,
	readPosixRelayWriter,
	requirePosixRelayPipes,
} from "./process-posix-control.ts";

const guardian = fileURLToPath(new URL("./process-posix-guardian.mjs", import.meta.url));
const syncWait = new Int32Array(new SharedArrayBuffer(4));
const pollMs = 25;
const stopMs = 4_000;

function usableLocalNode(path: string, runningHost: boolean): string | undefined {
	try {
		const executable = fs.realpathSync(path);
		if (!fs.statSync(executable).isFile()) return;
		fs.accessSync(executable, fs.constants.X_OK);
		if (runningHost) {
			// A Node SEA still reports Node versions and cannot run a script argument.
			const sea = process.getBuiltinModule?.("node:sea");
			if (typeof process.execve === "function" && sea?.isSea?.() === false) return executable;
			return;
		}

		// Probe only built-in install locations, after resolving symlinks and
		// rejecting files or parent directories modifiable by another account.
		const uid = process.geteuid?.();
		for (let entry = executable; ; entry = dirname(entry)) {
			const stat = fs.statSync(entry);
			if ((stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) !== 0) return;
			if (dirname(entry) === entry) break;
		}
		const probe = spawnSync(executable, ["-e", [
			'if (process.release.name === "node" && !process.versions.bun && !process.versions.electron &&',
			'    !require("node:sea").isSea() && typeof process.execve === "function") process.stdout.write("relay-node");',
		].join("\n")], {
			cwd: dirname(executable), env: {}, encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 4096,
		});
		if (!probe.error && probe.status === 0 && probe.stdout === "relay-node" && !probe.stderr) return executable;
	} catch { /* Not a usable Node runtime. */ }
}

export function launchPosixRelayProcess(spec: RelayProcessSpec): RelayProcessContainment {
	const hostNode = process.release.name === "node" && !process.versions.bun &&
		!process.versions.electron && !process.versions.deno ? process.execPath : undefined;
	const interpreter = choosePosixRelayInterpreter(process.platform, hostNode, usableLocalNode);
	const receiptKey = randomBytes(32).toString("hex");
	const dir = fs.mkdtempSync(posixRelayTempPrefix(tmpdir()));
	const file = (name: string) => join(dir, name);
	const cleanup = () => {
		for (const name of POSIX_RELAY_STATE_FILES) {
			try { fs.unlinkSync(file(name)); } catch { /* The supervisor may have removed it. */ }
		}
		try { fs.rmdirSync(dir); } catch { /* Private result state only. */ }
	};
	let proc: ChildProcess | undefined;
	let control: ReturnType<typeof requirePosixRelayPipes>;
	let bootstrap: string;
	try {
		bootstrap = encodePosixRelayBootstrap(spec, dir, receiptKey);
		// Neither the helper's argv nor its startup environment contains any
		// writer input. The bootstrap and receipt key travel over the owner FD.
		proc = spawn(interpreter, [guardian], {
			cwd: spec.cwd, env: {}, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
		});
		control = requirePosixRelayPipes(proc.stdin, proc.stdout, proc.stderr, proc.stdio?.[3], proc.stdio?.[4]);
	} catch (error) {
		// No bootstrap was sent, so even partially exposed pipes cannot start a writer.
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
	let drained = false;

	function readResult(name: "writer" | "drained"): string | undefined {
		try {
			return fs.readFileSync(file(name), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	function confirmed(): boolean {
		if (drained || (finished && supervisor.pid === undefined)) return true;
		if (finished) return false;
		const result = readResult("drained");
		if (result === undefined) return false;
		const announced = writerPid ?? readResult("writer");
		const pid = typeof announced === "string" ? readPosixRelayWriter(announced, supervisor.pid) : announced;
		return drained = matchesPosixRelayDrain(result, supervisor.pid, pid, receiptKey);
	}

	function finish(): void {
		if (finished) return;
		try { confirmed(); } catch { /* Missing/corrupt receipts do not prove drain. */ }
		finished = true;
		owner.destroy();
		force.destroy();
		cleanup();
	}

	function closeAuthorization(): void {
		stopping = true;
		owner.destroy();
	}
	owner.on("error", closeAuthorization);
	force.on("error", closeAuthorization);
	owner.unref?.();
	force.unref?.();
	supervisor.once("exit", finish);
	supervisor.on("error", () => { if (supervisor.pid === undefined) finish(); });
	try {
		owner.write(bootstrap, error => { if (error) closeAuthorization(); });
	} catch (error) {
		closeAuthorization();
		force.destroy();
		throw error;
	}

	function requestStop(immediate: boolean): void {
		if (finished || drained) return;
		const first = !stopping;
		stopping = true; // Close the authorization path before touching either pipe.
		if (immediate) {
			// Closing a separate descriptor is visible to the supervisor even
			// while the foreground event loop is blocked polling the receipt.
			force.destroy();
		} else if (first) {
			try {
				owner.write("S", error => { if (error) closeAuthorization(); });
			} catch {
				closeAuthorization();
			}
		}
	}

	function requireDrain(): void {
		if (!confirmed()) throw new Error("POSIX relay group did not confirm live-member drain.");
	}

	return {
		proc: supervisor,
		async waitForWriter() {
			const deadline = performance.now() + 5_000;
			while (!stopping && !finished && performance.now() < deadline) {
				const announcement = readResult("writer");
				if (announcement !== undefined) return writerPid = readPosixRelayWriter(announcement, supervisor.pid);
				await delay(pollMs);
			}
			throw new Error("POSIX relay supervisor stopped before registering a writer.");
		},
		authorizeWriter() {
			if (stopping || finished || drained || owner.destroyed || authorized || writerPid === undefined) {
				throw new Error("POSIX relay writer authorization was cancelled or no registered writer is available.");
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
			while (!finished && !confirmed() && performance.now() < deadline) await delay(pollMs);
			requireDrain();
		},
		force() {
			requestStop(true);
			const deadline = performance.now() + stopMs;
			while (!finished && !confirmed() && performance.now() < deadline) Atomics.wait(syncWait, 0, 0, pollMs);
			requireDrain();
		},
		confirmed,
	};
}
