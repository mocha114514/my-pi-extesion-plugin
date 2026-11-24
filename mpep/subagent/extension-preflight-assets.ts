import { lstatSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { matchesStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

export interface OwnedPreflightDirectory {
	path: string;
	identity: StartupDirectoryStamp;
}

function directoryStat(path: string) {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new Error(`Not a preflight directory: ${path}`);
	return stat;
}

export function identifyPreflightDirectory(path: string): OwnedPreflightDirectory {
	const stat = directoryStat(path);
	const identity = stat && stampStartupDirectory(stat);
	if (!identity) throw new Error(`Cannot identify preflight directory: ${path}`);
	return { path, identity };
}

export function removePreflightDirectory({ path, identity }: OwnedPreflightDirectory): void {
	const stat = directoryStat(path);
	if (!stat) return;
	if (!matchesStartupDirectory(identity, stat)) throw new Error(`Preflight directory was replaced: ${path}`);
	rmSync(path, { recursive: true, force: true });
}

export interface PreflightMailbox { dir: string }
const owned = new WeakMap<PreflightMailbox, Map<string, StartupDirectoryStamp>>();

/** Authorize only the exact temporary npm directory this startup created. */
export function ownPreflightAsset(mailbox: PreflightMailbox, { path, identity }: OwnedPreflightDirectory): void {
	if (resolve(mailbox.dir) !== dirname(path)) throw new Error(`Private npm package is outside its startup mailbox: ${path}`);
	const assets = owned.get(mailbox) ?? new Map<string, StartupDirectoryStamp>();
	assets.set(basename(path), identity);
	owned.set(mailbox, assets);
}

export function isOwnedPreflightAsset(mailbox: PreflightMailbox, name: string): boolean {
	const stamp = owned.get(mailbox)?.get(name);
	if (!stamp) return false;
	try {
		const stat = directoryStat(join(mailbox.dir, name));
		return !!stat && matchesStartupDirectory(stamp, stat);
	} catch { return false; }
}
