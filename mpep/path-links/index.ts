import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type TUI } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
import { patchSelectionCopy } from "./copy.ts";
import { installEditorPathChips } from "./editor.ts";
import { installPathLinkInteraction } from "./interaction.ts";
import { installMarkdownLinkColor } from "./link-color.ts";
import { transformPathMarkdown } from "./paths.ts";

const PLUGIN_ID = "path-links";
const BRIDGE = "path-links-bridge";
const SLOT = Symbol.for("mpep.path-links.dispose");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export default function pathLinks(pi: ExtensionAPI): void {
	if (!isPluginEnabled(PLUGIN_ID)) return;

	installations[SLOT]?.();
	let theme: () => Pick<Theme, "fg"> = () => ({ fg: (_key, text) => text });
	const disposeCopy = patchSelectionCopy();
	const disposeEditor = installEditorPathChips(() => theme());
	const disposeLinkColor = installMarkdownLinkColor();
	let interaction: ReturnType<typeof installPathLinkInteraction> | undefined;
	let renderer: TUI | undefined;

	pi.registerMarkdownTransformer((markdown, context) => {
		if (context.messageType === "assistant-thinking") return markdown;
		if (!getCapabilities().hyperlinks) return markdown;
		// The widget supplies Pi's stable reference, which follows renderer switches.
		// Emit a private href only once an opener is attached to the current renderer.
		const mode = renderer && interaction?.attach(renderer) ? "fullscreen" : "regular";
		return transformPathMarkdown(markdown, mode);
	});

	const dispose = () => {
		interaction?.dispose();
		interaction = undefined;
		renderer = undefined;
		disposeEditor();
		disposeCopy();
		disposeLinkColor();
		if (installations[SLOT] === dispose) delete installations[SLOT];
	};
	installations[SLOT] = dispose;

	pi.on("session_start", (_event, ctx) => {
		interaction?.dispose();
		interaction = undefined;
		renderer = undefined;
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		theme = () => ctx.ui.theme;
		interaction = installPathLinkInteraction({ theme: () => ctx.ui.theme });
		ctx.ui.setWidget(BRIDGE, (tui) => {
			renderer = tui;
			interaction?.attach(tui);
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget(BRIDGE, undefined);
	});
	pi.on("session_shutdown", dispose);
}
