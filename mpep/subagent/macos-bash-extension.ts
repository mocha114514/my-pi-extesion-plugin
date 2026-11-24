import {
	createBashToolDefinition,
	getAgentDir,
	getShellConfig,
	type AgentSession,
	type BashOperations,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { registerMacBashCapability, type ChildBashCapability } from "./extension-guard.ts";
import { resolveShell } from "./macos-bash-group.cjs";

const POST_EXIT_OUTPUT_MS = 100;
const launchKey = Symbol.for("mpep.subagent.macos-bash-launch");
const host = globalThis as typeof globalThis & { [launchKey]?: { helper?: string; token: string } };

function shellEnv(): NodeJS.ProcessEnv {
	const bin = join(getAgentDir(), "bin");
	const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
	const current = process.env[key] ?? "";
	return { ...process.env, [key]: current.split(delimiter).includes(bin) ? current : [bin, current].filter(Boolean).join(delimiter) };
}

export function managedBash(helper: string, shellPath: () => string | undefined): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout, env }) {
			const ms = timeout === undefined ? undefined : timeout * 1000;
			if (ms !== undefined && (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647)) {
				throw new Error("Invalid timeout: expected a positive number of seconds up to 2147483.647");
			}
			if (signal?.aborted) throw new Error("aborted");
			await access(cwd, constants.F_OK);
			if (signal?.aborted) throw new Error("aborted");
			const config = getShellConfig(shellPath());
			if (config.commandTransport === "stdin") throw new Error("Unsupported macOS Bash command transport");
			const childEnv = env ?? shellEnv();
			const file = resolveShell(config.shell, { cwd, env: childEnv });
			const child = spawn(helper, ["--bash-process-group", file, ...config.args, command], {
				cwd, env: childEnv, detached: false, stdio: ["ignore", "pipe", "pipe"],
			});

			return await new Promise((resolve, reject) => {
				const { stdout, stderr } = child;
				let timedOut = false;
				let settled = false;
				let exit: { code: number | null; signal: NodeJS.Signals | null; outputDeadline: number } | undefined;
				let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
				let outputTimer: ReturnType<typeof setTimeout> | undefined;
				const kill = () => {
					if (child.pid === undefined) return;
					try { process.kill(-child.pid, "SIGKILL"); }
					catch {
						// The helper may not have created its group yet, or it may
						// have exited while the abort/timeout was being delivered.
						if (!exit) {
							try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
						}
					}
				};
				const finish = (code: number | null, exitSignal: NodeJS.Signals | null, failure?: Error) => {
					if (settled) return;
					settled = true;
					clearTimeout(timeoutTimer);
					clearTimeout(outputTimer);
					signal?.removeEventListener("abort", kill);
					if (signal?.aborted) reject(new Error("aborted"));
					else if (timedOut) reject(new Error(`timeout:${timeout}`));
					else if (failure) reject(failure);
					else resolve({ exitCode: code ?? (exitSignal ? 128 + osConstants.signals[exitSignal] : null) });
				};
				const fail = (error: Error) => {
					if (settled) return;
					finish(null, null, error);
					kill();
					stdout?.destroy();
					stderr?.destroy();
				};
				// ENOENT can arrive after spawn() returns, including when there
				// are no streams. Keep the listener through teardown as well.
				child.on("error", fail);
				stdout?.on("error", fail);
				stderr?.on("error", fail);
				if (!stdout || !stderr) {
					fail(new Error("The supervised macOS Bash process did not open its output pipes"));
					return;
				}
				const endOutput = (outcome: NonNullable<typeof exit>) => {
					finish(outcome.code, outcome.signal);
					stdout.destroy();
					stderr.destroy();
				};
				const onChunk = (data: Buffer) => {
					if (settled) return;
					// A descendant can hold either pipe open and keep writing. Neither
					// its output nor a delayed timer may renew the shell's drain window.
					if (exit && performance.now() >= exit.outputDeadline) return endOutput(exit);
					onData(data);
				};
				stdout.on("data", onChunk);
				stderr.on("data", onChunk);
				child.once("exit", (code, exitSignal) => {
					if (settled) return;
					const outcome = exit = { code, signal: exitSignal, outputDeadline: performance.now() + POST_EXIT_OUTPUT_MS };
					outputTimer = setTimeout(() => endOutput(outcome), POST_EXIT_OUTPUT_MS);
				});
				child.once("close", (code, exitSignal) => finish(exit?.code ?? code, exit?.signal ?? exitSignal));
				timeoutTimer = ms === undefined ? undefined : setTimeout(() => { timedOut = true; kill(); }, ms);
				signal?.addEventListener("abort", kill, { once: true });
				if (signal?.aborted) kill();
			});
		},
	};
}

