/** Shared child-MCP policy; this module never reads configuration or starts servers. */
export const MCP_SERVERS_ENV = "MPEP_SUBAGENT_MCP_SERVERS";
export const MCP_DIAGNOSTIC_NOTICE = "mpep:subagent-mcp-diagnostic:";

// Only fixed diagnostics cross RPC; native errors can contain config paths,
// server URLs, credentials, or arbitrary transport output.
export const MCP_DIAGNOSTICS = {
	config: "MCP configuration contains errors; check it in the parent Pi session.",
	unavailable: "Some requested MCP servers are missing or disabled.",
	unreachable: "MCP tools are only reachable from codemode or tool_search, but neither is active.",
	"codemode-disabled": "MCP tools are only reachable from codemode or tool_search, but neither is active (autoEnableCodemode is false).",
	attention: "MCP servers need attention; check their status in the parent Pi session.",
	failed: "MCP failed to load; check the configuration and server status in the parent Pi session.",
	connecting: "MCP servers are still connecting.",
} as const;
export type McpDiagnostic = keyof typeof MCP_DIAGNOSTICS;

export interface McpGeneration {
	report(code: McpDiagnostic): void;
}

// A generation is keyed by the concrete manager, never the persisted session ID.
// Symbol.for keeps both child entry points on the same channel under Pi/Jiti.
const GENERATIONS = Symbol.for("mpep.subagent.mcp-generation.v1");
const globals = globalThis as typeof globalThis & { [GENERATIONS]?: WeakMap<object, McpGeneration> };
export const mcpGenerations = globals[GENERATIONS] ??= new WeakMap();

/** Match Pi's server-name syntax, not tool patterns or normalized tool namespaces. */
export function normalizeMcpNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const names = value
		.filter((name): name is string => typeof name === "string")
		.map((name) => name.trim())
		.filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
	return [...new Set(names)];
}

/** Names alone cross the process boundary; commands and credentials stay in Pi's config. */
export function readMcpNames(value: string | undefined): string[] {
	try {
		return normalizeMcpNames(JSON.parse(value ?? "[]"));
	} catch {
		return [];
	}
}

/** Minimal structural type: native loading retains every transport/exposure option. */
export interface ConfiguredMcpServer {
	name: string;
	config: { enabled?: boolean };
}

/** Filter before connecting, so unselected or disabled servers are never started. */
export function selectMcpServers<T extends ConfiguredMcpServer>(servers: T[], names: readonly string[]): T[] {
	const wanted = new Set(names);
	return servers.filter((entry) => wanted.has(entry.name) && entry.config.enabled !== false);
}

export const MCP_DISCOVERY_EXTENSIONS = {
	tool_search: "builtin:tool-search",
	codemode: "builtin:codemode",
} as const;

/** Match a built-in discovery registration, not a third-party tool borrowing its name. */
export function isMcpDiscoveryTool(name: string, sourcePath: string | undefined): boolean {
	return Object.hasOwn(MCP_DISCOVERY_EXTENSIONS, name) &&
		MCP_DISCOVERY_EXTENSIONS[name as keyof typeof MCP_DISCOVERY_EXTENSIONS] === sourcePath;
}
