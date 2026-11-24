import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, getPackageDir, SettingsManager, VERSION, type ResolvedPaths } from "@earendil-works/pi-coding-agent";
import { identifyPreflightDirectory, ownPreflightAsset, removePreflightDirectory, type OwnedPreflightDirectory, type PreflightMailbox } from "./extension-preflight-assets.ts";
import { FixedPreflightCache } from "./extension-preflight-cache.ts";
import { preflightHostModules } from "./extension-preflight-host.ts";
import { preflightJobLines } from "./extension-preflight-output.ts";
import { isStandalonePi } from "./pi-invocation.ts";
import { PosixProcessSupervisor } from "./posix-process-supervisor.ts";
import { getSelfStartId, OwnedProcessReaper } from "./process-reaper.ts";
import { WindowsProcessJob } from "./windows-process-job.ts";

/** The original containment witness and files survive an inconclusive stop. */
export class UnconfirmedPreflightStop extends AggregateError {
	private attempt?: Promise<void>;
	private readonly stopOriginal: () => Promise<void>;

	constructor(errors: unknown[], message: string, stopOriginal: () => Promise<void>) {
		super(errors, message);
		this.name = "UnconfirmedPreflightStop";
		this.stopOriginal = stopOriginal;
	}

	retryStop(): Promise<void> {
		return this.attempt ??= Promise.resolve().then(this.stopOriginal).catch((error) => {
			this.attempt = undefined;
			throw error;
		});
	}
}

export type PreflightResolution = ResolvedPaths & {
	/** A completed private install is the startup and reload source for this role. */
	startupSource?: string;
	assertComplete?(): void;
	installFailures?: { message: string }[];
};

type WorkerReply = { resolved?: PreflightResolution; startupSource?: string; fixedHead?: string; error?: string };
const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;

const worker = fileURLToPath(new URL("./extension-preflight-worker.mjs", import.meta.url));
const embeddedWorker = fileURLToPath(new URL("./extension-preflight-embedded.mjs", import.meta.url));
const PREFLIGHT_TIMEOUT_MS = 180_000;
const OUTPUT_TAIL_CHARS = 4_096;

function nonInteractiveEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		CI: "true",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "",
		SSH_ASKPASS_REQUIRE: "never",
		GCM_INTERACTIVE: "never",
		// Keep Git's SSH selection (including core.sshCommand, GIT_SSH, and
		// non-OpenSSH wrappers). The job has neither a terminal nor interactive stdin.
		npm_config_progress: "false",
	};
}

