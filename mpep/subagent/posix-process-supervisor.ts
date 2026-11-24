import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { writerReceiptFailure, type WriterRecovery } from "./storage-recovery.ts";

// Keep the first four byte offsets in sync with posix-supervisor.c. The last
// byte versions the persistent receipt; the command byte is not a receipt.
const READY_OFFSET = 0;
const COMMAND_OFFSET = 1;
const DONE_OFFSET = 2;
const ARMED_OFFSET = 3;
const STATE_HEADER = Buffer.from([0, 0, 0, 0, 1]);
const READY = 82; // R
const DRAINED = 68; // D
const ARMED = 65; // A
const GO = 71; // G
const TERMINATE = 84; // T
const KILL = 75; // K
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

function installedSupervisor(): string {
	const arch = process.arch;
	if (arch !== "x64" && arch !== "arm64") throw new Error(`The POSIX RPC supervisor is not bundled for ${process.platform}/${arch}`);
	return fileURLToPath(new URL(`./posix-bin/${process.platform}-${arch}`, import.meta.url));
}

/** Fall back to an owner-only executable when the package lost its mode bits. */
function executableFor(installed: string, privateFile: string): string {
	try {
		fs.accessSync(installed, fs.constants.X_OK);
		return installed;
	} catch {
		fs.writeFileSync(privateFile, fs.readFileSync(installed), { flag: "wx", mode: 0o700 });
		return privateFile;
	}
}

/** libuv may fall back to weaker sync operations. This explicit barrier must not. */
export function fullSyncDarwinFile(fd: number): void {
	const installed = installedSupervisor();
	const dir = fs.mkdtempSync(join(tmpdir(), "mpep-sync-"));
	const privateFile = join(dir, "supervisor");
	try {
		execFileSync(executableFor(installed, privateFile), ["--full-sync-fd"], {
			env: {},
			stdio: ["ignore", "ignore", "pipe", fd],
		});
	} finally {
		try { fs.unlinkSync(privateFile); } catch { /* No fallback was needed. */ }
		try { fs.rmdirSync(dir); } catch { /* Do not obscure a storage failure. */ }
	}
}

export interface PosixProcessTree {
	kind: "posix-supervisor";
	token: string;
}

