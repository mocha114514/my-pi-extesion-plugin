import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager, getAgentDir, SettingsManager, type ResolvedPaths } from "@earendil-works/pi-coding-agent";

const BUNDLED_PREFIX = "bundled:";
const MPEP_ROOT = fileURLToPath(new URL("../", import.meta.url));
const NATIVE_EXTENSION_SOURCE = /^(?:npm|git|github|https?|ssh):/;
const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;
const requireFromHere = createRequire(import.meta.url);

type ResourcePaths = { [Type in (typeof RESOURCE_TYPES)[number]]: string[] };

/** Explicit ./ and ../ paths belong to the dispatching project, not global extensions. */
function isProjectRelative(source: string): boolean {
	return /^\.{1,2}[\\/]/.test(source);
}

/**
 * Resolve an agent-declared extension source.
 *
 * - bundled:<path> resolves from the MPEP package root.
 * - Bare relative paths resolve from Pi's global agent/extensions directory.
 * - Explicit ./ and ../ paths resolve from the dispatching project's cwd.
 * - Absolute paths stay unchanged.
 * - Native npm/git/URL sources are passed to Pi's package resolver.
 */
export function resolveAgentExtension(source: string, cwd: string): string {
	if (NATIVE_EXTENSION_SOURCE.test(source)) return source;
	if (source.startsWith("file://")) return fileURLToPath(source);

	if (source.startsWith(BUNDLED_PREFIX)) {
		const relativePath = source.slice(BUNDLED_PREFIX.length);
		if (!relativePath || path.isAbsolute(relativePath)) {
			throw new Error(`Invalid bundled extension "${source}": expected a package-relative path.`);
		}
		return path.resolve(MPEP_ROOT, relativePath);
	}

	if (path.isAbsolute(source)) return source;
	if (isProjectRelative(source)) return path.resolve(cwd, source);
	return path.resolve(getAgentDir(), "extensions", source);
}

function enabledResources(resolved: ResolvedPaths): ResourcePaths {
	const enabled = (type: (typeof RESOURCE_TYPES)[number]) => resolved[type]
		.filter((entry) => entry.enabled)
		.map((entry) => entry.path);
	return { extensions: enabled("extensions"), skills: enabled("skills"), prompts: enabled("prompts"), themes: enabled("themes") };
}

function sameResources(a: ResourcePaths, b: ResourcePaths): boolean {
	return RESOURCE_TYPES.every((type) => a[type].length === b[type].length &&
		a[type].every((entry, index) => entry === b[type][index]));
}

