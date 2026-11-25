/**
 * Persistent user-level default preference for christina-mode.
 *
 * Stored separately from `christina-mode.md` in `mpep-cache/christina-mode/preferences.json`
 * so toggling the long-term default never modifies hand-edited prompt templates
 * or frontmatter comments.
 *
 * `defaultEnabled` controls ONLY whether newly created sessions (with no
 * per-session state entry yet) start in christina mode automatically. Toggling it
 * never alters the active state of already-open foreground sessions.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { preferencesFilePath } from "./paths.ts";

export interface ChristinaPreferences {
	defaultEnabled: boolean;
}

interface StoredChristinaPreferences {
	version: 1;
	defaultEnabled: boolean;
}

export function loadChristinaPreferences(file = preferencesFilePath()): ChristinaPreferences {
	try {
		const raw = readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw) as Partial<StoredChristinaPreferences>;
		if (parsed && typeof parsed === "object" && typeof parsed.defaultEnabled === "boolean") {
			return { defaultEnabled: parsed.defaultEnabled };
		}
	} catch {
		// Missing or malformed preferences file safely falls back to default-off.
	}
	return { defaultEnabled: false };
}

export function saveChristinaPreferences(prefs: ChristinaPreferences, file = preferencesFilePath()): void {
	mkdirSync(dirname(file), { recursive: true });
	const payload: StoredChristinaPreferences = {
		version: 1,
		defaultEnabled: Boolean(prefs.defaultEnabled),
	};
	const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
		renameSync(tmp, file);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}
