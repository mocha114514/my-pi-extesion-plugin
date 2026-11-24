/**
 * Child-only MCP bridge. Reuses Pi's transports, exposure modes and lifecycle, but
 * supplies only configured, enabled servers named by the agent's `mcp` frontmatter.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { installMcpRegistryPolicy } from "./child-mcp-registry.ts";
import {
	isMcpDiscoveryTool, MCP_DIAGNOSTICS, MCP_DISCOVERY_EXTENSIONS, MCP_SERVERS_ENV,
	mcpGenerations, readMcpNames, selectMcpServers, type ConfiguredMcpServer, type McpDiagnostic,
} from "./mcp.ts";
import { hostPackageRoot, usesHostSource } from "./pi-sdk-host.ts";

interface LoadedMcpConfig {
	servers: ConfiguredMcpServer[];
	errors: string[];
	autoEnableCodemode?: boolean;
	projectConfig?: string;
}

type LoadMcpConfig = (options: {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
}) => LoadedMcpConfig;

/** The repository's older type-check dependency predates these host runtime APIs. */
interface McpHost {
	createMcpExtension?: (options: {
		loadConfig: (ctx: ExtensionContext) => LoadedMcpConfig;
		updateConfig: () => void;
	}) => ExtensionFactory;
}

/**
 * Pi exports the MCP factory but not its config loader. Keep this one internal
 * dependency isolated rather than duplicating validation, project overrides and
 * trust handling. Resolve against the host, never the project's older dependency.
 * If an install does not ship the loader, fail closed instead of loading all MCPs.
 */
async function nativeConfigLoader(): Promise<LoadMcpConfig> {
	const root = hostPackageRoot();
	const source = (usesHostSource(root) ? ["src"] : ["dist", "src"])
		.map((layout) => join(root, layout, "extensions", "mcp", layout === "src" ? "config.ts" : "config.js"))
		.find((candidate) => existsSync(candidate));
	if (!source) {
		throw new Error("Subagent MCP requires a Pi installation that ships its native MCP config loader.");
	}
	const module = await import(pathToFileURL(source).href).catch(() => {
		throw new Error("Could not import the MCP config loader from the active Pi installation.");
	}) as { loadMcpConfig?: LoadMcpConfig };
	if (typeof module.loadMcpConfig !== "function") {
		throw new Error("This Pi installation does not expose the expected MCP config loader.");
	}
	return module.loadMcpConfig;
}

function nativeDiagnostic(message: string, level: string | undefined): McpDiagnostic | undefined {
	if (message.startsWith("MCP tools are only reachable")) {
		return message.slice(0, 150).includes("autoEnableCodemode is false") ? "codemode-disabled" : "unreachable";
	}
	if (message.startsWith("MCP servers need attention:")) return "attention";
	if (message.startsWith("MCP servers are still connecting")) return "connecting";
	if (level === "warning" || level === "error") return "failed";
}

type NativeHandler = (event: unknown, ctx: ExtensionContext) => unknown;

