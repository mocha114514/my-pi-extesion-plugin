import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager, getAgentDir, SettingsManager, type ResolvedPaths } from "@earendil-works/pi-coding-agent";
import { makeGuardEntryMatcher, PI_UNICODE_SPACES } from "./extension-guard.ts";
import type { PreflightMailbox } from "./extension-preflight-assets.ts";
import {
	preflightRemoteExtension, UnconfirmedPreflightStop,
	type PendingPreflightAsset, type PreflightDirectorySnapshot, type PreflightResolution,
} from "./extension-preflight.ts";
import type { PreparePreflight } from "./lease.ts";
import {
	createStartupFile, isOwnedStartupArtifact, isTrackingStartupArtifacts, matchesStartupArtifactDirectory, matchesStartupFile, recordStartupDirectory,
	recordStartupFile, startupDirectoryAt, type StartupFileRecord,
} from "./startup-artifacts.ts";
import { matchesStartupDirectory } from "./startup-directory.ts";

const BUNDLED_PREFIX = "bundled:";
const MPEP_ROOT = fileURLToPath(new URL("../", import.meta.url));
const NATIVE_EXTENSION_SOURCE = /^(?:npm|git|github|https?|ssh):/;
const BUILTIN_EXTENSION_PREFIX = "builtin:";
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
 * - Built-in sources name Pi factories, not files.
 */
export function resolveAgentExtension(source: string, cwd: string): string {
	if (source.startsWith(BUILTIN_EXTENSION_PREFIX) || NATIVE_EXTENSION_SOURCE.test(source)) return source;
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
		write(mailbox?: PreflightMailbox): () => void {
			let created = false;
			try {
				fs.mkdirSync(dir, { mode: 0o700 });
				created = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const identity = startupDirectoryAt(dir);
			if (!identity) throw new Error(`Conflicting subagent extension projection directory: "${dir}".`);
			const files = new Map<string, StartupFileRecord>();
			if (created) recordStartupDirectory(mailbox, dir, identity, files);
			const assertDirectory = () => {
				const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
				if (!stat?.isDirectory() || !matchesStartupDirectory(identity, stat)) {
					throw new Error(`Subagent extension projection directory changed: "${dir}".`);
				}
			};
			if (!needsWrite()) return assertDirectory;
			const owned = created || (!!mailbox && isOwnedStartupArtifact(mailbox, path.basename(dir)));
			if (!owned && isTrackingStartupArtifacts(mailbox)) {
				throw new Error(`Conflicting subagent extension projection directory: "${dir}".`);
			}
			const temporary = path.join(dir, `.package-${randomUUID()}.tmp`);
			const record = createStartupFile(temporary, content);
			try {
				assertDirectory();
				if (owned) {
					// Publish without replacing a manifest not created by this startup.
					fs.linkSync(temporary, manifest);
					files.set(path.basename(manifest), record);
					recordStartupDirectory(mailbox, dir, identity, files);
				} else if (needsWrite()) {
					// Legacy partial manifests can be repaired, but are never rollback credentials.
					fs.renameSync(temporary, manifest);
				}
			} finally {
				if (matchesStartupFile(temporary, record)) fs.unlinkSync(temporary);
			}
			return () => {
				assertDirectory();
				if (owned && !matchesStartupArtifactDirectory(dir, identity, files)) {
					throw new Error(`Subagent extension projection changed: "${dir}".`);
				}
			};
		},
	};
}

/** Use a fresh hidden entry so a package's old path or glob cannot claim the final CLI slot. */
function writeFinalGuardEntry(instanceDir: string, bundledGuard: string, projections: [string, string][], mailbox?: PreflightMailbox) {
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
	const record = createStartupFile(entry, source);
	recordStartupFile(mailbox, entry, record);
	return {
		entry,
		assertComplete() {
			if (!matchesStartupFile(entry, record)) throw new Error(`Subagent delete-guard entry changed: "${entry}".`);
		},
	};
}

