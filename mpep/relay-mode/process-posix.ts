import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RelayProcessContainment, RelayProcessSpec } from "./process-containment.ts";
import { readPosixProcessTable } from "./process-posix-table.mjs";

const guardian = fileURLToPath(new URL("./process-posix-guardian.mjs", import.meta.url));
const stateFiles = ["pid.tmp", "pid", "go", "stop", "force"];
const syncWait = new Int32Array(new SharedArrayBuffer(4));
const pollMs = 25;
const stopMs = 4_000;

export function launchPosixRelayProcess(spec: RelayProcessSpec): RelayProcessContainment {
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-relay-group-"));
	const file = (name: string) => join(dir, name);
	const cleanup = () => {
		for (const name of stateFiles) {
			try { fs.unlinkSync(file(name)); } catch { /* The guardian may have removed it. */ }
		}
		try { fs.rmdirSync(dir); } catch { /* Private state only. */ }
	};
	const env: NodeJS.ProcessEnv = { ...spec.env, MPEP_RELAY_POSIX_NODE_OPTIONS: spec.env.NODE_OPTIONS };
	delete env.NODE_OPTIONS; // Pi's lease preload applies to the gated writer, not the guardian.
	delete env.MPEP_RELAY_PROCESS_SCOPE;
	let proc: ChildProcess;
	try {
		proc = spawn(process.execPath, [guardian, dir, spec.command, ...spec.args], {
			cwd: spec.cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"],
		});
	} catch (error) {
		cleanup();
		throw error;
	}
	const owner = proc.stdio[3] as Socket;
	owner.on("error", () => { /* EOF is an owner-loss notification, not an RPC error. */ });
	owner.unref();
	let stopped = false;
	let finished = false;
	let forcing = false;
	let drained = false;

	function confirmed(): boolean {
		const pgid = proc.pid;
		if (drained || pgid === undefined) return true;
		// Synchronous force cannot wait for Node to deliver the exit event.
		// In either path the guardian itself must also be gone or a zombie.
		if (!finished && !forcing) return false;
		try {
			// This is a presence probe, never a signal to a possibly reused ID.
			process.kill(-pgid, 0);
		} catch (error) {
			return drained = (error as NodeJS.ErrnoException).code === "ESRCH";
		}
		// Some systems still count unreaped zombies in kill(0). Require a
		// nonempty witness in this case, not a missing or unreadable snapshot.
		const snapshot = readPosixProcessTable();
		const members = snapshot && [...snapshot.rows.values()].filter(row => row.pgid === pgid);
		return drained = !!members?.length && members.every(row => row.zombie);
	}
	const finish = () => {
		finished = true;
		confirmed();
		owner.destroy();
		cleanup();
	};
	proc.once("exit", finish);
	proc.once("error", () => { if (proc.pid === undefined) finish(); });

	function requestStop(name: "stop" | "force"): void {
		if (finished || drained) return;
		stopped = true; // Close the authorization path before publishing stop.
		forcing ||= name === "force";
		try {
			fs.writeFileSync(file(name), "", { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
			owner.destroy(); // Still ask the live group anchor to stop on EOF.
			throw error;
		}
	}
	function requireDrain(): void {
		if (!confirmed()) throw new Error("POSIX relay group did not confirm live-member drain.");
	}

	return {
		proc,
		async waitForWriter() {
			const deadline = performance.now() + 5_000;
			while (!stopped && !finished && performance.now() < deadline) {
				try {
					const raw = fs.readFileSync(file("pid"), "utf8");
					const pid = Number(raw);
					if (/^[1-9]\d{0,9}$/.test(raw) && pid <= 0x7fffffff && pid !== proc.pid) return pid;
					throw new Error("Invalid POSIX relay writer PID announcement.");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				await delay(pollMs);
			}
			throw new Error("POSIX relay guardian stopped before registering a writer.");
		},
		authorizeWriter() {
			if (stopped || finished || drained) throw new Error("POSIX relay writer authorization was cancelled.");
			fs.writeFileSync(file("go"), "", { flag: "wx" });
		},
		async stop() {
			requestStop("stop");
			const deadline = performance.now() + stopMs;
			while (!confirmed() && performance.now() < deadline) await delay(pollMs);
			requireDrain();
		},
		force() {
			requestStop("force");
			const deadline = performance.now() + stopMs;
			while (!confirmed() && performance.now() < deadline) Atomics.wait(syncWait, 0, 0, pollMs);
			requireDrain();
		},
		confirmed,
	};
}
