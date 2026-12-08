import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import type { ToolPresentationContext } from "./extension_types.ts";
import { createResultMouseRegion, createToolCallMouseRegion } from "./mouse_interaction_handler.ts";
import { sanitizeCommand, setLatestTheme, shortenPath } from "./summary_preview_renderer.ts";
import { getTurnId, turnStates } from "./turn_state_manager.ts";

type BuiltInCallRenderer = (args: Record<string, unknown>, theme: Theme, context: ToolPresentationContext) => Component;
type ResultRenderer = NonNullable<ToolRenderers["renderResult"]>;

function handleCall(callText: string, context: ToolPresentationContext, theme: Theme): Component {
	setLatestTheme(theme);
	const turnId = getTurnId(context.toolCallId);
	const callComp = new Text(callText, 0, 0);
	return turnId === undefined
		? callComp
		: createToolCallMouseRegion(callComp, context.toolCallId, turnId, callText, context);
}

function createResultRenderer(trim: boolean, nextResult: ToolRenderers["renderResult"]): ResultRenderer {
	// Pi passes back our outer component as lastComponent. Only the downstream
	// renderer's own component is safe to pass back to it when reusing its view.
	const nativeResults = new WeakMap<Component, Component>();
	return (result, options, theme, context) => {
		setLatestTheme(theme);
		const turnId = getTurnId(context.toolCallId);
		const tool = turnId === undefined ? undefined : turnStates.get(turnId)?.tools.get(context.toolCallId);
		if (tool && !tool.isExpanded) return new Text("", 0, 0);

		// Pi paints actual images outside the self-rendered shell. Let its result
		// renderer supply image placeholders and warnings when applicable.
		if (nextResult && result.content.some((block) => block.type === "image")) {
			const lastComponent = context.lastComponent && nativeResults.get(context.lastComponent);
			const native = nextResult(result, { ...options, expanded: true }, theme, {
				...context,
				lastComponent,
			});
			const component = turnId === undefined ? native : createResultMouseRegion(native, turnId);
			nativeResults.set(component, native);
			return component;
		}

		const text = result.content.find((block) => block.type === "text")?.text ?? "";
		const output = trim ? text.trim() : text;
		const component = new Text(output ? `\n${theme.fg(context.isError ? "error" : "toolOutput", output)}` : "", 0, 0);
		return turnId === undefined ? component : createResultMouseRegion(component, turnId);
	};
}

function stringArg(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function pathDisplay(theme: Theme, value: unknown): string {
	const path = shortenPath(stringArg(value));
	return path ? theme.fg("accent", path) : theme.fg("toolOutput", "...");
}

function title(theme: Theme, name: string): string {
	return theme.fg("toolTitle", theme.bold(name));
}

function shellCall(prompt: string): BuiltInCallRenderer {
	return (args, theme, context) => {
		const cmd = sanitizeCommand(stringArg(args.command));
		const timeout = typeof args.timeout === "number" ? args.timeout : undefined;
		const suffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
		return handleCall(`${title(theme, prompt)} ${theme.fg("accent", cmd)}${suffix}`, context, theme);
	};
}

const builtInCalls = new Map<string, { renderCall: BuiltInCallRenderer; trim: boolean }>([
	[
		"read",
		{
			trim: false,
			renderCall(args, theme, context) {
				let path = pathDisplay(theme, args.path);
				const offset = typeof args.offset === "number" ? args.offset : undefined;
				const limit = typeof args.limit === "number" ? args.limit : undefined;
				if (offset !== undefined || limit !== undefined) {
					const start = offset ?? 1;
					const end = limit !== undefined ? start + limit - 1 : "";
					path += theme.fg("warning", `:${start}${end ? `-${end}` : ""}`);
				}
				return handleCall(`${title(theme, "read")} ${path}`, context, theme);
			},
		},
	],
	["bash", { renderCall: shellCall("$"), trim: true }],
	["powershell", { renderCall: shellCall("PS>"), trim: true }],
	[
		"write",
		{
			trim: false,
			renderCall(args, theme, context) {
				const content = stringArg(args.content);
				const lineInfo = content ? theme.fg("muted", ` (${content.split("\n").length} lines)`) : "";
				return handleCall(`${title(theme, "write")} ${pathDisplay(theme, args.path)}${lineInfo}`, context, theme);
			},
		},
	],
	[
		"edit",
		{
			trim: false,
			renderCall(args, theme, context) {
				return handleCall(`${title(theme, "edit")} ${pathDisplay(theme, args.path)}`, context, theme);
			},
		},
	],
	[
		"find",
		{
			trim: true,
			renderCall(args, theme, context) {
				const path = shortenPath(stringArg(args.path) || ".");
				const pattern = theme.fg("accent", stringArg(args.pattern));
				return handleCall(`${title(theme, "find")} ${pattern} in ${path}`, context, theme);
			},
		},
	],
	[
		"grep",
		{
			trim: true,
			renderCall(args, theme, context) {
				const path = shortenPath(stringArg(args.path) || ".");
				const pattern = theme.fg("accent", `/${stringArg(args.pattern)}/`);
				return handleCall(`${title(theme, "grep")} ${pattern} in ${path}`, context, theme);
			},
		},
	],
	[
		"ls",
		{
			trim: true,
			renderCall(args, theme, context) {
				const path = shortenPath(stringArg(args.path) || ".");
				return handleCall(`${title(theme, "ls")} ${theme.fg("accent", path)}`, context, theme);
			},
		},
	],
]);

export function registerBuiltInToolRenderers(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		const downstream = next();
		const custom = builtInCalls.get(toolName);
		if (!custom) return downstream;

		// Own the frameless text presentation, not the tool definition or loadout.
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const fields = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
				return custom.renderCall(fields, theme, context);
			},
			renderResult: createResultRenderer(custom.trim, downstream?.renderResult),
		};
	});
}
