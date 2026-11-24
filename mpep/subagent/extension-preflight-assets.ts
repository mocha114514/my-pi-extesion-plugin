import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isStartupDirectoryStamp, matchesBoundStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

interface DirectoryEvidence {
	identity: StartupDirectoryStamp;
	parent: StartupDirectoryStamp;
	cleanupToken: string;
}

export interface OwnedPreflightDirectory extends DirectoryEvidence { path: string }

/** Only names relative to caller-owned roots may be recovered from persistent storage. */
export type StoredPreflightAsset = DirectoryEvidence & { name: string } & (
	{ kind: "scratch" } | { kind: "mailbox" } | { kind: "fixed"; key: string }
);

export interface PreflightRoots { scratch: string; mailbox?: string; agentDir: string }

const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const scratchName = /^mpep-extension-preflight-[a-zA-Z0-9]+$/;
const mailboxName = new RegExp(`^\\.preflight-${uuid}$`);
const attemptName = new RegExp(`^attempt-${uuid}$`);
const cleanupTokenPattern = new RegExp(`^${uuid}$`);
const fixedKey = /^[a-f0-9]{32}$/;

export class StalePreflightDirectory extends Error {}

function directoryStat(path: string) {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new StalePreflightDirectory(`Not a preflight directory: ${path}`);
	return stat;
}

export function identifyPreflightDirectory(input: string): OwnedPreflightDirectory {
	const parentPath = realpathSync.native(dirname(input));
	const path = join(parentPath, basename(input));
	const stat = directoryStat(path);
	const parentStat = directoryStat(parentPath);
	const identity = stat && stampStartupDirectory(stat);
	const parent = parentStat && stampStartupDirectory(parentStat);
	if (!identity || !parent) throw new Error(`Cannot identify preflight directory: ${path}`);
	return { path, identity, parent, cleanupToken: randomUUID() };
}

export function isStoredPreflightAsset(value: unknown): value is StoredPreflightAsset {
	const asset = value as Partial<StoredPreflightAsset> | undefined;
	if (!asset || typeof asset !== "object" || "path" in asset || typeof asset.name !== "string" ||
		!isStartupDirectoryStamp(asset.identity) || !isStartupDirectoryStamp(asset.parent) ||
		typeof asset.cleanupToken !== "string" || !cleanupTokenPattern.test(asset.cleanupToken)) return false;
	if (asset.kind === "scratch") return scratchName.test(asset.name);
	if (asset.kind === "mailbox") return mailboxName.test(asset.name);
	return asset.kind === "fixed" && attemptName.test(asset.name) && typeof asset.key === "string" && fixedKey.test(asset.key);
}

function physicalRoot(path: string): string | undefined {
	try { return realpathSync.native(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function assetParent(asset: StoredPreflightAsset, roots: PreflightRoots): string | undefined {
	if (asset.kind === "scratch") return physicalRoot(roots.scratch);
	if (asset.kind === "mailbox") return roots.mailbox && physicalRoot(roots.mailbox);
	let parent = physicalRoot(roots.agentDir);
	if (!parent) return;
	for (const component of ["mpep-cache", "subagent", "extension-packages-v1", asset.key]) {
		parent = join(parent, component);
		if (!directoryStat(parent)) return;
	}
	return parent;
}

export function storePreflightAsset(asset: OwnedPreflightDirectory, roots: PreflightRoots): StoredPreflightAsset {
	const { path, ...evidence } = asset;
	const name = basename(path);
	const stored: StoredPreflightAsset = attemptName.test(name)
		? { ...evidence, name, kind: "fixed", key: basename(dirname(path)) }
		: scratchName.test(name) ? { ...evidence, name, kind: "scratch" } : { ...evidence, name, kind: "mailbox" };
	if (!isStoredPreflightAsset(stored) || assetParent(stored, roots) !== dirname(path)) {
		throw new Error(`Cannot register a preflight asset outside its owned root: ${path}`);
	}
	assertPreflightDirectory(asset);
	return stored;
}

export function recoverPreflightAsset(asset: StoredPreflightAsset, roots: PreflightRoots): void {
	try {
		const parent = assetParent(asset, roots);
		if (parent) removePreflightDirectory({ ...asset, path: join(parent, asset.name) });
	} catch (error) {
		// A replaced path is not cleanup debt we can resolve. Leave it alone;
		// recovery may still take over once the old writer has drained.
		if (!(error instanceof StalePreflightDirectory)) throw error;
	}
}

function boundParent({ path, parent }: OwnedPreflightDirectory): boolean {
	const dir = dirname(path);
	const stat = directoryStat(dir);
	if (!stat) return false;
	if (physicalRoot(dir) !== dir || !matchesBoundStartupDirectory(parent, stat)) {
		throw new StalePreflightDirectory(`Cannot verify preflight directory parent: ${dir}`);
	}
	return true;
}

export function assertPreflightDirectory(asset: OwnedPreflightDirectory): void {
	const current = boundParent(asset) && directoryStat(asset.path);
	if (!current || !matchesBoundStartupDirectory(asset.identity, current)) {
		throw new StalePreflightDirectory(`Cannot verify preflight directory: ${asset.path}`);
	}
}

/** Detach before recursively removing: the original name may have changed since the first stat. */
export function removePreflightDirectory(asset: OwnedPreflightDirectory): void {
	const { path, identity, cleanupToken } = asset;
	const isolated = `${path}.cleanup-${cleanupToken}`;
	if (!boundParent(asset)) return;
	let stat = directoryStat(isolated);
	if (!stat) {
		const original = directoryStat(path);
		if (original) {
			if (!matchesBoundStartupDirectory(identity, original)) throw new StalePreflightDirectory(`Cannot verify preflight directory: ${path}`);
			if (!boundParent(asset)) return;
			try { renameSync(path, isolated); }
			catch (error) {
				// Another cold contender may already have detached the exact tree.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		stat = directoryStat(isolated);
	}
	if (!stat) return;
	if (!boundParent(asset)) return;
	// Check the detached name again after checking its parent. If the rename
	// moved a replacement, do not recursively remove it or touch the live name.
	const detached = directoryStat(isolated);
	if (!detached) return;
	if (!matchesBoundStartupDirectory(identity, detached)) throw new StalePreflightDirectory(`Cannot verify detached preflight directory: ${isolated}`);
	rmSync(isolated, { recursive: true, force: true });
}

export interface PreflightMailbox { dir: string }
const owned = new WeakMap<PreflightMailbox, Map<string, OwnedPreflightDirectory>>();

/** Authorize only the exact temporary package directory this startup created. */
export function ownPreflightAsset(mailbox: PreflightMailbox, asset: OwnedPreflightDirectory): void {
	const { path } = asset;
	if (realpathSync.native(mailbox.dir) !== dirname(path)) {
		throw new Error(`Private package is outside its startup mailbox: ${path}`);
	}
	assertPreflightDirectory(asset);
	const assets = owned.get(mailbox) ?? new Map<string, OwnedPreflightDirectory>();
	assets.set(basename(path), asset);
	owned.set(mailbox, assets);
}

export function isOwnedPreflightAsset(mailbox: PreflightMailbox, name: string): boolean {
	const asset = owned.get(mailbox)?.get(name);
	if (!asset) return false;
	try {
		if (realpathSync.native(mailbox.dir) !== dirname(asset.path) || !boundParent(asset)) return false;
		const stat = directoryStat(asset.path);
		return !!stat && matchesBoundStartupDirectory(asset.identity, stat);
	} catch { return false; }
}
