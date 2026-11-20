import { createHash } from "node:crypto";
import { detectShellDeletion, type ShellDialect } from "./shell.ts";

export interface DeletionIntent {
	toolName: string;
	cwd: string;
	command: string;
	reasons: string[];
}

/** Newer Pi hosts expose the namespace but may omit the registration label from ToolInfo. */
interface ToolMetadata {
	label?: string;
	description?: string;
	namespace?: { name: string; aliases?: readonly string[] };
	parameters?: unknown;
}

type Input = Record<string, unknown>;

const filesystemNames = ["delete_file", "remove_file", "delete_directory", "remove_directory", "unlink", "rmdir"];
const filesystemActions = filesystemNames.map((name) => name.replaceAll("_", "[_.-]")).join("|");
const filesystemTool = new RegExp(`(?:^|__|[.:/\\\\])(${filesystemActions})$`, "i");
const shellNames = ["shell", "bash", "sh", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd", "terminal"];
const shellLanguage = `(?:${shellNames.join("|")})`;
const shellTool = new RegExp(`(?:^|[^a-z0-9])(?:${shellLanguage}|(?:run|execute)[_.-]command)(?:$|[^a-z0-9])`, "i");
const shellText = new RegExp(
	`\\b(?:${shellLanguage} (?:commands?|scripts?)|(?:commands?|scripts?) (?:to (?:run|execute) )?in (?:a |the )?${shellLanguage})\\b`,
	"i",
);
const shellDescription = /^(?:this tool\s+)?(?:executes?|runs?|invokes?)\b/i;
const pathObject = "(?:files?|director(?:y|ies)|folders?)";
const filesystemDescription = new RegExp(
	`^(?:this tool )?(?:deletes?|removes?|unlinks?) +(?:(?:a|an|the|specified|given|local|empty|existing|one or more) +)*${pathObject}`
		+ `(?=$|[.,;:]| +(?:from (?:the )?(?:filesystem|file system|disk)|at (?:the )?path|(?:or|and) ${pathObject})\\b)`,
	"i",
);
const knownMcpNames = [...new Set([
	...filesystemNames, ...shellNames,
	"run_command", "execute_command", "run_shell", "execute_shell", "run_powershell", "execute_powershell",
	"PowerShell", "runPowerShell", "executePowerShell",
].flatMap((name) => [
	name,
	name.replaceAll("_", "-"),
	name.replaceAll("_", "."),
	name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
]))];

function record(value: unknown): Input | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Input : undefined;
}

function words(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/power_shell/gi, "powershell").toLowerCase();
}

function spellings(name: string): string[] {
	// Camel-case splitting adds evidence, but must not erase literal case-insensitive
	// names such as `unLink`, `delete_fIle`, or `pWsh`.
	return [name.toLowerCase(), words(name)];
}

function dialectsFrom(name: string): ShellDialect[] {
	const parts = spellings(name).flatMap((spelling) => spelling.split(/[^a-z0-9]+/));
	const dialects: ShellDialect[] = [];
	if (parts.some((part) => part === "powershell" || part === "pwsh")) dialects.push("powershell");
	if (parts.includes("cmd")) dialects.push("cmd");
	if (parts.some((part) => ["bash", "sh", "zsh", "dash", "ksh"].includes(part))) dialects.push("posix");
	return dialects;
}

function rawToolPart(label: string): string {
	// The MCP server key is not part of the tool's identity or its shell dialect.
	return label.slice(label.indexOf("/") + 1);
}

/** Match Pi's MCP hash suffix for truncated or colliding names (64 characters maximum). */
function matchesMcpHash(exposed: string, server: string, original: string): boolean {
	const plain = `mcp__${server}__${original}`.replace(/[^A-Za-z0-9_]/g, "_");
	const prefix = `${plain.slice(0, 55)}_`;
	if (exposed.length !== prefix.length + 8 || !exposed.startsWith(prefix)) return false;
	const hash = createHash("sha256").update(`${server}\0${original}`).digest("hex").slice(0, 8);
	return exposed === prefix + hash;
}

