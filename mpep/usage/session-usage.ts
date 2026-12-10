import { getAgentDir, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { bucketKey, dateFormatter, isObject, rowBucket } from "./data.ts";
import { errorCode } from "./storage.ts";
import type { Bucket, UsageRow } from "./types.ts";
import { fields } from "./types.ts";

const SESSION_KIND_PREFIX = "session:";
type SessionReader = ExtensionContext["sessionManager"];

export function isModelUsage(kind: string): boolean {
	return kind === "assistant" || kind.startsWith(SESSION_KIND_PREFIX);
}

export function makeUsageRow(
	usage: unknown,
	kind: string,
	provider: string,
	model: string,
	timestamp: number,
): UsageRow | undefined {
	if (!isObject(usage)) return undefined;
	const numeric = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
	return {
		type: "usage",
		timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
		kind,
		provider,
		model,
		calls: 1,
		input: numeric(usage.input),
		output: numeric(usage.output),
		cacheRead: numeric(usage.cacheRead),
		cacheWrite: numeric(usage.cacheWrite),
		cost: numeric(isObject(usage.cost) ? usage.cost.total : 0),
	};
}

interface SessionSample {
	key: string;
	row: UsageRow;
	standalone: boolean;
}

export function sessionUsageSample(entry: unknown): SessionSample | undefined {
	if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.timestamp !== "string") return undefined;

	const timestamp = Date.parse(entry.timestamp);
	if (!Number.isFinite(timestamp)) return undefined;
	let row: UsageRow | undefined;
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (!isObject(message)) return undefined;
			const time = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
				? message.timestamp : timestamp;
			if (message.role === "assistant" && typeof message.provider === "string" && typeof message.model === "string") {
				const model = typeof message.responseModel === "string" ? message.responseModel : message.model;
				row = makeUsageRow(message.usage, "assistant", message.provider, model, time);
			} else if (message.role === "toolResult") {
				row = makeUsageRow(message.usage, "tool", "Tools", "summaries", time);
			}
			break;
		}
		case "usage":
			if (typeof entry.kind === "string" && typeof entry.provider === "string" && typeof entry.model === "string") {
				row = makeUsageRow(entry.usage, `${SESSION_KIND_PREFIX}${entry.kind}`, entry.provider, entry.model, timestamp);
			}
			break;
		case "compaction":
		case "branch_summary":
			row = makeUsageRow(entry.usage, entry.type === "compaction" ? "compaction" : "branch", "Tools", "summaries", timestamp);
			break;
	}

	// Forks retain entry IDs and timestamps. The timestamp disambiguates short IDs from unrelated histories.
	return row ? { key: JSON.stringify([entry.id, entry.timestamp]), row, standalone: entry.type === "usage" } : undefined;
}

interface RecordingState {
	seen: Set<string>;
	queue: Promise<void>;
}

const SAMPLE_STATE = Symbol.for("mpep.usage.recorded-entries");
const state = globalThis as typeof globalThis & { [SAMPLE_STATE]?: WeakMap<SessionReader, RecordingState> };
// Reload replaces the recorder, not the session manager or its successfully recorded IDs.
const recordedByManager = state[SAMPLE_STATE] ??= new WeakMap();

function recordingState(manager: SessionReader): RecordingState {
	const existing = recordedByManager.get(manager);
	if (existing) return existing;
	const seen = new Set<string>();
	// The existing ledger has no per-entry IDs. Do not backfill old file-backed
	// messages or summaries on resume/fork: some were already charged by older versions.
	if (manager.getSessionFile()) {
		for (const entry of manager.getEntries()) {
			const sample = sessionUsageSample(entry);
			if (sample && !sample.standalone) seen.add(sample.key);
		}
	}
	const initial = { seen, queue: Promise.resolve() };
	recordedByManager.set(manager, initial);
	return initial;
}

/** Account from finalized session entries, never from an event's provisional payload. */
export class SessionUsageRecorder {
	observe(manager: SessionReader): void {
		recordingState(manager);
	}

	record(manager: SessionReader, append: (row: UsageRow) => Promise<void>): Promise<void> {
		const state = recordingState(manager);
		const { seen } = state;
		const fileBacked = Boolean(manager.getSessionFile());
		// Snapshot synchronously; the extension context may be invalidated during asynchronous writes.
		const entries = manager.getEntries();
		const operation = state.queue.then(async () => {
			for (const entry of entries) {
				const sample = sessionUsageSample(entry);
				// SessionUsageHistory is the sole source for file-backed standalone charges.
				if (!sample || seen.has(sample.key) || (fileBacked && sample.standalone)) continue;
				await append(sample.row);
				seen.add(sample.key);
			}
		});
		// Only committed rows are marked, so a failed append remains eligible for retry.
		state.queue = operation.catch(() => {});
		return operation;
	}
}

interface CachedUsage {
	stamp: string;
	samples: SessionSample[];
}

/** Read Pi's persisted standalone usage separately from the extension's event ledger. */
export class SessionUsageHistory {
	private readonly cache = new Map<string, CachedUsage>();

	async collect(manager: SessionReader, timeZone: string): Promise<Bucket[]> {
		const active = manager.getSessionFile();
		const sessionDir = manager.getSessionDir();
		const defaultRoot = resolve(getAgentDir(), "sessions");
		const lists = await Promise.all([
			SessionManager.listAll(),
			sessionDir && dirname(resolve(sessionDir)) !== defaultRoot ? SessionManager.listAll(sessionDir) : [],
		]);
		const files = new Set(lists.flat().map(({ path }) => resolve(path)));
		if (active) files.add(resolve(active));
		for (const path of this.cache.keys()) {
			if (!files.has(path)) this.cache.delete(path);
		}

		const formatter = dateFormatter(timeZone);
		const seen = new Set<string>();
		const totals = new Map<string, Bucket>();
		const add = ({ key, row }: SessionSample) => {
			if (seen.has(key)) return;
			seen.add(key);
			const bucket = rowBucket(row, formatter);
			const group = bucketKey(bucket);
			const prior = totals.get(group);
			if (prior) for (const field of fields) prior[field] += bucket[field];
			else totals.set(group, bucket);
		};

		for (const file of files) {
			for (const sample of await this.read(file)) add(sample);
		}
		// A file-backed Pi session may not have flushed its first conversation yet.
		// --no-session has no Pi file and is recorded by the normal event ledger instead.
		if (active) {
			for (const entry of manager.getEntries()) {
				const sample = sessionUsageSample(entry);
				if (sample) add(sample);
			}
		}
		return [...totals.values()];
	}

	private async read(file: string): Promise<SessionSample[]> {
		try {
			const handle = await open(file, "r");
			try {
				const { dev, ino, size, mtimeMs, ctimeMs } = await handle.stat();
				const stamp = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
				const cached = this.cache.get(file);
				if (cached?.stamp === stamp) return cached.samples;

				const samples: SessionSample[] = [];
				for await (const line of handle.readLines()) {
					if (!/"type"\s*:\s*"usage"/.test(line)) continue;
					let value: unknown;
					try { value = JSON.parse(line); } catch { continue; }
					const sample = sessionUsageSample(value);
					if (sample) samples.push(sample);
				}
				this.cache.set(file, { stamp, samples });
				return samples;
			} finally {
				await handle.close();
			}
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw error;
			this.cache.delete(file);
			return [];
		}
	}
}
