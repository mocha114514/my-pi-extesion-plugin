import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession, AgentSessionRuntime, DefaultPackageManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";

import { verifyMcpBridge } from "./child-mcp-registry.ts";
import { observeCommandWork } from "./command-work.ts";
import { MCP_DIAGNOSTIC_NOTICE, MCP_SERVERS_ENV, mcpGenerations, readMcpNames, type McpDiagnostic, type McpGeneration } from "./mcp.ts";

export const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const requireFromHere = createRequire(import.meta.url);

export function makeGuardEntryMatcher(
	guardFile: string,
	guardStat: fs.BigIntStats,
	watch: (path: string) => fs.BigIntStats | undefined,
): (entry: string) => boolean {
	const isGuardFile = (file: string, info: fs.BigIntStats | undefined): boolean => {
		if (!info?.isFile()) return false;
		// Include hard links as well as symlinks; not every filesystem reports a usable inode.
		if (guardStat.ino !== 0n && info.ino !== 0n) return info.dev === guardStat.dev && info.ino === guardStat.ino;
		const real = fs.realpathSync.native(file);
		return process.platform === "win32" ? real.toLowerCase() === guardFile.toLowerCase() : real === guardFile;
	};
	return (entry: string): boolean => {
		// The package resolver returns paths before the extension loader's Unicode-space normalization.
		const file = entry.replace(PI_UNICODE_SPACES, " ");
		const info = watch(file);
		if (!info?.isDirectory()) return isGuardFile(file, info);

		// A manifest-less directory can be loaded as a module by Pi/Jiti. Check its
		// main/index candidates without importing any extension code in the parent.
		const manifest = path.join(file, "package.json");
		let main: string | undefined;
		if (watch(manifest)?.isFile()) {
			try {
				const value = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""))?.main;
				if (typeof value === "string" && value) main = path.resolve(file, value);
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
		const candidates = new Set<string>();
		try { candidates.add(requireFromHere.resolve(file)); } catch { /* Jiti can also resolve TypeScript. */ }
		if (main) candidates.add(main);
		for (const stem of [path.join(file, "index"), ...(main ? [main, path.join(main, "index")] : [])]) {
			for (const suffix of [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"]) candidates.add(stem + suffix);
		}
		const files = [...candidates].flatMap((candidate) => {
			const info = watch(candidate);
			return info?.isFile() ? [isGuardFile(candidate, info)] : [];
		});
		if (!files.includes(true)) return false;
		if (files.includes(false)) throw new Error(`Ambiguous delete-guard entry in directory "${file}"; declare the entry file explicitly.`);
		return true;
	};
}

export const CHILD_CAPABILITY_ENV = "MPEP_SUBAGENT_CAPABILITY_TOKEN";
export const CHILD_CAPABILITY_NOTICE = "mpep:subagent-capability:";

export type ChildBashCapability = {
	tool: "managed-local" | "external" | "unavailable";
	user: "managed-local" | "external" | "extension-hook";
};

export type ChildCapabilities = {
	guard: "registered" | "disabled";
	bash: ChildBashCapability | null;
	mcp?: "filtered";
};

const CAPABILITIES_INSTALLED = Symbol.for("mpep.subagent.capability-lifecycle.v1");
const INSTALLED = Symbol.for("mpep.subagent.guard-reload.v1");
const MAC_ADAPTER_PATH = fileURLToPath(new URL("./macos-bash-extension.ts", import.meta.url));

type GuardRegistration = { enabled: boolean; toolCalls: number };
type MacBashRegistration = (session: AgentSession, token: string) => ChildBashCapability;
type ObservedRegistrations = { guard?: GuardRegistration; mac: MacBashRegistration[] };
type StartupObservations = WeakMap<ExtensionContext["sessionManager"], ObservedRegistrations>;
type RunnerEntry = { path: string; handlers: Map<string, unknown[]> };

function startupObservations(): StartupObservations | undefined {
	return (AgentSession.prototype as AgentSession & { [CAPABILITIES_INSTALLED]?: StartupObservations })[CAPABILITIES_INSTALLED];
}

function isFinalEntry(finalGuard: string): boolean {
	const last = process.argv.lastIndexOf("--extension");
	return process.env[DELETE_GUARD_CHILD_ENV] === finalGuard && last >= 0 && process.argv[last + 1] === finalGuard;
}

function assertRunnerActive(runner: AgentSession["extensionRunner"]): void {
	(runner as unknown as { assertActive(): void }).assertActive();
}

function runnerEntries(session: AgentSession): RunnerEntry[] | undefined {
	// Neither supported Pi version exposes per-extension handler provenance via
	// ExtensionAPI. Verify the actual runner, not just the factory or a notify.
	const { extensions } = session.extensionRunner as unknown as { extensions?: RunnerEntry[] };
	return Array.isArray(extensions) ? extensions : undefined;
}

export function registerMacBashCapability(pi: ExtensionAPI, prepare: MacBashRegistration): void {
	// Pi 1.6 wraps callbacks on registration, so use execution by the actual
	// session_start lifecycle, not metadata attached to the input function.
	pi.on("session_start", (_event, ctx) => {
		startupObservations()?.get(ctx.sessionManager)?.mac.push(prepare);
	});
}

export function installChildCapabilities(pi: ExtensionAPI, finalGuard: string, installGuard: (api: ExtensionAPI) => void): void {
	if (!isFinalEntry(finalGuard)) throw new Error("The managed delete guard is not the final CLI entry");
	const proto = AgentSession.prototype;
	if (!startupObservations()) {
		const token = process.env[CHILD_CAPABILITY_ENV];
		delete process.env[CHILD_CAPABILITY_ENV];
		const observations: StartupObservations = new WeakMap();
		installCapabilityLifecycle(proto, finalGuard, token, observations);
		Object.defineProperty(proto, CAPABILITIES_INSTALLED, { value: observations });
	}

	// Read the same manager decision as the real guard. A no-op installer is
	// valid only when the user deliberately disabled it for this generation.
	const enabled = isPluginEnabled("delete-guard");
	let toolCalls = 0;
	const on = ((event: string, handler: unknown) => {
		const result: unknown = Reflect.apply(pi.on, pi, [event, handler]);
		if (event === "tool_call" && typeof handler === "function") toolCalls++;
		return result;
	}) as ExtensionAPI["on"];
	installGuard(new Proxy(pi, { get: (api, key) => key === "on" ? on : Reflect.get(api, key) }));
	if (toolCalls !== (enabled ? 1 : 0)) throw new Error("The managed delete guard did not register the expected tool_call handler");
	pi.on("session_start", (_event, ctx) => {
		const observed = startupObservations()?.get(ctx.sessionManager);
		if (observed) observed.guard = { enabled, toolCalls };
	});
}

function inspectRuntimeEntries(session: AgentSession, finalGuard: string, requiresMac: boolean) {
	const entries = runnerEntries(session);
	if (!entries) throw new Error("Cannot inspect Pi's extension registrations");
	const guardEntry = entries.find((entry) => entry.path === finalGuard);
	const guardCalls = guardEntry?.handlers.get("tool_call") ?? [];
	if (!guardEntry?.handlers.get("session_start")?.length || guardCalls.length > 1 ||
		(guardCalls.length === 1 && entries.findLast((entry) => entry.handlers.get("tool_call")?.length) !== guardEntry)) {
		throw new Error("Pi did not install the final managed delete-guard entry and its expected handler order");
	}
	if (requiresMac && !entries.some((entry) => path.normalize(entry.path) === MAC_ADAPTER_PATH && entry.handlers.get("session_start")?.length)) {
		throw new Error("Pi did not load its supervised macOS Bash adapter");
	}
	return guardCalls;
}

function retireChild(cause: unknown): never {
	// Pi catches factory, event and command errors. A normal throw could leave
	// the invalidated runner (or a replacement without the guard) serving RPC.
	try { fs.writeSync(2, `Subagent capability validation failed: ${cause instanceof Error ? cause.message : String(cause)}\n`); }
	finally { process.exit(1); }
}

function installCapabilityLifecycle(
	proto: AgentSession, finalGuard: string, token: string | undefined, observations: StartupObservations,
): void {
	type Bindings = Parameters<AgentSession["bindExtensions"]>[0];
	type RootState = {
		host: AgentSessionRuntime;
		session?: AgentSession;
		ui: NonNullable<Bindings["uiContext"]>;
		generation: number;
		loading: boolean;
		lastReady?: ChildCapabilities;
		mcpGeneration?: McpGeneration;
	};
	const requiresMac = token?.startsWith("mac:") === true;
	const requiresMcp = readMcpNames(process.env[MCP_SERVERS_ENV]).length > 0;
	const reported = new Set<McpDiagnostic>();
	let root: RootState | undefined;
	const notifyLoading = (state: RootState) => {
		state.loading = true;
		const generation = ++state.generation;
		if (token) state.ui.notify(`${CHILD_CAPABILITY_NOTICE}${token}:${JSON.stringify({ generation, phase: "loading" })}`);
	};
	const begin = (session: AgentSession, state: RootState) => {
		if (!state.loading) notifyLoading(state);
		observations.set(session.sessionManager, { mac: [] });
		if (!requiresMcp) return;
		const epoch: McpGeneration = {
			report(code) {
				if (!token || state.session !== session || state.mcpGeneration !== epoch || reported.has(code)) return;
				reported.add(code);
				state.ui.notify(`${MCP_DIAGNOSTIC_NOTICE}${token}:${JSON.stringify([state.generation, code])}`);
			},
		};
		state.mcpGeneration = epoch;
		mcpGenerations.set(session.sessionManager, epoch);
	};
	const publish = (state: RootState, capabilities: ChildCapabilities) => {
		state.loading = false;
		state.lastReady = capabilities;
		if (token) state.ui.notify(`${CHILD_CAPABILITY_NOTICE}${token}:${JSON.stringify({ generation: state.generation, phase: "ready", ...capabilities })}`);
	};
	const ready = (session: AgentSession, state: RootState) => {
		if (state.session !== session) throw new Error("Pi finished binding a stale managed RPC session");
		const actualCalls = inspectRuntimeEntries(session, finalGuard, requiresMac);
		const observed = observations.get(session.sessionManager);
		observations.delete(session.sessionManager);
		if (!observed?.guard || actualCalls.length !== observed.guard.toolCalls || !actualCalls.every((fn) => typeof fn === "function")) {
			throw new Error("Pi did not confirm the managed delete-guard registration for this extension generation");
		}
		if (requiresMac && observed.mac.length !== 1) throw new Error("Pi did not start its supervised macOS Bash adapter");
		if (requiresMcp && (!state.mcpGeneration || !verifyMcpBridge(session, state.mcpGeneration))) {
			throw new Error("Pi did not confirm the filtered MCP bridge for this extension generation");
		}
		publish(state, {
			guard: observed.guard.enabled ? "registered" : "disabled",
			bash: requiresMac && token ? observed.mac[0](session, token) : null,
			...(requiresMcp && { mcp: "filtered" }),
		});
	};

	const guardedRunners = new WeakSet<AgentSession["extensionRunner"]>();
	const verifyAndProtect = (session: AgentSession) => {
		inspectRuntimeEntries(session, finalGuard, requiresMac);
		const runner = session.extensionRunner;
		if (guardedRunners.has(runner)) return;
		const emitToolCall = runner.emitToolCall;
		runner.emitToolCall = async (event) => {
			// The guard's old lifetime is disposed during factory setup. A
			// concurrent turn must not pass through an invalidated runner here.
			if (root?.session !== session || session.extensionRunner !== runner) throw new Error("The managed RPC runner was replaced");
			assertRunnerActive(runner);
			return emitToolCall.call(runner, event);
		};
		guardedRunners.add(runner);
	};

	// Reload replaces the runner before session_start. Enforce the guard on a
	// known RPC root even if its new runner no longer carries the final entry.
	// Construction alone says nothing about ownership: SDK sessions share this prototype.
	const runtime = proto as unknown as { _buildRuntime(...args: unknown[]): void };
	const build = runtime._buildRuntime;
	if (typeof build !== "function") throw new Error("Cannot verify Pi's extension runtime lifecycle");
	runtime._buildRuntime = function (this: AgentSession, ...args) {
		build.apply(this, args);
		if (root?.session !== this) return;
		try { verifyAndProtect(this); }
		catch (error) { retireChild(error); }
	};

	// Track the host's actual rebind callback, not its persisted session ID. This
	// also identifies a replacement whose resource loader lost the final entry.
	const candidates = new WeakMap<AgentSession, AgentSessionRuntime>();
	const runtimeProto = AgentSessionRuntime.prototype;
	const setRebind = runtimeProto.setRebindSession;
	runtimeProto.setRebindSession = function (rebind) {
		if (!rebind || !runnerEntries(this.session)?.some((entry) => entry.path === finalGuard)) {
			return setRebind.call(this, rebind);
		}
		candidates.set(this.session, this);
		return setRebind.call(this, async (session) => {
			const state = root;
			if (state?.host !== this) return rebind(session);
			if (state.session || !state.loading) retireChild(new Error("Pi replaced the managed RPC session without revoking its previous generation"));
			state.session = session;
			await rebind(session);
			if (state.loading) retireChild(new Error("Pi did not bind the replacement managed RPC session"));
		});
	};

	const dispose = proto.dispose;
	proto.dispose = function () {
		const state = root;
		if (state?.session === this) {
			state.session = undefined;
			state.lastReady = undefined;
			state.mcpGeneration = undefined;
			mcpGenerations.delete(this.sessionManager);
			observations.delete(this.sessionManager);
			if (!state.loading) notifyLoading(state);
		}
		return dispose.call(this);
	};

	const bind = proto.bindExtensions;
	proto.bindExtensions = async function (bindings) {
		if (bindings.mode !== "rpc" || !bindings.uiContext) return bind.call(this, bindings);
		if (!root) {
			const host = candidates.get(this);
			if (!host) return bind.call(this, bindings);
			root = { host, session: this, ui: bindings.uiContext, generation: 0, loading: false };
		}
		const state = root;
		if (state.session !== this) return bind.call(this, bindings);
		// Pi 0.85.1's switch_session handler binds again after the runtime's
		// rebind callback. That is not another extension generation.
		if (state.lastReady && !state.loading) return;
		state.ui = bindings.uiContext;
		try {
			verifyAndProtect(this);
			if (token) observeCommandWork(this, token, message => {
				if (state.session === this) state.ui.notify(message);
			});
			begin(this, state);
			await bind.call(this, bindings);
			ready(this, state);
		} catch (error) { retireChild(error); }
	};

	const reload = proto.reload;
	proto.reload = async function (options) {
		const state = root;
		if (state?.session !== this) return reload.call(this, options);
		if (state.loading) throw new Error("Subagent extensions are already loading");
		const previous = this.extensionRunner;
		const previousMcp = state.mcpGeneration;
		begin(this, state);
		try { await reload.call(this, options); }
		catch (error) {
			// Pi 1.6 can refuse a reload before touching the current runner
			// (e.g. during a turn). No extension load occurred in that case.
			const prior = state.lastReady;
			try {
				if (state.session !== this || this.extensionRunner !== previous || !prior) throw error;
				assertRunnerActive(previous);
				const calls = inspectRuntimeEntries(this, finalGuard, requiresMac);
				if (calls.length !== (prior.guard === "registered" ? 1 : 0)) throw error;
				if (requiresMcp && (!previousMcp || !verifyMcpBridge(this, previousMcp))) throw error;
			} catch { retireChild(error); }
			observations.delete(this.sessionManager);
			state.mcpGeneration = previousMcp;
			if (previousMcp) mcpGenerations.set(this.sessionManager, previousMcp);
			publish(state, prior);
			throw error;
		}
		try { ready(this, state); }
		catch (error) { retireChild(error); }
	};
}


/**
 * Pi retains its original --extension arguments across reload. Translate only
 * this child's saved projections, then let the host resolve the original
 * manifests, globs and resource metadata in their original order.
 */
export function installGuardReloadResolution(finalGuard: string, guardFile: string, projections: [string, string][]): void {
	if (!isFinalEntry(finalGuard)) return;
	const proto = DefaultPackageManager.prototype;
	if ((proto as unknown as Record<symbol, boolean>)[INSTALLED]) return;
	const original = proto.resolveExtensionSources;
	const sourcesByProjection = new Map(projections);
	proto.resolveExtensionSources = async function (sources, options) {
		if (!options?.temporary || !sources.includes(finalGuard)) return original.call(this, sources, options);
		const resolved = await original.call(this, sources.map((source) => sourcesByProjection.get(source) ?? source), options);
		const stat = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
		const currentGuard = stat(guardFile);
		if (!currentGuard?.isFile()) throw new Error(`Cannot reload without the managed delete guard: "${guardFile}".`);
		const isGuard = makeGuardEntryMatcher(guardFile, currentGuard, stat);
		const final = resolved.extensions.find((entry) => entry.enabled && entry.path === finalGuard);
		if (!final) throw new Error(`Cannot resolve the final managed delete-guard entry: "${finalGuard}".`);
		resolved.extensions = resolved.extensions.filter((entry) =>
			entry.path !== finalGuard && (entry.path.startsWith("builtin:") || !isGuard(entry.path)),
		);
		resolved.extensions.push(final);
		return resolved;
	};
	Object.defineProperty(proto, INSTALLED, { value: true });
}