type BashDefinition = NonNullable<ReturnType<AgentSession["getToolDefinition"]>>;

function builtInBash(session: AgentSession) {
	// A caller-provided SDK base tool is also labelled "builtin" in both
	// versions. Require Pi's default base map as well as exact tool provenance.
	const runtime = session as unknown as {
		_baseToolsOverride?: unknown;
		_baseToolDefinitions?: Map<string, BashDefinition>;
	};
	const base = "_baseToolsOverride" in runtime && runtime._baseToolsOverride === undefined
		? runtime._baseToolDefinitions?.get("bash") : undefined;
	const tool = session.getToolDefinition("bash");
	const source = session.getAllTools().find(({ name }) => name === "bash")?.sourceInfo;
	// Pi 0.85.1 and 1.6 respectively use the bracketed and unbracketed paths.
	const local = !!base && tool === base && source?.source === "builtin" &&
		(source.path === "<builtin:bash>" || source.path === "builtin:bash");
	const unselectedLocal = !!base && !tool && !source && !session.extensionRunner.getToolDefinition("bash");
	return { tool, local, unselectedLocal };
}

const fallback = new WeakMap<AgentSession, {
	wrapped: AgentSession["executeBash"];
	operations?: BashOperations;
}>();

function prepareMacBash(session: AgentSession, helper: string | undefined): ChildBashCapability {
	const { tool, local, unselectedLocal } = builtInBash(session);
	const hasUserHook = session.hasExtensionHandlers("user_bash");
	const userLocal = !hasUserHook && (local || unselectedLocal);
	const capability: ChildBashCapability = {
		tool: local ? "managed-local" : tool ? "external" : "unavailable",
		user: hasUserHook ? "extension-hook" : userLocal ? "managed-local" : "external",
	};
	const oldFallback = fallback.get(session);
	if (oldFallback) oldFallback.operations = undefined;
	if (!local && !userLocal) return capability;
	if (!helper || !isAbsolute(helper)) throw new Error("Missing supervised macOS Bash group executable");
	accessSync(helper, constants.X_OK);
	if (!statSync(helper).isFile()) throw new Error("The supervised macOS Bash group executable is not a file");
	const settings = session.settingsManager;
	if (getShellConfig(settings.getShellPath()).commandTransport === "stdin") {
		throw new Error("Unsupported macOS Bash command transport");
	}
	const operations = managedBash(helper, () => settings.getShellPath());

	if (local && tool) {
		// Change only the built-in definition's implementation. Pi's wrappers
		// dereference definition.execute on each invocation, so no registration,
		// tool reordering or extension override is needed.
		const execute = createBashToolDefinition(session.sessionManager.getCwd(), {
			operations, commandPrefix: settings.getShellCommandPrefix(),
		}).execute;
		tool.execute = execute as typeof tool.execute;
		if (session.getToolDefinition("bash")?.execute !== execute) throw new Error("Pi did not install its supervised Bash tool");
	}

	if (userLocal) {
		// Interpose only at Pi's proven local fallback, never at user_bash. The
		// RPC runner retains first/declined/failed hook semantics in both Pis.
		let state = oldFallback;
		if (!state) {
			const original = session.executeBash;
			const wrapped: AgentSession["executeBash"] = function (this: AgentSession, command, onChunk, options) {
				const managed = fallback.get(this)?.operations;
				if (managed && !options?.operations && !this.hasExtensionHandlers("user_bash")) {
					const { local, unselectedLocal } = builtInBash(this);
					if (local || unselectedLocal) options = { ...options, operations: managed };
				}
				return original.call(this, command, onChunk, options);
			};
			state = { wrapped };
			fallback.set(session, state);
			session.executeBash = wrapped;
		}
		if (session.executeBash !== state.wrapped) throw new Error("Pi did not install its supervised local user Bash fallback");
		state.operations = operations;
	}
	return capability;
}

/** Explicitly loaded by Pi itself (not a Bun preload or a host package import). */
export default function macosBashExtension(pi: ExtensionAPI): void {
	const helper = process.env.MPEP_POSIX_GROUP_EXECUTABLE;
	const token = process.env.MPEP_POSIX_BASH_ADAPTER_TOKEN;
	if (token) host[launchKey] = { helper, token };
	// Keep this one-shot configuration in the RPC root across Pi reloads only.
	delete process.env.MPEP_POSIX_GROUP_EXECUTABLE;
	delete process.env.MPEP_POSIX_BASH_ADAPTER_TOKEN;
	const launch = host[launchKey];
	if (!launch) throw new Error("Missing supervised macOS Bash launch information");
	registerMacBashCapability(pi, (session, expectedToken) => {
		if (launch.token !== expectedToken) throw new Error("Invalid supervised macOS Bash launch information");
		return prepareMacBash(session, launch.helper);
	});
}
