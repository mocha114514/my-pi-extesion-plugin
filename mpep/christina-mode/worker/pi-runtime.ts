import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_DIST_ENTRIES = ["dist/cli.js", "dist/bundle/cli.js", "dist/bun/cli.js"] as const;
const PI_SOURCE_ENTRIES = ["src/cli.ts", "src/bun/cli.ts"] as const;

interface PiCliEntry {
	file: string;
	kind: "node-dist" | "bun-dist" | "node-source" | "bun-source";
	bundle: boolean;
}

export interface PiRuntime {
	kind: PiCliEntry["kind"] | "bun-standalone" | "embedded-sdk" | "unknown";
	root?: string;
	activeCli?: PiCliEntry;
	launch?: { command: string; args: string[] };
	diagnostic: string;
}

function existingFile(file?: string): string | undefined {
	if (!file) return;
	try {
		const real = fs.realpathSync.native(file);
		if (fs.statSync(real).isFile()) return real;
	} catch { /* A missing layout file cannot establish its identity. */ }
}

/** Asset overrides are not evidence of executable identity. */
function loadedPiRoot(): string {
	const assets = process.env.PI_PACKAGE_DIR;
	try {
		if (assets !== undefined) delete process.env.PI_PACKAGE_DIR;
		return fs.realpathSync.native(getPackageDir());
	} finally {
		if (assets !== undefined) process.env.PI_PACKAGE_DIR = assets;
	}
}

function manifestAt(root: string): { name?: string; version?: string; bin?: string | { pi?: string } } {
	return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, ""));
}

interface BunRuntime {
	main?: string;
	isStandaloneExecutable?: boolean;
}

function bunMain(runtime: BunRuntime | undefined): string | undefined {
	return /^(?:\/\$bunfs\/|[a-z]:\/~BUN\/)(.*)$/i.exec(runtime?.main?.replaceAll("\\", "/") ?? "")?.[1];
}

/** Identify both the running host and the separately launchable CLI (if any). */
export function inspectPiRuntime(): PiRuntime {
	const unknown = (diagnostic: string): PiRuntime => ({ kind: "unknown", diagnostic });
	if (process.getBuiltinModule?.("node:sea")?.isSea() === true) {
		return unknown("Cannot launch a christina worker from an unverified Node single-executable host.");
	}
	const bun = Boolean(process.versions.bun);
	const bunRuntime = bun ? (globalThis as { Bun?: BunRuntime }).Bun : undefined;
	const virtualMain = bunMain(bunRuntime);
	try {
		const root = loadedPiRoot();
		const manifest = manifestAt(root);
		if (manifest?.name !== PI_PACKAGE) return unknown("Cannot identify the loaded Pi SDK package for a christina worker.");
		const launch = (...args: string[]) => ({ command: process.execPath, args });
		if (bun && (virtualMain !== undefined || bunRuntime?.isStandaloneExecutable === true)) {
			// Bun can report the source entry or just the compiled output name.
			// The latter is also possible in a renamed SDK host: require Pi's CLI
			// setup, not inherited environment/argv or the executable name alone.
			const executableName = path.basename(process.execPath);
			const cliSetup = process.title === "pi" && process.env.PI_CODING_AGENT === "true" &&
				/^\(\)\s*=>\s*\{\s*\}$/.test(Function.prototype.toString.call(process.emitWarning));
			const knownEntry = virtualMain && (
				/^root\/(?:(?:dist|src)\/)?bun\/cli\.[jt]s$/.test(virtualMain) ||
				(virtualMain === `root/${executableName}` && manifest.version === VERSION && cliSetup)
			);
			if (knownEntry && /^pi(?:\.exe)?$/i.test(executableName) &&
				root === fs.realpathSync.native(path.dirname(process.execPath))) {
				return { kind: "bun-standalone", root, launch: launch(), diagnostic: "Pi Bun standalone CLI" };
			}
			return unknown("Cannot launch a christina worker from an unverified Bun standalone host.");
		}

		const packageFile = (relative: string) => {
			const file = existingFile(path.resolve(root, relative));
			if (!file) return;
			const fromRoot = path.relative(root, file);
			if (!path.isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${path.sep}`)) return file;
		};
		// The Bun-specific wrappers are not valid entrypoints under Node.
		const entries = (files: readonly string[], kind: PiCliEntry["kind"]): PiCliEntry[] => files.flatMap(relative => {
			const file = packageFile(relative);
			return file ? [{ file, kind, bundle: relative === "dist/bundle/cli.js" }] : [];
		});
		const distEntries = entries(bun ? PI_DIST_ENTRIES : PI_DIST_ENTRIES.slice(0, 2), bun ? "bun-dist" : "node-dist");
		const sourceEntries = entries(bun ? PI_SOURCE_ENTRIES : PI_SOURCE_ENTRIES.slice(0, 1), bun ? "bun-source" : "node-source");
		const foregroundEntry = existingFile(bunRuntime?.main ?? process.argv[1]);
		const activeCli = [...distEntries, ...sourceEntries].find(({ file }) => file === foregroundEntry);
		const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
		const declared = typeof bin === "string" ? packageFile(bin) : undefined;
		const dist = distEntries.find(({ file }) => file === declared) ?? distEntries[0];
		const source = sourceEntries.find(({ file }) => file === packageFile(bun ? "src/bun/cli.ts" : "src/cli.ts"));
		const sourceResolver = bun ? undefined : packageFile("src/experimental/source-resolver.ts");
		const sourceIndex = packageFile("src/index.ts");
		let sourceSdk = false;
		if (sourceIndex) {
			try { sourceSdk = sourceIndex === existingFile(fileURLToPath(import.meta.resolve(PI_PACKAGE))); }
			catch { /* Some extension loaders expose no filesystem SDK URL. */ }
		}
		const entry = activeCli ?? ((sourceSdk || !dist) && source ? source : dist);
		const worker = entry && (entry.kind === "node-source"
			? (sourceResolver ? launch("--import", pathToFileURL(sourceResolver).href, entry.file) : undefined)
			: launch(entry.file));
		const kind = activeCli?.kind ?? "embedded-sdk";
		return {
			kind, root, activeCli, launch: worker,
			diagnostic: worker
				? `${kind}: worker via ${entry!.kind}${entry!.bundle ? " (bundle)" : ""}`
				: `${kind}: cannot locate a supported Pi CLI entrypoint for a christina worker.`,
		};
	} catch {
		return unknown(virtualMain !== undefined || bunRuntime?.isStandaloneExecutable === true
			? "Cannot launch a christina worker from an unverified Bun standalone host."
			: "Cannot identify the loaded Pi SDK package for a christina worker.");
	}
}

/** argv belongs to Pi only when the active CLI entrypoint has been identified. */
export function foregroundPiArgs(runtime: PiRuntime): string[] {
	return runtime.activeCli || runtime.kind === "bun-standalone" ? process.argv.slice(2) : [];
}
