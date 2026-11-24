import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";

export const TREE_CHANNEL_PREFIX = "MPEP_RELAY_TREE_CHANNEL:v1:";
const HOST = "127.0.0.1";
const TIMEOUT_MS = 30_000;
const MAX_MANIFEST_BYTES = 150;
// This is a transport resource budget, not a whole-tree JSON.stringify limit.
// In particular, both a tree and any one entry can exceed 32 MiB.
const MAX_BYTES = 192 * 1024 * 1024;
const MAX_RECORDS = 200_000;
const MAX_DEPTH = 64;
const STRING_CHUNK = 16 * 1024;
const AUTH_BYTES = 32;
const SECRET = /^[a-f0-9]{64}$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type RecordLike = Record<string, unknown>;
export type TreeChannel = { port: number; token: string };
export type VerifiedTree = { sessionId: string; leafId: string | null; tree: unknown[] };
type WireNode = { entry: RecordLike; label?: string; labelTimestamp?: string; children: WireNode[] };

export class TreeInspectionError extends Error {}

function isRecord(value: unknown): value is RecordLike {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f\x7f]/u.test(value);
}

export function parseTreeChannel(message: string): TreeChannel | undefined {
	if (message.length > TREE_CHANNEL_PREFIX.length + 70 || !message.startsWith(TREE_CHANNEL_PREFIX)) return;
	const [portString, token, extra] = message.slice(TREE_CHANNEL_PREFIX.length).split(":");
	const port = Number(portString);
	if (!Number.isInteger(port) || port < 1 || port > 65_535 || !token || !SECRET.test(token) || extra !== undefined) return;
	return { port, token };
}

/** Stream JSON strings without ever allocating an escaped copy of a large field.
 * Keep surrogate pairs together, including pairs crossing a chunk boundary. */
function* quote(text: string): Generator<string> {
	if (text.length <= STRING_CHUNK) {
		yield JSON.stringify(text);
		return;
	}
	if (text.length > MAX_BYTES) throw new Error("Worker tree exceeds the inspection budget.");
	yield '"';
	for (let i = 0; i < text.length;) {
		let end = Math.min(i + STRING_CHUNK, text.length);
		const tail = text.charCodeAt(end - 1);
		if (end < text.length && tail >= 0xd800 && tail <= 0xdbff) end--;
		yield JSON.stringify(text.slice(i, end)).slice(1, -1);
		i = end;
	}
	yield '"';
}

/** Pi entries are JSON records. Honor wire-level omissions and toJSON (e.g. Date).
 * The tree topology is framed separately, so this depth limit does not limit history depth. */
function* json(value: unknown, depth = 0, key = ""): Generator<string> {
	if (depth > MAX_DEPTH) throw new Error("Worker tree contains an excessively nested entry.");
	if (value && typeof value === "object" && "toJSON" in value && typeof value.toJSON === "function") {
		value = value.toJSON(key);
	}
	if (typeof value === "string") {
		yield* quote(value);
	} else if (Array.isArray(value)) {
		if (value.length > MAX_BYTES) throw new Error("Worker tree exceeds the inspection budget.");
		yield "[";
		for (let i = 0; i < value.length; i++) {
			if (i !== 0) yield ",";
			yield* json(value[i], depth + 1, String(i));
		}
		yield "]";
	} else if (isRecord(value)) {
		yield "{";
		let first = true;
		for (const name of Object.keys(value)) {
			const field: unknown = value[name];
			if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
			if (!first) yield ",";
			first = false;
			yield* quote(name);
			yield ":";
			yield* json(field, depth + 1, name);
		}
		yield "}";
	} else {
		yield JSON.stringify(value) ?? "null";
	}
}

/** Flat preorder records carry Pi's exact root/child order and resolved labels.
 * One capture supplies the session ID, leaf and all records; no before/after probes. */
function* records(snapshot: VerifiedTree): Generator<unknown> {
	if (!isId(snapshot.sessionId) || !(snapshot.leafId === null || isId(snapshot.leafId))) {
		throw new Error("Worker tree has invalid session or leaf identity.");
	}
	yield [snapshot.sessionId, snapshot.leafId];
	const stack: Array<{ nodes: unknown[]; next: number; parent: number }> = [{ nodes: snapshot.tree, next: 0, parent: -1 }];
	let count = 0;
	while (stack.length > 0) {
		const frame = stack.at(-1)!;
		if (frame.next === frame.nodes.length) {
			stack.pop();
			continue;
		}
		const node = frame.nodes[frame.next++];
		if (!isRecord(node) || !isRecord(node.entry) || !isId(node.entry.id) || !Array.isArray(node.children) ||
			!(node.label == null || typeof node.label === "string") || !(node.labelTimestamp == null || typeof node.labelTimestamp === "string") ||
			++count > MAX_RECORDS) {
			throw new Error("Worker tree is malformed or exceeds the entry budget.");
		}
		yield [frame.parent, node.entry, node.label ?? null, node.labelTimestamp ?? null];
		if (node.children.length) stack.push({ nodes: node.children, next: 0, parent: count - 1 });
	}
}

