import { ChildProcess } from "node:child_process";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readLinuxProcessStartTime, type PosixProcessRow } from "../process-posix-table.mjs";

export interface McpChildOwnership {
	(pid: number): boolean;
	/** Inspect detached transport groups against verified rows, including their leaders. */
	posixGroups?(rows: ReadonlyMap<number, PosixProcessRow>): Iterable<number>;
}

interface StdioTransport {
	start(...args: unknown[]): unknown;
	child?: ChildProcess;
	closed?: boolean;
}

interface TransportChild {
	connection: object;
	transport: StdioTransport;
	child: ChildProcess;
	startTime?: string;
}

interface McpObserver {
	managed: Map<number, TransportChild>;
	current: WeakMap<object, TransportChild>;
	groups: Map<number, TransportChild>;
	installedFor?: string;
}

// Pi reloads the extension modules without reloading its own MCP connections.
const observerKey = Symbol.for("mpep.christina.release.mcp-observer.v3");
const carrier = process as NodeJS.Process & { [observerKey]?: McpObserver };
const observer: McpObserver = carrier[observerKey] ??= { managed: new Map(), current: new WeakMap(), groups: new Map() };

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
		const connectionFiles: string[] = [];
		try {
			for (const name of readdirSync(chunks)) {
				if (!/^chunk-[\w-]+\.js$/.test(name)) continue;
				try {
					const file = canonicalFile(path.join(chunks, name));
					if (path.dirname(file) !== chunks) continue;
					const code = readFileSync(file, "utf8");
					if (code.includes("MCP stdio transport already started")) mark(file, "transport");
					// Match the method body, not a call site. Pi 1.8 added protocol and timeout
					// parameters without changing the default factory or how the connection calls it.
					if (code.includes("createDefaultTransport") &&
						/\bconnectOnce\s*\([^(){};]*\)\s*\{/.test(code) &&
						/\bthis\.createTransport\s*\(/.test(code)) {
						connectionFiles.push(file);
					}
					if (code.includes("MCP servers need attention") && code.includes("startConnection")) mark(file, "owner");
				} catch { /* An unreadable chunk does not prove any ownership. */ }
			}
		} catch { /* Unbundled Pi does not have these chunks. */ }
		// This only locates the implementation. Runtime ownership still needs the
		// owner, connection and transport frames; ambiguous bundle matches prove nothing.
		if (connectionFiles.length === 1) mark(connectionFiles[0], "connection");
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

interface Opening {
	spawns: Map<ChildProcess, boolean>;
}

type ActiveTransport = { opening?: Opening };

function recordTransport(connection: object, transport: StdioTransport | undefined, opening: Opening) {
	const child = transport?.child;
	const pid = child?.pid;
	if (!transport || !child || !pid || !opening.spawns.has(child)) return;
	const record = { connection, transport, child, startTime: readLinuxProcessStartTime(pid) };
	child.once("exit", () => {
		if (observer.managed.get(pid) === record) observer.managed.delete(pid);
		if (observer.current.get(connection) === record) observer.current.delete(connection);
	});
	observer.managed.set(pid, record);
	observer.current.set(connection, record);
	// The leader can exit first. Keep the separate group for later inspection,
	// but never grant ownership to any of its other members.
	if (process.platform !== "win32" && opening.spawns.get(child)) observer.groups.set(pid, record);
}

function observeTransportStart(connection: object, transport: StdioTransport, active: ActiveTransport): (() => void) | undefined {
	const start = transport?.start;
	if (typeof start !== "function") return;
	const descriptor = Object.getOwnPropertyDescriptor(transport, "start");
	function observeStart(this: StdioTransport, ...args: unknown[]) {
		if (this !== transport) return start.apply(this, args);
		const prior = active.opening;
		const opening: Opening = { spawns: new Map() };
		active.opening = opening;
		try {
			return start.apply(this, args);
		} finally {
			active.opening = prior;
			// The original start stores its native child before it first awaits.
			// Nothing spawned later by a callback can inherit this observation.
			try { recordTransport(connection, transport, opening); } catch { /* No exemption without proof. */ }
		}
	}
	Object.defineProperty(transport, "start", { configurable: true, value: observeStart });
	return () => {
		if (descriptor) Object.defineProperty(transport, "start", descriptor);
		else Reflect.deleteProperty(transport, "start");
	};
}

function patchMcpConnections(root: string, sources: ReturnType<typeof mcpSources>, active: ActiveTransport) {
	const trusted = new WeakSet<object>();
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
					// A new opening supersedes the old exemption even if it does not
					// produce an observable stdio transport (for example, HTTP).
					observer.current.delete(this);
					const factory = Object.getOwnPropertyDescriptor(this, "createTransport");
					if (!factory?.writable || typeof factory.value !== "function") return connectOnce.apply(this, args);
					const create = factory.value as (...args: unknown[]) => StdioTransport;
					const connection = this;
					let restoreStart: (() => void) | undefined;
					function observeFactory(this: object, ...args: unknown[]) {
						const transport = create.apply(this, args);
						try {
							if (this === connection && sources.has(stackUntil(observeFactory)[0], "connection")) {
								restoreStart = observeTransportStart(connection, transport, active);
							}
						} catch { /* The returned transport was not proved. */ }
						return transport;
					}
					// Pi synchronously passes the factory result to McpClient.connect,
					// which calls start. Other transports launched by the factory or
					// connection have no wrapper on their own start method.
					Object.defineProperty(this, "createTransport", { ...factory, value: observeFactory });
					try {
						return connectOnce.apply(this, args);
					} finally {
						Object.defineProperty(this, "createTransport", factory);
						restoreStart?.();
					}
				};
				patched.add(proto);
			}
		} catch { /* This host cannot prove a connection identity. */ }
	}
}