export default async function (pi: ExtensionAPI): Promise<void> {
	const managedGuard = process.env[DELETE_GUARD_CHILD_ENV];
	const last = process.argv.lastIndexOf("--extension");
	if (!managedGuard || last < 0 || process.argv[last + 1] !== managedGuard) return;
	const names = readMcpNames(process.env[MCP_SERVERS_ENV]);
	if (names.length === 0) return;

	const { createMcpExtension } = Pi as unknown as McpHost;
	if (typeof createMcpExtension !== "function") {
		throw new Error("Subagent MCP requires a Pi version with createMcpExtension support.");
	}
	const loadMcpConfig = await nativeConfigLoader();
	const registry = installMcpRegistryPolicy();
	const configured = new WeakSet<ExtensionContext>();
	const discoveryActivation = new AsyncLocalStorage<boolean>();
	const reporters = new WeakMap<ExtensionContext, (code: McpDiagnostic) => void>();
	const extension = createMcpExtension({
		loadConfig(ctx) {
			const trustedContext = ctx as ExtensionContext & { isProjectTrusted?: () => boolean };
			const loaded = loadMcpConfig({
				agentDir: Pi.getAgentDir(),
				cwd: ctx.cwd,
				projectTrusted: trustedContext.isProjectTrusted?.() === true,
			});
			const servers = selectMcpServers(loaded.servers, names);
			const report = reporters.get(ctx);
			if (loaded.errors.length) report?.("config");
			if (servers.length < names.length) report?.("unavailable");
			configured.add(ctx);
			return { ...loaded, servers, errors: [] };
		},
		// Reject writes through Pi's MCP server configuration callback (mcp.json).
		updateConfig() {
			throw new Error("Subagent MCP configuration is read-only; edit Pi's mcp.json outside the subagent.");
		},
	});

	// Accept only mcp.json entries, and disable the explicit /mcp login and logout commands.
	// Native OAuth still uses Pi's shared credential store, including automatic refresh writes.
	const onNativeEvent = pi.on as (event: string, handler: NativeHandler) => unknown;
	const restrictedPi = {
		...pi,
		getMcpServers: () => [],
		on: ((event: string, handler: NativeHandler) => onNativeEvent.call(pi, event, async (payload, ctx) => {
			// Capture the epoch at invocation. Work from a closed runner may finish
			// after a reload, but must not be attributed to its replacement.
			const generation = mcpGenerations.get(ctx.sessionManager);
			const report = (code: McpDiagnostic) => {
				if (generation) generation.report(code);
				else ctx.ui.notify(MCP_DIAGNOSTICS[code], code === "connecting" ? "info" : "warning");
			};
			const scoped = new Proxy(ctx, {
				get(target, key, receiver) {
					if (key !== "ui") return Reflect.get(target, key, receiver);
					return new Proxy(target.ui, {
						get(ui, member, uiReceiver) {
							if (member !== "notify") return Reflect.get(ui, member, uiReceiver);
							return (message: string, level?: string) => {
								const code = nativeDiagnostic(message, level);
								if (code) report(code);
							};
						},
					});
				},
			});
			reporters.set(scoped, report);
			try {
				const autoActivate = event === "session_start" || event === "mcp_servers_change";
				const result = await discoveryActivation.run(autoActivate, () => handler(payload, scoped));
				if (event === "session_start" && generation && configured.has(scoped)) registry.markStarted(generation);
				return result;
			} catch {
				report("failed");
				throw new Error("The subagent MCP bridge could not complete a native MCP lifecycle hook.");
			}
		})) as ExtensionAPI["on"],
		registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
			// Mark before registration: Pi can synchronously refresh the registry.
			registry.markTool(tool);
			pi.registerTool(tool);
		},
		getAllTools() {
			// The registry has already applied hard exclusions. Mask initially-off
			// routes only from native auto-activation; they remain registered for
			// an explicit setActiveTools call and are usable after it.
			const active = new Set(pi.getActiveTools());
			return pi.getAllTools().map((tool) =>
				Object.hasOwn(MCP_DISCOVERY_EXTENSIONS, tool.name) &&
				(!isMcpDiscoveryTool(tool.name, tool.sourceInfo?.path) ||
					(discoveryActivation.getStore() && registry.initiallyInactive(tool.name) && !active.has(tool.name)))
					? { ...tool, reachesTools: undefined }
					: tool,
			);
		},
		registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) {
			if (name !== "mcp") {
				pi.registerCommand(name, options);
				return;
			}
			const handler: typeof options.handler = async (args, ctx) => {
				const action = args.trim().split(/\s+/)[0]?.toLowerCase();
				if (action === "login" || action === "logout") {
					ctx.ui.notify(
						"/mcp login and /mcp logout are disabled in subagents; run them in the parent Pi session.",
						"warning",
					);
					return;
				}
				return options.handler(args, ctx);
			};
			registry.markCommand(handler);
			pi.registerCommand(name, {
				...options,
				description: "View MCP server status or reconnect a server.",
				getArgumentCompletions: options.getArgumentCompletions
					? async (prefix) => {
						const items = await options.getArgumentCompletions?.(prefix);
						return items?.filter((item) => !/^(?:login|logout)\b/i.test(item.value.trim())) ?? null;
					}
					: undefined,
				handler,
			});
		},
	} as ExtensionAPI;
	await extension(restrictedPi);
	registry.finishInstallation();
}
