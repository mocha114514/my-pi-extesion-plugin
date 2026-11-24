import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// One SDK per test process, as with Pi's real extension loader. An asset
// override would exercise the wrong parent/worker pair.
const host = process.env.MPEP_PREFLIGHT_SDK_ROOT;
if (!host) throw new Error("Set MPEP_PREFLIGHT_SDK_ROOT to the installed Pi coding-agent package.");
const entry = pathToFileURL(join(resolve(host), process.env.MPEP_PREFLIGHT_SDK_ENTRY ?? "dist/index.js")).href;
registerHooks({
	resolve(name, context, next) {
		return name === "@earendil-works/pi-coding-agent" ? { url: entry, shortCircuit: true } : next(name, context);
	},
});
