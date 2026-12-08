import { readFileSync } from "node:fs";
import type { Theme, ThemeToken } from "@earendil-works/pi-coding-agent";
import { type Color, colorToHex, colorToRgb, parseColor, rgbColor } from "@earendil-works/pi-tui";
import { readBuiltInTheme } from "./assets.ts";
import type { ExportPalette } from "./render.ts";

/** Fallback for contexts that do not provide a theme. */
export const FALLBACK_PALETTE: ExportPalette = {
	bg: "#18181e",
	card: "#1e1e24",
	fg: "#d4d4d4",
	muted: "#808080",
	dim: "#666666",
	accent: "#61afef",
	title: "#d4d4d4",
	heading: "#f0c674",
	warn: "#ffff00",
	err: "#cc6666",
	ok: "#b5bd68",
	rule: "#505050",
	hover: "#3a3a4a",
	userBg: "#343541",
	markBg: "#3a3a4a",
	markFg: "#d4d4d4",
};

interface ExportThemeJson {
	vars?: Record<string, unknown>;
	export?: { pageBg?: unknown; cardBg?: unknown };
}

/** `Theme.colors` contains TUI tokens, not the optional HTML-only overrides in the theme JSON. */
function readExportTheme(theme: Theme): ExportThemeJson | undefined {
	try {
		const name = theme.name;
		const source = theme.sourcePath
			? readFileSync(theme.sourcePath, "utf8")
			: name === "dark" || name === "light" ? readBuiltInTheme(name) : undefined;
		return source ? JSON.parse(source) : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve arbitrary-length variable aliases; Pi's color parser handles indexed, hex and OK colors. */
function resolveExportColor(value: unknown, vars: Record<string, unknown> = {}): string | undefined {
	const visited = new Set<string>();
	while (typeof value === "string" && Object.hasOwn(vars, value)) {
		if (visited.has(value)) return undefined;
		visited.add(value);
		value = vars[value];
	}
	if ((typeof value !== "string" || value === "") && typeof value !== "number") return undefined;
	try {
		return colorToHex(parseColor(value));
	} catch {
		return undefined;
	}
}

/** Follow Pi's native export: derive page/card shades from the user background when unspecified. */
function deriveBackgrounds(base: Color): Pick<ExportPalette, "bg" | "card"> {
	const { r, g, b } = colorToRgb(base);
	const linear = (channel: number) => {
		const value = channel / 255;
		return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	};
	const light = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) > 0.5;
	const shade = (factor: number) => colorToHex(rgbColor(Math.round(r * factor), Math.round(g * factor), Math.round(b * factor)));
	return { bg: shade(light ? 0.96 : 0.7), card: shade(light ? 1 : 0.85) };
}

export function readPalette(theme: Theme | undefined): ExportPalette {
	if (!theme) return { ...FALLBACK_PALETTE };

	// Use Pi's active Theme, so terminal defaults, generated system colors and
	// file-theme token fallbacks all resolve exactly as in the running session.
	const colors = theme.colors;
	const hex = (token: ThemeToken) => colorToHex(colors[token]);
	const backgrounds = deriveBackgrounds(colors.userMessageBg);
	const exportTheme = readExportTheme(theme);
	return {
		bg: resolveExportColor(exportTheme?.export?.pageBg, exportTheme?.vars) ?? backgrounds.bg,
		card: resolveExportColor(exportTheme?.export?.cardBg, exportTheme?.vars) ?? backgrounds.card,
		fg: hex("text"),
		muted: hex("muted"),
		dim: hex("dim"),
		accent: hex("accent"),
		title: hex("toolTitle"),
		heading: hex("mdHeading"),
		warn: hex("warning"),
		err: hex("error"),
		ok: hex("success"),
		rule: hex("borderMuted"),
		hover: hex("selectedBg"),
		userBg: hex("userMessageBg"),
		markBg: hex("searchMatchBg"),
		markFg: hex("searchMatchText"),
	};
}