function isNewGroupLeader(pgid: number, record: TransportChild, row: PosixProcessRow): boolean {
	return row.ppid !== process.pid || observer.managed.get(pgid) !== record ||
		(record.startTime !== undefined && row.startTime !== undefined && record.startTime !== row.startTime);
}

export function installMcpOwnership(root: string, bundle?: boolean): McpChildOwnership {
	if (!observer.installedFor) {
		const sources = mcpSources(root, bundle);
		const active: ActiveTransport = {};
		// Native spawn is shared by bundled and unbundled cross-spawn. Keep
		// the exact ChildProcess instead of comparing argv or configuration.
		const proto = ChildProcess.prototype as ChildProcess & { spawn(options: { detached?: boolean }): unknown };
		const spawn = proto.spawn;
		if (typeof spawn !== "function") return () => false;
		function observe(this: ChildProcess, options: { detached?: boolean }) {
			const result = spawn.call(this, options);
			const opening = active.opening;
			if (!this.pid || !opening) return result;
			try {
				const frames = stackUntil(observe);
				// The verified stdio implementation must be the method invoked by
				// our wrapper, not a separate transport called by a custom start.
				if (frames.some((frame, index) => frame.getFunctionName()?.split(".").at(-1) === "start" &&
					sources.has(frame, "transport") && frames[index + 1]?.getFunctionName()?.split(".").at(-1) === "observeStart")) {
					opening.spawns.set(this, options.detached === true);
				}
			} catch { /* The process started but its ownership was not proved. */ }
			return result;
		}
		patchMcpConnections(root, sources, active);
		proto.spawn = observe;
		observer.installedFor = root;
	}
	const owns: McpChildOwnership = pid => {
		const record = observer.installedFor === root ? observer.managed.get(pid) : undefined;
		if (!record) return false;
		const { child, connection, transport, startTime } = record;
		return observer.current.get(connection) === record && transport.child === child && !transport.closed &&
			child.pid === pid && child.exitCode === null && child.signalCode === null &&
			(process.platform !== "linux" || (startTime !== undefined && startTime === readLinuxProcessStartTime(pid)));
	};
	owns.posixGroups = rows => {
		if (observer.installedFor !== root || !observer.groups.size) return [];
		const observed = new Set<number>();
		for (const { pgid } of rows.values()) if (observer.groups.has(pgid)) observed.add(pgid);
		for (const [pgid, record] of observer.groups) {
			const leader = rows.get(pgid);
			// A verified new leader is positive evidence that this PGID is now
			// unrelated. Without a leader, live orphan members can still be ours.
			if (!observed.has(pgid) || (leader?.pgid === pgid && isNewGroupLeader(pgid, record, leader))) {
				observer.groups.delete(pgid);
			}
		}
		return observer.groups.keys();
	};
	return owns;
}