function toolIdentity(toolName: string, aliases: readonly string[], info?: ToolMetadata) {
	const namespace = info?.namespace;
	const mcp = toolName.startsWith("mcp__") || namespace?.name.startsWith("mcp__");
	const namespacePrefix = namespace ? `${namespace.name}__` : undefined;
	const hasNamespace = namespacePrefix !== undefined && toolName.startsWith(namespacePrefix);
	const segments = toolName.startsWith("mcp__") ? toolName.slice(5).split("__") : [];
	const exposed = hasNamespace ? toolName.slice(namespacePrefix.length)
		: segments.length > 1 ? segments.slice(1).join("__") : toolName;
	const hashed = mcp && /_[a-f0-9]{8}$/.test(toolName);
	const description = mcp ? (info?.description ?? "").trim() : "";
	const described = /^MCP tool (\S+) from server \S+(?:\s|$)/i.exec(description);
	const originals = [...aliases, ...(mcp && info?.label ? [info.label] : [])].map(rawToolPart);

	// The main host may omit the raw label. Recover known names using the registered namespace
	// and hash, not the server-authored description. A truncated name cannot select a dialect.
	if (!originals.length && hashed) {
		for (const server of namespace?.aliases ?? []) {
			originals.push(...knownMcpNames.filter((name) => matchesMcpHash(toolName, server, name)));
		}
	}

	const unambiguous = !mcp || (!hashed && (hasNamespace || segments.length === 2));
	const trusted = originals.length ? originals : unambiguous ? [exposed] : [];
	const dialects = new Set(trusted.flatMap(dialectsFrom));
	// Descriptions and schema text only contribute positive evidence, never a narrower dialect or a veto.
	const hints = [...originals, exposed, ...(described ? [described[1]] : [])].flatMap(spellings);
	const schema = record(record(info?.parameters)?.properties);
	const describedFields = Object.entries(mcp ? schema ?? {} : {}).flatMap(([name, value]) => {
		const detail = record(value)?.description;
		return typeof detail === "string" && shellText.test(detail) ? [name] : [];
	});
	const shell = hints.some((name) => shellTool.test(name))
		|| (shellDescription.test(description) && shellText.test(description))
		|| describedFields.length > 0;
	const filesystem = hints.map((name) => filesystemTool.exec(name)).find(Boolean)?.[1]?.replace(/[.-]/g, "_");
	return {
		filesystem: filesystem ?? (filesystemDescription.test(description) ? "MCP tool description" : undefined),
		shell,
		dialect: dialects.size === 1 ? dialects.values().next().value : undefined,
		describedFields,
	};
}

/** Only command fields and shell-specific arguments are executable input, not arbitrary code or content. */
function commandsFrom(input: Input | undefined, shell: boolean, describedFields: string[]): string[] {
	if (!input) return [];
	const commands: string[] = [];
	const keys = new Set(["command", "cmd", ...(shell ? ["script", ...describedFields] : [])]);
	const collect = (fields: Input) => {
		for (const key of keys) {
			const value = fields[key];
			if (typeof value === "string") commands.push(value);
		}
	};
	collect(input);
	if (Array.isArray(input.commands)) {
		for (const item of input.commands) {
			if (typeof item === "string") commands.push(item);
			else {
				const fields = record(item);
				if (fields) collect(fields);
			}
		}
	}
	return commands;
}

function requestText(input: unknown): string {
	if (typeof input === "string") return input;
	// Tool inputs are normally JSON. Avoid throwing if a caller supplies a non-JSON value.
	try { return JSON.stringify(input) ?? String(input); }
	catch { return String(input); }
}

/** Inspect literal commands or filesystem tools, not arbitrary code whose nested calls are gated separately. */
export function detectDeletion(
	toolName: string,
	input: unknown,
	cwd: string,
	toolAliases: readonly string[] = [],
	metadata?: ToolMetadata,
): DeletionIntent | undefined {
	const fields = record(input);
	for (const key of ["cwd", "workdir", "working_directory"]) {
		if (typeof fields?.[key] === "string") {
			cwd = fields[key];
			break;
		}
	}
	const { filesystem, shell, dialect, describedFields } = toolIdentity(toolName, toolAliases, metadata);
	if (filesystem) {
		return { toolName, cwd, command: requestText(input), reasons: [`Filesystem deletion tool: ${filesystem}`] };
	}
	const commands = commandsFrom(fields, shell, describedFields);
	const reasons = [...new Set(commands.flatMap((command) => detectShellDeletion(command, dialect)))];
	if (!reasons.length) return undefined;
	// Keep harmless commands too, to show the full batch being approved.
	return { toolName, cwd, command: commands.join("\n"), reasons };
}
