import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface McpChildOwnership {
	(pid: number): boolean;
	/** Retain detached transport groups until a verified process table no longer contains them. */
	posixGroups?(observedGroups: ReadonlySet<number>): Iterable<number>;
}

interface McpObserver {
	managed: Map<number, ChildProcess>;
	groups: Set<number>;
	installedFor?: string;
}

// Pi reloads the extension modules without reloading its own MCP connections.
const observerKey = Symbol.for("mpep.relay.release.mcp-observer.v2");
const carrier = process as NodeJS.Process & { [observerKey]?: McpObserver };
const observer = carrier[observerKey] ??= { managed: new Map<number, ChildProcess>(), groups: new Set<number>() };

type Source = "transport" | "connection" | "owner";

function stackUntil(wrapper: Function): NodeJS.CallSite[] {
	const error = {} as { stack?: NodeJS.CallSite[] };
	const prepare = Error.prepareStackTrace;
	const limit = Error.stackTraceLimit;
	try {
		Error.prepareStackTrace = (_error, stack) => stack;
		Error.stackTraceLimit = 24;
		Error.captureStackTrace(error, wrapper);
		return error.stack ?? [];
	} finally {
		Error.prepareStackTrace = prepare;
		Error.stackTraceLimit = limit;
	}
}

function canonicalFile(source: string): string {
	return realpathSync(source.startsWith("file:") ? fileURLToPath(source) : source);
}

/** Find only implementation modules from the worker's own Pi installation. */
function mcpSources(root: string, bundle: boolean | undefined) {
	const known = new Map<string, Set<Source>>();
	const cached = new Map<string, Set<Source>>();
	const empty = new Set<Source>();
	const mark = (file: string, kind: Source) => {
		const relative = path.relative(root, file);
		if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
		let kinds = known.get(file);
		if (!kinds) known.set(file, kinds = new Set());
		kinds.add(kind);
	};
	if (bundle !== true) {
		const directory = path.join(root, "dist", "extensions", "mcp");
		try {
			const runtime = canonicalFile(path.join(directory, "runtime.js"));
			mark(runtime, "connection");
			mark(canonicalFile(path.join(directory, "index.js")), "owner");
			// The unbundled MCP package may be hoisted or symlinked. Resolve it
			// from Pi's runtime, never accept a matching package path elsewhere.
			const manifest = nodeModule.findPackageJSON?.("@earendil-works/pi-mcp", pathToFileURL(runtime));
			if (manifest) {
				const dist = path.join(path.dirname(manifest), "dist");
				for (const relative of ["transports/stdio.js", "stdio.js"]) {
					try {
						const file = canonicalFile(path.join(dist, relative));
						known.set(file, new Set(["transport"]));
					} catch { /* The other package layout may exist. */ }
				}
			}
		} catch { /* This Pi layout may not expose built-in MCP. */ }
	}
	if (bundle !== false) {
		const chunks = path.join(root, "dist", "bundle", "chunks");
		try {
			for (const name of readdirSync(chunks)) {
				if (!/^chunk-[\w-]+\.js$/.test(name)) continue;
				try {
					const file = canonicalFile(path.join(chunks, name));
					if (path.dirname(file) !== chunks) continue;
					const code = readFileSync(file, "utf8");
					if (code.includes("MCP stdio transport already started")) mark(file, "transport");
					if (code.includes("connectOnce()") && code.includes("createDefaultTransport")) mark(file, "connection");
					if (code.includes("MCP servers need attention") && code.includes("startConnection")) mark(file, "owner");
				} catch { /* An unreadable chunk does not prove any ownership. */ }
			}
		} catch { /* Unbundled Pi does not have these chunks. */ }
	}
	return {
		connections: [...known].filter(([, kinds]) => kinds.has("connection")).map(([file]) => file),
		has(frame: NodeJS.CallSite | undefined, kind: Source) {
			const source = frame?.getFileName();
			if (!source) return false;
			let kinds = cached.get(source);
			if (!kinds) {
				try { kinds = known.get(canonicalFile(source)); } catch { /* Not an installed source. */ }
				cached.set(source, kinds ??= empty);
			}
			return kinds.has(kind);
		},
	};
}

