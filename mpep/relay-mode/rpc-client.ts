/**
 * Minimal JSONL-RPC subprocess client for the symbiotic relay worker.
 *
 * Spawns `pi --mode rpc` with full extension/MCP discovery enabled (unlike the
 * subagent plugin's restricted sandbox), passing an env marker so relay-mode
 * itself stays inactive inside the worker. Handles UTF-8 chunk boundaries,
 * EPIPE safety, UI request retention, and Windows/Unix process-tree cleanup.
 */

import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchRelayProcess, type RelayProcessContainment } from "./process-containment.ts";
import { parseTreeChannel, readTreeChannel, TREE_CHANNEL_PREFIX, TreeInspectionError, type TreeChannel, type VerifiedTree } from "./worker/tree-protocol.ts";

function anchorAgentDir(raw: string): string {
	const home = homedir();
	let expanded = raw;
	if (expanded === "~") expanded = home;
	else if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
		expanded = path.join(home, expanded.slice(2));
	}
	return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(process.cwd(), expanded);
}

export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

type LatePromptRejection = (error: Error) => void;
type LatePromptSuccess = (data: unknown) => void;

interface RemoteCommand {
	command: string;
	onLatePromptRejection?: LatePromptRejection;
	onLatePromptSuccess?: LatePromptSuccess;
	onPromptAcknowledged?: (data: unknown) => void;
}

interface PendingRequest {
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
}

// An unknown command is treated as a mutation. Read probes must not fence a worker
// after timing out because they cannot change its session or queue.
const READ_ONLY_COMMANDS = new Set([
	"get_state", "get_tree", "get_entries", "get_messages", "get_session_stats", "get_commands",
]);
const UI_WRITE_TIMEOUT_MS = 5_000;
const MAX_STDERR_CHUNK_CHARS = 4_096;
const PROCESS_DRAIN_RECHECK_MS = 1_000;

interface ProcessDrainWatch {
	containment: RelayProcessContainment;
	stopping: boolean;
	notified: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

export class RpcDeliveryUnknownError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "RpcDeliveryUnknownError";
	}
}

export type RpcUIResponse = { value: string } | { cancelled: true };
/** True confirms the local stdin write only. Pi does not acknowledge UI responses. */
export type RpcUIResponder = (response: RpcUIResponse) => Promise<boolean>;
export type RpcUIRequestHandler = (request: Record<string, unknown>, respond: RpcUIResponder) => boolean;

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
let testPiEntry: string | undefined;

/** Explicit fixture injection; argv[1] remains available for tests of host flag forwarding. */
export function setRelayPiEntryForTest(entry: string): () => void {
	const previous = testPiEntry;
	testPiEntry = path.resolve(entry);
	return () => { testPiEntry = previous; };
}

function existingFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	try {
		const resolved = fs.realpathSync.native(file);
		return fs.statSync(resolved).isFile() ? resolved : undefined;
	} catch {
		return undefined;
	}
}

function bundledBunEntry(): string | undefined {
	if (!process.versions.bun) return;
	// Bun.main is authoritative when present; argv can be changed by the host.
	const bun = (globalThis as { Bun?: { main?: string; isStandaloneExecutable?: boolean } }).Bun;
	const main = bun?.main ?? process.argv[1];
	const entry = /^(?:\/\$bunfs\/|[a-z]:\/~BUN\/)(.*)$/i.exec(main?.replaceAll("\\", "/") ?? "")?.[1];
	// Newer Bun versions can report standalone mode even if the path format
	// changes. An unrecognizable compiled entry is never used as an interpreter.
	return entry ?? (bun?.isStandaloneExecutable === true ? "" : undefined);
}

function isStandalonePi(entry: string, root: string): boolean {
	// Pi's multi-entry Bun builds use its dedicated bun/cli entry and ship the
	// coding-agent manifest alongside pi(.exe). A virtual entry alone is just
	// evidence of a compiled executable, not evidence that it runs Pi's CLI.
	return /^root\/(?:(?:dist|src)\/)?bun\/cli\.[jt]s$/.test(entry) &&
		/^pi(?:\.exe)?$/i.test(path.basename(process.execPath)) &&
		root === fs.realpathSync.native(path.dirname(process.execPath));
}

