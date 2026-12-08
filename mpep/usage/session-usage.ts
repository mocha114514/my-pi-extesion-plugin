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
}

export function sessionUsageSample(entry: unknown): SessionSample | undefined {
	if (!isObject(entry) || entry.type !== "usage" || typeof entry.id !== "string" ||
		typeof entry.timestamp !== "string" || typeof entry.kind !== "string" ||
		typeof entry.provider !== "string" || typeof entry.model !== "string") return undefined;

	const timestamp = Date.parse(entry.timestamp);
	if (!Number.isFinite(timestamp)) return undefined;
	const row = makeUsageRow(entry.usage, `${SESSION_KIND_PREFIX}${entry.kind}`, entry.provider, entry.model, timestamp);
	// Pi copies original IDs and timestamps into forks. Those copies are not new charges.
	return row ? { key: JSON.stringify([entry.id, entry.timestamp]), row } : undefined;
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
