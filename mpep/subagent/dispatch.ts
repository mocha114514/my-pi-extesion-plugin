import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Instance, InstanceMeta, InstancePool } from "./pool.ts";
import { emptyUsage } from "./pool.ts";
import { startRunTiming } from "./timing.ts";

/** Commit a new run only after its previous mailbox can be retired. No awaits inside the lease. */
export function commitDispatch(pool: InstancePool, instance: Instance, next: InstanceMeta): void {
	pool.assertOwned(instance);
	const previous = instance.meta;
	const staged: Array<[original: string, backup: string]> = [];
	try {
		for (const name of ["output.json", "result.md"]) {
			const original = path.join(instance.dir, name);
			const stat = fs.lstatSync(original, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isFile()) throw new Error(`Previous mailbox entry is not a file: ${name}`);
			const backup = path.join(instance.dir, `.previous-${randomUUID()}`);
			fs.renameSync(original, backup);
			staged.push([original, backup]);
		}
		startRunTiming(next);
		instance.meta = next;
		pool.saveMeta(instance);
	} catch (error) {
		instance.meta = previous;
		for (const [original, backup] of staged.reverse()) fs.renameSync(backup, original);
		throw error;
	}
	instance.displayItems = [];
	instance.usage = emptyUsage();
	instance.finalOutput = "";
	for (const [, backup] of staged) {
		try { fs.unlinkSync(backup); } catch { /* Inert backup is removed with the instance. */ }
	}
}