function* wire(snapshot: VerifiedTree): Generator<string> {
	for (const record of records(snapshot)) {
		yield* json(record);
		yield "\n";
	}
}

function measure(snapshot: VerifiedTree): { digest: string; bytes: number } {
	const hash = createHash("sha256");
	let bytes = 0;
	for (const part of wire(snapshot)) {
		bytes += Buffer.byteLength(part);
		if (bytes > MAX_BYTES) throw new Error("Worker tree exceeds the inspection byte budget.");
		hash.update(part);
	}
	return { digest: hash.digest("hex"), bytes };
}

function authenticate(token: string, nonce: Buffer, domain: string): Buffer {
	return createHmac("sha256", Buffer.from(token, "hex")).update(domain).update(nonce).digest();
}

async function writeTree(socket: Socket, capture: () => VerifiedTree, sign: (manifest: string) => string): Promise<void> {
	let snapshot: VerifiedTree;
	let manifest: ReturnType<typeof measure>;
	try {
		// No await until capture and validation/measurement are finished. Pi's entry
		// records are append-only; its getTree creates a fresh array and fresh nodes.
		snapshot = capture();
		manifest = measure(snapshot);
	} catch {
		// Never send any portion of a tree that failed worker-side preflight.
		socket.end(sign("refused"));
		return;
	}
	socket.write(sign(`${manifest.bytes}:${manifest.digest}`));
	let sent = 0;
	let chunk = "";
	for (const part of wire(snapshot)) {
		chunk += part;
		if (chunk.length < 64 * 1024) continue;
		sent += Buffer.byteLength(chunk);
		if (sent > manifest.bytes || socket.destroyed) { socket.destroy(); return; }
		if (!socket.write(chunk)) {
			// A peer may cancel or reload while blocked on backpressure.
			const controller = new AbortController();
			const closed = () => controller.abort();
			socket.once("close", closed);
			try { await once(socket, "drain", { signal: controller.signal }); }
			finally { socket.off("close", closed); }
		}
		chunk = "";
	}
	if (sent + Buffer.byteLength(chunk) !== manifest.bytes) socket.destroy();
	else socket.end(chunk);
}

/** A worker-local, authenticated, read-only channel. Never call Pi prompt/input
 * hooks; even if the extension disappears the receiver can only refuse or close. */