export function syncPosixDirectory(dir: string): void {
	const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function closeStateFd(fd: number): void {
	try { fs.closeSync(fd); } catch { /* Never obscure the original storage or shutdown error. */ }
}

function initializeState(state: string, persistent: boolean): number {
	const dir = dirname(state);
	const privateFile = persistent ? join(dir, `.receipt-${randomUUID()}.tmp`) : state;
	const fd = fs.openSync(privateFile, "wx+", 0o600);
	let linked = false;
	let initialized = false;
	try {
		fs.writeFileSync(fd, STATE_HEADER);
		if (persistent) {
			// Publish a complete inode without replacing another launch's receipt.
			// The supervisor receives this same open file only after the directory sync.
			fs.fsyncSync(fd);
			fs.linkSync(privateFile, state);
			linked = true;
		}
		fs.unlinkSync(privateFile);
		if (persistent) syncPosixDirectory(dir);
		initialized = true;
		return fd;
	} finally {
		if (!initialized) {
			closeStateFd(fd);
			try { fs.unlinkSync(privateFile); } catch { /* Private name only. */ }
			// A failed directory sync has not allowed a spawn. Roll back only our
			// own link, so retry is possible without removing a concurrent winner.
			if (linked) {
				try { fs.unlinkSync(state); } catch { /* A complete, unarmed receipt is inert. */ }
			}
		}
	}
}

const abandonedState = new FinalizationRegistry(closeStateFd);

/** Only called after proving the owner died, so no future owner write can arm this gate. */
export function recoverPosixProcessTree(receipt: string, starting: boolean): WriterRecovery {
	let fd: number;
	try {
		fd = fs.openSync(receipt, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		// No receipt can precede a fork of the RPC child. A spawned journal,
		// however, is not allowed to lose its already-created state file.
		if (starting && (error as NodeJS.ErrnoException).code === "ENOENT") return "confirmed";
		return writerReceiptFailure(error);
	}
	try {
		if (!fs.fstatSync(fd).isFile()) return "blocked";
		const bytes = Buffer.alloc(STATE_HEADER.length + 1);
		if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== STATE_HEADER.length || bytes[4] !== STATE_HEADER[4]) return "blocked";
		const [ready, command, done, armed] = bytes;
		if ((ready !== 0 && ready !== READY) || (done !== 0 && done !== DRAINED) ||
			(command !== 0 && command !== GO && command !== TERMINATE && command !== KILL)) return "blocked";
		if (done === DRAINED && ready !== READY) return "blocked";
		if (armed === 0) return command === GO ? "blocked" : "confirmed";
		if (armed !== ARMED || ready !== READY) return "blocked";
		// A valid armed gate can still publish D after owner death. Recheck it
		// without allowing takeover, even after a transient read error clears.
		if (done === 0) return "draining";
		// If the supervisor died just after pwrite rather than after fsync,
		// complete the sync here. It can only write D after containment drains.
		fs.fsyncSync(fd);
		return "confirmed";
	} catch (error) {
		return writerReceiptFailure(error);
	} finally {
		closeStateFd(fd);
	}
}

/** The native guardian, not the RPC leader or Node, owns the exit evidence. */
export class PosixProcessSupervisor {
	readonly identity: PosixProcessTree = { kind: "posix-supervisor", token: randomUUID() };
	private child: ChildProcess | undefined;
	private fd: number | undefined;
	private control: ChildProcess["stdio"][3];
	private authorized = false;
	private stopRequested = false;
	private forceRequested = false;
	private finished = false;
	private drained = false;
	private confirmed = false;

	static create(): PosixProcessSupervisor | undefined {
		return process.platform === "linux" || process.platform === "darwin" ? new PosixProcessSupervisor() : undefined;
	}

	launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, receipt?: string): ChildProcess {
		const executable = installedSupervisor();
		const resolved = resolveCommand(command, cwd, env);
		// The native supervisor restores these names only in the contained child.
		// In particular DYLD_* cannot run child-controlled code before registration.
		const supervisorEnv: NodeJS.ProcessEnv = {};
		for (const [key, value] of Object.entries(env)) {
			if (value !== undefined) supervisorEnv[`MPEP_POSIX_ENV_${key}`] = value;
		}

		const dir = fs.mkdtempSync(join(tmpdir(), "mpep-rpc-"));
		const state = receipt ?? join(dir, "state");
		const privateExecutable = join(dir, "supervisor");
		let keepExecutable = false;
		try {
			const fd = this.fd = initializeState(state, receipt !== undefined);
			const program = executableFor(executable, privateExecutable);
			const macOS = process.platform === "darwin";
			const invocation = macOS
				? [program === privateExecutable ? dir : "", "bash", "-p", "-c", 'exec -- "$@"', "mpep-rpc", resolved, ...args]
				: [resolved, resolved, ...args];
			if (macOS) supervisorEnv.MPEP_POSIX_ENV_MPEP_POSIX_GROUP_EXECUTABLE = program;
			const child = this.child = spawn(program, invocation, {
				cwd,
				// Darwin establishes its own session before READY; do not depend on
				// how Node or Bun implements detached, or start as a group leader.
				detached: !macOS,
				env: supervisorEnv,
				stdio: ["pipe", "pipe", "pipe", "pipe", fd],
			});
			keepExecutable = macOS && program === privateExecutable && child.pid !== undefined;
			this.control = child.stdio[3];
			this.control?.on("error", () => {}); // An EOF-only socket has no RPC data or responses.
			const finish = () => {
				this.finish();
				if (keepExecutable) this.cleanTemporaryExecutable(privateExecutable, dir);
			};
			child.once("exit", finish);
			child.once("error", () => { if (child.pid === undefined) finish(); });
			return child;
		} catch (error) {
			this.closeState();
			throw error;
		} finally {
			if (!keepExecutable) {
				// spawn's exec handshake has finished. Only the macOS Bash adapter
				// may need to load this path again; its native supervisor cleans it.
				this.cleanTemporaryExecutable(privateExecutable, dir);
			}
		}
	}

	async authorize(signal: AbortSignal, prepare?: (pid: number) => void, verifyRelease?: () => void): Promise<void> {
		const deadline = performance.now() + READY_MS;
		for (;;) {
			signal.throwIfAborted();
			if (this.finished || this.child?.pid === undefined || this.stopRequested || this.authorized) {
				throw new Error("POSIX RPC supervisor exited before launch authorization");
			}
			if (this.readState(READY_OFFSET) === READY) {
				// Persist the identity and arm the receipt before the independent
				// go write. The supervisor cannot fork in the prepare window.
				prepare?.(this.child.pid);
				signal.throwIfAborted();
				if (this.stopRequested) throw new Error("POSIX RPC supervisor was stopped before launch authorization");
				this.writeState(ARMED_OFFSET, "A");
				fs.fsyncSync(this.fd!);
				verifyRelease?.();
				signal.throwIfAborted();
				if (this.stopRequested) throw new Error("POSIX RPC supervisor was stopped before launch authorization");
				this.authorized = true; // A failed/ambiguous go write is not proof of no child.
				this.writeCommand("G");
				(this.control as { unref?: () => void } | undefined)?.unref?.();
				return;
			}
			if (performance.now() >= deadline) throw new Error("POSIX RPC supervisor did not register containment");
			await delay(POLL_MS, undefined, { signal });
		}
	}

	hasConfirmedExit(): boolean {
		if (this.finished && !this.authorized) this.confirmed = true;
		if (!this.confirmed && this.fd !== undefined) {
			this.drained ||= this.readState(DONE_OFFSET) === DRAINED;
			if (this.drained) {
				try { fs.fsyncSync(this.fd); } catch { return false; }
				this.confirmed = true;
				this.closeState();
			}
		}
		return this.confirmed;
	}

	private canProveExit(): boolean {
		try { return this.hasConfirmedExit(); }
		catch { return false; } // Continue cancellation despite unavailable receipt I/O.
	}

	async stop(): Promise<void> {
		if (this.canProveExit()) return;
		if (!this.stopRequested && !this.finished) {
			// Before go, EOF independently cancels the gate even if receipt I/O
			// is unavailable. Wait for its drain marker or the exact child exit.
			if (!this.authorized) this.control?.destroy();
			else this.writeCommand("T");
		}
		this.stopRequested = true;
		const deadline = performance.now() + GRACE_MS;
		while (!this.finished && !this.forceRequested && performance.now() < deadline) {
			if (this.canProveExit()) return;
			await delay(POLL_MS);
		}
		if (this.canProveExit()) return;
		this.requestForce();
		const forceDeadline = performance.now() + FORCE_MS;
		while (!this.finished && performance.now() < forceDeadline) {
			if (this.canProveExit()) return;
			await delay(POLL_MS);
		}
		if (!this.canProveExit()) throw this.exitError();
	}

	force(): void {
		if (this.canProveExit()) return;
		this.requestForce();
		if (!this.finished) {
			const deadline = performance.now() + FORCE_MS;
			do {
				if (this.canProveExit()) return;
				Atomics.wait(syncWait, 0, 0, POLL_MS);
			} while (performance.now() < deadline);
		}
		if (!this.canProveExit()) throw this.exitError();
	}

	private requestForce(): void {
		if (this.finished || this.forceRequested) return;
		if (!this.authorized) this.control?.destroy();
		// A synchronous wait may delay socket EOF in the runtime. The native
		// supervisor can still observe K without any host event-loop activity.
		try { this.writeCommand("K"); }
		catch (error) {
			if (this.authorized || !this.control?.destroyed) throw error;
			// EOF is still usable by an unarmed gate. It supplies no proof by itself.
		}
		this.stopRequested = true;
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

	private writeCommand(command: "G" | "T" | "K"): void {
		this.writeState(COMMAND_OFFSET, command);
	}

	private writeState(offset: number, value: string): void {
		if (this.fd === undefined || fs.writeSync(this.fd, Buffer.from(value), 0, 1, offset) !== 1) {
			throw new Error("Cannot write to the POSIX RPC supervisor");
		}
	}

	private finish(): void {
		this.finished = true;
		try {
			if (!this.hasConfirmedExit()) {
				// Keep the original inode open after a failed sync, including for
				// anonymous receipts, so a later check can finish the barrier.
				if (this.drained && this.fd !== undefined) {
					abandonedState.register(this, this.fd, this);
					return;
				}
			}
		} catch {
			// A transient read error can also hide a valid D. Keep the pinned inode,
			// not just its name, so the next stop attempt can verify the same launch.
			if (this.fd !== undefined) {
				abandonedState.register(this, this.fd, this);
				return;
			}
		}
		this.closeState();
	}

	private closeState(): void {
		const fd = this.fd;
		this.fd = undefined;
		if (fd !== undefined) {
			abandonedState.unregister(this);
			closeStateFd(fd);
		}
	}

	private cleanTemporaryExecutable(file: string, dir: string): void {
		try { fs.unlinkSync(file); } catch { /* Already unlinked or never created. */ }
		try { fs.rmdirSync(dir); } catch { /* Do not turn temp cleanup into a launch failure. */ }
	}
}
