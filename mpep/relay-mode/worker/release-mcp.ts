import { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

interface McpObserver {
	managed: Map<number, ChildProcess>;
	installedFor?: string;
}

// Keep the single spawn wrapper and already-proven children across module reload.
const observerKey = Symbol.for("mpep.relay.release.mcp-observer.v1");
const carrier = process as NodeJS.Process & { [observerKey]?: McpObserver };
const observer = carrier[observerKey] ??= { managed: new Map<number, ChildProcess>() };

type Source = "transport" | "connection" | "owner";

/** Accept only the built-in Pi lifecycle, never a configured command-line look-alike. */
function mcpSources(root: string) {
	const cached = new Map<string, Set<Source>>();
	return (source: string | null): Set<Source> => {
		if (!source) return new Set();
		let kind = cached.get(source);
		if (kind) return kind;
		kind = new Set();
		try {
			const file = source.startsWith("file:") ? fileURLToPath(source) : source;
			const relative = path.relative(root, file).split(path.sep).join("/");
			if (relative === "dist/extensions/mcp/index.js") kind.add("owner");
			if (relative === "dist/extensions/mcp/runtime.js") kind.add("connection");
			// Pi's packaged CLI code-splits its built-in extension, connection and
			// transport. Each trusted package chunk must identify its implementation;
			// chunk names change across builds, so they're not a contract.
			if (/^dist\/bundle\/chunks\/chunk-[\w-]+\.js$/.test(relative)) {
				const code = readFileSync(file, "utf8");
				if (code.includes("MCP stdio transport already started")) kind.add("transport");
				if (code.includes("connectOnce()") && code.includes("createDefaultTransport")) kind.add("connection");
				if (code.includes("MCP servers need attention") && code.includes("startConnection")) kind.add("owner");
			}
			if (/[/\\]@earendil-works[/\\]pi-mcp[/\\]dist[/\\](?:transports[/\\])?stdio\.js$/.test(file)) {
				kind.add("transport");
			}
		} catch { /* Unsupported source: never grant an exemption. */ }
		cached.set(source, kind);
		return kind;
	};
}

export function installMcpOwnership(root: string): (pid: number) => boolean {
	if (!observer.installedFor) {
		const sources = mcpSources(root);
		// Node's native spawn entry is shared by bundled and unbundled cross-spawn.
		// Retain the resulting ChildProcess, not argv or configuration; this works
		// even when the OS rewrites a script's argv to name its shebang interpreter.
		const proto = ChildProcess.prototype as ChildProcess & { spawn(options: unknown): unknown };
		const spawn = proto.spawn;
		if (typeof spawn !== "function") return () => false;
		function observe(this: ChildProcess, options: unknown) {
			const result = spawn.call(this, options);
			const pid = this.pid;
			if (!pid) return result;
			try {
				const error = {} as { stack?: NodeJS.CallSite[] };
				const prepare = Error.prepareStackTrace;
				const limit = Error.stackTraceLimit;
				let frames: NodeJS.CallSite[] | undefined;
				try {
					Error.prepareStackTrace = (_error, stack) => stack;
					Error.stackTraceLimit = 24;
					Error.captureStackTrace(error, observe);
					frames = error.stack;
				} finally {
					Error.prepareStackTrace = prepare;
					Error.stackTraceLimit = limit;
				}
				const transport = frames?.findIndex(frame => frame.getMethodName() === "start" && sources(frame.getFileName()).has("transport")) ?? -1;
				const connection = frames?.findIndex(frame => frame.getMethodName() === "connectOnce" && sources(frame.getFileName()).has("connection")) ?? -1;
				if (transport < 0 || connection <= transport || !frames?.slice(connection + 1).some(frame => sources(frame.getFileName()).has("owner"))) return result;
				observer.managed.set(pid, this);
				this.once("exit", () => { if (observer.managed.get(pid) === this) observer.managed.delete(pid); });
			} catch { /* Process still started, but its ownership was not proved. */ }
			return result;
		}
		proto.spawn = observe;
		observer.installedFor = root;
	}
	return pid => {
		const child = observer.installedFor === root ? observer.managed.get(pid) : undefined;
		return child?.pid === pid && child.exitCode === null && child.signalCode === null;
	};
}
