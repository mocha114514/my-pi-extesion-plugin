// A compiled Pi is a CLI, not a JavaScript interpreter. Use its loader's
// embedded SDK and finish during factory loading, before model selection.
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readPreflightJob, resolveToFile } from "./extension-preflight-resolver.mjs";

export default async function () {
	const status = await resolveToFile({ DefaultPackageManager, SettingsManager }, readPreflightJob());
	// The reply was written synchronously. Continue neither session startup nor
	// model/network initialization after the one authorized package resolution.
	process.exit(status);
}
