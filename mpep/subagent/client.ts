/**
 * Minimal JSONL-RPC client for a resident `pi --mode rpc` subprocess.
 *
 * Modeled on pi-coding-agent's own RpcClient, but spawns through the same
 * pi-invocation detection as the CLI (handles node script / bun / compiled
 * binary installs) and supports killing the whole process tree, which matters
 * on Windows where the RPC child is itself a `node` wrapper.
 *
 * Protocol (newline-delimited JSON on stdio):
 *   request:  { id, type: "<command>", ... }
 *   response: { id, type: "response", command, success, data | error }
 *   event:    raw event objects ({ type: "agent_end", ... }) — NOT wrapped.
 *
 * Hardening notes (from review):
 *   - stdout is decoded with a persistent StringDecoder so multibyte UTF-8
 *     characters split across chunks are not corrupted;
 *   - stdin carries an error listener: a child closing stdin mid-write would
 *     otherwise raise an asynchronous EPIPE that crashes the parent;
 *   - extension UI requests default to cancellation; a scoped handler may
 *     retain deletion-approval selects until the supervising agent decides;
 *   - transport closure and OS process reaping are separate: closed pipes
 *     do not prove that all the child processes have stopped.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { resolve as resolveModule } from "import-meta-resolve";
import { setTimeout as delay } from "node:timers/promises";
import { PosixProcessSupervisor, type PosixProcessTree } from "./posix-process-supervisor.ts";
import { getSelfStartId, OwnedProcessReaper } from "./process-reaper.ts";
import { WindowsProcessJob, type WindowsProcessTree } from "./windows-process-job.ts";

export { getSelfStartId, isProcessInstanceAlive, readProcessStartId } from "./process-reaper.ts";

/** Bound a single incomplete JSONL stdout line to prevent OOM from malformed child output. */
const MAX_RPC_LINE_CHARS = 64 * 1024 * 1024;
/** Cap seen extension UI request IDs on long-lived resident children. */
const MAX_SEEN_UI_REQUESTS = 2048;
const PROMPT_FIRST_PROBE_MS = 30_000;
const PROMPT_PROBE_INTERVAL_MS = 5_000;
const PROMPT_IDLE_TIMEOUT_MS = 120_000;
const STATE_TIMEOUT_MS = 5_000;
const WINDOWS_JOB_READY = "windows-job-ready";
const MAX_PROMPT_PROBE_FAILURES = 3;

/** A negative response from Pi, not a broken connection. */
export class RpcCommandError extends Error {
	readonly command: string;

	constructor(command: string, message: string) {
		super(message);
		this.name = "RpcCommandError";
		this.command = command;
	}
}

/** Responsive but idle: the original prompt might still be inside an extension's preflight. */
export class RpcPromptUnconfirmedError extends Error {}

/** The request could not be sent, or the transport stopped answering. */
export class RpcTransportError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RpcTransportError";
	}
}

/** Loosely typed on purpose: we only read a handful of event fields. */
export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

interface PromptDispatchObserver {
	onSent(): void;
	onPreflightRejected(): void;
}

interface PendingRequest {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	observer?: PromptDispatchObserver;
}

interface RpcState {
	isStreaming?: boolean;
	isCompacting?: boolean;
	pendingMessageCount?: number;
}

export type RpcUIResponse = { value: string } | { cancelled: true };
export type RpcUIResponder = (response: RpcUIResponse) => boolean;
/** Return true only when the request has been handled or deliberately retained. */
export type RpcUIRequestHandler = (request: Record<string, unknown>, respond: RpcUIResponder) => boolean;

/**
 * Locate the current pi installation. Same strategy as the official subagent
 * example: prefer the running script (argv[1]), fall back to PATH lookups.
 */
