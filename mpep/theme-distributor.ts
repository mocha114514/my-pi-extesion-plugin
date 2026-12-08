// Theme distributor: ships the bundled "mpep-blue" theme and installs it into
// the user's Pi agent directory on first load. Installation is deliberately
// one-shot: once the theme file exists on disk, this extension never touches
// the user's theme selection again (manual choices are respected). Enable /
// disable lifecycle is handled through /m-mng, where disable performs a full
// uninstall (restore previous theme + remove the theme file).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPluginEnabled } from "./manager/preferences.ts";
import { t } from "./shared/i18n/index.ts";
import { getCacheDir } from "./shared/paths.ts";

const PLUGIN_ID = "theme-distributor";
const THEME_NAME = "mpep-blue";

interface DistributionState {
	previousTheme?: string;
}

function themeFilePath(): string {
	return join(getAgentDir(), "themes", `${THEME_NAME}.json`);
}

function settingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

function statePath(): string {
	return join(getCacheDir(), "theme-state.json");
}

function bundledThemePath(): string {
	return fileURLToPath(new URL("./themes/mpep-blue.json", import.meta.url));
}

/** Write a file atomically (temp file + rename) to avoid partial writes. */
function atomicWrite(file: string, content: string): void {
	const temporary = `${file}.${process.pid}.tmp`;
	mkdirSync(dirname(file), { recursive: true });
	try {
		writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
		renameSync(temporary, file);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch (error) {
		// ENOENT can also come from a dangling symlink. Do not replace that entry.
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) {
			return undefined;
		}
		throw error;
	}

	let value: unknown;
	try {
		value = JSON.parse(content.replace(/^\uFEFF/, ""));
	} catch (error) {
		throw new Error(`Invalid JSON in ${file}`, { cause: error });
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Expected a JSON object in ${file}`);
	}
	return value as Record<string, unknown>;
}

function writeJsonObject(file: string, value: object): void {
	atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Install the bundled theme and (on a genuine first install) select it.
 * Returns a user-facing notification message, or undefined when nothing changed.
 */
export function installTheme(): string | undefined {
	const file = themeFilePath();

	// The theme file already exists: never touch settings.json again, the user
	// may have picked another theme on purpose.
	if (existsSync(file)) return undefined;

	// Validate the settings before creating the theme or its restore state.
	const config = settingsPath();
	const settings = readJsonObject(config) ?? {};
	const previousTheme = typeof settings.theme === "string" ? settings.theme : undefined;
	const state: DistributionState = { previousTheme };

	atomicWrite(file, readFileSync(bundledThemePath(), "utf8"));
	writeJsonObject(statePath(), state);
	settings.theme = THEME_NAME;
	writeJsonObject(config, settings);
	return t("theme.installed", { theme: THEME_NAME, previous: previousTheme ?? "system" });
}

/** Restore the previous selection only if the user is still using the installed theme. */
export function uninstallTheme(): string | undefined {
	const config = settingsPath();
	const settings = readJsonObject(config);
	const state = statePath();
	if (settings?.theme === THEME_NAME) {
		const previousTheme = readJsonObject(state)?.previousTheme;
		// Old backups also stored "dark" for an unset theme. That cannot be
		// distinguished from an explicit "dark", so honor the recorded string.
		if (typeof previousTheme === "string") {
			settings.theme = previousTheme;
		} else {
			delete settings.theme; // An omitted setting follows Pi's system theme.
		}
		writeJsonObject(config, settings);
	}

	// Keep the theme and restore state if reading or restoring settings failed.
	rmSync(themeFilePath(), { force: true });
	rmSync(state, { force: true });
	return t("theme.uninstalled", { theme: THEME_NAME });
}

export default function themeDistributorExtension(pi: ExtensionAPI) {
	// Opt-out gate follows the shared m-mng conventions.
	if (!isPluginEnabled(PLUGIN_ID)) return;

	// Do the (idempotent) filesystem work at load time; surface the outcome
	// once a session UI is available.
	let notice: string | undefined;
	let failed = false;
	try {
		notice = installTheme();
	} catch (error) {
		failed = true;
		notice = t("theme.installFailed", { error: error instanceof Error ? error.message : String(error) });
	}

	pi.on("session_start", (_event, ctx) => {
		if (!notice || !ctx.hasUI) return;
		ctx.ui.notify(notice, failed ? "error" : "info");
	});
}
