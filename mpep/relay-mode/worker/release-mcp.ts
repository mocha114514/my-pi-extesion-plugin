import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import * as path from "node:path";
import { getAgentDir, getPackageDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ChildCommand {
	line: string;
	/** POSIX ps flattens argument boundaries; require independent argv evidence there. */
	argv?: readonly string[];
}
export type McpSpec = (child: ChildCommand) => boolean;

interface Server {
	name: string;
	config: { command?: string; url?: string; args?: string[]; env?: Record<string, string>; cwd?: string; enabled?: boolean };
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	return value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))
		? path.join(homedir(), value.slice(2)) : value;
}

/** Windows/libuv serialization for normal (non-verbatim) spawn arguments. */
function quoteArg(value: string): string {
	if (value && !/[ \t"]/.test(value)) return value;
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

interface WindowsLaunch {
	command: string;
	args: string[];
	file?: string;
	options: { windowsVerbatimArguments?: boolean };
}
type ParseLaunch = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => WindowsLaunch;

function windowsSpec(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, parse: ParseLaunch): McpSpec | undefined {
	// Use Pi's own cross-spawn to reproduce shim quoting (including double escaping), not a shell tokenizer.
	const parsed = parse(command, args, { cwd, env });
	if (!parsed.file) return undefined;
	const norm = (value: string) => path.win32.normalize(value).toLowerCase();
	const verbatim = parsed.options.windowsVerbatimArguments === true;
	const programs = new Set([norm(parsed.command)]);
	if (!verbatim && parsed.command === command) {
		programs.add(norm(parsed.file));
		if (path.win32.basename(command) === command) programs.add(norm(path.win32.basename(parsed.file)));
	}
	const tail = parsed.args.map(arg => verbatim ? arg : quoteArg(arg)).join(" ");
	const systemCmd = process.env.SystemRoot && path.win32.join(process.env.SystemRoot, "System32", "cmd.exe");
	const batch = verbatim && systemCmd && norm(parsed.command) === norm(systemCmd) && /\.(cmd|bat)$/i.test(parsed.file);
	if (batch) {
		programs.add("cmd");
		programs.add("cmd.exe");
	}
	// A plain cmd /c launch has no cross-spawn escaping. Only recognize this alternate form
	// for an exact resolved batch file and literal tokens; never reinterpret shell operators.
	const simpleBatch = batch && [parsed.file, ...args].every(token => /^[\w./\\:@+=,-]+$/.test(token));
	const batchPath = norm(parsed.file);
	return ({ line }) => {
		const match = /^(?:"([^"\r\n]+)"|([^\s"]+))(?: (.*))?$/s.exec(line);
		if (!match || !programs.has(norm(match[1] ?? match[2]!))) return false;
		const actual = match[3] ?? "";
		if (actual === tail) return true;
		const simple = simpleBatch && /^\/c ([^\s"]+)(?: (.*))?$/i.exec(actual);
		return !!simple && norm(simple[1]!) === batchPath && (simple[2] ?? "") === args.join(" ");
	};
}

function posixSpec(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): McpSpec | undefined {
	const candidates = command.includes("/") ? [path.resolve(cwd, command)]
		: (env.PATH ?? "/usr/bin:/bin").split(":").map(dir => path.resolve(cwd, dir, command));
	const executable = candidates.find(file => {
		try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
	});
	if (!executable) return undefined;
	return ({ argv, line }) => !!argv && argv.length === args.length + 1 &&
		(argv[0] === command || argv[0] === executable) && args.every((arg, i) => argv[i + 1] === arg) &&
		line === argv.join(" ");
}

const namespace = (server: Server) => server.name.replaceAll("-", "_");
const hostModule = () => createRequire(path.join(getPackageDir(), "package.json"));

function fileServers(ctx: ExtensionContext): Server[] {
	// This loader is internal to Pi. An incompatible host grants no exemptions.
	const { loadMcpConfig } = hostModule()("./dist/extensions/mcp/config.js");
	const result = loadMcpConfig({ agentDir: getAgentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
	if (result.errors.length) throw new Error("MCP configuration unavailable");
	return result.servers;
}

function launchKey({ config }: Server): string {
	return createHash("sha256").update(JSON.stringify([config.command, config.args, config.cwd, config.env])).digest("hex");
}

/** Pi reads files at session_start, not when an unrelated edit lands on disk. Keep no raw credentials here. */
export function snapshotMcpFiles(ctx: ExtensionContext): ReadonlyMap<string, string> | undefined {
	try {
		return new Map(fileServers(ctx).map(server => [namespace(server), launchKey(server)]));
	} catch {
		return undefined;
	}
}

/** Only grant slots from the running host's built-in MCP configuration. Never log specs or config errors. */
export function configuredMcpSpecs(
	pi: ExtensionAPI, ctx: ExtensionContext, initial: ReadonlyMap<string, string> | undefined,
): McpSpec[] {
	try {
		const registry = pi as ExtensionAPI & { getMcpServers?(): Server[] };
		if (!initial || !registry.getMcpServers || !pi.getCommands().some(cmd => cmd.sourceInfo.path === "builtin:mcp")) return [];
		const host = hostModule();
		const current = fileServers(ctx);
		const servers = [
			...current.filter(s => initial.get(namespace(s)) === launchKey(s)),
			...registry.getMcpServers().filter(s => !initial.has(namespace(s))),
		];
		const specs: McpSpec[] = [];
		const { resolveConfigValueOrThrow } = host("./dist/core/resolve-config-value.js");
		for (const { config } of servers) {
			if (!config.command || config.url !== undefined || config.enabled === false) continue;
			const env = { ...process.env };
			// Pi expands environment templates in env only; command and args expand only a leading tilde.
			// Never re-execute a shell-backed credential lookup during release.
			const entries = Object.entries(config.env ?? {});
			if (entries.some(([, value]) => value.startsWith("!"))) continue;
			for (const [key, value] of entries) env[key] = resolveConfigValueOrThrow(value, "MCP environment");
			const cmd = expandHome(config.command);
			const args = (config.args ?? []).map(expandHome);
			const cwd = path.resolve(ctx.cwd, expandHome(config.cwd ?? "."));
			const spec = process.platform === "win32"
				? windowsSpec(cmd, args, cwd, env, host("cross-spawn")._parse)
				: posixSpec(cmd, args, cwd, env);
			if (spec) specs.push(spec);
		}
		return specs;
	} catch {
		return [];
	}
}
