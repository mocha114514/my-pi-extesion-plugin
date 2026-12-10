// Let Pi render the whole inline run. Suppress only inherited foreground inside
// link labels so the native theme.link wrapper supplies the visible color.

import { Markdown } from "@earendil-works/pi-tui";
import { wrapMethod } from "../shared/method-wrappers.ts";

const patchSlot = Symbol.for("mpep.path-links.link-color");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

interface InlineStyleContext {
	applyText(text: string): string;
	stylePrefix: string;
}

interface InlineToken {
	type: string;
	tokens?: InlineToken[];
}

interface MarkdownInternals {
	getDefaultInlineStyleContext(): InlineStyleContext;
	renderInlineTokens(tokens: InlineToken[], styleContext?: InlineStyleContext): string;
}

// Pi themes emit the foreground separately from other SGR styles.
const FOREGROUND_SGR = /\x1b\[(?:3[0-7]|39|9[0-7]|38;5;\d+|38;2;\d+;\d+;\d+)m/g;

function withoutForeground(context: InlineStyleContext): InlineStyleContext {
	return {
		applyText: (text) => context.applyText(text).replace(FOREGROUND_SGR, ""),
		stylePrefix: context.stylePrefix.replace(FOREGROUND_SGR, ""),
	};
}

export function installMarkdownLinkColor(): () => void {
	patches[patchSlot]?.();
	const linkLabels = new WeakSet<InlineToken[]>();
	const unwrap = wrapMethod<MarkdownInternals, Parameters<MarkdownInternals["renderInlineTokens"]>, string>(
		Markdown.prototype,
		"renderInlineTokens",
		function (next, tokens, styleContext) {
			// The native link case calls this method recursively with its label tokens.
			// Change that call's style, not the surrounding token order or link output.
			const added: InlineToken[][] = [];
			const context = linkLabels.has(tokens)
				? withoutForeground(styleContext ?? this.getDefaultInlineStyleContext())
				: styleContext;
			for (const token of tokens) {
				if (token.type !== "link" || !token.tokens || linkLabels.has(token.tokens)) continue;
				linkLabels.add(token.tokens);
				added.push(token.tokens);
			}
			try {
				return next(tokens, context);
			} finally {
				for (const label of added) linkLabels.delete(label);
			}
		},
	);

	const dispose = () => {
		unwrap();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
