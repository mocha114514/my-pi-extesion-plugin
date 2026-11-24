import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_NAME = "@earendil-works/pi-coding-agent";

export function hostLaunchKind(): "runtime" | "pi-cli" | "embedded-sdk" {
	if (!process.versions.bun) {
		return process.getBuiltinModule?.("node:sea")?.isSea() === true ? "embedded-sdk" : "runtime";
	}
	// argv[1] is caller-provided. Only Bun's actual entry can identify a compiled binary.
	const main = (globalThis as { Bun?: { main?: string } }).Bun?.main?.replaceAll("\\", "/");
	const embedded = main?.match(/^(?:\/\$bunfs|B:\/~BUN)\/(?:root\/)?(.+)$/i)?.[1];
	if (!embedded) return "runtime";
	if (/^(?:(?:src|dist)\/)?bun\/cli\.(?:ts|js)$/.test(embedded)) {
		try {
			// Pi's builds ship their package manifest beside the binary. A bundled
			// SDK on its own does not turn the executable into that package's CLI.
			const dir = dirname(realpathSync.native(process.execPath));
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (manifest.name === SDK_NAME && typeof manifest.bin?.pi === "string") return "pi-cli";
		} catch { /* No proof that the embedded executable serves Pi CLI options. */ }
	}
	return "embedded-sdk";
}

/** Ask the SDK Pi actually loaded, not the package next to this extension. PI_PACKAGE_DIR
 * overrides asset lookup (including themes); it is not authority to select executable code. */
export function hostPackageRoot(): string {
	if (hostLaunchKind() === "embedded-sdk") {
		throw new Error("The embedded Pi SDK host does not provide a verified Pi CLI or a reusable runtime for RPC");
	}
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
	return ["cli.ts", "rpc-entry.ts", "experimental/cli.ts", "bun/cli.ts"].some((file) => {
		const sourceEntry = existingPath(join(root, "src", file));
		return sourceEntry !== undefined && entries.has(sourceEntry);
	});
}