export function getPiInvocation(extraArgs: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (process.platform === "darwin") {
		// A process-local preload (not inherited NODE_OPTIONS) keeps Pi's Bash
		// group in the registered session. Never launch unsupervised on fallback.
		const adapter = fileURLToPath(new URL("./macos-bash-group.cjs", import.meta.url));
		const nodeHost = !process.versions.bun && process.release.name === "node";
		const entry = nodeHost && currentScript && fs.existsSync(currentScript) ? currentScript :
			fileURLToPath(resolveModule("@earendil-works/pi-coding-agent/rpc-entry", import.meta.url));
		return { command: nodeHost ? process.execPath : "node", args: ["--require", adapter, entry, ...extraArgs] };
	}
	if (currentScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...extraArgs] };
	}
	if (process.platform === "win32") {
		return {
			command: path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
			args: ["/d", "/s", "/c", "pi", ...extraArgs],
		};
	}
	return { command: "pi", args: extraArgs };
}

function resolveChildAgentDir(override: string | undefined): string {
	if (override === undefined) return path.resolve(getAgentDir());
	// Pi interprets tilde and file URLs before path.resolve. Scope an explicit
	// child override to this synchronous call; never leave it in the parent env.
	const key = "PI_CODING_AGENT_DIR";
	const previous = process.env[key];
	process.env[key] = override;
	try {
		return path.resolve(getAgentDir());
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
}

interface SpawnObserver {
	/** Persist the containment token before launch; return its lease-owned receipt path. */
	beforeSpawn(tree?: WindowsProcessTree | PosixProcessTree): string | void;
	afterSpawn(pid: number): void;
	/** No OS child was created, unlike a spawned process whose status is unknown. */
	spawnFailed(): void;
}

export class RpcSubprocess {
	private proc: ChildProcess | null = null;
	private spawnObserver: SpawnObserver | undefined;
	private startup: AbortController | undefined;
	private startupRevoked = false;
	private posixSupervisor: PosixProcessSupervisor | undefined;
	private windowsJob: WindowsProcessJob | undefined;
	private buffer = "";
	private bufferScanOffset = 0;
	private stdoutDecoder = new StringDecoder("utf-8");
	private stderrDecoder = new StringDecoder("utf-8");
	private nextId = 0;
	private pending = new Map<string, PendingRequest>();
	private listeners = new Set<(event: RpcEvent) => void>();
	private exitListeners = new Set<(code: number | null) => void>();
	private uiRequestHandler: RpcUIRequestHandler | undefined;
	private seenUIRequests = new Set<string>();
	private stderrTail: string[] = [];
	private reaper: OwnedProcessReaper | undefined;
	private stopping: Promise<void> | undefined;
	private stopFailure: Error | undefined;
	private eventVersion = 0;
	private lastEventAt = 0;
	private readonly cwd: string;
	private readonly args: string[];
	private readonly env: Record<string, string> | undefined;
	private readonly assertCwd?: () => void;

	/** True while RPC is usable; use hasConfirmedExit() for OS process state. */
	alive = false;

	constructor(cwd: string, args: string[], env?: Record<string, string>, assertCwd?: () => void) {
		this.cwd = cwd;
		this.args = args;
		this.env = env;
		this.assertCwd = assertCwd;
	}

	onEvent(listener: (event: RpcEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Returns an unsubscribe function; completed runs must not accumulate. */
	onExit(listener: (code: number | null) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	/** One run owns UI delegation at a time; all unclaimed dialogs still cancel. */
	onUIRequest(handler: RpcUIRequestHandler): () => void {
		this.uiRequestHandler = handler;
		return () => {
			if (this.uiRequestHandler === handler) this.uiRequestHandler = undefined;
		};
	}

	stderrText(): string {
		const lines = this.stopFailure ? [...this.stderrTail, this.stopFailure.message] : this.stderrTail;
		return lines.join("\n");
	}

	/** Register the pool's synchronous writer journal before this client starts. */
	observeSpawn(observer: SpawnObserver): void {
		if (this.proc || this.stopping || this.spawnObserver) throw new Error("pi RPC spawn is already observed or has started");
		this.spawnObserver = observer;
	}

	/** Retirement revokes the launch gate now; process cleanup may start later. */
	revokeStartup(): void {
		this.startupRevoked = true;
		this.startup?.abort(new RpcTransportError("pi RPC startup was retired"));
	}

	async start(signal?: AbortSignal): Promise<void> {
		if (this.startupRevoked) throw new RpcTransportError("pi RPC startup was retired");
		if (this.proc || this.startup || this.stopping) throw new Error("pi RPC client has already been started or is stopping");
		signal?.throwIfAborted();
		const startup = this.startup = new AbortController();
		const cancelled = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal;
		try {
			const proc = this.spawnProcess(cancelled);
			await this.handshake(proc, cancelled);
		} catch (error) {
			const failure = cancelled.aborted ? cancelled.reason : error;
			if (this.proc) {
				try {
					await this.stopAndConfirm();
				} catch (cleanupError) {
					throw new AggregateError([failure, cleanupError], `pi RPC startup and cleanup failed: ${String(cleanupError)}`);
				}
			}
			throw failure;
		} finally {
			this.startup = undefined;
		}
	}

	private spawnProcess(signal: AbortSignal): ChildProcess {
		const invocation = getPiInvocation(this.args);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...this.env,
			PI_CODING_AGENT_DIR: resolveChildAgentDir(this.env?.PI_CODING_AGENT_DIR),
		};
		const windows = this.windowsJob = process.platform === "win32" ? new WindowsProcessJob() : undefined;
		const spec = windows ? windows.invocation(invocation.command, invocation.args, getSelfStartId() ?? "", env) : { ...invocation, env };
		const posix = this.posixSupervisor = PosixProcessSupervisor.create();
		const receipt = this.spawnObserver?.beforeSpawn(windows?.identity ?? posix?.identity);
		let proc: ChildProcess;
		try {
			windows?.setReceipt(receipt, spec.env);
			signal.throwIfAborted();
			this.assertCwd?.();
			if (posix && this.spawnObserver && !receipt) throw new Error("Missing lease-owned POSIX supervisor receipt path");
			proc = posix ? posix.launch(invocation.command, invocation.args, this.cwd, env, receipt || undefined) : spawn(spec.command, spec.args, {
				cwd: this.cwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				env: spec.env,
				windowsHide: true,
				// Isolate the POSIX session so confirmed group members can be tracked.
				detached: process.platform !== "win32",
			});
		} catch (error) {
			// spawn() can throw synchronously (e.g. invalid cwd); clear the
			// starting writer journal before any caller can begin lease recovery.
			try {
				this.spawnObserver?.spawnFailed();
			} catch (journalError) {
				throw new AggregateError([error, journalError], "pi RPC spawn and writer journal update failed");
			}
			throw error;
		}
		this.proc = proc;
		this.reaper = new OwnedProcessReaper(proc, windows, posix);
		this.alive = true;

		proc.stdout?.on("data", (chunk: Buffer) => this.handleData(this.stdoutDecoder.write(chunk)));
		proc.stderr?.on("data", (chunk: Buffer) => {
			this.stderrTail.push(this.stderrDecoder.write(chunk));
			if (this.stderrTail.length > 10) this.stderrTail.shift();
		});
		// A child closing stdin mid-write raises EPIPE asynchronously; without a
		// listener this is an unhandled error that terminates the parent.
		proc.stdin?.on("error", (cause) => {
			this.handleClose(null, new RpcTransportError(`pi RPC stdin failed: ${cause.message}`, { cause }));
		});
		proc.on("error", (cause) => {
			this.handleClose(null, new RpcTransportError(`pi RPC process error: ${cause.message}`, { cause }));
		});
		proc.on("close", (code) => this.handleClose(windows ? windows.reportExitCode(code) : code));

		// Install the error listeners first: a failed spawn can report ENOENT on
		// the next tick even after returning a child with no PID.
		if (proc.pid === undefined) this.spawnObserver?.spawnFailed();
		else if (!windows && !posix) this.spawnObserver?.afterSpawn(proc.pid);
		return proc;
	}

	private async handshake(proc: ChildProcess, signal: AbortSignal): Promise<void> {
		if (this.windowsJob && proc.pid !== undefined) {
			const ready = new Promise((resolve, reject) => {
				this.pending.set(WINDOWS_JOB_READY, { command: WINDOWS_JOB_READY, resolve, reject });
			});
			const supervisorPid = await this.boundRequest(WINDOWS_JOB_READY, ready, 15_000, false, signal) as number;
			signal.throwIfAborted();
			if (!this.alive) throw new RpcTransportError("Windows RPC supervisor closed during startup");
			// The spawned PID is only the bootstrap wrapper. Journal the real
			// supervisor while it is still waiting for launch authorization.
			this.spawnObserver?.afterSpawn(supervisorPid);
			signal.throwIfAborted();
			this.windowsJob.authorize(proc);
		}
		// Journal the registered supervisor while its native gate is still closed.
		if (this.posixSupervisor) {
			await this.posixSupervisor.authorize(signal, (pid) => this.spawnObserver?.afterSpawn(pid));
		}
		// Keep handles referenced until a real RPC reply. A headless host must
		// not exit mid-handshake, but a resident child must not hold it open later.
		const deadline = Date.now() + 60_000;
		for (;;) {
			try {
				await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, signal);
				signal.throwIfAborted();
				if (!this.alive) throw new RpcTransportError("pi RPC connection closed during startup");
				this.reaper?.capture();
				proc.unref();
				for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
					(stream as unknown as { unref?: () => void } | null)?.unref?.();
				}
				return;
			} catch (error) {
				signal.throwIfAborted();
				if (!this.alive || Date.now() >= deadline) throw error;
				await delay(250, undefined, { signal });
			}
		}
	}

	private handleClose(code: number | null, customError?: Error): void {
		if (!this.alive) return;
		this.alive = false;
		if (!this.stopping) this.reaper?.capture();
		this.uiRequestHandler = undefined;
		this.seenUIRequests.clear();
		const error = customError ?? new RpcTransportError(`pi RPC process exited (code ${code}). ${this.stderrText()}`.trim());
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
		const listeners = [...this.exitListeners];
		this.exitListeners.clear();
		for (const listener of listeners) {
			try {
				listener(code);
			} catch (cause) {
				// A user callback must not prevent other callbacks or OS teardown.
				process.emitWarning(`pi RPC exit listener failed: ${String(cause)}`);
			}
		}
	}

	private handleData(data: string): void {
		if (!this.alive) return;
		this.buffer += data;
		while (this.alive) {
			const newline = this.buffer.indexOf("\n", this.bufferScanOffset);
			if (newline < 0) {
				if (this.buffer.length > MAX_RPC_LINE_CHARS) {
					this.buffer = "";
					this.bufferScanOffset = 0;
					const protocolError = new RpcTransportError(
						`pi RPC protocol error: stdout frame exceeded ${MAX_RPC_LINE_CHARS} characters without newline.`,
					);
					this.handleClose(null, protocolError);
					this.kill();
					return;
				}
				this.bufferScanOffset = this.buffer.length;
				return;
			}
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			this.bufferScanOffset = 0;
			if (line) this.handleLine(line);
		}
	}

	private handleLine(line: string): void {
		const supervisorPid = this.windowsJob?.readReadyPid(line);
		if (supervisorPid !== undefined) {
			const ready = this.pending.get(WINDOWS_JOB_READY);
			this.pending.delete(WINDOWS_JOB_READY);
			ready?.resolve(supervisorPid);
			return;
		}
		if (this.windowsJob?.recordExitLine(line)) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const message = parsed as Record<string, unknown>;

		if (message.type === "response") {
			const id = typeof message.id === "string" ? message.id : "";
			const entry = this.pending.get(id);
			if (!entry || typeof message.success !== "boolean" ||
				(message.command !== undefined && message.command !== entry.command)) return;
			this.pending.delete(id);
			if (message.success) {
				// A reply can establish dispatch before the local stream callback fires.
				entry.observer?.onSent();
				entry.resolve(message.data);
			} else {
				entry.observer?.onPreflightRejected();
				entry.reject(new RpcCommandError(entry.command, typeof message.error === "string" ? message.error : "RPC command failed"));
			}
			return;
		}

		// Only the current run's scoped handler may retain a dialog. Responses
		// are single-use and bound to this exact process, including after teardown.
		if (message.type === "extension_ui_request" && typeof message.id === "string") {
			if (this.seenUIRequests.has(message.id)) return;
			if (this.seenUIRequests.size >= MAX_SEEN_UI_REQUESTS) {
				const oldest = this.seenUIRequests.values().next().value;
				if (oldest !== undefined) this.seenUIRequests.delete(oldest);
			}
			this.seenUIRequests.add(message.id);
			this.noteEvent();
			const proc = this.proc;
			let answered = false;
			const respond: RpcUIResponder = (response) => {
				if (answered || !this.alive || !proc?.stdin || this.proc !== proc ||
					proc.stdin.destroyed || proc.stdin.writableEnded) return false;
				answered = true;
				try {
					proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: message.id, ...response })}\n`);
					return true;
				} catch {
					// Child is dying; its close handler reports the failure.
					return false;
				}
			};
			try {
				if (this.uiRequestHandler?.(message, respond)) return;
			} catch {
				// A failed delegate must never turn an unrelated dialog into a hang.
			}
			respond({ cancelled: true });
			return;
		}

		// Everything else is a session event emitted as-is ({ type: "agent_end", ... }).
		if (typeof message.type === "string") {
			this.noteEvent();
			const event = message as unknown as RpcEvent;
			for (const listener of this.listeners) listener(event);
		}
	}

	private noteEvent(): void {
		this.eventVersion++;
		this.lastEventAt = performance.now();
	}

	/** Send a command and wait for its response (matched by id). */
	send(command: Record<string, unknown>): Promise<unknown> {
		return this.sendInternal(command).promise;
	}

	private sendInternal(command: Record<string, unknown>, observer?: PromptDispatchObserver): { id: string; promise: Promise<unknown> } {
		const stdin = this.proc?.stdin;
		if (!stdin || !this.alive || stdin.destroyed || stdin.writableEnded) {
			return { id: "", promise: Promise.reject(new RpcTransportError("pi RPC process is not running")) };
		}
		const id = `req-${++this.nextId}`;
		const type = typeof command.type === "string" ? command.type : "unknown";
		const promise = new Promise((resolve, reject) => {
			const pending = { command: type, resolve, reject, observer };
			this.pending.set(id, pending);
			const onWriteError = (cause: unknown) => {
				this.pending.delete(id);
				const detail = cause instanceof Error ? cause.message : String(cause);
				reject(new RpcTransportError(`pi RPC write failed for ${type}: ${detail}`, { cause }));
			};
			try {
				stdin.write(`${JSON.stringify({ ...command, id })}\n`, (error) => {
					if (error) onWriteError(error);
					// Merely queuing a write is not dispatch: a closed pipe can still report EPIPE.
					else if (this.pending.get(id) === pending) observer?.onSent();
				});
			} catch (error) {
				onWriteError(error);
			}
		});
		return { id, promise };
	}

	private failRequest(id: string, error: Error): void {
		const entry = this.pending.get(id);
		this.pending.delete(id);
		entry?.reject(error);
	}

	/** A timed-out or abandoned probe never leaves a pending request behind. */
	private sendWithTimeout(command: Record<string, unknown>, ms: number, unrefTimer = true, signal?: AbortSignal): Promise<unknown> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		const { id, promise } = this.sendInternal(command);
		return id ? this.boundRequest(id, promise, ms, unrefTimer, signal) : promise;
	}

	private boundRequest(id: string, promise: Promise<unknown>, ms: number, unrefTimer: boolean, signal?: AbortSignal): Promise<unknown> {
		const timer = setTimeout(() => {
			this.failRequest(id, new RpcTransportError(`RPC command timed out after ${ms}ms`));
		}, ms);
		if (unrefTimer) timer.unref();
		const onAbort = () => this.failRequest(id, new RpcTransportError("RPC state probe was abandoned"));
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		return promise.finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		});
	}

	/**
	 * Pi responds after preflight, not when it reads the prompt. Keep waiting
	 * for the authoritative response while events or busy state show progress.
	 * An idle state reply proves the transport works, not that the prompt ran.
	 */
	prompt(message: string, observer?: PromptDispatchObserver): Promise<unknown> {
		const { id, promise } = this.sendInternal({ type: "prompt", message, streamingBehavior: "followUp" }, observer);
		if (!id) return promise;
		const cancellation = new AbortController();
		let lastProgressAt = performance.now();
		let seenEvents = this.eventVersion;
		let failures = 0;
		const observeEvents = () => {
			if (seenEvents === this.eventVersion) return false;
			seenEvents = this.eventVersion;
			lastProgressAt = Math.max(lastProgressAt, this.lastEventAt);
			failures = 0;
			return true;
		};
		const probe = async () => {
			if (!this.pending.has(id)) return;
			const recentEvent = observeEvents();
			try {
				const state = await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, cancellation.signal) as RpcState | undefined;
				if (!state || (typeof state.isStreaming !== "boolean" && typeof state.isCompacting !== "boolean" &&
					typeof state.pendingMessageCount !== "number")) throw new RpcTransportError("Invalid RPC state response");
				failures = 0;
				if (state.isStreaming === true || state.isCompacting === true || (state.pendingMessageCount ?? 0) > 0) {
					lastProgressAt = performance.now();
				}
			} catch (cause) {
				if (!this.pending.has(id)) return;
				const eventDuringProbe = observeEvents();
				if (!recentEvent && !eventDuringProbe && ++failures >= MAX_PROMPT_PROBE_FAILURES) {
					this.failRequest(id, new RpcTransportError("pi RPC stopped answering while accepting a prompt", { cause }));
					return;
				}
			}
			if (!this.pending.has(id)) return;
			observeEvents();
			if (performance.now() - lastProgressAt >= PROMPT_IDLE_TIMEOUT_MS) {
				this.failRequest(id, new RpcPromptUnconfirmedError("Prompt not confirmed after 120s without activity; no new task will be sent on this connection."));
				return;
			}
			timer = setTimeout(() => void probe(), PROMPT_PROBE_INTERVAL_MS);
		};
		let timer = setTimeout(() => void probe(), PROMPT_FIRST_PROBE_MS);
		return promise.finally(() => {
			clearTimeout(timer);
			cancellation.abort();
		});
	}

	/** A supervising caller must not mistake a rejected RPC command for a successful abort. */
	abort(): Promise<unknown> {
		return this.send({ type: "abort" });
	}

	/** Live session state (isStreaming/isCompacting/pendingMessageCount).
	 * Used after agent_settled to confirm the child is TRULY idle: 0.85.x runs
	 * auto-compaction asynchronously after settle, and a compaction-resumed run
	 * would otherwise look like fresh output arriving after delivery.
	 * Bounded: a child whose event loop is stalled must not hang the probe. */
	async getState(): Promise<RpcState> {
		return await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS) as RpcState;
	}

	hasConfirmedExit(): boolean {
		return this.reaper?.hasConfirmedExit() ?? true;
	}

	/** Close RPC immediately, then wait for verified OS cleanup. Failure rejects. */
	async stopAndConfirm(): Promise<void> {
		if (!this.stopping) {
			const reaper = this.reaper;
			reaper?.capture();
			if (process.platform !== "win32" && this.alive) void this.abort().catch(() => undefined);
			// Publish the operation before notifying exit listeners, which may
			// themselves request teardown. A later stream close cannot cancel it.
			this.stopping = Promise.resolve().then(() => reaper?.stop()).then(
				() => { this.stopFailure = undefined; },
				(error: unknown) => { throw this.recordStopFailure(error); },
			).finally(() => { this.stopping = undefined; });
			this.startup?.abort(new RpcTransportError("pi RPC startup was stopped"));
			this.handleClose(null);
		}
		return this.stopping;
	}

	private recordStopFailure(cause: unknown): Error {
		const detail = cause instanceof Error ? cause.message : String(cause);
		return this.stopFailure = new Error(`pi RPC process cleanup failed: ${detail}`, { cause });
	}

	/** Compatibility for callbacks that cannot await; use stopAndConfirm() when possible. */
	kill(): void {
		if (this.stopping) return;
		void this.stopAndConfirm().catch((error: Error) => process.emitWarning(error));
	}

	/** Force and confirm during shutdown. Returns an Error on failure, without
	 * throwing through legacy exit callbacks; the error is also in stderrText(). */
	killSync(): Error | undefined {
		this.startup?.abort(new RpcTransportError("pi RPC startup was stopped"));
		try {
			this.reaper?.force();
			this.stopFailure = undefined;
		} catch (error) {
			this.recordStopFailure(error);
		}
		const failure = this.stopFailure;
		this.handleClose(null);
		return failure;
	}
}
