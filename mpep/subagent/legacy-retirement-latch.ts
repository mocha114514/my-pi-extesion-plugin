import { createHash } from "node:crypto";

// Hash of the entire exit + async method pair after whitespace normalization.
// Native Node and Pi's Jiti loader emit the same normalized pair for these builds.
const knownAdapters = new Set([
	"8c2c1c8b798577ac260c347d7be81f26b5ed7e4ca09c960b5c0abf814b4d3f7a", // c1a8386
	"b4724d747f98777169dfc48062ad58a9a4ffa602b07e5bb160bb749177846f8f", // b86c9d3
]);

const restartSlot = Symbol.for("mpep.subagent.unknown-retirement-restart.v1");
const host = globalThis as typeof globalThis & { readonly [restartSlot]?: true };
const restartMessage = "Subagent is disabled for this Pi process: a historical retirement could not be verified. " +
	"Completely exit and restart Pi. Reloading the extension or switching sessions will not reset this block.";

export function blockForUnknownRetirement(): void {
	if (host[restartSlot]) return;
	// This is process evidence, not extension state. No reload or retry may clear it.
	Object.defineProperty(host, restartSlot, { value: true });
	process.emitWarning(restartMessage);
}

export function unknownRetirementBlock(): string | undefined {
	return host[restartSlot] ? restartMessage : undefined;
}

function historicalExitHandler(adapter: object): (() => void) | undefined {
	const exit = Object.getOwnPropertyDescriptor(adapter, "reapBeforeExit")?.value;
	const stop = Object.getOwnPropertyDescriptor(adapter, "reapInBackground")?.value;
	if (typeof exit !== "function" || typeof stop !== "function") return undefined;
	const pair = [exit, stop].map(fn => Function.prototype.toString.call(fn).replace(/\s+/g, "")).join("\n");
	return knownAdapters.has(createHash("sha256").update(pair).digest("hex")) ? exit : undefined;
}

export function isKnownHistoricalAdapter(adapter: object): boolean {
	return historicalExitHandler(adapter) !== undefined;
}

/**
 * Both historical adapters already have a cancellation latch: their synchronous exit
 * method sets it BEFORE iterating the lease map, and their suspended stop checks it
 * AFTER every await. Calling that method normally is unsafe: the loop can also stop
 * clients and release leases. The old object exposes neither the latch nor the map.
 *
 * Recognize the shipped code, then interrupt only its first iterator acquisition.
 * Node runs this synchronous prefix to completion in the same JS isolate. There is
 * no I/O, await, getter or user callback in that prefix (the historical pool owns a
 * plain Map data field). Restore the intrinsic before throwing, and again in finally
 * if the expected acquisition was not reached. Never call an unknown exit handler.
 * This requires no disk scan or token change, even when the lease store is offline.
 */
export function cancelHistoricalStop(adapter: object): boolean {
	const exit = historicalExitHandler(adapter);
	if (!exit) return false;

	const key = Symbol.iterator;
	const original = Object.getOwnPropertyDescriptor(Map.prototype, key);
	if (!original?.writable || original.value !== Map.prototype.entries) return false;
	const interrupted = Symbol("retired lease iteration cancelled");
	const restore = () => Object.defineProperty(Map.prototype, key, original);
	try {
		Object.defineProperty(Map.prototype, key, {
			...original,
			value() {
				restore();
				throw interrupted;
			},
		});
		Reflect.apply(exit, adapter, []);
	} catch (error) {
		return error === interrupted;
	} finally {
		restore();
	}
	return false;
}
