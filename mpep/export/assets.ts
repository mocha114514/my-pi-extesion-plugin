// Reuse Pi's shipped browser libraries and built-in theme JSON without vendoring copies.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

function readPiAsset(fileName: string, nodeDirectory: string, binaryDirectory: string): string | undefined {
	let directory: string;
	try {
		directory = getPackageDir();
	} catch {
		return undefined;
	}

	// Source and npm keep assets under src/ and dist/ respectively. Pi's standalone
	// binary ships them under a separate directory next to the executable.
	const candidates = [
		join(directory, "src", nodeDirectory, fileName),
		join(directory, "dist", nodeDirectory, fileName),
		join(directory, binaryDirectory, fileName),
	];
	for (const candidate of candidates) {
		try {
			return readFileSync(candidate, "utf8");
		} catch {
			// Try the next package layout.
		}
	}
	return undefined;
}

/** Missing libraries are optional: the page falls back to escaped text or plain code. */
export function readExportLibraries() {
	const readVendor = (fileName: string) => readPiAsset(fileName, "core/export-html/vendor", "export-html/vendor");
	return {
		markdownLib: readVendor("marked.min.js"),
		markdownCjkLib: readVendor("marked-cjk-friendly.min.js"),
		highlightLib: readVendor("highlight.min.js"),
	};
}

export function readBuiltInTheme(name: "dark" | "light"): string | undefined {
	return readPiAsset(`${name}.json`, "modes/interactive/theme", "theme");
}
