import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const READY_OFFSET = 0;
const COMMAND_OFFSET = 1;
const DONE_OFFSET = 2;
const POLL_MS = 30;
const READY_MS = 5_000;
const GRACE_MS = 2_000;
const FORCE_MS = 2_000;
const syncWait = new Int32Array(new SharedArrayBuffer(4));

function resolveCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
	if (command.includes("/")) return resolve(cwd, command);
	for (const entry of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
		const candidate = resolve(cwd, entry, command);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch { /* Continue searching the effective PATH. */ }
	}
	throw new Error(`Cannot find the POSIX RPC command: ${command}`);
}

/** The native guardian, not the RPC leader or Node, owns the exit evidence. */
export class PosixProcessSupervisor {
	private child: ChildProcess | undefined;
	private fd: number | undefined;
	private control: ChildProcess["stdio"][3];
	private authorized = false;
	private forceRequested = false;
	private finished = false;
	private confirmed = false;

	static create(): PosixProcessSupervisor | undefined {
		return process.platform === "linux" || process.platform === "darwin" ? new PosixProcessSupervisor() : undefined;
	}

	launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
		const arch = process.arch;
		if (arch !== "x64" && arch !== "arm64") throw new Error(`The POSIX RPC supervisor is not bundled for ${process.platform}/${arch}`);
		const executable = fileURLToPath(new URL(`./posix-bin/${process.platform}-${arch}`, import.meta.url));
		const resolved = resolveCommand(command, cwd, env);
		// The native supervisor restores these names only in the contained child.
		// In particular DYLD_* cannot run child-controlled code before registration.
		const supervisorEnv: NodeJS.ProcessEnv = {};
		for (const [key, value] of Object.entries(env)) {
			if (value !== undefined) supervisorEnv[`MPEP_POSIX_ENV_${key}`] = value;
		}

		const dir = fs.mkdtempSync(join(tmpdir(), "mpep-rpc-"));
		const state = join(dir, "state");
		const privateExecutable = join(dir, "supervisor");
		let keepExecutable = false;
		try {
			const fd = this.fd = fs.openSync(state, "wx+", 0o600);
			fs.unlinkSync(state); // Only the two open descriptors retain it, even on owner crash.
			let program = executable;
			try {
				fs.accessSync(executable, fs.constants.X_OK);
			} catch {
				// Package installers and ZIP archives may discard executable bits.
				// Never modify the installed plugin (it may also be read-only).
				fs.writeFileSync(privateExecutable, fs.readFileSync(executable), { flag: "wx", mode: 0o700 });
				program = privateExecutable;
			}
			const macOS = process.platform === "darwin";
			const invocation = macOS
				? [program === privateExecutable ? dir : "", "bash", "-p", "-c", 'exec -- "$@"', "mpep-rpc", resolved, ...args]
				: [resolved, resolved, ...args];
			if (macOS) supervisorEnv.MPEP_POSIX_ENV_MPEP_POSIX_GROUP_EXECUTABLE = program;
			const child = this.child = spawn(program, invocation, {
				cwd,
				detached: true,
				env: supervisorEnv,
				stdio: ["pipe", "pipe", "pipe", "pipe", fd],
			});
			keepExecutable = macOS && program === privateExecutable && child.pid !== undefined;
			this.control = child.stdio[3];
			this.control?.on("error", () => {}); // An EOF-only socket has no RPC data or responses.
			child.once("exit", () => this.finish());
			child.once("error", () => { if (child.pid === undefined) this.finish(); });
			return child;
		} catch (error) {
			this.closeState();
			throw error;
		} finally {
			if (!keepExecutable) {
				// spawn's exec handshake has finished. Only the macOS Bash adapter
				// may need to load this path again; its native supervisor cleans it.
				for (const file of [state, privateExecutable]) {
					try { fs.unlinkSync(file); } catch { /* Already unlinked or never created. */ }
				}
				try { fs.rmdirSync(dir); } catch { /* Do not turn temp cleanup into a launch failure. */ }
			}
		}
	}

	async authorize(signal: AbortSignal): Promise<void> {
		const deadline = performance.now() + READY_MS;
		for (;;) {
			signal.throwIfAborted();
			if (this.finished || this.child?.pid === undefined || this.forceRequested) {
				throw new Error("POSIX RPC supervisor exited before launch authorization");
			}
			if (this.readState(READY_OFFSET) === 82) { // 'R': subreaper/session registered.
				this.writeCommand("A");
				this.authorized = true;
				(this.control as { unref?: () => void } | undefined)?.unref?.();
				return;
			}
			if (performance.now() >= deadline) throw new Error("POSIX RPC supervisor did not register containment");
			await delay(POLL_MS, undefined, { signal });
		}
	}

	hasConfirmedExit(): boolean {
		if (!this.confirmed && this.readState(DONE_OFFSET) === 68) { // 'D': containment emptied.
			this.confirmed = true;
			this.closeState();
		}
		return this.confirmed;
	}

	async stop(): Promise<void> {
		if (this.hasConfirmedExit()) return;
		if (!this.forceRequested && !this.finished) this.writeCommand("T");
		const deadline = performance.now() + GRACE_MS;
		while (!this.finished && !this.forceRequested && performance.now() < deadline) {
			if (this.hasConfirmedExit()) return;
			await delay(POLL_MS);
		}
		if (this.hasConfirmedExit()) return;
		this.requestForce();
		const forceDeadline = performance.now() + FORCE_MS;
		while (!this.finished && performance.now() < forceDeadline) {
			if (this.hasConfirmedExit()) return;
			await delay(POLL_MS);
		}
		if (!this.hasConfirmedExit()) throw this.exitError();
	}

	force(): void {
		if (this.hasConfirmedExit()) return;
		this.requestForce();
		if (!this.finished) {
			const deadline = performance.now() + FORCE_MS;
			do {
				if (this.hasConfirmedExit()) return;
				Atomics.wait(syncWait, 0, 0, POLL_MS);
			} while (performance.now() < deadline);
		}
		if (!this.hasConfirmedExit()) throw this.exitError();
	}

	private requestForce(): void {
		if (this.finished || this.forceRequested) return;
		this.writeCommand("K");
		this.forceRequested = true;
	}

	private exitError(): Error {
		return new Error(`Cannot confirm POSIX RPC containment exited (supervisor PID ${this.child?.pid})`);
	}

	private readState(offset: number): number | undefined {
		if (this.fd === undefined) return undefined;
		const byte = Buffer.allocUnsafe(1);
		return fs.readSync(this.fd, byte, 0, 1, offset) === 1 ? byte[0] : undefined;
	}

	private writeCommand(command: "A" | "T" | "K"): void {
		if (this.fd === undefined || fs.writeSync(this.fd, Buffer.from(command), 0, 1, COMMAND_OFFSET) !== 1) {
			throw new Error("Cannot write to the POSIX RPC supervisor");
		}
	}

	private finish(): void {
		this.finished = true;
		try {
			// If the gate was never released, even a failed helper cannot have started Pi.
			if (!this.hasConfirmedExit() && !this.authorized) this.confirmed = true;
		} catch { /* A failed receipt read does not establish successful cleanup. */ }
		this.closeState();
	}

	private closeState(): void {
		const fd = this.fd;
		this.fd = undefined;
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* The file has no persistent name. */ }
		}
	}
}
