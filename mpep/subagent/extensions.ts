import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";

const BUNDLED_PREFIX = "bundled:";
const MPEP_ROOT = fileURLToPath(new URL("../", import.meta.url));
const NATIVE_EXTENSION_SOURCE = /^(?:npm|git|https?|ssh):/;
const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const requireFromHere = createRequire(import.meta.url);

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

/** Pi deduplicates extension paths after realpath, folding case on Windows. */
function extensionKey(file: string): string {
	return process.platform === "win32" ? file.toLowerCase() : file;
}

function concreteExtensionFile(entry: string): string {
	// Match the normalization used by Pi's package and extension loaders. A physical
	// path that would be reinterpreted by the child cannot safely be emitted as a file.
	let file = entry.replace(PI_UNICODE_SPACES, " ");
	if (!path.isAbsolute(file) || file !== file.trim()) {
		throw new Error(`Pi cannot pass "${entry}" unchanged as an absolute extension path.`);
	}
	if (fs.statSync(file).isDirectory()) {
		// Pi can fall back to importing a directory as a module when it has no
		// resource manifest. Resolve common main/index entries without importing them.
		try {
			file = requireFromHere.resolve(file);
		} catch {
			file = path.join(file, "index.ts");
		}
	}
	const realFile = fs.realpathSync.native(file);
	if (realFile !== realFile.replace(PI_UNICODE_SPACES, " ").trim() || !fs.statSync(realFile).isFile()) {
		throw new Error(`Pi cannot load "${entry}" as a concrete extension file.`);
	}
	return realFile;
}

/** Expand explicit packages before appending the one copy of the bundled guard. */
export async function resolveSpawnExtensions(
	sources: readonly string[], cwd: string, guard: string,
): Promise<{ paths: string[]; resourceArgs: string[] }> {
	const guardFile = concreteExtensionFile(guard);
	const guardKey = extensionKey(guardFile);
	const files = new Map<string, string>();
	const resources = {
		"--skill": new Set<string>(),
		"--prompt-template": new Set<string>(),
		"--theme": new Set<string>(),
	};
	let packages: DefaultPackageManager | undefined;
	for (const source of sources) {
		try {
			const native = NATIVE_EXTENSION_SOURCE.test(source);
			let entries: string[];
			if (!native && !fs.statSync(source.trim()).isDirectory()) {
				entries = [source];
			} else {
				// Use the same temporary scope as Pi's --extension, without reading or
				// persisting either project's package configuration in the parent.
				if (!packages) {
					const options = {
						cwd,
						agentDir: path.resolve(getAgentDir()),
						settingsManager: SettingsManager.inMemory(),
						commandOutput: "capture" as const,
					};
					packages = new DefaultPackageManager(options);
				}
				const resolved = await packages.resolveExtensionSources([source], { temporary: true });
				const enabledPaths = (entries: typeof resolved.extensions) => entries.filter((entry) => entry.enabled).map((entry) => entry.path);
				entries = enabledPaths(resolved.extensions);
				// Keep companion resources without reintroducing the original package source.
				const skills = enabledPaths(resolved.skills);
				const prompts = enabledPaths(resolved.prompts);
				const themes = enabledPaths(resolved.themes);
				if (!entries.length && !skills.length && !prompts.length && !themes.length) {
					throw new Error("Pi did not resolve any enabled package resources.");
				}
				for (const file of skills) resources["--skill"].add(file);
				for (const file of prompts) resources["--prompt-template"].add(file);
				for (const file of themes) resources["--theme"].add(file);
			}
			for (const entry of entries) {
				const file = concreteExtensionFile(entry);
				const key = extensionKey(file);
				if (key !== guardKey && !files.has(key)) files.set(key, file);
			}
		} catch (error) {
			throw new Error(`Cannot safely load subagent extension "${source}": ${(error as Error).message}`, { cause: error });
		}
	}
	// File arguments cannot expand to other extensions in the child's package loader.
	return {
		paths: [...files.values(), guardFile],
		resourceArgs: Object.entries(resources).flatMap(([flag, paths]) => [...paths].flatMap((file) => [flag, file])),
	};
}
