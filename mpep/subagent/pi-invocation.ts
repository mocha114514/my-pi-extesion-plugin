import { hostLaunchKind, hostPackageRoot, usesHostSource } from "./pi-sdk-host.ts";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export { hostPackageRoot } from "./pi-sdk-host.ts";

const SDK_NAME = "@earendil-works/pi-coding-agent";

export interface PiInvocation {
	command: string;
	args: string[];
	requiresBashAdapter?: true;
	controlledBun?: true;
}

/** A standalone Pi consumes CLI options itself; there is no script to pass to it. */
export function isStandalonePi(): boolean {
	return hostLaunchKind() === "pi-cli";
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
	const bunVersion = process.versions.bun;
	const standalone = isStandalonePi();
	const root = standalone ? undefined : hostPackageRoot();
	const controlledBun = Boolean(bunVersion && !standalone);
	const args = bunVersion && !standalone ? bunRpcOptions(bunVersion) : [];
	if (root) args.push(...hostRpcArguments(root, Boolean(bunVersion), usesHostSource(root)));
	const invocation: PiInvocation = { command: process.execPath, args, ...(controlledBun && { controlledBun: true }) };
	if (process.platform === "darwin") {
		// Select the backend after Pi has loaded the role. A process-wide spawn
		// hook cannot tell a third-party Bash from Pi's own local shell.
		const adapter = fileURLToPath(new URL("./macos-bash-extension.ts", import.meta.url));
		args.push("-e", adapter);
		invocation.requiresBashAdapter = true;
	}
	args.push(...extraArgs);
	return invocation;
}

function bunRpcOptions(version: string): string[] {
	const parsed = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
	const [, major, minor, patch] = parsed?.map(Number) ?? [];
	if (!parsed || major < 1 || (major === 1 && (minor < 3 || (minor === 3 && patch < 3)))) {
		throw new Error("Ordinary Bun RPC requires Bun 1.3.3 or newer to disable automatic dotenv loading");
	}
	// Bun must not discover a config or load env files in the worker cwd.
	const config = fileURLToPath(new URL("./rpc.bunfig.toml", import.meta.url));
	return ["run", `--config=${config}`, "--no-env-file", "--no-install"];
}
