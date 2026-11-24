import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isMcpDiscoveryTool, MCP_DISCOVERY_EXTENSIONS } from "./mcp.ts";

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
	runner?: Runner;
}

const HOOK = Symbol.for("mpep.subagent.mcp-registry.v2");
/** Shared with delete-guard so hashed MCP names retain their original labels. */
const LABELS = Symbol.for("mpep.mcpToolLabels.v1");

function patchSession(session: McpSession) {
	const { _allowedTools: allowed, _allowlistFiltersMcp: filtersMcp, _isAllowedTool: isAllowed } = session;
	const originalMethod = Object.getOwnPropertyDescriptor(session, "_isAllowedTool");
	const modifiers = session._defaultToolModifiers;
	const disabled = new Set(Object.keys(MCP_DISCOVERY_EXTENSIONS).filter((name) =>
		modifiers.lastIndexOf(`-${name}`) > modifiers.lastIndexOf(`+${name}`),
	));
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
	session._isAllowedTool = (name) => !disabled.has(name) && (
		isAllowed.call(session, name) || (state.discovery.has(name) && !session._excludedTools?.(name))
	);
	return state;
}

function registryHook(): WeakMap<CommandHandler, BridgePolicy> {
	const proto = AgentSession.prototype as unknown as McpSession & { [HOOK]?: WeakMap<CommandHandler, BridgePolicy> };
	if (proto[HOOK]) return proto[HOOK];
	const refresh = proto._refreshToolRegistry;
	if (typeof refresh !== "function" || typeof proto._isAllowedTool !== "function") {
		throw new Error("Subagent MCP requires Pi's dynamic tool registry.");
	}

	const bridges = new WeakMap<CommandHandler, BridgePolicy>();
	const runners = new WeakMap<Runner, BridgePolicy | null>();
	const sessions = new WeakMap<McpSession, ReturnType<typeof patchSession>>();
	proto._refreshToolRegistry = function (options) {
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
				if (candidate && (!candidate.runner || candidate.runner === runner)) {
					candidate.runner = runner;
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
		return refresh.call(this, options);
	};
	return proto[HOOK] = bridges;
}

export function installMcpRegistryPolicy() {
	const bridges = registryHook();
	const policy: BridgePolicy = { tools: new WeakSet<Tool>() };
	return {
		markTool: (tool: Tool) => policy.tools.add(tool),
		markCommand: (handler: CommandHandler) => bridges.set(handler, policy),
	};
}
