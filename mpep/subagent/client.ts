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

import { getAgentDir, type RpcResponse, type RpcSessionState } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getPiInvocation } from "./pi-invocation.ts";
import { COMMAND_WORK_EVENT, framePrompt, readCommandWork } from "./command-work.ts";
export { getPiInvocation, isStandalonePi } from "./pi-invocation.ts";
import { setTimeout as delay } from "node:timers/promises";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { CHILD_CAPABILITY_ENV, CHILD_CAPABILITY_NOTICE, type ChildCapabilities } from "./extension-guard.ts";
import { MCP_DIAGNOSTICS, MCP_DIAGNOSTIC_NOTICE, MCP_SERVERS_ENV, readMcpNames, type McpDiagnostic } from "./mcp.ts";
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
const PROMPT_FORWARD_EVENTS = new Set([
	"agent_start", "agent_end", "agent_settled", "turn_start", "turn_end",
	"message_start", "message_update", "message_end",
	"tool_execution_start", "tool_execution_update", "tool_execution_end",
	"auto_retry_start", "auto_retry_end", "compaction_start", "compaction_end",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start", "summarization_retry_finished",
]);

/** A negative response from Pi, not a broken connection. */
export class RpcCommandError extends Error {
	readonly command: string;

	constructor(command: string, message: string) {
		super(message);
		this.name = "RpcCommandError";
		this.command = command;
	}
}

/** Responsive, but no reply or run start established that the prompt was accepted. */
export class RpcPromptUnconfirmedError extends Error {}

export interface RpcExpectedSession {
	id: string;
	/** Absolute path passed to --session, when reopening already selected history. */
	file?: string;
}

/** A different session is not a startup delay or a retryable state-probe failure. */
export class RpcSessionMismatchError extends Error {
	constructor(field: "sessionId" | "sessionFile", expected: string, received: unknown) {
		const actual = typeof received === "string" ? JSON.stringify(received) : "<missing or invalid>";
		super(`pi RPC ${field} mismatch: expected ${JSON.stringify(expected)}, received ${actual}`);
		this.name = "RpcSessionMismatchError";
	}
}

function assertSession(state: unknown, expected: RpcExpectedSession): void {
	const { sessionId, sessionFile } = (state ?? {}) as RpcState;
	if (sessionId !== expected.id) throw new RpcSessionMismatchError("sessionId", expected.id, sessionId);
	if (expected.file !== undefined && (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) ||
		path.normalize(sessionFile) !== path.normalize(expected.file))) {
		// Match the selected path, not an alias or a different same-ID history file.
		throw new RpcSessionMismatchError("sessionFile", expected.file, sessionFile);
	}
}

/** The request could not be sent, or the transport stopped answering. */
export class RpcTransportError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RpcTransportError";
	}
}

class RpcProtocolError extends RpcTransportError {}

/** Loosely typed on purpose: we only read a handful of event fields. */
export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

interface PromptDispatchObserver {
	promptId?: string;
	onSent(): void;
	onPreflightRejected(): void;
}

interface PendingRequest {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	observer?: PromptDispatchObserver;
}

type RpcState = Pick<RpcSessionState, "sessionId" | "sessionFile" | "isStreaming" | "isCompacting" | "pendingMessageCount">;
type PromptReceipt = Extract<RpcResponse, { command: "prompt"; success: true }>["data"];

function requireRunState(state: unknown): RpcState {
	if (!state || typeof state !== "object") throw new RpcTransportError("Invalid RPC state response");
	const { isStreaming, isCompacting, pendingMessageCount } = state as RpcState;
	if (typeof isStreaming !== "boolean" || typeof isCompacting !== "boolean" ||
		!Number.isSafeInteger(pendingMessageCount) || pendingMessageCount < 0) {
		throw new RpcTransportError("Invalid RPC state response");
	}
	return state as RpcState;
}

