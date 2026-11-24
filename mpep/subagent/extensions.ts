import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager, getAgentDir, SettingsManager, type ResolvedPaths } from "@earendil-works/pi-coding-agent";
import { makeGuardEntryMatcher, PI_UNICODE_SPACES } from "./extension-guard.ts";
import type { PreflightMailbox } from "./extension-preflight-assets.ts";
import { preflightRemoteExtension, UnconfirmedPreflightStop, type PreflightResolution } from "./extension-preflight.ts";

const BUNDLED_PREFIX = "bundled:";
const MPEP_ROOT = fileURLToPath(new URL("../", import.meta.url));
const NATIVE_EXTENSION_SOURCE = /^(?:npm|git|github|https?|ssh):/;
const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;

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
function planPackageProjection(source: string, resources: ResourcePaths, instanceDir: string) {
	const content = Buffer.from(JSON.stringify({ pi: resources }));
	const hash = createHash("sha256").update(source).update("\0").update(content).digest("hex").slice(0, 24);
	// Distinct original sources must remain distinguishable even if their initial resources match.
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
function writeFinalGuardEntry(instanceDir: string, bundledGuard: string, projections: [string, string][]): string {
	// Pi's loader can resolve a junction/symlink before evaluating import.meta.url.
	const entry = path.join(fs.realpathSync.native(instanceDir), `.delete-guard-${randomUUID()}.ts`);
	if (entry !== entry.replace(PI_UNICODE_SPACES, " ").trim()) {
		throw new Error(`Pi cannot pass "${entry}" unchanged as the final delete-guard entry.`);
	}
	const specifier = JSON.stringify(pathToFileURL(bundledGuard).href);
	// This is a distinct extension identity, not a symlink that Pi would deduplicate.
	const reloadModule = JSON.stringify(new URL("./extension-guard.ts", import.meta.url).href);
	const source = `import { installManagedDeleteGuard } from ${specifier};\n` +
		`import { installChildCapabilities, installGuardReloadResolution } from ${reloadModule};\n` +
		`export default (pi: Parameters<typeof installManagedDeleteGuard>[0]) => {\n` +
		`  installChildCapabilities(pi, ${JSON.stringify(entry)}, (api) => installManagedDeleteGuard(api, import.meta.url));\n` +
		`  installGuardReloadResolution(${JSON.stringify(entry)}, ${JSON.stringify(bundledGuard)}, ${JSON.stringify(projections)});\n` +
		`};\n`;
	fs.writeFileSync(entry, source, { flag: "wx", mode: 0o600 });
	return entry;
}

export async function resolveSpawnExtensions(
	sources: readonly string[],
	options: {
		cwd: string;
		projectTrusted: boolean;
		instanceDir: string;
		role?: string;
		mailbox?: PreflightMailbox;
		guard: string;
		beforeWrite?: () => void;
		signal?: AbortSignal;
	},
): Promise<{ paths: string[]; finalGuard: string; assertUnchanged(): void }> {
	const { cwd, projectTrusted, instanceDir, guard, signal } = options;
	const agentDir = path.resolve(getAgentDir());
	const packages = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.inMemory() });
	const resolveLocal = (source: string) => packages.resolveExtensionSources([source], { temporary: true });
	const beforeWrite = () => {
		signal?.throwIfAborted();
		options.beforeWrite?.();
	};
	const watched = new Map<string, fs.BigIntStats | undefined>();
	const watchedDirs = new Set<string>();
	const completedPackages: (() => void)[] = [];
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
	const isGuardEntry = makeGuardEntryMatcher(guardFile, guardStat, watch);
	const assertUnchanged = () => {
		for (const assertComplete of completedPackages) assertComplete();
		for (const [file, expected] of watched) {
			if (revision(stat(file)) !== revision(expected)) throw new Error(`Subagent extension inputs changed before startup: "${file}".`);
		}
	};

	const paths: string[] = [];
	const projections: { source: string; reloadSource: string; resources: ResourcePaths; plan: ReturnType<typeof planPackageProjection> }[] = [];
	for (const source of sources) {
		const remote = NATIVE_EXTENSION_SOURCE.test(source);
		// A remote resolve may start a new install or refresh in Pi's cache.
		signal?.throwIfAborted();
		if (remote) beforeWrite();
		try {
			const resolved: PreflightResolution = remote
				? await preflightRemoteExtension(source, {
					cwd, agentDir, instanceDir, projectTrusted, role: options.role, mailbox: options.mailbox, signal, beforeStart: beforeWrite,
				})
				: await resolveLocal(source);
			signal?.throwIfAborted();
			if (resolved.installFailures?.length) {
				throw new Error(resolved.installFailures.map(({ message }) => message).join("\n"));
			}
			if (resolved.assertComplete) completedPackages.push(resolved.assertComplete);
			const resources = enabledResources(resolved);
			const entries = RESOURCE_TYPES.flatMap((type) => resolved[type]);
			const root = resolved.startupSource ?? (remote ? entries[0]?.metadata.baseDir : path.resolve(cwd, source.trim()));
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
			const startupSource = resolved.startupSource ?? source;
			if (resolved.startupSource) {
				// A resource-less package would otherwise fall back to a direct
				// directory extension under Pi's local-source rules.
				if (entries.length === 0) continue;
				if (!sameResources(resources, enabledResources(await resolveLocal(startupSource)))) {
					throw new Error("Pi did not reproduce the private install's package resources.");
				}
			}
			const extensions = resources.extensions.filter((entry) => !isGuardEntry(entry));
			if (extensions.length !== resources.extensions.length) {
				resources.extensions = extensions;
				const plan = planPackageProjection(source, resources, instanceDir);
				projections.push({ source, reloadSource: startupSource, resources, plan });
				paths.push(plan.dir);
			} else {
				// Keep the completed private package for startup/reload when present;
				// do not send those sources through Pi's shared cache again.
				paths.push(startupSource);
			}
		} catch (error) {
			if (error instanceof UnconfirmedPreflightStop || (signal?.aborted && error === signal.reason)) throw error;
			throw new Error(`Cannot safely load subagent extension "${source}": ${(error as Error).message}`, { cause: error });
		}
	}
	// Package discovery may install or refresh sources asynchronously. Do not create
	// instance assets until discovery is complete and dispatch/cwd are revalidated.
	assertUnchanged();
	for (const { source, resources, plan } of projections) {
		beforeWrite();
		plan.write();
		watch(plan.manifest);
		if (!sameResources(resources, enabledResources(await resolveLocal(plan.dir)))) {
			throw new Error(`Cannot safely load subagent extension "${source}": Pi did not reproduce the filtered package resources.`);
		}
	}
	assertUnchanged();
	beforeWrite();
	const finalGuard = writeFinalGuardEntry(instanceDir, guardFile, projections.map(({ reloadSource, plan }) => [plan.dir, reloadSource]));
	watch(finalGuard);
	return { paths: [...paths, finalGuard], finalGuard, assertUnchanged };
}
