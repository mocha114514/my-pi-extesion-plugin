/**
 * Child-only MCP bridge. Reuses Pi's transports, exposure modes and lifecycle, but
 * supplies only configured, enabled servers named by the agent's `mcp` frontmatter.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { installMcpRegistryPolicy } from "./child-mcp-registry.ts";
import { isMcpDiscoveryTool, MCP_DISCOVERY_EXTENSIONS, MCP_SERVERS_ENV, readMcpNames, selectMcpServers, type ConfiguredMcpServer } from "./mcp.ts";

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
	const root = Pi.getPackageDir();
	const source = [
		join(root, "dist", "extensions", "mcp", "config.js"),
		join(root, "src", "extensions", "mcp", "config.ts"),
	].find((candidate) => existsSync(candidate));
	if (!source) {
		throw new Error("Subagent MCP requires a Pi installation that ships its native MCP config loader.");
	}
	const module = await import(pathToFileURL(source).href) as { loadMcpConfig?: LoadMcpConfig };
	if (typeof module.loadMcpConfig !== "function") {
		throw new Error("This Pi installation does not expose the expected MCP config loader.");
	}
	return module.loadMcpConfig;
}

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
	const extension = createMcpExtension({
		loadConfig(ctx) {
			const trustedContext = ctx as ExtensionContext & { isProjectTrusted?: () => boolean };
			const loaded = loadMcpConfig({
				agentDir: Pi.getAgentDir(),
				cwd: ctx.cwd,
				projectTrusted: trustedContext.isProjectTrusted?.() === true,
			});
			return { ...loaded, servers: selectMcpServers(loaded.servers, names) };
		},
		// Reject writes through Pi's MCP server configuration callback (mcp.json).
		updateConfig() {
			throw new Error("Subagent MCP configuration is read-only; edit Pi's mcp.json outside the subagent.");
		},
	});

	// Accept only mcp.json entries, and disable the explicit /mcp login and logout commands.
	// Native OAuth still uses Pi's shared credential store, including automatic refresh writes.
	const registry = installMcpRegistryPolicy();
	const restrictedPi = {
		...pi,
		getMcpServers: () => [],
		registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
			// Mark before registration: Pi can synchronously refresh the registry.
			registry.markTool(tool);
			pi.registerTool(tool);
		},
		getAllTools() {
			// The registry has already dropped explicit denials. Pi checks discovery
			// metadata before activation, so do not count a same-named replacement
			// as a working discovery route, even if the session activated it.
			return pi.getAllTools().map((tool) =>
				Object.hasOwn(MCP_DISCOVERY_EXTENSIONS, tool.name) &&
				!isMcpDiscoveryTool(tool.name, tool.sourceInfo?.path)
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
}
