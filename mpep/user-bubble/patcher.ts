import { UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { installSelectionCopy } from "../shared/selection-copy.ts";
import { UserBubbleBox } from "./bubble_component.ts";

export type BubbleTheme = Pick<Theme, "fg">;

let activeTheme: BubbleTheme | undefined;

export function setUserBubbleTheme(theme: BubbleTheme | undefined): void {
	activeTheme = theme;
}

export function formatBorder(text: string): string {
	if (activeTheme?.fg) {
		try {
			return activeTheme.fg("accent", text);
		} catch {
			try {
				return activeTheme.fg("borderAccent", text);
			} catch {
				// Fallback to ANSI color when theme lookup fails
			}
		}
	}
	return `\x1b[36m${text}\x1b[39m`;
}

const patchSlot = Symbol.for("mpep.user-bubble.patches");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

/**
 * Installs user bubble patches onto UserMessageComponent.prototype.
 * Returns a dispose function to revert all changes cleanly.
 */
export function setupUserBubble(): () => void {
	patches[patchSlot]?.();
	// Own a selection-copy holder so the bubble markers are stripped before the
	// frame is written even when the markdown enhancer is disabled.
	const releaseSelection = installSelectionCopy();

	const proto = UserMessageComponent.prototype as unknown as Pick<
		UserMessageComponent,
		"children" | "clear" | "addChild"
	> & {
		rebuild(): void;
		outputPad: number;
	};

	const originalRebuild = proto.rebuild;

	proto.rebuild = function (this: typeof proto) {
		originalRebuild.call(this);

		// Reuse Pi's Markdown to keep its transformers and message metadata. The
		// outer UserMessageComponent still renders the OSC 133 zone markers.
		const markdown = this.children[0];
		if (!(markdown instanceof Markdown)) return;

		// The bubble supplies the padding and keeps a transparent background.
		// Pi creates a fresh text style in each rebuild, so this affects only this message.
		const style = markdown as unknown as {
			paddingX: number;
			paddingY: number;
			defaultTextStyle?: { bgColor?: (text: string) => string };
		};
		style.paddingX = 0;
		style.paddingY = 0;
		if (style.defaultTextStyle) delete style.defaultTextStyle.bgColor;
		markdown.invalidate();

		this.clear();
		const bubbleBox = new UserBubbleBox(this.outputPad, formatBorder);
		bubbleBox.addChild(markdown);
		this.addChild(bubbleBox);
	};

	const installedRebuild = proto.rebuild;

	const dispose = () => {
		releaseSelection();
		if (proto.rebuild === installedRebuild) {
			proto.rebuild = originalRebuild;
		}
		if (patches[patchSlot] === dispose) {
			delete patches[patchSlot];
		}
	};

	patches[patchSlot] = dispose;
	return dispose;
}