export async function openTreeChannel(capture: () => VerifiedTree): Promise<TreeChannel & { close(): void }> {
	const token = randomBytes(32).toString("hex");
	const sockets = new Set<Socket>();
	let inProgress = false;
	const server = createServer((socket) => {
		if (sockets.size >= 4) { socket.destroy(); return; }
		sockets.add(socket);
		socket.setTimeout(TIMEOUT_MS, () => socket.destroy());
		socket.on("error", () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
		const request = Buffer.alloc(2 * AUTH_BYTES);
		let received = 0;
		const onRequest = (bytes: Buffer) => {
			if (bytes.length > request.length - received) { socket.destroy(); return; }
			received += bytes.copy(request, received);
			if (received !== request.length) return;
			socket.off("data", onRequest);
			const nonce = request.subarray(0, AUTH_BYTES);
			if (!timingSafeEqual(request.subarray(AUTH_BYTES), authenticate(token, nonce, "request"))) {
				socket.destroy();
				return;
			}
			const sign = (manifest: string) => `${manifest}:${authenticate(token, nonce, `manifest:${manifest}`).toString("hex")}\n`;
			if (inProgress) { socket.end(sign("busy")); return; }
			inProgress = true;
			void writeTree(socket, capture, sign)
				.catch(() => socket.destroy())
				.finally(() => { inProgress = false; });
		};
		socket.on("data", onRequest);
	});
	server.unref();
	server.listen({ host: HOST, port: 0, exclusive: true });
	await once(server, "listening");
	server.on("error", () => {
		server.close();
		for (const socket of sockets) socket.destroy();
	});
	const address = server.address();
	if (!address || typeof address === "string") { server.close(); throw new Error("Cannot open worker tree channel."); }
	return {
		port: address.port, token,
		close() {
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}

export async function readTreeChannel(channel: TreeChannel, signal?: AbortSignal): Promise<VerifiedTree> {
	if (signal?.aborted) throw new TreeInspectionError("Worker tree inspection was cancelled.");
	const socket = createConnection({ host: HOST, port: channel.port });
	const timer = setTimeout(() => socket.destroy(new TreeInspectionError("Worker tree inspection timed out.")), TIMEOUT_MS);
	const abort = () => socket.destroy(new TreeInspectionError("Worker tree inspection was cancelled."));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const nonce = randomBytes(AUTH_BYTES);
		socket.write(Buffer.concat([nonce, authenticate(channel.token, nonce, "request")]));
		let parts: Buffer[] = [];
		let recordBytes = 0;
		let manifest: { bytes: number; digest: string } | undefined;
		let result: VerifiedTree | undefined;
		let bytes = 0;
		const hash = createHash("sha256");
		const nodes: WireNode[] = [];
		for await (const chunk of socket as AsyncIterable<Buffer>) {
			for (let start = 0; start < chunk.length;) {
				const nl = chunk.indexOf(0x0a, start);
				const end = nl < 0 ? chunk.length : nl + 1;
				const part = chunk.subarray(start, end);
				start = end;
				parts.push(part);
				recordBytes += part.length;
				if (manifest) {
					bytes += part.length;
					if (bytes > manifest.bytes) throw new TreeInspectionError("Invalid worker tree length.");
					hash.update(part);
				} else if (recordBytes > MAX_MANIFEST_BYTES) throw new TreeInspectionError("Invalid worker tree manifest.");
				if (nl < 0) continue;
				const text = utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, recordBytes));
				parts = [];
				recordBytes = 0;
				if (!manifest) {
					const separator = text.lastIndexOf(":");
					const body = text.slice(0, separator);
					const mac = text.slice(separator + 1, -1);
					if (separator < 0 || !SECRET.test(mac) ||
						!timingSafeEqual(Buffer.from(mac, "hex"), authenticate(channel.token, nonce, `manifest:${body}`))) {
						throw new TreeInspectionError("Invalid worker tree manifest authentication.");
					}
					if (body === "refused") throw new TreeInspectionError("Worker tree is malformed or exceeds the inspection budget.");
					if (body === "busy") throw new TreeInspectionError("Worker is already serving a tree inspection. Try again after it completes.");
					const match = /^(\d{1,9}):([a-f0-9]{64})$/u.exec(body);
					const size = Number(match?.[1]);
					if (!match || size <= 0 || size > MAX_BYTES) throw new TreeInspectionError("Invalid worker tree manifest.");
					manifest = { bytes: size, digest: match[2]! };
					continue;
				}
				let data: unknown;
				try { data = JSON.parse(text); }
				catch { throw new TreeInspectionError("Invalid worker tree record."); }
				if (!Array.isArray(data)) throw new TreeInspectionError("Invalid worker tree record.");
				if (!result) {
					const [sessionId, leafId] = data;
					if (data.length !== 2 || !isId(sessionId) || !(leafId === null || isId(leafId))) throw new TreeInspectionError("Invalid worker tree identity.");
					result = { sessionId, leafId, tree: [] };
				} else {
					const [parent, entry, label, labelTimestamp] = data;
					if (data.length !== 4 || !Number.isInteger(parent) || parent < -1 || parent >= nodes.length ||
						!isRecord(entry) || !isId(entry.id) || nodes.length >= MAX_RECORDS ||
						!(label === null || typeof label === "string") || !(labelTimestamp === null || typeof labelTimestamp === "string")) {
						throw new TreeInspectionError("Invalid worker tree node.");
					}
					const node: WireNode = { entry, children: [] };
					if (label !== null) node.label = label;
					if (labelTimestamp !== null) node.labelTimestamp = labelTimestamp;
					if (parent === -1) result.tree.push(node);
					else nodes[parent]!.children.push(node);
					nodes.push(node);
				}
			}
		}
		if (!manifest) throw new TreeInspectionError("Worker read-only tree channel is unavailable or was interrupted.");
		if (!result || bytes !== manifest.bytes || recordBytes || hash.digest("hex") !== manifest.digest) {
			throw new TreeInspectionError("Worker tree transfer was incomplete or changed during inspection.");
		}
		return result;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		socket.destroy();
	}
}
