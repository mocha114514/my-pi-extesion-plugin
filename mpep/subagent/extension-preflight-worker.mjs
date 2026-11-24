// Import only the resolver and settings modules from the identified running host.
import { pathToFileURL } from "node:url";
import { readPreflightJob, resolveToFile } from "./extension-preflight-resolver.mjs";

async function run() {
	const job = readPreflightJob();
	const load = (file) => import(pathToFileURL(file).href);
	const { packageManager, settingsManager, sourceHook } = job.modules;
	if (sourceHook && !process.versions.bun) await load(sourceHook);
	const [{ DefaultPackageManager }, { SettingsManager }] = await Promise.all([
		load(packageManager), load(settingsManager),
	]);
	process.exitCode = await resolveToFile({ DefaultPackageManager, SettingsManager }, job);
}

void run().catch((error) => { console.error(String(error)); process.exitCode = 1; });