interface ConnectionPrototype {
	getClient(this: object, ...args: unknown[]): unknown;
	connectOnce(this: object, ...args: unknown[]): unknown;
}

function patchMcpConnections(root: string, sources: ReturnType<typeof mcpSources>) {
	const trusted = new WeakSet<object>();
	const opening = new AsyncLocalStorage<object>();
	const patched = new WeakSet<ConnectionPrototype>();
	const host = nodeModule.createRequire(path.join(root, "package.json"));
	for (const file of sources.connections) {
		try {
			// require() and import() share this ESM module instance. The class
			// can be re-exported under a generated bundle name.
			const exports = host(file) as Record<string, { prototype?: ConnectionPrototype }>;
			for (const value of Object.values(exports)) {
				const proto = value?.prototype;
				if (!proto || patched.has(proto) || !Object.hasOwn(proto, "getClient") || !Object.hasOwn(proto, "connectOnce")) continue;
				const { getClient, connectOnce } = proto;
				if (typeof getClient !== "function" || typeof connectOnce !== "function") continue;
				proto.getClient = function observeOwner(this: object, ...args: unknown[]) {
					// Initial startup calls this directly from the built-in extension.
					// Reconnect can cross an await and lose that frame; only the same
					// previously witnessed connection object may carry the identity.
					try {
						if (!trusted.has(this) && sources.has(stackUntil(observeOwner)[0], "owner")) trusted.add(this);
					} catch { /* A failed observation must not disrupt Pi's connection. */ }
					return getClient.apply(this, args);
				};
				proto.connectOnce = function observeConnect(this: object, ...args: unknown[]) {
					if (!trusted.has(this)) return connectOnce.apply(this, args);
					return opening.run(this, () => connectOnce.apply(this, args));
				};
				patched.add(proto);
			}
		} catch { /* This host cannot prove a connection identity. */ }
	}
	return opening;
}

export function installMcpOwnership(root: string, bundle?: boolean): McpChildOwnership {
	if (!observer.installedFor) {
		const sources = mcpSources(root, bundle);
		const opening = patchMcpConnections(root, sources);
		// Native spawn is shared by bundled and unbundled cross-spawn. Keep
		// the exact ChildProcess instead of comparing argv or configuration.
		const proto = ChildProcess.prototype as ChildProcess & { spawn(options: { detached?: boolean }): unknown };
		const spawn = proto.spawn;
		if (typeof spawn !== "function") return () => false;
		function observe(this: ChildProcess, options: { detached?: boolean }) {
			const result = spawn.call(this, options);
			const pid = this.pid;
			if (!pid || !opening.getStore()) return result;
			try {
				const frames = stackUntil(observe);
				const transport = frames.findIndex(frame => frame.getMethodName() === "start" && sources.has(frame, "transport"));
				// V8 no longer reports the original implementation as a method
				// once our wrapper replaces its prototype slot.
				if (transport < 0 || !frames.slice(transport + 1).some(frame =>
					frame.getFunctionName()?.split(".").at(-1) === "connectOnce" && sources.has(frame, "connection"))) return result;
				this.once("exit", () => { if (observer.managed.get(pid) === this) observer.managed.delete(pid); });
				observer.managed.set(pid, this);
				// The leader can exit first. Keep the separate group for later
				// inspection, but never grant its other members MCP ownership.
				if (process.platform !== "win32" && options.detached === true) observer.groups.add(pid);
			} catch { /* The process started but its ownership was not proved. */ }
			return result;
		}
		proto.spawn = observe;
		observer.installedFor = root;
	}
	const owns: McpChildOwnership = pid => {
		const child = observer.installedFor === root ? observer.managed.get(pid) : undefined;
		return child?.pid === pid && child.exitCode === null && child.signalCode === null;
	};
	owns.posixGroups = observedGroups => {
		if (observer.installedFor !== root) return [];
		for (const pgid of observer.groups) if (!observedGroups.has(pgid)) observer.groups.delete(pgid);
		return observer.groups;
	};
	return owns;
}
