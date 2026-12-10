// Stderr Guard: Intercepts raw stderr writes to prevent TUI tearing,
// displays top-right transient toast alerts, and provides a scrollable log modal.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { stderrBuffer } from "./buffer.ts";
import { installStderrInterceptor } from "./interceptor.ts";
import { dismissStderrModal, showStderrModal } from "./modal.ts";

const BRIDGE_WIDGET_KEY = "mpep.stderr-guard.tui-bridge";

export default function stderrGuard(pi: ExtensionAPI): void {
	if (!isPluginEnabled("stderr-guard")) return;

	let activeTui: TUI | undefined;
	let releaseUi: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		releaseUi?.();
		if (!ctx.hasUI || ctx.mode !== "tui") return;

		// Pi disposes widgets on UI reset. The empty widget adds no lines below the editor.
		ctx.ui.setWidget(BRIDGE_WIDGET_KEY, (tui) => {
			activeTui = tui;
			const uninstall = installStderrInterceptor(() => activeTui);
			const dispose = () => {
				if (releaseUi !== dispose) return;
				releaseUi = undefined;
				activeTui = undefined;
				uninstall();
				dismissStderrModal();
			};
			releaseUi = dispose;
			return { render: () => [], invalidate() {}, dispose };
		}, { placement: "belowEditor" });
	});

	pi.on("session_shutdown", () => releaseUi?.());

	// Register /m-stderr command so users can review captured logs at any time
	pi.registerCommand("m-stderr", {
		description: t("stderr.commandDesc"),
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || !activeTui) {
				const plain = stderrBuffer.toPlainText();
				if (!plain) {
					ctx.ui.notify(t("stderr.empty"), "info");
				} else {
					ctx.ui.notify(plain, "info");
				}
				return;
			}

			showStderrModal(activeTui);
		},
	});
}
