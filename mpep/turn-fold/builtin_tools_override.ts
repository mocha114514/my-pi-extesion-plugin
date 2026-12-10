import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { createToolMouseRegion } from "./mouse_interaction_handler.ts";
import { sanitizeCommand, setLatestTheme, shortenPath } from "./summary_preview_renderer.ts";
import { getTurnId, turnStates } from "./turn_state_manager.ts";

const builtInNames = new Set(["read", "bash", "powershell", "write", "edit", "find", "grep", "ls"]);

function stringArg(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function compactCall(toolName: string, args: unknown, theme: Theme): Component {
	const fields = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const name = toolName === "bash" ? "$" : toolName === "powershell" ? "PS>" : toolName;
	const title = theme.fg("toolTitle", theme.bold(name));
	if (toolName === "bash" || toolName === "powershell") {
		const command = theme.fg("accent", sanitizeCommand(stringArg(fields.command)));
		const timeout = typeof fields.timeout === "number" && fields.timeout > 0
			? theme.fg("muted", ` (timeout ${fields.timeout}s)`)
			: "";
		return new Text(`${title} ${command}${timeout}`, 0, 0);
	}

	const rawPath = stringArg(fields.file_path ?? fields.path);
	const path = shortenPath(rawPath || (["find", "grep", "ls"].includes(toolName) ? "." : ""));
	let detail = path ? theme.fg("accent", path) : theme.fg("toolOutput", "...");
	if (toolName === "read") {
		const offset = typeof fields.offset === "number" ? fields.offset : undefined;
		const limit = typeof fields.limit === "number" ? fields.limit : undefined;
		if (offset !== undefined || limit !== undefined) {
			const start = offset ?? 1;
			const end = limit === undefined ? "" : `-${start + limit - 1}`;
			detail += theme.fg("warning", `:${start}${end}`);
		}
	} else if (toolName === "write" && typeof fields.content === "string" && fields.content) {
		detail += theme.fg("muted", ` (${fields.content.split("\n").length} lines)`);
	} else if (toolName === "find" || toolName === "grep") {
		const pattern = stringArg(fields.pattern);
		detail = `${theme.fg("accent", toolName === "grep" ? `/${pattern}/` : pattern)} in ${detail}`;
	}
	return new Text(`${title} ${detail}`, 0, 0);
}

export function registerBuiltInToolRenderers(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		const downstream = next();
		if (!builtInNames.has(toolName) || !downstream) return downstream;

		// Pi's context.state is shared by renderCall/renderResult for one tool execution.
		// Keep that state intact (edit stores its live preview box there) but cache each
		// native component independently of Pi's lastComponent, which is our outer view.
		const nativeCalls = new WeakMap<object, Component>();
		const nativeResults = new WeakMap<object, Component>();
		const { renderCall, renderResult } = downstream;
		return {
			...downstream,
			renderCall: renderCall && ((args, theme, context) => {
				setLatestTheme(theme);
				const turnId = getTurnId(context.toolCallId);
				const expanded = turnId === undefined
					? context.expanded
					: turnStates.get(turnId)?.tools.get(context.toolCallId)?.isExpanded ?? context.expanded;
				const lastComponent = nativeCalls.get(context.state);
				nativeCalls.delete(context.state);
				const native = renderCall(args, theme, { ...context, expanded, lastComponent });
				nativeCalls.set(context.state, native);
				if (turnId === undefined) return native;
				return createToolMouseRegion(expanded ? native : compactCall(toolName, args, theme), context.toolCallId, turnId);
			}),
			renderResult: renderResult && ((result, options, theme, context) => {
				setLatestTheme(theme);
				const turnId = getTurnId(context.toolCallId);
				const expanded = turnId === undefined
					? options.expanded
					: turnStates.get(turnId)?.tools.get(context.toolCallId)?.isExpanded ?? options.expanded;
				const lastComponent = nativeResults.get(context.state);
				nativeResults.delete(context.state);
				// Run native updates even when hidden: edit can update the call diff from
				// result.details, and shell renderers must settle their progress timers.
				const native = renderResult(result, { ...options, expanded }, theme, { ...context, expanded, lastComponent });
				nativeResults.set(context.state, native);
				if (turnId === undefined) return native;
				return expanded ? createToolMouseRegion(native, context.toolCallId, turnId) : new Text("", 0, 0);
			}),
		} satisfies ToolRenderers;
	});
}
