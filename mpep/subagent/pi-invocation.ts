import { hostPackageRoot, usesHostSource } from "./pi-sdk-host.ts";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export { hostPackageRoot } from "./pi-sdk-host.ts";

const SDK_NAME = "@earendil-works/pi-coding-agent";

export interface PiInvocation {
	command: string;
	args: string[];
	requiresBashAdapter?: true;
}

/** A standalone Pi consumes CLI options itself; there is no script to pass to it. */
export function isStandalonePi(): boolean {
	if (!process.versions.bun) return process.getBuiltinModule?.("node:sea")?.isSea() === true;
	const main = (globalThis as { Bun?: { main?: string } }).Bun?.main;
	return [process.argv[1], main].some(entry => entry && /(?:\$bunfs[\\/]root[\\/]|~BUN[\\/])/i.test(entry));
}

function regularFile(file: string): boolean {
	return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/** Resolve from the host package's own export map. Some official source checkouts have
 * no dist tree yet: start their RPC entry using their workspace resolver, never argv[1]. */
export function hostRpcArguments(root: string, bun: boolean, sourceFirst = false): string[] {
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (manifest.name !== SDK_NAME) throw new Error(`Cannot identify the host Pi SDK at ${root}`);
	const rpc = manifest.exports?.["./rpc-entry"];
	const exported = typeof rpc === "string" ? rpc : rpc?.import ?? rpc?.default;
	if (!sourceFirst && typeof exported === "string" && exported.startsWith("./")) {
		const file = resolve(root, exported);
		const subpath = relative(root, file);
		if (subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath) && regularFile(file)) return [file];
	}
	const unbundled = join(root, "dist", "rpc-entry.js");
	if (!sourceFirst && regularFile(unbundled)) return [unbundled];
	const source = join(root, "src", "rpc-entry.ts");
	const loader = join(root, "src", "experimental", "source-resolver.ts");
	if (regularFile(source)) {
		if (bun) return [source];
		if (regularFile(loader)) return ["--import", pathToFileURL(loader).href, source];
	}
	throw new Error(`The host Pi SDK at ${root} has no usable RPC entry`);
}

export function getPiInvocation(extraArgs: string[]): PiInvocation {
	const bun = Boolean(process.versions.bun);
	const standalone = isStandalonePi();
	const root = standalone ? undefined : hostPackageRoot();
	const args = root ? hostRpcArguments(root, bun, usesHostSource(root)) : [];
	if (process.platform === "darwin") {
		// Select the backend after Pi has loaded the role. A process-wide spawn
		// hook cannot tell a third-party Bash from Pi's own local shell.
		const adapter = fileURLToPath(new URL("./macos-bash-extension.ts", import.meta.url));
		return { command: process.execPath, args: [...args, "-e", adapter, ...extraArgs], requiresBashAdapter: true };
	}
	return { command: process.execPath, args: [...args, ...extraArgs] };
}
