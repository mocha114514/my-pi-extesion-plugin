// Optional test-only resolver: exercise the installed Pi distribution, or
// its reference checkout's TUI and editor/viewport source, without linking or
// installing into either host. Node's default resolver is used for repo code.
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const installed = process.env.CHRISTINA_TEST_PI_INSTALL;
const reference = process.env.CHRISTINA_TEST_PI_REFERENCE && realpathSync(process.env.CHRISTINA_TEST_PI_REFERENCE);
if (!installed) throw new Error("CHRISTINA_TEST_PI_INSTALL must point to the installed pi-coding-agent package.");
const installDist = pathToFileURL(resolve(installed, "dist", "index.js")).href;
const sourceFile = (entry) => pathToFileURL(join(resolve(reference), "packages", entry)).href;
const sourceRoot = reference ? pathToFileURL(resolve(reference)).href + "/" : undefined;
const packageName = "@earendil-works/pi-coding-agent";

registerHooks({
	resolve(specifier, context, next) {
		if (reference) {
			if (specifier === "@earendil-works/pi-tui") return next(sourceFile("tui/src/index.ts"), context);
			for (const relative of [
				"core/model-resolver",
				"modes/interactive/chat-viewport",
				"modes/interactive/components/custom-editor",
			]) {
				if (new URL(specifier, context.parentURL ?? installDist).href === new URL(`./${relative}.js`, installDist).href) {
					return next(sourceFile(`coding-agent/src/${relative}.ts`), context);
				}
			}
		}
		if (specifier === packageName) return next(installDist, context);
		if (specifier.startsWith("@earendil-works/") || (
			sourceRoot && context.parentURL?.startsWith(sourceRoot) && !/^(?:[./]|[a-z]+:)/i.test(specifier)
		)) return next(specifier, { ...context, parentURL: installDist });
		return next(specifier, context);
	},
});
