import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, getPackageDir, SettingsManager, VERSION, type ResolvedPaths } from "@earendil-works/pi-coding-agent";
import {
	assertPreflightDirectory, identifyPreflightDirectory, ownPreflightAsset, removePreflightDirectory,
	type OwnedPreflightDirectory, type PreflightMailbox,
} from "./extension-preflight-assets.ts";
import { FixedPreflightCache, MailboxPreflightCache, type CompletedPackage } from "./extension-preflight-cache.ts";
import { preflightHostModules } from "./extension-preflight-host.ts";
import { preflightJobLines } from "./extension-preflight-output.ts";
import type { PreflightJournal, PreparePreflight } from "./lease.ts";
import { isStandalonePi } from "./pi-invocation.ts";
import { PosixProcessSupervisor } from "./posix-process-supervisor.ts";
import { getSelfStartId, OwnedProcessReaper } from "./process-reaper.ts";
import { matchesBoundStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";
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

export interface PendingPreflightAsset {
	/** A batch can keep local rollback authority until all of its assets publish. */
	publish(options?: { keepPlanOwnership: boolean }): void;
	discard(): void;
}

export type PreflightResolution = ResolvedPaths & {
	/** A completed private install is the startup and reload source for this role. */
	startupSource?: string;
	assertComplete?(): void;
	pendingAsset?: PendingPreflightAsset;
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

export interface PreflightDirectorySnapshot { readonly path: string; readonly identity: StartupDirectoryStamp }

function bindDirectory(path: string, expected?: PreflightDirectorySnapshot): PreflightDirectorySnapshot {
	const physical = realpathSync.native(path);
	const stat = lstatSync(physical, { bigint: true });
	const identity = expected?.identity ?? stampStartupDirectory(stat);
	if (!stat.isDirectory() || !identity || (expected && expected.path !== physical) || !matchesBoundStartupDirectory(identity, stat)) {
		throw new Error(`Cannot verify package preflight directory: ${path}`);
	}
	return { path: physical, identity };
}

/** Settle after the Windows job, Linux tree, or Darwin original installation session drains. */
export async function preflightRemoteExtension(
	source: string,
	options: {
		cwd: string; agentDir: string; instanceDir?: string; projectTrusted: boolean;
		role?: string; mailbox?: PreflightMailbox; signal?: AbortSignal; beforeStart?: () => void; deferHandoff?: boolean;
		workingDirectory?: PreflightDirectorySnapshot; preparePreflight?: PreparePreflight;
	},
): Promise<PreflightResolution> {
	const { projectTrusted, signal } = options;
	signal?.throwIfAborted();
	const deadline = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	options.beforeStart?.();
	const working = bindDirectory(options.cwd, options.workingDirectory);
	const agent = bindDirectory(options.agentDir);
	const { path: cwd } = working;
	const { path: agentDir } = agent;
	const verifyStart = (installing = true) => {
		options.beforeStart?.();
		(installing ? stop : signal)?.throwIfAborted();
		bindDirectory(cwd, working);
		bindDirectory(agentDir, agent);
	};
	const embedded = isStandalonePi();
	const modules = embedded ? undefined : preflightHostModules();
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.inMemory() });
	// Both paths must agree on the host's own Git source grammar.
	const parsed = (manager as unknown as { parseSource(value: string): { type: string; ref?: string } }).parseSource(source);
	const role = options.role ?? "direct";
	const host = JSON.stringify([modules?.packageManager ?? process.execPath, VERSION, process.arch, process.versions.modules]);
	const installRoot = resolve(options.instanceDir ?? options.mailbox?.dir ?? agentDir);
	const fixed = parsed.type === "git" && parsed.ref && /^[0-9a-f]{7,64}$/i.test(parsed.ref)
		? new FixedPreflightCache(agentDir, { source, ref: parsed.ref, role, cwd, projectTrusted, host }) : undefined;
	const mailboxCache = !fixed && (parsed.type === "npm" || parsed.type === "git")
		? new MailboxPreflightCache(installRoot, agentDir, { source, role, cwd, projectTrusted, host }) : undefined;
	const resolveSealed = async ({ startupSource, empty, assertComplete }: CompletedPackage): Promise<PreflightResolution> => {
		assertComplete();
		const resolved = empty ? { extensions: [], skills: [], prompts: [], themes: [] }
			: await manager.resolveExtensionSources([startupSource], { temporary: true });
		stop.throwIfAborted();
		assertComplete();
		return { ...resolved, startupSource, assertComplete };
	};
	const offline = /^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "");
	const cached = fixed?.find() ?? (offline ? mailboxCache?.find() : undefined);
	if (cached) {
		verifyStart();
		return resolveSealed(cached);
	}
	if (offline && (fixed || mailboxCache)) {
		const required = fixed ? "Git checkout for this role" : `${parsed.type === "npm" ? "npm install" : "Git checkout"} in this mailbox for this role`;
		throw new Error(`Offline preflight requires a previously completed private ${required}.`);
	}

	const windows = process.platform === "win32" ? new WindowsProcessJob() : undefined;
	const posix = PosixProcessSupervisor.create();
	if (!windows && !posix) throw new Error("Cannot contain npm/Git preflight on this platform.");

	// Capture the only execution-bearing setting in the authorized parent. The
	// worker must never reinterpret the original trust bit against later files.
	verifyStart();
	const npmCommand = SettingsManager.create(cwd, agentDir, { projectTrusted }).getNpmCommand();
	if (npmCommand !== undefined && (!Array.isArray(npmCommand) || npmCommand.some(part => typeof part !== "string"))) {
		throw new Error("Invalid package preflight npmCommand setting.");
	}
	verifyStart();

	const scratch = identifyPreflightDirectory(mkdtempSync(join(tmpdir(), "mpep-extension-preflight-")));
	const checkout = fixed?.attempt ?? join(mailboxCache?.root ?? installRoot, `.preflight-${randomUUID()}`);
	let ownedCheckout: OwnedPreflightDirectory | undefined;
	let scratchPending = true;
	let journal: PreflightJournal | undefined;
	let recordedDrain = false;
	let pendingDrain: (() => Promise<void>) | undefined;
	const confirmDrain = async () => {
		if (!pendingDrain) return;
		await pendingDrain();
		pendingDrain = undefined;
	};
	const discardScratch = () => {
		if (!scratchPending) return;
		removePreflightDirectory(scratch);
		scratchPending = false;
	};
	const discardCheckout = () => {
		if (!ownedCheckout) return;
		removePreflightDirectory(ownedCheckout);
		ownedCheckout = undefined;
	};
	const recordDrain = () => {
		if (recordedDrain) return;
		journal?.drained(ownedCheckout ? [scratch, ownedCheckout] : [scratch]);
		recordedDrain = true;
	};
	const rejectCleanup = (failure: unknown, cleanupError: unknown) => {
		const scope = pendingDrain
			? process.platform === "darwin" ? "the original installation session drained" : "npm/Git preflight stopped"
			: "npm/Git preflight files were cleaned up";
		return new UnconfirmedPreflightStop([failure, cleanupError], `Cannot confirm ${scope}: ${String(cleanupError)}`, async () => {
			await confirmDrain();
			recordDrain();
			cleanupFiles();
			journal?.finish();
		});
	};
	const cleanupFiles = () => {
		// Try both even if one path is temporarily locked. Neither path may be
		// retained as a successful result when scratch cleanup failed.
		try { discardScratch(); }
		finally { discardCheckout(); }
	};
	const verifyInstall = () => {
		verifyStart();
		assertPreflightDirectory(scratch);
		assertPreflightDirectory(ownedCheckout!);
	};
	const authorize = (pid: number) => {
		verifyInstall();
		journal?.spawned(pid);
		// A durable I/O barrier can take time; recheck before opening the gate.
		verifyInstall();
	};
	let outcome: { payload: WorkerReply } | { error: unknown };
	try {
		verifyStart();
		if (fixed) ownedCheckout = fixed.start();
		else {
			mkdirSync(checkout, { mode: 0o700 });
			ownedCheckout = identifyPreflightDirectory(checkout);
		}
		journal = options.preparePreflight?.((windows ?? posix)!.identity, [scratch, ownedCheckout]);
		journal?.start();
		verifyInstall();
		const reply = join(scratch.path, "result.json");
		const command = process.execPath;
		const env = nonInteractiveEnv();
		env.PI_PACKAGE_DIR = resolve(getPackageDir()); // Still meaningful for asset lookup only.
		// Explicitly import the host's source loader when needed, not inherited
		// runtime preloads. The target directory is not the worker's startup cwd.
		for (const name of Object.keys(env)) if (name.toUpperCase() === "NODE_OPTIONS") delete env[name];
		env.MPEP_SUBAGENT_PREFLIGHT_JOB = JSON.stringify({
			cwd, cwdIdentity: working.identity, agentDir, source, projectTrusted, npmCommand,
			reply, checkout: ownedCheckout.path, modules, embedded, offline: env.PI_OFFLINE,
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
		windows?.setReceipt(journal?.receipt, env);
		const inv = windows?.invocation(command, args, getSelfStartId() ?? "", env);
		stop.throwIfAborted();
		const child = posix ? posix.launch(command, args, scratch.path, env, journal?.receipt) : spawn(inv!.command, inv!.args, {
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
				const supervisor = await Promise.race([ready, exited.then(() => undefined), interrupted]);
				stop.throwIfAborted();
				if (supervisor !== undefined && child.exitCode === null && child.signalCode === null) {
					authorize(supervisor);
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
	try {
		recordDrain();
		discardScratch();
	} catch (error) {
		try { discardCheckout(); }
		catch (discardError) { error = new AggregateError([error, discardError], "Could not clean preflight files"); }
		throw rejectCleanup(failure, error);
	}

	const discard = () => {
		discardCheckout();
		journal?.finish();
	};
	const finish = () => {
		try { journal?.finish(); }
		catch (error) { throw rejectCleanup(failure, error); }
	};
	try {
		if ("error" in outcome) throw failure;
		const { resolved, startupSource, fixedHead } = outcome.payload;
		if (!resolved) throw new Error("The package resolver did not return resources.");
		if (!startupSource || !ownedCheckout) {
			if ((fixed || mailboxCache) && !resolved.installFailures?.length) throw new Error("The resolver did not complete the private package install.");
			discard();
			return resolved;
		}
		verifyStart();
		assertPreflightDirectory(ownedCheckout);
		const empty = RESOURCE_TYPES.every((type) => !resolved[type].length);
		if (fixed) {
			if (!fixedHead) throw new Error("The resolver did not verify the fixed Git commit.");
			const attempt = ownedCheckout;
			// Give up deletion authority before publishing a completed cache. An
			// ambiguous publication can leave an orphan, never a deleted winner.
			journal?.drained([]);
			ownedCheckout = undefined;
			const completed = fixed.publish(attempt, startupSource, fixedHead, empty);
			if (completed.startupSource !== startupSource) {
				ownedCheckout = attempt; // The cache positively returned another winner.
				discard();
				return await resolveSealed(completed);
			}
			finish();
			return { ...resolved, startupSource, assertComplete: completed.assertComplete };
		}
		if (!mailboxCache) throw new Error("The resolver returned an unexpected private package install.");
		const asset = ownedCheckout;
		const { assertComplete, publish } = mailboxCache.prepare(asset, startupSource, empty);
		let published = false;
		const pendingAsset: PendingPreflightAsset = {
			publish: (handoff) => {
				const batch = handoff?.keepPlanOwnership === true;
				if (!published) {
					// The deferred handoff is bound to startup, not this installer deadline.
					verifyStart(false);
					if (!batch) journal?.drained([]);
					if (options.mailbox) ownPreflightAsset(options.mailbox, asset);
					// A standalone handoff revokes rollback before the seal becomes
					// visible. A batch keeps that authority until its plan is delivered.
					if (!batch) ownedCheckout = undefined;
					publish();
					published = true;
				}
				if (batch) {
					journal?.drained([]);
					journal?.finish();
				} else finish();
			},
			discard,
		};
		if (options.deferHandoff) return { ...resolved, startupSource, assertComplete, pendingAsset };
		pendingAsset.publish();
		return { ...resolved, startupSource, assertComplete };
	} catch (failure) {
		if (failure instanceof UnconfirmedPreflightStop) throw failure;
		try { discard(); }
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
	let markReady: (pid: number) => void = () => {};
	const ready = new Promise<number>((resolve) => { markReady = resolve; });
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
			const pid = windows.readReadyPid(line);
			if (pid !== undefined) markReady(pid);
			else if (!windows.recordExitLine(line)) output(`${line}\n`);
		}, output);
		child.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
		child.stdout.once("end", () => lines.finish());
	} else child.stdout?.on("data", output);
	return { ready, exited, wrapperDone };
}