function revision(stat: fs.BigIntStats | undefined): string | undefined {
	return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** A conflicting source must still be a CLI package, not a set of late --skill/--theme/etc. paths. */
function planPackageProjection(resources: ResourcePaths, instanceDir: string) {
	const content = Buffer.from(JSON.stringify({ pi: resources }));
	const hash = createHash("sha256").update(content).digest("hex").slice(0, 24);
	// Keep the manifest for child reloads. Identical plans share it within the same instance.
	const dir = path.join(instanceDir, `.cli-package-${hash}`);
	const manifest = path.join(dir, "package.json");
	const needsWrite = () => {
		const stat = fs.lstatSync(manifest, { throwIfNoEntry: false });
		if (!stat) return true;
		if (stat.isFile()) {
			const existing = fs.readFileSync(manifest);
			if (existing.equals(content)) return false;
			// The old direct write could stop at any byte, including inside a UTF-8 character.
			if (existing.equals(content.subarray(0, existing.length))) return true;
		}
		throw new Error(`Conflicting subagent extension projection manifest: "${manifest}".`);
	};
	return {
		dir,
		manifest,
		write() {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (!needsWrite()) return;
			const temporary = path.join(dir, `.package-${randomUUID()}.tmp`);
			const fd = fs.openSync(temporary, "wx", 0o600);
			try {
				try {
					fs.writeFileSync(fd, content);
				} finally {
					fs.closeSync(fd);
				}
				// Publish only complete bytes; reuse a matching manifest if one appeared meanwhile.
				if (needsWrite()) fs.renameSync(temporary, manifest);
			} finally {
				fs.rmSync(temporary, { force: true });
			}
		},
	};
}

/** Use a fresh hidden entry so a package's old path or glob cannot claim the final CLI slot. */
function writeFinalGuardEntry(instanceDir: string, bundledGuard: string): string {
	// Pi's loader can resolve a junction/symlink before evaluating import.meta.url.
	const entry = path.join(fs.realpathSync.native(instanceDir), `.delete-guard-${randomUUID()}.ts`);
	if (entry !== entry.replace(PI_UNICODE_SPACES, " ").trim()) {
		throw new Error(`Pi cannot pass "${entry}" unchanged as the final delete-guard entry.`);
	}
	const specifier = JSON.stringify(pathToFileURL(bundledGuard).href);
	// This is a distinct extension identity, not a symlink that Pi would deduplicate.
	const source = `import { installManagedDeleteGuard } from ${specifier};\n` +
		`export default (pi: Parameters<typeof installManagedDeleteGuard>[0]) => installManagedDeleteGuard(pi, import.meta.url);\n`;
	fs.writeFileSync(entry, source, { flag: "wx", mode: 0o600 });
	return entry;
}

export async function resolveSpawnExtensions(
	sources: readonly string[],
	options: { cwd: string; projectTrusted: boolean; instanceDir: string; guard: string; beforeWrite?: () => void },
): Promise<{ paths: string[]; finalGuard: string; assertUnchanged(): void }> {
	const { cwd, projectTrusted, instanceDir, guard } = options;
	const agentDir = path.resolve(getAgentDir());
	// Consult the child's trust-scoped settings for npm (including Git dependency installs),
	// without resolving or saving any of its configured packages during preflight.
	const npmCommand = sources.some((source) => NATIVE_EXTENSION_SOURCE.test(source))
		? SettingsManager.create(cwd, agentDir, { projectTrusted }).getNpmCommand()
		: undefined;
	const packageOptions = {
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({ npmCommand }),
		commandOutput: "capture" as const, // Supported by Pi versions with explicit command routing.
	};
	const packages = new DefaultPackageManager(packageOptions);
	const resolve = (source: string) => packages.resolveExtensionSources([source], { temporary: true });
	const watched = new Map<string, fs.BigIntStats | undefined>();
	const watchedDirs = new Set<string>();
	const stat = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	const watch = (file: string) => {
		if (!watched.has(file)) watched.set(file, stat(file));
		return watched.get(file);
	};
	const watchDirectory = (dir: string) => {
		if (watchedDirs.has(dir) || !watch(dir)?.isDirectory()) return;
		watchedDirs.add(dir);
		for (const name of [".gitignore", ".ignore", ".fdignore"]) watch(path.join(dir, name));
	};
	const guardFile = fs.realpathSync.native(guard);
	const guardStat = watch(guardFile);
	if (!guardStat?.isFile() || guardFile !== guardFile.replace(PI_UNICODE_SPACES, " ").trim()) {
		throw new Error(`Pi cannot load "${guard}" as a concrete delete-guard file.`);
	}
	const isGuardFile = (file: string, info: fs.BigIntStats | undefined): boolean => {
		if (!info?.isFile()) return false;
		// Include hard links as well as symlinks; not every filesystem reports a usable inode.
		if (guardStat.ino !== 0n && info.ino !== 0n) return info.dev === guardStat.dev && info.ino === guardStat.ino;
		const real = fs.realpathSync.native(file);
		return process.platform === "win32" ? real.toLowerCase() === guardFile.toLowerCase() : real === guardFile;
	};
	const isGuardEntry = (entry: string): boolean => {
		// The package resolver returns paths before the extension loader's Unicode-space normalization.
		const file = entry.replace(PI_UNICODE_SPACES, " ");
		const info = watch(file);
		if (!info?.isDirectory()) return isGuardFile(file, info);

		// A manifest-less directory can be loaded as a module by Pi/Jiti. Check its
		// main/index candidates without importing any extension code in the parent.
		const manifest = path.join(file, "package.json");
		let main: string | undefined;
		if (watch(manifest)?.isFile()) {
			try {
				const value = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""))?.main;
				if (typeof value === "string" && value) main = path.resolve(file, value);
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
		const candidates = new Set<string>();
		try { candidates.add(requireFromHere.resolve(file)); } catch { /* Jiti can also resolve TypeScript. */ }
		if (main) candidates.add(main);
		for (const stem of [path.join(file, "index"), ...(main ? [main, path.join(main, "index")] : [])]) {
			for (const suffix of [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"]) candidates.add(stem + suffix);
		}
		const files = [...candidates].flatMap((candidate) => {
			const info = watch(candidate);
			return info?.isFile() ? [isGuardFile(candidate, info)] : [];
		});
		if (!files.includes(true)) return false;
		if (files.includes(false)) throw new Error(`Ambiguous delete-guard entry in directory "${file}"; declare the entry file explicitly.`);
		return true;
	};
	const assertUnchanged = () => {
		for (const [file, expected] of watched) {
			if (revision(stat(file)) !== revision(expected)) throw new Error(`Subagent extension inputs changed before startup: "${file}".`);
		}
	};

	const paths: string[] = [];
	const projections: { source: string; resources: ResourcePaths; plan: ReturnType<typeof planPackageProjection> }[] = [];
	for (const source of sources) {
		const remote = NATIVE_EXTENSION_SOURCE.test(source);
		// A remote resolve may start a new install or refresh in Pi's cache.
		if (remote) options.beforeWrite?.();
		try {
			const resolved = await resolve(source);
			const resources = enabledResources(resolved);
			const entries = RESOURCE_TYPES.flatMap((type) => resolved[type]);
			const root = remote ? entries[0]?.metadata.baseDir : path.resolve(cwd, source.trim());
			if (root && watch(root)?.isDirectory()) {
				watchDirectory(root);
				watch(path.join(root, "package.json"));
				watchDirectory(path.join(root, "extensions"));
			}
			for (const { path: entry } of entries) {
				watch(entry);
				// Watch observed glob/convention directories, not the entire package tree.
				for (let dir = path.dirname(entry); root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
					watchDirectory(dir);
				}
			}
			const extensions = resources.extensions.filter((entry) => !isGuardEntry(entry));
			if (extensions.length !== resources.extensions.length) {
				resources.extensions = extensions;
				if (RESOURCE_TYPES.some((type) => resources[type].length)) {
					const plan = planPackageProjection(resources, instanceDir);
					projections.push({ source, resources, plan });
					paths.push(plan.dir);
				}
			} else {
				// Keep the original source, including a Git ref or an empty/offline package.
				// Any guard introduced by the child's native resolve is inert at this slot.
				paths.push(source);
			}
		} catch (error) {
			throw new Error(`Cannot safely load subagent extension "${source}": ${(error as Error).message}`, { cause: error });
		}
	}
	// Package discovery may install or refresh sources asynchronously. Do not create
	// instance assets until discovery is complete and dispatch/cwd are revalidated.
	assertUnchanged();
	for (const { source, resources, plan } of projections) {
		options.beforeWrite?.();
		plan.write();
		watch(plan.manifest);
		if (!sameResources(resources, enabledResources(await resolve(plan.dir)))) {
			throw new Error(`Cannot safely load subagent extension "${source}": Pi did not reproduce the filtered package resources.`);
		}
	}
	assertUnchanged();
	options.beforeWrite?.();
	const finalGuard = writeFinalGuardEntry(instanceDir, guardFile);
	watch(finalGuard);
	return { paths: [...paths, finalGuard], finalGuard, assertUnchanged };
}