/** Settle after the Windows job, Linux tree, or Darwin original installation session drains. */
export async function preflightRemoteExtension(
	source: string,
	options: {
		cwd: string; agentDir: string; instanceDir?: string; projectTrusted: boolean;
		role?: string; mailbox?: PreflightMailbox; signal?: AbortSignal; beforeStart?: () => void;
	},
): Promise<PreflightResolution> {
	const { projectTrusted, signal } = options;
	const cwd = resolve(options.cwd);
	const agentDir = resolve(options.agentDir);
	signal?.throwIfAborted();
	const deadline = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const embedded = isStandalonePi();
	const modules = embedded ? undefined : preflightHostModules();
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.inMemory() });
	// Both paths must agree on the host's own Git source grammar.
	const parsed = (manager as unknown as { parseSource(value: string): { type: string; ref?: string } }).parseSource(source);
	const fixed = parsed.type === "git" && parsed.ref && /^[0-9a-f]{7,64}$/i.test(parsed.ref)
		? new FixedPreflightCache(agentDir, { source, ref: parsed.ref, role: options.role ?? "direct", cwd, projectTrusted,
			host: JSON.stringify([modules?.packageManager ?? process.execPath, VERSION, process.arch, process.versions.modules]) }) : undefined;
	const resolveSealed = async (sealed: { startupSource: string; empty: boolean }): Promise<PreflightResolution> => {
		const { startupSource } = sealed;
		const resolved = sealed.empty ? { extensions: [], skills: [], prompts: [], themes: [] }
			: await manager.resolveExtensionSources([startupSource], { temporary: true });
		stop.throwIfAborted();
		const assertComplete = () => fixed!.assertComplete(startupSource);
		assertComplete();
		return { ...resolved, startupSource, assertComplete };
	};
	const cached = fixed?.find();
	if (cached) {
		options.beforeStart?.();
		stop.throwIfAborted();
		return resolveSealed(cached);
	}
	if (fixed && /^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) {
		throw new Error("Offline preflight requires a previously completed private Git checkout for this role.");
	}

	const windows = process.platform === "win32" ? new WindowsProcessJob() : undefined;
	const posix = PosixProcessSupervisor.create();
	if (!windows && !posix) throw new Error("Cannot contain npm/Git preflight on this platform.");

	const scratch = identifyPreflightDirectory(mkdtempSync(join(tmpdir(), "mpep-extension-preflight-")));
	const checkout = fixed?.attempt ?? join(resolve(options.instanceDir ?? agentDir), `.preflight-${randomUUID()}`);
	let ownedCheckout: OwnedPreflightDirectory | undefined;
	let pendingDrain: (() => Promise<void>) | undefined;
	const confirmDrain = async () => {
		if (!pendingDrain) return;
		await pendingDrain();
		pendingDrain = undefined;
	};
	const discardCheckout = () => {
		if (!ownedCheckout) return;
		removePreflightDirectory(ownedCheckout);
		ownedCheckout = undefined;
	};
	const rejectCleanup = (failure: unknown, cleanupError: unknown) => {
		const scope = pendingDrain
			? process.platform === "darwin" ? "the original installation session drained" : "npm/Git preflight stopped"
			: "npm/Git preflight files were cleaned up";
		return new UnconfirmedPreflightStop([failure, cleanupError], `Cannot confirm ${scope}: ${String(cleanupError)}`, async () => {
			await confirmDrain();
			cleanupFiles();
		});
	};
	const cleanupFiles = () => {
		// Try both even if one path is temporarily locked. Neither path may be
		// retained as a successful result when scratch cleanup failed.
		try { removePreflightDirectory(scratch); }
		finally { discardCheckout(); }
	};
	const authorize = () => {
		options.beforeStart?.();
		stop.throwIfAborted();
		if (fixed) ownedCheckout = fixed.start();
		else {
			mkdirSync(checkout, { mode: 0o700 });
			ownedCheckout = identifyPreflightDirectory(checkout);
		}
	};
	let outcome: { payload: WorkerReply } | { error: unknown };
	try {
		const reply = join(scratch.path, "result.json");
		const command = process.execPath;
		const env = nonInteractiveEnv();
		env.PI_PACKAGE_DIR = resolve(getPackageDir()); // Still meaningful for asset lookup only.
		// Explicitly import the host's source loader when needed, not inherited
		// runtime preloads. The target directory is not the worker's startup cwd.
		for (const name of Object.keys(env)) if (name.toUpperCase() === "NODE_OPTIONS") delete env[name];
		env.MPEP_SUBAGENT_PREFLIGHT_JOB = JSON.stringify({
			cwd, agentDir, source, projectTrusted, reply, checkout, modules, embedded, offline: env.PI_OFFLINE,
		});
		let args: string[];
		if (embedded) {
			env.PI_CODING_AGENT_DIR = join(scratch.path, "agent");
			env.PI_SESSION_DIR = join(scratch.path, "sessions");
			args = ["--offline", "--mode", "rpc", "--no-session", "--no-approve", "--no-extensions", "--no-skills",
				"--no-prompt-templates", "--no-themes", "-e", embeddedWorker];
		} else if (process.versions.bun) {
			const bunfig = join(scratch.path, "bunfig.toml");
			writeFileSync(bunfig, "", { flag: "wx", mode: 0o600 });
			args = ["run", `--config=${bunfig}`, "--no-env-file", "--no-install", worker];
		} else {
			args = [worker];
		}
		const inv = windows?.invocation(command, args, getSelfStartId() ?? "", env);
		stop.throwIfAborted();
		const child = posix ? posix.launch(command, args, scratch.path, env) : spawn(inv!.command, inv!.args, {
			cwd: scratch.path, env: inv!.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
		});
		const reaper = new OwnedProcessReaper(child, windows, posix);
		let tail = "";
		const append = (chunk: string | Buffer) => {
			const text = typeof chunk === "string" ? chunk : chunk.subarray(-OUTPUT_TAIL_CHARS * 4).toString();
			tail = (tail + text).slice(-OUTPUT_TAIL_CHARS);
		};
		const darwin = process.platform === "darwin";
		const { ready, exited, wrapperDone } = observeWorker(child, windows, darwin, append);
		pendingDrain = async () => {
			await reaper.stop();
			if (child.pid !== undefined) {
				const closed = await Promise.race([wrapperDone, delay(10_000, false, { ref: false })]);
				if (!closed) throw new Error("Preflight process wrapper did not exit after containment drained.");
			}
			if (darwin) {
				// A daemon outside the original installation session can retain the
				// pipes. It is not part of the Darwin drain receipt; don't wait for EOF.
				child.stdout?.destroy();
				child.stderr?.destroy();
			}
		};
		let abort: (() => void) | undefined;
		const interrupted = new Promise<never>((_resolve, reject) => {
			abort = () => reject(stop.reason);
			stop.addEventListener("abort", abort, { once: true });
			if (stop.aborted) abort();
		});
		// Attach a rejection handler now: the POSIX authorization step has its own abort handling.
		void interrupted.catch(() => {});
		try {
			if (windows && child.pid !== undefined) {
				await Promise.race([ready, exited, interrupted]);
				stop.throwIfAborted();
				if (child.exitCode === null && child.signalCode === null) {
					authorize();
					windows.authorize(child);
				}
			}
			child.stdin?.end(); // Old Pi's inherited stdin is EOF, never the parent's terminal.
			if (posix && child.pid !== undefined) await posix.authorize(stop, authorize);
			const code = await Promise.race([exited, interrupted]);
			await confirmDrain();
			stop.throwIfAborted();
			const status = windows ? windows.reportExitCode(code) : code;
			let payload: WorkerReply;
			try {
				payload = JSON.parse(readFileSync(reply, "utf8"));
			} catch (error) {
				throw new Error(`Package resolver exited (${status ?? "signal"}) without a valid result${tail.trim() ? `: ${tail.trim()}` : ""}.`, { cause: error });
			}
			if (status !== 0 || !payload.resolved) {
				throw new Error([payload.error || `Package resolver exited (${status ?? "signal"}).`, tail.trim()].filter(Boolean).join("\n"));
			}
			outcome = { payload };
		} finally {
			if (abort) stop.removeEventListener("abort", abort);
		}
	} catch (error) {
		outcome = { error: stop.aborted ? stop.reason : error };
	}

	const failure = "error" in outcome ? outcome.error : undefined;
	if (pendingDrain) {
		try { await confirmDrain(); }
		catch (error) { throw rejectCleanup(failure, error); }
	}
	try { removePreflightDirectory(scratch); }
	catch (error) {
		try { discardCheckout(); }
		catch (discardError) { error = new AggregateError([error, discardError], "Could not clean preflight files"); }
		throw rejectCleanup(failure, error);
	}

	try {
		if ("error" in outcome) throw failure;
		const { resolved, startupSource, fixedHead } = outcome.payload;
		if (!resolved) throw new Error("The package resolver did not return resources.");
		if (!startupSource || !ownedCheckout) {
			if (fixed && !resolved.installFailures?.length) throw new Error("The resolver did not complete the fixed Git checkout.");
			discardCheckout();
			return resolved;
		}
		stop.throwIfAborted();
		if (fixed) {
			if (!fixedHead) throw new Error("The resolver did not verify the fixed Git commit.");
			const empty = RESOURCE_TYPES.every((type) => !resolved[type].length);
			const completed = fixed.publish(ownedCheckout, startupSource, fixedHead, empty);
			if (completed.startupSource !== startupSource) {
				discardCheckout();
				return await resolveSealed(completed);
			}
			return { ...resolved, startupSource, assertComplete: () => fixed.assertComplete(startupSource) };
		}
		if (options.mailbox) ownPreflightAsset(options.mailbox, ownedCheckout);
		return { ...resolved, startupSource };
	} catch (failure) {
		try { discardCheckout(); }
		catch (error) { throw rejectCleanup(failure, error); }
		throw failure;
	}
}

function observeWorker(
	child: ChildProcess,
	windows: WindowsProcessJob | undefined,
	darwin: boolean,
	output: (chunk: string | Buffer) => void,
) {
	let markReady: () => void = () => {};
	const ready = new Promise<void>((resolve) => { markReady = resolve; });
	const exitEvent = darwin ? "exit" : "close";
	const exited = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once(exitEvent, resolve);
	});
	// A spawn/control error is not a wrapper exit receipt.
	const wrapperDone = new Promise<true>((resolve) => child.once(exitEvent, () => resolve(true)));
	void exited.catch(() => {});
	child.stdin?.on("error", () => {});
	child.stderr?.on("data", output);
	if (windows && child.stdout) {
		const lines = preflightJobLines((line) => {
			if (windows.readReadyPid(line) !== undefined) markReady();
			else if (!windows.recordExitLine(line)) output(`${line}\n`);
		}, output);
		child.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
		child.stdout.once("end", () => lines.finish());
	} else child.stdout?.on("data", output);
	return { ready, exited, wrapperDone };
}
