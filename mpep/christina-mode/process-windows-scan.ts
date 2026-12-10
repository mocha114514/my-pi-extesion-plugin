import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

export const WINDOWS_SCAN_KEY_ENV = "MPEP_CHRISTINA_NATIVE_SCAN_KEY";
const scanFiles = {
	capability: "scan-v1",
	request: "scan-v1-request",
	requestPending: "scan-v1-request.tmp",
	responsePending: "scan-v1-response.tmp",
	response: "scan-v1-response",
} as const;
export const WINDOWS_SCAN_FILES = Object.values(scanFiles);
export const WINDOWS_RELEASE_BUDGET_MS = 26_000;
export const WINDOWS_RELEASE_RPC_TIMEOUT_MS = 35_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const poll = new Int32Array(new SharedArrayBuffer(4));

/** Keep the launch secret out of normal child environments, including after extension reload. */
const keySlot = Symbol.for("mpep.christina.native-scan-key.v1");
const keyOwner = process as NodeJS.Process & { [keySlot]?: Buffer };
if (process.platform === "win32" && process.env.MPEP_CHRISTINA_PROCESS_SCOPE?.startsWith("win32:")) {
	const key = process.env[WINDOWS_SCAN_KEY_ENV];
	delete process.env[WINDOWS_SCAN_KEY_ENV];
	if (key && /^[0-9a-f]{64}$/.test(key)) keyOwner[keySlot] ??= Buffer.from(key, "hex");
}

export type WindowsProcessInstances = ReadonlyMap<number, string>;

export interface WindowsScanRow {
	ProcessId: number;
	ParentProcessId: number;
	Name?: string;
	Started?: string;
	ExecutablePath?: string;
	ConsoleCommand?: string;
	ConsoleStarted?: string;
}

export interface WindowsNativeScan {
	before: WindowsProcessInstances;
	after: WindowsProcessInstances;
	rows: WindowsScanRow[];
	writerStarted: string;
}

function hasCode(error: unknown, ...codes: string[]): boolean {
	return codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

function readBounded(file: string, maximum: number): string | undefined {
	const fd = fs.openSync(file, "r");
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size <= 0 || stat.size > maximum) return;
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		let count = 0;
		while (count < buffer.length) {
			const read = fs.readSync(fd, buffer, count, buffer.length - count, null);
			if (!read) break;
			count += read;
		}
		if (count !== stat.size) return;
		const text = buffer.subarray(0, count).toString("latin1");
		return /^[\x20-\x7e\n]+$/.test(text) ? text : undefined;
	} finally { fs.closeSync(fd); }
}

/** A missing marker is a legacy helper, with no request or wait on the new mailbox. */
export function windowsNativeScanCapability(dir: string, writerPid: number): "native" | "legacy" | "invalid" {
	try {
		return readBounded(join(dir, scanFiles.capability), 32) === `native-v1:${writerPid}\n` ? "native" : "invalid";
	} catch (error) {
		return hasCode(error, "ENOENT") ? "legacy" : "invalid";
	}
}

function pid(text: string, rootAllowed = false): number | undefined {
	if (rootAllowed && text === "0") return 0;
	const value = Number(text);
	return /^[1-9]\d{0,9}$/.test(text) && value <= 0x7fffffff ? value : undefined;
}

const startTime = /^[1-9]\d{0,18}$/;

function members(line: string): Map<number, string> | undefined {
	const result = new Map<number, string>();
	for (const item of line.split(",")) {
		const [processId, started, extra] = item.split("@");
		const id = pid(processId);
		if (!id || !startTime.test(started ?? "") || extra !== undefined || result.has(id)) return;
		result.set(id, started);
	}
	return result;
}

function decodeField(value: string): string | undefined {
	if (!value) return;
	const bytes = Buffer.from(value, "base64");
	if (bytes.length % 2 || bytes.toString("base64") !== value) return;
	return bytes.toString("utf16le");
}

/** Authenticate the exact bytes before consuming any membership, ancestry or console evidence. */
export function decodeWindowsNativeScan(reply: string, nonce: string, writerPid: number, key: Buffer): WindowsNativeScan | undefined {
	if (reply.length > MAX_RESPONSE_BYTES || !reply.endsWith("\n")) return;
	const headerEnd = reply.indexOf("\n");
	const prefix = `${nonce}:${writerPid}:`;
	if (!reply.startsWith(prefix) || headerEnd !== prefix.length + 64) return;
	const tag = reply.slice(prefix.length, headerEnd);
	if (!/^[0-9a-f]{64}$/.test(tag)) return;
	const payload = reply.slice(headerEnd + 1);
	const expected = createHmac("sha256", key).update(prefix + "\n").update(payload).digest();
	if (!timingSafeEqual(Buffer.from(tag, "hex"), expected)) return;

	const [first, last, ...lines] = payload.slice(0, -1).split("\n");
	const before = members(first);
	const after = last === undefined ? undefined : members(last);
	const writerStarted = before?.get(writerPid);
	if (!before || !after || !writerStarted || after.get(writerPid) !== writerStarted) return;
	before.delete(writerPid);
	after.delete(writerPid);
	const seen = new Set<number>();
	const rows: WindowsScanRow[] = [];
	for (const line of lines) {
		const [id, parent, started, console, image, command, extra] = line.split(":");
		const ProcessId = pid(id);
		const ParentProcessId = pid(parent, true);
		if (!ProcessId || ProcessId === writerPid || ParentProcessId === undefined || seen.has(ProcessId) ||
			(started !== "0" && !startTime.test(started ?? "")) || (console !== "0" && console !== "1") ||
			image === undefined || command === undefined || extra !== undefined) return;
		seen.add(ProcessId);
		const row: WindowsScanRow = { ProcessId, ParentProcessId };
		if (started !== "0") row.Started = started;
		if (console === "1") row.Name = "conhost.exe";
		if (image || command) {
			if (!row.Started || console !== "1") return;
			row.ExecutablePath = decodeField(image);
			row.ConsoleCommand = decodeField(command);
			if (!row.ExecutablePath || !row.ConsoleCommand) return;
			row.ConsoleStarted = row.Started;
		}
		rows.push(row);
	}
	return { before, after, rows, writerStarted };
}

export function readWindowsNativeScan(dir: string, writerPid: number, deadline: number): WindowsNativeScan | undefined {
	const key = keyOwner[keySlot];
	if (!key || writerPid !== process.pid) return;
	const request = join(dir, scanFiles.request);
	const pending = join(dir, scanFiles.requestPending);
	const response = join(dir, scanFiles.response);
	const nonce = randomUUID();
	let sent = false;
	while (performance.now() < deadline) {
		try {
			if (!sent && !fs.existsSync(request)) {
				// This synchronous caller is the sole producer; the helper only removes
				// requests. Rename prevents it from consuming a just-created empty file.
				fs.writeFileSync(pending, `${nonce}:${writerPid}`);
				fs.renameSync(pending, request);
				sent = true;
			}
			const reply = sent ? readBounded(response, MAX_RESPONSE_BYTES) : undefined;
			if (sent && !reply) return;
			if (reply?.startsWith(`${nonce}:`)) {
				if (performance.now() >= deadline) return;
				return decodeWindowsNativeScan(reply, nonce, writerPid, key);
			}
		} catch (error) {
			if (!hasCode(error, "ENOENT", "EEXIST", "EPERM", "EBUSY")) return;
		}
		const remaining = deadline - performance.now();
		if (remaining > 0) Atomics.wait(poll, 0, 0, Math.min(5, remaining));
	}
}