function requirePromptReceipt(data: unknown): PromptReceipt {
	const disposition = (data as Partial<PromptReceipt> | null | undefined)?.disposition;
	if (disposition !== "started" && disposition !== "queued" && disposition !== "handled") {
		throw new RpcTransportError("Invalid RPC prompt response: expected a prompt disposition");
	}
	return { disposition };
}

export type RpcUIResponse = { value: string } | { cancelled: true };
export type RpcUIResponder = (response: RpcUIResponse) => boolean;
/** Return true only when the request has been handled or deliberately retained. */
export type RpcUIRequestHandler = (request: Record<string, unknown>, respond: RpcUIResponder) => boolean;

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
	private rpcInputReleased = false;
	private assertInitialPrompt?: () => void;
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
	private forwardEventVersion = 0;
	private lastForwardEventAt = 0;
	private runStartVersion = 0;
	private activePromptId: string | undefined;
	private capabilityToken: string | undefined;
	private capabilityGeneration = 0;
	private childCapabilities: ChildCapabilities | undefined;
	private readonly requiresMcp: boolean;
	private readonly mcpDiagnosticCodes = new Set<McpDiagnostic>();
	private readonly cwd: string;
	private readonly args: string[];
	private readonly env: Record<string, string> | undefined;
	private assertSpawnInputs?: () => void;
	private readonly expectedSession?: RpcExpectedSession;

	/** True while RPC is usable; use hasConfirmedExit() for OS process state. */
	alive = false;

	constructor(cwd: string, args: string[], env?: Record<string, string>, assertSpawnInputs?: () => void, expectedSession?: RpcExpectedSession) {
		this.cwd = cwd;
		this.args = args;
		this.env = env;
		this.requiresMcp = readMcpNames(env?.[MCP_SERVERS_ENV]).length > 0;
		this.assertSpawnInputs = assertSpawnInputs;
		this.assertInitialPrompt = expectedSession?.file ? assertSpawnInputs : undefined;
		this.expectedSession = expectedSession && { ...expectedSession };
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

	mcpDiagnostics(): string[] {
		return [...this.mcpDiagnosticCodes].map((code) => MCP_DIAGNOSTICS[code]);
	}

	stderrText(): string {
		const lines = [...this.stderrTail, ...this.mcpDiagnostics()];
		if (this.stopFailure) lines.push(this.stopFailure.message);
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
		if (invocation.controlledBun) {
			// Keep runtime options under the same control as the explicitly supplied bunfig.
			for (const name of Object.keys(env)) {
				const key = name.toUpperCase();
				if (key === "BUN_OPTIONS" || key === "NODE_OPTIONS") delete env[name];
			}
		}
		// Private per-launch notices, never an ancestor's inherited protocol.
		delete env[CHILD_CAPABILITY_ENV];
		delete env.MPEP_POSIX_BASH_ADAPTER_TOKEN;
		if (this.env?.[DELETE_GUARD_CHILD_ENV] || invocation.requiresBashAdapter) {
			const token = `${invocation.requiresBashAdapter ? "mac" : "guard"}:${randomUUID()}`;
			this.capabilityToken = env[CHILD_CAPABILITY_ENV] = token;
			if (invocation.requiresBashAdapter) env.MPEP_POSIX_BASH_ADAPTER_TOKEN = token;
		}
		const windows = this.windowsJob = process.platform === "win32" ? new WindowsProcessJob() : undefined;
		const spec = windows ? windows.invocation(invocation.command, invocation.args, getSelfStartId() ?? "", env) : { ...invocation, env };
		const posix = this.posixSupervisor = PosixProcessSupervisor.create();
		const receipt = this.spawnObserver?.beforeSpawn(windows?.identity ?? posix?.identity);
		let proc: ChildProcess;
		try {
			windows?.setReceipt(receipt, spec.env);
			signal.throwIfAborted();
			this.assertSpawnInputs?.();
			signal.throwIfAborted();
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
		else if (!windows && !posix) {
			this.rpcInputReleased = true;
			this.spawnObserver?.afterSpawn(proc.pid);
		}
		return proc;
	}

	private async handshake(proc: ChildProcess, signal: AbortSignal): Promise<void> {
		const verifyRelease = () => {
			signal.throwIfAborted();
			if (!this.alive) throw new RpcTransportError("pi RPC supervisor closed during startup");
			this.assertSpawnInputs?.();
			signal.throwIfAborted();
		};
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
			verifyRelease();
			this.windowsJob.authorize(proc);
			this.rpcInputReleased = true;
		}
		// Journal the registered supervisor while its native gate is still closed.
		if (this.posixSupervisor) {
			await this.posixSupervisor.authorize(signal, (pid) => this.spawnObserver?.afterSpawn(pid), verifyRelease);
			this.rpcInputReleased = true;
		}
		this.assertSpawnInputs = undefined;
		// Keep handles referenced until a real RPC reply. A headless host must
		// not exit mid-handshake, but a resident child must not hold it open later.
		const deadline = Date.now() + 60_000;
		let state: unknown;
		for (;;) {
			try {
				state = await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, signal);
				break;
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof RpcProtocolError || !this.alive || Date.now() >= deadline) throw error;
				await delay(250, undefined, { signal });
			}
		}
		signal.throwIfAborted();
		if (!this.alive) throw new RpcTransportError("pi RPC connection closed during startup");
		// Validate the first successful state reply, before publishing a usable client.
		requireRunState(state);
		if (this.expectedSession) assertSession(state, this.expectedSession);
		this.assertReadyCapabilities();
		this.reaper?.capture();
		proc.unref();
		for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
			(stream as unknown as { unref?: () => void } | null)?.unref?.();
		}
	}

	private handleClose(code: number | null, customError?: Error): void {
		if (!this.alive) return;
		this.alive = false;
		this.childCapabilities = undefined;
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

	private assertReadyCapabilities(): void {
		if (this.capabilityToken && !this.childCapabilities) {
			throw new RpcTransportError("Pi did not confirm its current subagent extension capabilities");
		}
	}

	private handleCapabilityNotice(text: unknown): boolean {
		if (!this.capabilityToken || typeof text !== "string") return false;
		const prefix = `${CHILD_CAPABILITY_NOTICE}${this.capabilityToken}:`;
		if (!text.startsWith(prefix)) return false;
		try {
			const { phase, generation, guard, bash, mcp } = JSON.parse(text.slice(prefix.length)) as {
				phase: unknown; generation: unknown; guard?: unknown; bash?: ChildCapabilities["bash"]; mcp?: unknown;
			};
			if (phase === "loading" && generation === this.capabilityGeneration + 1) {
				this.capabilityGeneration = generation;
				this.childCapabilities = undefined;
				return true;
			}
			const validBash = this.capabilityToken.startsWith("mac:")
				? bash && ["managed-local", "external", "unavailable"].includes(bash.tool) &&
					["managed-local", "external", "extension-hook"].includes(bash.user)
				: bash === null;
			if (phase === "ready" && this.capabilityGeneration > 0 && generation === this.capabilityGeneration &&
				!this.childCapabilities && (guard === "registered" || guard === "disabled") && validBash &&
				mcp === (this.requiresMcp ? "filtered" : undefined)) {
				this.childCapabilities = { guard, bash: bash ?? null, ...(mcp === "filtered" ? { mcp } : {}) };
				return true;
			}
		} catch { /* An invalid capability frame cannot leave an older readiness valid. */ }
		this.handleClose(null, new RpcTransportError("Pi reported invalid subagent extension capabilities"));
		this.kill();
		return true;
	}

	private handleMcpDiagnostic(text: unknown): boolean {
		if (!this.capabilityToken || typeof text !== "string") return false;
		const prefix = `${MCP_DIAGNOSTIC_NOTICE}${this.capabilityToken}:`;
		if (!text.startsWith(prefix)) return false;
		// Bound parsing as well as storage. Only known codes are kept, once per child.
		const payload = text.slice(prefix.length, prefix.length + 65);
		if (!this.requiresMcp || this.capabilityGeneration === 0 || payload.length > 64) return true;
		try {
			const row: unknown = JSON.parse(payload);
			if (Array.isArray(row) && row.length === 2 && row[0] === this.capabilityGeneration &&
				typeof row[1] === "string" && Object.hasOwn(MCP_DIAGNOSTICS, row[1])) {
				this.mcpDiagnosticCodes.add(row[1] as McpDiagnostic);
			}
		} catch { /* A malformed diagnostic is neither logged nor surfaced. */ }
		return true;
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
		// Command-work events are synthesized only from this launch's private notice.
		if (message.type === COMMAND_WORK_EVENT) return;

		if (message.type === "response") {
			const id = typeof message.id === "string" ? message.id : "";
			const entry = this.pending.get(id);
			if (!entry) return;
			if (typeof message.success !== "boolean" || message.command !== entry.command) {
				this.failRequest(id, new RpcProtocolError(`Invalid RPC response for ${entry.command}: expected matching command and boolean success`));
				return;
			}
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
			if (message.method === "notify") {
				if (this.handleCapabilityNotice(message.message) || this.handleMcpDiagnostic(message.message)) return;
				const work = readCommandWork(this.capabilityToken, message.message);
				if (work) {
					// Old async callbacks must not affect the next request's preflight watchdog.
					if (work.promptId === this.activePromptId) {
						if (work.pending) this.runStartVersion++;
						for (const listener of this.listeners) listener({ type: COMMAND_WORK_EVENT, ...work });
					}
					return;
				}
			}
			if (this.seenUIRequests.has(message.id)) return;
			if (this.seenUIRequests.size >= MAX_SEEN_UI_REQUESTS) {
				const oldest = this.seenUIRequests.values().next().value;
				if (oldest !== undefined) this.seenUIRequests.delete(oldest);
			}
			this.seenUIRequests.add(message.id);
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
			if (message.type === "agent_start" || message.type === "turn_start") this.runStartVersion++;
			if (PROMPT_FORWARD_EVENTS.has(message.type)) {
				this.forwardEventVersion++;
				this.lastForwardEventAt = performance.now();
			}
			const event = message as unknown as RpcEvent;
			for (const listener of this.listeners) listener(event);
		}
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
		if (!this.rpcInputReleased && (this.windowsJob || this.posixSupervisor)) {
			return { id: "", promise: Promise.reject(new RpcTransportError("pi RPC launch has not been authorized")) };
		}
		const type = typeof command.type === "string" ? command.type : "unknown";
		// Liveness probes and cancellation still work while reload invalidates
		// the previous generation. No new dispatch may use its readiness.
		if (type !== "get_state" && type !== "abort" && type !== "abort_bash") {
			try { this.assertReadyCapabilities(); }
			catch (error) { return { id: "", promise: Promise.reject(error) }; }
		}
		if (type === "prompt" && this.assertInitialPrompt) {
			try { this.assertInitialPrompt(); }
			catch (cause) {
				const detail = cause instanceof Error ? cause.message : String(cause);
				return { id: "", promise: Promise.reject(new RpcTransportError(`Cold continuation changed before its first prompt: ${detail}`, { cause })) };
			}
			this.assertInitialPrompt = undefined;
		}
		const id = `req-${++this.nextId}`;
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
	 * Pi replies after preflight, not when it reads the prompt. State probes
	 * prove responsiveness only; a busy bit alone does not advance preflight.
	 * After a run starts, only the caller's run watchdog may retire it.
	 */
	prompt(message: string, observer?: PromptDispatchObserver): Promise<PromptReceipt> {
		const previousRun = this.runStartVersion;
		let lastProgressAt = performance.now();
		let seenEvents = this.forwardEventVersion;
		const promptId = this.activePromptId = observer?.promptId ?? randomUUID();
		const text = this.capabilityToken ? framePrompt(this.capabilityToken, promptId, message) : message;
		const { id, promise } = this.sendInternal({ type: "prompt", message: text, streamingBehavior: "followUp" }, observer);
		const receipt = promise.then(requirePromptReceipt);
		if (!id) return receipt;
		const cancellation = new AbortController();
		const awaitingPreflight = () => this.pending.has(id) && this.runStartVersion === previousRun;
		let failures = 0;
		const observeEvents = () => {
			if (seenEvents === this.forwardEventVersion) return false;
			seenEvents = this.forwardEventVersion;
			lastProgressAt = Math.max(lastProgressAt, this.lastForwardEventAt);
			failures = 0;
			return true;
		};
		const probe = async () => {
			if (!awaitingPreflight()) return;
			const recentEvent = observeEvents();
			try {
				requireRunState(await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, cancellation.signal));
				failures = 0;
			} catch (cause) {
				if (!awaitingPreflight()) return;
				const eventDuringProbe = observeEvents();
				if (!recentEvent && !eventDuringProbe && ++failures >= MAX_PROMPT_PROBE_FAILURES) {
					this.failRequest(id, new RpcTransportError("pi RPC stopped answering while accepting a prompt", { cause }));
					return;
				}
			}
			if (!awaitingPreflight()) return;
			observeEvents();
			if (performance.now() - lastProgressAt >= PROMPT_IDLE_TIMEOUT_MS) {
				this.failRequest(id, new RpcPromptUnconfirmedError("Prompt not confirmed after 120s without progress; no new task will be sent on this connection."));
				return;
			}
			timer = setTimeout(() => void probe(), PROMPT_PROBE_INTERVAL_MS);
		};
		let timer = setTimeout(() => void probe(), PROMPT_FIRST_PROBE_MS);
		const stopProbing = () => {
			clearTimeout(timer);
			cancellation.abort();
		};
		const offRunStart = this.onEvent(() => {
			if (this.runStartVersion === previousRun) return;
			offRunStart();
			// A pending preflight probe cannot compete with the run watchdog.
			stopProbing();
		});
		return receipt.finally(() => {
			offRunStart();
			stopProbing();
		});
	}

	/** A supervising caller must not mistake a rejected RPC command for a successful abort. */
	abort(): Promise<unknown> {
		return this.send({ type: "abort" });
	}

	/** Bounded liveness probe: settlement is not proof that the prompt's command
	 * or extension work has returned or that all queued work has drained. */
	async getState(): Promise<RpcState> {
		return requireRunState(await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS));
	}

	/** Return the verified writer's reported file from the same RPC reply; do not probe twice. */
	async verifySession(expected: RpcExpectedSession, signal?: AbortSignal): Promise<string | undefined> {
		const state = requireRunState(await this.sendWithTimeout({ type: "get_state" }, STATE_TIMEOUT_MS, false, signal));
		signal?.throwIfAborted();
		if (!this.alive) throw new RpcTransportError("pi RPC connection closed during session verification");
		this.assertReadyCapabilities();
		// An ID-only warm probe must not discard the approved cold --session path.
		if (this.expectedSession?.file !== undefined) assertSession(state, this.expectedSession);
		assertSession(state, expected);
		return state.sessionFile;
	}

	hasConfirmedExit(): boolean {
		return this.reaper?.hasConfirmedExit() ?? true;
	}

	/** Close RPC immediately, then wait for verified OS cleanup. Failure rejects. */
	async stopAndConfirm(): Promise<void> {
		if (!this.stopping) {
			const reaper = this.reaper;
			reaper?.capture();
			if (process.platform !== "win32" && this.alive && this.rpcInputReleased) void this.abort().catch(() => undefined);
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