interface ExtensionPlanOptions {
	cwd: string;
	projectTrusted: boolean;
	instanceDir: string;
	role?: string;
	mailbox?: PreflightMailbox;
	guard: string;
	beforeWrite?: () => void;
	beforePreflight?: () => void;
	preflightDirectory?: PreflightDirectorySnapshot;
	preparePreflight?: PreparePreflight;
	signal?: AbortSignal;
	deferHandoff?: boolean;
}

/** Preserve both cleanup obligations if a later preflight also has an unconfirmed stop. */
export function discardUnhandedExtensions(failure: unknown, discard: () => void): never {
	try { discard(); }
	catch (cleanup) {
		throw new UnconfirmedPreflightStop([failure, cleanup], `Cannot clean up unhanded subagent packages: ${String(cleanup)}`, async () => {
			try { if (failure instanceof UnconfirmedPreflightStop) await failure.retryStop(); }
			finally { discard(); }
		});
	}
	throw failure;
}

export async function resolveSpawnExtensions(sources: readonly string[], options: ExtensionPlanOptions) {
	const pending = new Set<PendingPreflightAsset>();
	const discard = () => {
		const errors: unknown[] = [];
		for (const asset of pending) {
			try { asset.discard(); pending.delete(asset); }
			catch (error) { errors.push(error); }
		}
		if (errors.length) throw new AggregateError(errors, "Private package directories were not removed.");
	};
	try {
		// Keep the first occurrence in CLI order, without reinstalling an exact
		// duplicate into a new private path (which Pi would load a second time).
		const plan = await resolveSpawnExtensionPlan(new Set(sources), options, pending);
		const handoff = () => {
			options.signal?.throwIfAborted();
			plan.assertUnchanged();
			for (const asset of pending) asset.publish({ keepPlanOwnership: true });
			pending.clear(); // The plan now owns them; only an undelivered plan discards them.
		};
		if (!options.deferHandoff) handoff();
		return { ...plan, handoff, discard };
	} catch (failure) {
		return discardUnhandedExtensions(failure, discard);
	}
}

async function resolveSpawnExtensionPlan(
	sources: Iterable<string>, options: ExtensionPlanOptions, pending: Set<PendingPreflightAsset>,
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
		signal?.throwIfAborted();
		if (source.startsWith(BUILTIN_EXTENSION_PREFIX)) {
			// The child resource loader validates built-in names. There is no file
			// to watch, hash, or compare against the managed guard entry.
			paths.push(source);
			continue;
		}
		const remote = NATIVE_EXTENSION_SOURCE.test(source);
		// A remote resolve may start a new install or refresh in Pi's cache.
		if (remote) beforeWrite();
		try {
			const resolved: PreflightResolution = remote
				? await preflightRemoteExtension(source, {
					cwd, agentDir, instanceDir, projectTrusted, role: options.role, mailbox: options.mailbox, signal,
					beforeStart: options.beforePreflight ?? beforeWrite,
					workingDirectory: options.preflightDirectory, preparePreflight: options.preparePreflight, deferHandoff: true,
				})
				: await resolveLocal(source);
			if (resolved.pendingAsset) pending.add(resolved.pendingAsset);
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
		completedPackages.push(plan.write(options.mailbox));
		watch(plan.manifest);
		if (!sameResources(resources, enabledResources(await resolveLocal(plan.dir)))) {
			throw new Error(`Cannot safely load subagent extension "${source}": Pi did not reproduce the filtered package resources.`);
		}
	}
	assertUnchanged();
	beforeWrite();
	const { entry: finalGuard, assertComplete } = writeFinalGuardEntry(
		instanceDir, guardFile, projections.map(({ reloadSource, plan }) => [plan.dir, reloadSource]), options.mailbox,
	);
	completedPackages.push(assertComplete);
	watch(finalGuard);
	return { paths: [...paths, finalGuard], finalGuard, assertUnchanged };
}
