import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isMcpDiscoveryTool, MCP_DISCOVERY_EXTENSIONS, type McpGeneration } from "./mcp.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type Matcher = (name: string) => boolean;
interface Runner {
	extensions: readonly { commands: ReadonlyMap<string, { handler: CommandHandler }> }[];
	getAllRegisteredTools(): { definition: Tool; sourceInfo?: { path?: string } }[];
}

/** Pi 1.6's runtime registry; the 0.85.1 host has no native MCP bridge. */
interface McpSession {
	_refreshToolRegistry(options?: unknown): void;
	_isAllowedTool: Matcher;
	_allowedTools?: Matcher;
	_excludedTools?: Matcher;
	_allowlistFiltersMcp: boolean;
	_defaultToolModifiers: readonly string[];
	_customTools: readonly Tool[];
	_extensionRunner: Runner;
}

interface BridgePolicy {
	tools: WeakSet<Tool>;
	started: WeakSet<McpGeneration>;
	installed: boolean;
	initiallyInactive: Set<string>;
	runner?: Runner;
}

interface RegistryHook {
	bridges: WeakMap<CommandHandler, BridgePolicy>;
	verified: WeakMap<McpSession, BridgePolicy>;
}

const HOOK = Symbol.for("mpep.subagent.mcp-registry.v3");
/** Shared with delete-guard so hashed MCP names retain their original labels. */
const LABELS = Symbol.for("mpep.mcpToolLabels.v1");

function patchSession(session: McpSession) {
	const { _allowedTools: allowed, _allowlistFiltersMcp: filtersMcp, _isAllowedTool: isAllowed } = session;
	const originalMethod = Object.getOwnPropertyDescriptor(session, "_isAllowedTool");
	const state = {
		native: new Set<string>(),
		discovery: new Set<string>(),
		restore() {
			session._allowedTools = allowed;
			session._allowlistFiltersMcp = filtersMcp;
			if (originalMethod) Object.defineProperty(session, "_isAllowedTool", originalMethod);
			else Reflect.deleteProperty(session, "_isAllowedTool");
		},
	};
	if (allowed) {
		session._allowedTools = (name) => allowed(name) || state.native.has(name);
		// Replace Pi's name-only MCP exception with admission of native definitions.
		session._allowlistFiltersMcp = true;
	}
	// Discovery must be registered for Pi to activate it on demand. Adding it to
	// the allowlist matcher would instead activate it at every registry refresh.
	session._isAllowedTool = (name) =>
		isAllowed.call(session, name) || (state.discovery.has(name) && !session._excludedTools?.(name));
	return state;
}

const registryPrototype = AgentSession.prototype as unknown as McpSession & { [HOOK]?: RegistryHook };

/** The exact runner must have refreshed through the filtered registry and started its bridge. */
export function verifyMcpBridge(session: AgentSession, generation: McpGeneration): boolean {
	const runtime = session as unknown as McpSession;
	const policy = registryPrototype[HOOK]?.verified.get(runtime);
	return !!policy && policy.runner === runtime._extensionRunner && policy.started.has(generation);
}

function registryHook(): RegistryHook {
	const proto = registryPrototype;
	if (proto[HOOK]) return proto[HOOK];
	const refresh = proto._refreshToolRegistry;
	if (typeof refresh !== "function" || typeof proto._isAllowedTool !== "function") {
		throw new Error("Subagent MCP requires Pi's dynamic tool registry.");
	}

	const bridges = new WeakMap<CommandHandler, BridgePolicy>();
	const runners = new WeakMap<Runner, BridgePolicy | null>();
	const sessions = new WeakMap<McpSession, ReturnType<typeof patchSession>>();
	const verified = new WeakMap<McpSession, BridgePolicy>();
	proto._refreshToolRegistry = function (options) {
		verified.delete(this);
		const runner = this._extensionRunner;
		let bridge = runners.get(runner);
		if (bridge === undefined) {
			bridge = null;
			// Pi has no session reference in the extension API. Identify its runner
			// by the actual command handler registered by this bridge load, not by
			// argv, extension path or the presence of an MCP-looking tool name.
			for (const extension of runner.extensions) {
				const command = extension.commands.get("mcp");
				const candidate = command && bridges.get(command.handler);
				if (candidate?.installed && (!candidate.runner || candidate.runner === runner)) {
					candidate.runner = runner;
					const modifiers = this._defaultToolModifiers;
					for (const name of Object.keys(MCP_DISCOVERY_EXTENSIONS)) {
						if (modifiers.lastIndexOf(`-${name}`) > modifiers.lastIndexOf(`+${name}`)) candidate.initiallyInactive.add(name);
					}
					bridge = candidate;
					break;
				}
			}
			runners.set(runner, bridge);
		}
		let state = sessions.get(this);
		if (!bridge) {
			// A reload may replace the managed runner with one without the bridge.
			state?.restore();
			sessions.delete(this);
			return refresh.call(this, options);
		}
		if (!state) {
			state = patchSession(this);
			sessions.set(this, state);
		}

		const globals = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
		const labels = globals[LABELS] ??= new Map<string, string>();
		const sdkTools = new Set(this._customTools.map((tool) => tool.name));
		state.native.clear();
		state.discovery.clear();
		// Honor the winning definition, including Pi's SDK-tool precedence. Retain
		// labels for guard checks on calls already prepared before a refresh.
		for (const { definition, sourceInfo } of runner.getAllRegisteredTools()) {
			if (sdkTools.has(definition.name)) continue;
			if (bridge.tools.has(definition)) {
				state.native.add(definition.name);
				if (definition.label) labels.set(definition.name, definition.label);
			} else if (isMcpDiscoveryTool(definition.name, sourceInfo?.path)) {
				state.discovery.add(definition.name);
			}
		}
		refresh.call(this, options);
		verified.set(this, bridge);
	};
	return proto[HOOK] = { bridges, verified };
}

export function installMcpRegistryPolicy() {
	const { bridges } = registryHook();
	const policy: BridgePolicy = {
		tools: new WeakSet<Tool>(), started: new WeakSet<McpGeneration>(), installed: false, initiallyInactive: new Set(),
	};
	return {
		markTool: (tool: Tool) => policy.tools.add(tool),
		markCommand: (handler: CommandHandler) => bridges.set(handler, policy),
		markStarted: (generation: McpGeneration) => policy.started.add(generation),
		initiallyInactive: (name: string) => policy.initiallyInactive.has(name),
		finishInstallation: () => { policy.installed = true; },
	};
}
