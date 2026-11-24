import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Ask the SDK Pi actually loaded, not the package next to this extension. PI_PACKAGE_DIR
 * overrides asset lookup (including themes); it is not authority to select executable code. */
export function hostPackageRoot(): string {
	const assets = process.env.PI_PACKAGE_DIR;
	if (assets === undefined) return resolve(getPackageDir());
	try {
		delete process.env.PI_PACKAGE_DIR;
		return resolve(getPackageDir());
	} finally {
		process.env.PI_PACKAGE_DIR = assets;
	}
}

function existingPath(path: string | undefined): string | undefined {
	try { return path ? realpathSync.native(resolve(path)) : undefined; }
	catch { return undefined; }
}

/** Entrypoints can prove a layout *within* the loaded SDK, never a package root. */
export function usesHostSource(root: string): boolean {
	let sdkEntry: string | undefined;
	try { sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")); }
	catch { /* A compiled/aliased runtime need not implement import.meta.resolve. */ }
	const sourceIndex = existingPath(join(root, "src", "index.ts"));
	if (sourceIndex && existingPath(sdkEntry) === sourceIndex) return true;
	const bunMain = (globalThis as { Bun?: { main?: string } }).Bun?.main;
	const entries = new Set([existingPath(process.argv[1]), existingPath(bunMain)]);
	return ["cli.ts", "rpc-entry.ts", "bun/cli.ts"].some((file) => {
		const sourceEntry = existingPath(join(root, "src", file));
		return sourceEntry !== undefined && entries.has(sourceEntry);
	});
}
