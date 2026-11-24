import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { hostPackageRoot } from "./pi-invocation.ts";
import { usesHostSource } from "./pi-sdk-host.ts";

function isFile(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function hostModules(root: string, sourceFirst: boolean) {
	const layouts = sourceFirst ? ["src"] : ["dist", "src"];
	for (const layout of layouts) {
		const extension = layout === "src" ? "ts" : "js";
		const packageManager = join(root, layout, "core", `package-manager.${extension}`);
		const settingsManager = join(root, layout, "core", `settings-manager.${extension}`);
		if (!isFile(packageManager) || !isFile(settingsManager)) continue;
		const sourceHook = join(root, "src", "experimental", "source-resolver.ts");
		return { root, packageManager, settingsManager, sourceHook: layout === "src" && isFile(sourceHook) ? sourceHook : undefined };
	}
}

/** The host's asset override has no authority over executable module paths. */
export function preflightHostModules() {
	const root = realpathSync.native(hostPackageRoot());
	const modules = hostModules(root, usesHostSource(root));
	if (!modules) throw new Error(`Cannot locate the loaded Pi package resolver in "${root}".`);
	return modules;
}