function hostPiPackage(): string {
	// The host SDK uses PI_PACKAGE_DIR for assets, not executable selection.
	const assets = process.env.PI_PACKAGE_DIR;
	try {
		if (assets !== undefined) delete process.env.PI_PACKAGE_DIR;
		return fs.realpathSync.native(getPackageDir());
	} finally {
		if (assets !== undefined) process.env.PI_PACKAGE_DIR = assets;
	}
}

/** Invoke the writer directly so containment publishes the Pi PID, never a shell/shim PID. */
export function getPiInvocation(extraArgs: string[]): { command: string; args: string[] } {
	const invocation = (entryArgs: string[]) => ({ command: process.execPath, args: [...entryArgs, ...extraArgs] });
	if (testPiEntry) return invocation([testPiEntry]);
	if (process.getBuiltinModule?.("node:sea")?.isSea() === true) {
		throw new Error("Cannot launch a relay worker from an unverified Node single-executable host.");
	}

	// In an embedded SDK process argv[1] can be the unrelated host application.
	// Only use layout files from the package that provided the loaded SDK.
	const root = hostPiPackage();
	const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	if (manifest.name !== PI_PACKAGE_NAME) throw new Error("Cannot identify the host Pi SDK for a relay worker.");
	const bundledEntry = bundledBunEntry();
	if (bundledEntry !== undefined) {
		if (isStandalonePi(bundledEntry, root)) return invocation([]);
		// A compiled host is not a general script interpreter. Passing it the
		// installed SDK's CLI path can still run the unrelated host again.
		throw new Error("Cannot launch a relay worker from an unverified Bun standalone host.");
	}
	const packageFile = (relative: string) => {
		const file = existingFile(path.resolve(root, relative));
		if (!file) return undefined;
		const fromRoot = path.relative(root, file);
		return !path.isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${path.sep}`) ? file : undefined;
	};
	const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	const installed = (typeof bin === "string" ? packageFile(bin) : undefined) ?? packageFile("dist/cli.js");
	const bun = Boolean(process.versions.bun);
	const source = packageFile(bun ? "src/bun/cli.ts" : "src/cli.ts");
	const sourceIndex = packageFile("src/index.ts");
	let sdkEntry: string | undefined;
	if (sourceIndex) {
		try { sdkEntry = existingFile(fileURLToPath(import.meta.resolve(PI_PACKAGE_NAME))); }
		catch { /* An embedded resolver need not expose a filesystem URL. */ }
	}
	if (source && (!installed || (sourceIndex && sourceIndex === sdkEntry) || source === existingFile(process.argv[1]))) {
		if (bun) return invocation([source]);
		const resolver = packageFile("src/experimental/source-resolver.ts");
		if (resolver) return invocation(["--import", pathToFileURL(resolver).href, source]);
	}
	if (installed) return invocation([installed]);
	throw new Error("Cannot locate the Pi CLI entrypoint for a relay worker.");
}

export class RelayRpcClient {
	private proc: ChildProcess | null = null;
	private buffer = "";
	private stdoutDecoder = new StringDecoder("utf-8");
	private stderrDecoder = new StringDecoder("utf-8");
	private nextId = 0;
	private pending = new Map<string, PendingRequest>();
	private remoteCommands = new Map<string, RemoteCommand>();
	private listeners = new Set<(event: RpcEvent) => void>();
	private treeChannel?: { capability: TreeChannel; proc: ChildProcess | null };
	private exitListeners = new Set<(code: number | null) => void>();
	private processExitListeners = new Set<() => void>();
	private uiRequestHandler: RpcUIRequestHandler | undefined;
	private seenUIRequests = new Set<string>();
	private stderrTail: string[] = [];
	private processExited = false;
	private stopPromise: Promise<void> | undefined;
	private containment: RelayProcessContainment | undefined;
	private processDrainWatch?: ProcessDrainWatch;
	private writerPid: number | undefined;
	private writerReleased = false;

	alive = false;
	private readonly cwd: string;
	private readonly args: string[];
	private readonly env?: Record<string, string>;

	constructor(cwd: string, args: string[], env?: Record<string, string>) {
		this.cwd = cwd;
		this.args = args;
		this.env = env;
	}

	onEvent(listener: (event: RpcEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onExit(listener: (code: number | null) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	/** Fires when the guardian exits and the managed Job/group is confirmed drained. */
	onProcessExit(listener: () => void): () => void {
		this.processExitListeners.add(listener);
		const watch = this.processDrainWatch;
		if (watch) this.scheduleProcessDrainCheck(watch);
		return () => {
			this.processExitListeners.delete(listener);
			const current = this.processDrainWatch;
			if (current && this.processExitListeners.size === 0) this.cancelProcessDrainCheck(current);
		};
	}

	onUIRequest(handler: RpcUIRequestHandler): () => void {
		this.uiRequestHandler = handler;
		return () => {
			if (this.uiRequestHandler === handler) this.uiRequestHandler = undefined;
		};
	}

	stderrText(): string {
		return this.stderrTail.join("\n");
	}

	pid(): number | undefined {
		return this.writerPid;
	}

	hasExited(): boolean {
		const proc = this.proc;
		return this.processExited || !proc || proc.exitCode !== null || proc.signalCode !== null;
	}

	/** In-memory drain evidence; the cross-host lease still records only the Pi writer PID. */
	isProcessConfirmedDead(): boolean {
		try {
			return this.containment?.confirmed() ?? true;
		} catch {
			return false;
		}
	}

	private cancelProcessDrainCheck(watch: ProcessDrainWatch): void {
		if (watch.timer) clearTimeout(watch.timer);
		watch.timer = undefined;
	}

	private isCurrentProcessDrain(watch: ProcessDrainWatch): boolean {
		return this.processDrainWatch === watch && this.containment === watch.containment;
	}

	private notifyProcessDrainIfConfirmed(watch: ProcessDrainWatch): boolean {
		// Let buffered stdout deliver terminal evidence before observers retire
		// attempts. A confirmed drain does not imply that the pipe is empty yet.
		if (!this.isCurrentProcessDrain(watch) || this.alive || watch.notified || !this.isProcessConfirmedDead()) return false;
		watch.notified = true;
		this.cancelProcessDrainCheck(watch);
		this.remoteCommands.clear();
		const listeners = [...this.processExitListeners];
		this.processExitListeners.clear();
		for (const listener of listeners) {
			try { listener(); }
			catch { /* One listener cannot prevent the others from observing the drain. */ }
		}
		return true;
	}

	private scheduleProcessDrainCheck(watch: ProcessDrainWatch): void {
		if (!this.isCurrentProcessDrain(watch) || watch.stopping || watch.notified || watch.timer || !this.processExitListeners.size) return;
		watch.timer = setTimeout(() => {
			watch.timer = undefined;
			if (!this.notifyProcessDrainIfConfirmed(watch)) this.scheduleProcessDrainCheck(watch);
		}, PROCESS_DRAIN_RECHECK_MS);
		watch.timer.unref?.();
	}

	private beginProcessDrain(containment: RelayProcessContainment): void {
		if (this.containment !== containment) return;
		const existing = this.processDrainWatch;
		if (existing) {
			if (!this.notifyProcessDrainIfConfirmed(existing)) this.scheduleProcessDrainCheck(existing);
			return;
		}
		const watch: ProcessDrainWatch = { containment, stopping: false, notified: false };
		this.processDrainWatch = watch;
		if (this.isProcessConfirmedDead()) {
			this.notifyProcessDrainIfConfirmed(watch);
			return;
		}
		watch.stopping = true;
		void this.stopAfterGuardianExit(watch);
	}

	private async stopAfterGuardianExit(watch: ProcessDrainWatch): Promise<void> {
		// One bounded containment stop is enough. If evidence is still unavailable,
		// only recheck confirmation; never repeat signals or infer drain from time.
		try {
			await watch.containment.stop();
		} catch (error) {
			if (this.isCurrentProcessDrain(watch)) this.recordContainmentError(error);
		} finally {
			watch.stopping = false;
			if (!this.notifyProcessDrainIfConfirmed(watch)) this.scheduleProcessDrainCheck(watch);
		}
	}

	async start(onSpawn?: (pid: number) => void): Promise<void> {
		const invocation = getPiInvocation(this.args);
		const spawnEnv: NodeJS.ProcessEnv = this.env ? { ...process.env, ...this.env } : { ...process.env };
		if (spawnEnv.PI_CODING_AGENT_DIR) {
			spawnEnv.PI_CODING_AGENT_DIR = anchorAgentDir(spawnEnv.PI_CODING_AGENT_DIR);
		}
		if (this.alive || !this.hasExited() || !this.isProcessConfirmedDead()) throw new Error("Previous relay containment is still active.");
		const previousWatch = this.processDrainWatch;
		if (previousWatch) {
			this.notifyProcessDrainIfConfirmed(previousWatch);
			if (this.processDrainWatch !== previousWatch) throw new Error("Relay containment changed while starting.");
			this.cancelProcessDrainCheck(previousWatch);
			this.processDrainWatch = undefined;
		}
		const containment = launchRelayProcess({ ...invocation, cwd: this.cwd, env: spawnEnv });
		const proc = this.proc = containment.proc;
		this.containment = containment;
		this.buffer = "";
		this.stdoutDecoder = new StringDecoder("utf-8");
		this.stderrDecoder = new StringDecoder("utf-8");
		this.stderrTail = [];
		this.remoteCommands.clear();
		this.writerPid = undefined;
		this.writerReleased = false;
		this.processExited = false;
		this.stopPromise = undefined;
		this.watchProcess(containment);

		try {
			// Publish only the PID that will execute Pi while its containment
			// gate is closed. The Pi lease preload still checks the record at exec.
			this.writerPid = await containment.waitForWriter();
			onSpawn?.(this.writerPid);
			proc.stdout?.on("data", (chunk: Buffer) => {
				if (this.proc === proc && this.alive) this.handleData(this.stdoutDecoder.write(chunk));
			});
			containment.authorizeWriter();
			this.writerReleased = true;
			this.alive = true;
			// Keep the transport referenced until the RPC loop answers.
			const deadline = Date.now() + 60_000;
			for (;;) {
				try {
					await this.sendWithTimeout({ type: "get_state" }, 5_000);
					return;
				} catch (error) {
					if (!this.alive) {
						throw new Error(`Worker RPC process exited during startup. ${this.stderrText()}`.trim());
					}
					if (Date.now() > deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
		} catch (error) {
			// Clean up this exact launch, including a throwing PID publisher or
			// cancellation before authorization. Preserve the original failure.
			await containment.stop().catch(cleanupError => {
				if (this.proc === proc) this.recordContainmentError(cleanupError);
			});
			if (this.proc === proc) this.handleClose(null);
			throw error;
		} finally {
			// Unref child streams once started (or failed) so an idle resident
			// worker never holds the parent's event loop open on exit.
			proc.unref();
			for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
				(stream as unknown as { unref?: () => void } | null)?.unref?.();
			}
		}
	}

	private watchProcess(containment: RelayProcessContainment): void {
		const { proc } = containment;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		let exit: { helperCode: number | null } | undefined;
		const finish = (helperCode: number | null) => {
			if (this.proc !== proc) return;
			this.processExited = true;
			if (drainTimer) clearTimeout(drainTimer);
			drainTimer = undefined;
			if (this.alive) this.handleClose(this.writerExitCode(containment, exit ? exit.helperCode : helperCode));
			if (this.proc === proc) this.disposePipes(proc);
			this.beginProcessDrain(containment);
		};

		proc.stderr?.on("data", (chunk: Buffer) => {
			if (this.proc === proc) this.recordDiagnostic(this.stderrDecoder.write(chunk));
		});
		proc.stdin?.on("error", () => {
			if (this.proc === proc && this.alive && !this.hasExited()) this.handleClose(null);
		});
		proc.on("error", (error) => {
			if (this.proc !== proc) return;
			this.recordContainmentError(error);
			// Spawn failure has no exit event. Other errors (e.g. a failed
			// signal) do not establish that the guardian has exited.
			if (proc.pid === undefined) finish(null);
		});
		proc.on("exit", (helperCode) => {
			if (this.proc !== proc || exit) return;
			exit = { helperCode };
			this.processExited = true;
			this.beginProcessDrain(containment);
			// A grandchild may keep the pipes open. Give buffered replies a
			// brief drain window, then close using the same writer result.
			drainTimer = setTimeout(() => finish(helperCode), 250);
			drainTimer.unref?.();
		});
		proc.on("close", finish);
	}

	private writerExitCode(containment: RelayProcessContainment, helperCode: number | null): number | null {
		try {
			// A null result from an authenticating supervisor means unknown,
			// not permission to fall back to the helper's own (possibly zero) code.
			return containment.writerExitCode ? containment.writerExitCode(helperCode) : helperCode;
		} catch (error) {
			this.recordContainmentError(error);
			return null;
		}
	}

	private syncStdoutRef(): void {
		const stdout = this.proc?.stdout as { ref?: () => void; unref?: () => void } | null | undefined;
		if (!stdout) return;
		if (this.pending.size > 0) stdout.ref?.();
		else stdout.unref?.();
	}

	private disposePipes(proc: ChildProcess | null): void {
		if (!proc) return;
		this.buffer = "";
		for (const stream of [proc.stdout, proc.stderr]) {
			if (!stream) continue;
			try {
				stream.removeAllListeners("data");
				stream.destroy();
			} catch {
				// Best effort stream cleanup.
			}
		}
	}

	private handleClose(code: number | null): void {
		const exited = this.hasExited();
		if (exited && this.isProcessConfirmedDead()) this.remoteCommands.clear();
		if (!this.alive) return;
		this.alive = false;
		this.buffer = "";
		this.uiRequestHandler = undefined;
		this.seenUIRequests.clear();
		const detail = exited ? `Worker RPC process exited (code ${code}).` : "Worker RPC disconnected.";
		const error = new RpcDeliveryUnknownError(`${detail} ${this.stderrText()}`.trim());
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
		this.syncStdoutRef();
		const listeners = [...this.exitListeners];
		this.exitListeners.clear();
		for (const listener of listeners) {
			try { listener(code); }
			catch { /* A listener must not block the other observers or drain cleanup. */ }
		}
	}

	private handleData(data: string): void {
		for (let start = 0; this.alive && start < data.length;) {
			const newline = data.indexOf("\n", start);
			// Replies may contain entire conversations and tool outputs. The newline,
			// not a size limit, marks the end of an ordinary RPC frame.
			this.buffer += newline < 0 ? data.slice(start) : data.slice(start, newline);
			if (newline < 0) return;
			const line = this.buffer.trim();
			this.buffer = "";
			start = newline + 1;
			if (line) this.handleLine(line);
		}
	}

	private handleLine(line: string): void {
		if (!this.alive) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const message = parsed as Record<string, unknown>;

		if (message.type === "response") {
			if (typeof message.id !== "string" || typeof message.success !== "boolean") return;
			const id = message.id;
			const entry = this.pending.get(id);
			const remote = this.remoteCommands.get(id);
			const command = remote?.command;
			if (!command || message.command !== command) return;
			// Even a rejected command is terminal. Notify detached prompt owners only
			// after clearing the remote fence, and never replay the original command.
			this.remoteCommands.delete(id);
			if (message.success) {
				entry?.resolve(message.data);
				if (command === "prompt") {
					try {
						// A multi-part operation can commit synchronously at the
						// wire ACK, before a later cancellation or process close.
						if (entry) remote.onPromptAcknowledged?.(message.data);
						else remote.onLatePromptSuccess?.(message.data);
					} catch { /* A callback must not interrupt parsing subsequent RPC messages. */ }
				}
			} else {
				const error = new Error(typeof message.error === "string" ? message.error : "RPC command failed");
				if (entry) entry.reject(error);
				else if (command === "prompt") {
					try { remote.onLatePromptRejection?.(error); }
					catch { /* A callback must not interrupt parsing subsequent RPC messages. */ }
				}
			}
			return;
		}

		if (message.type === "extension_ui_request" && typeof message.id === "string") {
			if (message.method === "notify" && typeof message.message === "string") {
				if (message.message.startsWith(TREE_CHANNEL_PREFIX)) {
					// The local channel capability is private and never forwarded as worker activity.
					const channel = parseTreeChannel(message.message);
					if (channel) this.treeChannel = { capability: channel, proc: this.proc };
					return;
				}
				if (message.message.startsWith("MPEP_RELAY_TREE_PROOF:")) return; // Private legacy receipts.
			}
			if (this.seenUIRequests.has(message.id)) return;
			this.seenUIRequests.add(message.id);
			if (this.seenUIRequests.size > 500) {
				const oldest = this.seenUIRequests.values().next().value;
				if (oldest !== undefined) this.seenUIRequests.delete(oldest);
			}
			const proc = this.proc;
			let answered = false;
			const respond: RpcUIResponder = async (response) => {
				const stdin = proc?.stdin;
				if (answered || !this.alive || this.hasExited() || this.proc !== proc || !stdin?.writable) return false;
				answered = true;
				const line = `${JSON.stringify({ type: "extension_ui_response", id: message.id, ...response })}\n`;
				return await new Promise<boolean>((resolve, reject) => {
					const timer = setTimeout(() => {
						reject(new RpcDeliveryUnknownError("Timed out waiting for the local UI response write."));
					}, UI_WRITE_TIMEOUT_MS);
					try {
						stdin.write(line, (error) => {
							clearTimeout(timer);
							if (error) reject(new RpcDeliveryUnknownError("The local UI response write failed.", error));
							else resolve(true);
						});
					} catch (error) {
						clearTimeout(timer);
						reject(new RpcDeliveryUnknownError("The local UI response write failed.", error));
					}
				});
			};
			try {
				if (this.uiRequestHandler?.(message, respond)) return;
			} catch {
				// Never leave an unclaimed dialog hanging.
			}
			if (message.method === "select" || message.method === "confirm" || message.method === "input" || message.method === "editor") {
				void respond({ cancelled: true }).catch(() => undefined);
			}
			return;
		}

		if (typeof message.type === "string") {
			const event = message as unknown as RpcEvent;
			for (const listener of this.listeners) listener(event);
		}
	}

	private isProcessRunning(proc: ChildProcess | null): proc is ChildProcess {
		return Boolean(
			proc &&
			!this.processExited &&
			proc.exitCode === null &&
			proc.signalCode === null &&
			!proc.killed,
		);
	}

	private remoteWriterDrained(): boolean {
		return this.hasExited() && this.isProcessConfirmedDead();
	}

	/** Local cancellation is not a remote terminal event and does not release this fence. */
	hasOutstandingRemoteCommands(): boolean {
		if (this.remoteCommands.size === 0 || this.remoteWriterDrained()) return false;
		for (const { command } of this.remoteCommands.values()) {
			if (!READ_ONLY_COMMANDS.has(command)) return true;
		}
		return false;
	}

	/** Remains true after the foreground prompt waiter times out or is cancelled. */
	hasUnconfirmedPrompt(): boolean {
		if (this.remoteCommands.size === 0 || this.remoteWriterDrained()) return false;
		for (const { command } of this.remoteCommands.values()) {
			if (command === "prompt") return true;
		}
		return false;
	}

	/** Legacy Pi can re-enter shutdown even when a read-only handler returns. */
	hasOutstandingRemoteRequests(): boolean {
		return this.remoteCommands.size > 0 && !this.remoteWriterDrained();
	}

	send(
		command: Record<string, unknown>,
		timeoutMs?: number,
		signal?: AbortSignal,
		onLatePromptRejection?: LatePromptRejection,
		onLatePromptSuccess?: LatePromptSuccess,
		onPromptAcknowledged?: (data: unknown) => void,
	): Promise<unknown> {
		const stdin = this.proc?.stdin;
		if (!stdin?.writable || !this.alive || this.hasExited()) return Promise.reject(new Error("Worker RPC process is not running"));
		if (signal?.aborted) return Promise.reject(new Error("Operation aborted."));
		if (this.remoteCommands.size >= 4096) {
			return Promise.reject(new Error("Worker has too many unacknowledged requests; inspect or restart it."));
		}
		const id = `req-${++this.nextId}`;
		const type = typeof command.type === "string" && command.type ? command.type : "unknown";
		return new Promise((resolve, reject) => {
			const line = `${JSON.stringify({ ...command, id })}\n`;
			if (signal?.aborted) {
				reject(new Error("Operation aborted."));
				return;
			}
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				finish(() => reject(new RpcDeliveryUnknownError("Operation aborted while waiting for an RPC response.")));
			};
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(id);
				this.syncStdoutRef();
				fn();
			};
			if (signal) {
				signal.addEventListener("abort", onAbort, { once: true });
			}
			if (timeoutMs && timeoutMs > 0) {
				timer = setTimeout(() => {
					finish(() => reject(new RpcDeliveryUnknownError(`RPC command "${type}" timed out after ${timeoutMs}ms`)));
				}, timeoutMs);
			}
			this.pending.set(id, {
				resolve: (data) => finish(() => resolve(data)),
				reject: (err) => finish(() => reject(err)),
			});
			this.remoteCommands.set(id, { command: type, onLatePromptRejection, onLatePromptSuccess, onPromptAcknowledged });
			this.syncStdoutRef();
			try {
				stdin.write(line, (error) => {
					if (error) {
						// An async write failure does not prove the worker read no bytes.
						finish(() => reject(new RpcDeliveryUnknownError("The RPC command write failed.", error)));
					}
				});
			} catch (error) {
				this.remoteCommands.delete(id);
				finish(() => reject(error instanceof Error ? error : new Error(String(error))));
			}
		});
	}

	sendWithTimeout(command: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<unknown> {
		return this.send(command, ms, signal);
	}

	prompt(
		message: string,
		streamingBehavior?: "steer" | "followUp",
		signal?: AbortSignal,
		timeoutMs?: number,
		onLateRejection?: LatePromptRejection,
		onLateSuccess?: LatePromptSuccess,
		onAcknowledged?: (data: unknown) => void,
	): Promise<unknown> {
		const cmd: Record<string, unknown> = { type: "prompt", message };
		if (streamingBehavior) cmd.streamingBehavior = streamingBehavior;
		return this.send(cmd, timeoutMs, signal, onLateRejection, onLateSuccess, onAcknowledged);
	}

	steer(message: string, signal?: AbortSignal): Promise<unknown> {
		return this.send({ type: "steer", message }, undefined, signal);
	}

	followUp(message: string, signal?: AbortSignal): Promise<unknown> {
		return this.send({ type: "follow_up", message }, undefined, signal);
	}

	abort(): Promise<unknown> {
		return this.send({ type: "abort" }, 5_000);
	}

	abortRetry(): Promise<unknown> {
		return this.send({ type: "abort_retry" }, 5_000);
	}

	compact(customInstructions?: string, signal?: AbortSignal): Promise<unknown> {
		return this.send(
			customInstructions ? { type: "compact", customInstructions } : { type: "compact" },
			undefined,
			signal,
		);
	}

	getState(): Promise<Record<string, unknown>> {
		return this.sendWithTimeout({ type: "get_state" }, 5_000) as Promise<Record<string, unknown>>;
	}

	async getVerifiedTree(signal?: AbortSignal): Promise<VerifiedTree> {
		if (signal?.aborted) throw new Error("Worker tree inspection was cancelled.");
		const proc = this.proc;
		if (this.alive && this.isProcessRunning(proc) && this.treeChannel?.proc !== proc) {
			// The startup notice arrives before the first native reply. This probe
			// only waits for startup, never supplies the tree's session identity.
			try { await this.sendWithTimeout({ type: "get_state" }, 5_000, signal); }
			catch { /* The capability check below is authoritative. */ }
		}
		if (signal?.aborted) throw new Error("Worker tree inspection was cancelled.");
		const channel = this.treeChannel;
		if (!this.alive || !channel || proc !== this.proc || channel.proc !== proc) {
			throw new Error("Worker read-only tree channel is unavailable. Reload or restart the worker before reading its tree.");
		}
		try {
			const tree = await readTreeChannel(channel.capability, signal);
			if (!this.alive || proc !== this.proc || channel !== this.treeChannel) {
				throw new TreeInspectionError("Worker tree channel changed during inspection. Read the current tree again.");
			}
			return tree;
		} catch (error) {
			if (error instanceof TreeInspectionError) throw error;
			throw new Error("Worker read-only tree channel is unavailable or was interrupted. Read the current tree again or restart the worker.");
		}
	}

	getTree(signal?: AbortSignal): Promise<{ tree: unknown[]; leafId: string | null }> {
		return this.sendWithTimeout({ type: "get_tree" }, 10_000, signal) as Promise<{ tree: unknown[]; leafId: string | null }>;
	}

	getEntries(since?: string): Promise<{ entries: unknown[]; leafId: string | null }> {
		return this.sendWithTimeout(
			since ? { type: "get_entries", since } : { type: "get_entries" },
			10_000,
		) as Promise<{ entries: unknown[]; leafId: string | null }>;
	}

	getMessages(): Promise<{ messages: unknown[] }> {
		return this.sendWithTimeout({ type: "get_messages" }, 10_000) as Promise<{ messages: unknown[] }>;
	}

	getSessionStats(): Promise<Record<string, unknown>> {
		return this.sendWithTimeout({ type: "get_session_stats" }, 10_000) as Promise<Record<string, unknown>>;
	}

	getCommands(signal?: AbortSignal): Promise<{ commands?: Array<{ name?: unknown; source?: unknown; description?: unknown }> }> {
		return this.sendWithTimeout({ type: "get_commands" }, 5_000, signal) as Promise<{
			commands?: Array<{ name?: unknown; source?: unknown; description?: unknown }>;
		}>;
	}

	/**
	 * Ask Pi's RPC server to flush and exit cleanly by closing stdin.
	 * Shares one single stop promise/deadline per process lifecycle. Measures RPC
	 * event-loop responsiveness via `get_state` (not `abort`, which can legitimately
	 * take >1s to unwind a tool) so responsive workers always get `responsiveTimeoutMs`
	 * (default 15s) to finish pending credential/MCP writes.
	 */
	gracefulStop(responsiveTimeoutMs = 15_000, unresponsiveTimeoutMs = 2_000): Promise<void> {
		if (this.stopPromise) return this.stopPromise;
		const promise = this.performGracefulStop(responsiveTimeoutMs, unresponsiveTimeoutMs).finally(() => {
			// Cache only while in-flight so a retry can re-attempt stop if the child
			// timed out without actually exiting.
			if (this.stopPromise === promise) {
				this.stopPromise = undefined;
			}
		});
		this.stopPromise = promise;
		return promise;
	}

	private async performGracefulStop(responsiveTimeoutMs: number, unresponsiveTimeoutMs: number): Promise<void> {
		const proc = this.proc;
		const containment = this.containment;
		const stopManaged = async () => {
			try {
				await containment?.stop();
			} catch (error) {
				if (this.proc === proc) this.recordContainmentError(error);
				throw error;
			}
		};
		this.exitListeners.clear();
		if (!this.writerReleased || !this.isProcessRunning(proc)) {
			if (this.proc === proc) this.handleClose(null);
			await stopManaged();
			return;
		}

		let responsive = false;
		if (this.alive) {
			responsive = await this.send({ type: "get_state" }, 1_000).then(
				() => true,
				() => false,
			);
		}
		const totalBudgetMs = responsive ? responsiveTimeoutMs : unresponsiveTimeoutMs;
		const deadline = Date.now() + totalBudgetMs;

		// On Pi 0.85.1, stdin EOF calls dispose() without awaiting session.abort(),
		// so always attempt abort within the shared deadline (even if get_state
		// timed out) before closing stdin.
		if (this.alive) {
			const abortBudgetMs = Math.max(500, deadline - Date.now());
			await this.send({ type: "abort" }, abortBudgetMs).catch(() => undefined);
		}

		if (this.proc !== proc) return;
		this.handleClose(null);
		if (!this.isProcessRunning(proc)) {
			await stopManaged();
			return;
		}
		const remainingWaitMs = Math.max(250, deadline - Date.now());
		await new Promise<void>((resolve) => {
			let finished = false;
			const done = () => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				proc.removeListener("close", done);
				proc.removeListener("exit", done);
				resolve();
			};
			const timer = setTimeout(done, remainingWaitMs);
			proc.once("close", done);
			proc.once("exit", done);
			try {
				proc.stdin?.end();
			} catch {
				done();
			}
		});
		await stopManaged();
	}

	kill(): void {
		if (this.writerReleased && this.isProcessRunning(this.proc)) {
			void this.send({ type: "abort" }, 1_000).catch(() => undefined);
		}
		void this.containment?.stop().catch((error: unknown) => this.recordContainmentError(error));
		this.handleClose(null);
	}

	/** Legacy manager hook: containment is active continuously without snapshots. */
	refreshUnixSnapshotAsync(): void {}

	private recordContainmentError(error: unknown): void {
		this.recordDiagnostic(error instanceof Error ? error.message : String(error));
	}

	private recordDiagnostic(text: string): void {
		if (!text) return;
		this.stderrTail.push(text.slice(-MAX_STDERR_CHUNK_CHARS));
		if (this.stderrTail.length > 20) this.stderrTail.shift();
	}

	killSync(): void {
		try {
			this.containment?.force();
		} catch (error) {
			// Keep an unproven drain distinct from a confirmed stop.
			this.recordContainmentError(error);
		}
		this.handleClose(null);
	}
}
