import { t } from "../shared/i18n/index.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	type MarkdownTransformer,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	Spacer,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { createProcessFoldBody, createProcessFoldHeader, createProcessFoldSeparator } from "./process_fold_components.ts";
import type { MessageState, ToolView } from "./extension_types.ts";
import {
	createRenderedMouseRegion,
	createSummaryMouseRegion,
	handleBlankTurnClick,
} from "./mouse_interaction_handler.ts";
import {
	formatPreview,
	getActivePreview,
	getLatestTheme,
	renderSummaryLines,
	safeThemeFg,
	toolHeader,
} from "./summary_preview_renderer.ts";
import {
	customClaims,
	customMessageKey,
	getMessageState,
	setAllGlobalExpanded,
	toolCallTurnMap,
	toolViews,
	turnStates,
} from "./turn_state_manager.ts";

class FixedLines implements Component {
	private lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		return this.lines.map((line) => truncateToWidth(line, Math.max(1, width), "..."));
	}
	invalidate(): void {}
}

class ActivityGroupComponent extends Container {
	private groupId: number;
	private markdownTheme: MarkdownTheme;
	private lastLines: readonly string[] = [];
	constructor(groupId: number, markdownTheme: MarkdownTheme) {
		super();
		this.groupId = groupId;
		this.markdownTheme = markdownTheme;
	}

	// Native tool rows are invalidated by Pi, not by the summary's refresh path.
	override invalidate(): void {}

	override render(width: number): readonly string[] {
		this.clear();
		const group = turnStates.get(this.groupId);
		if (!group) return [];
		const theme = getLatestTheme();
		this.addChild(createSummaryMouseRegion(new FixedLines(renderSummaryLines(group, theme, width)), group.id));
		if (!group.expanded) {
			const preview = getActivePreview(group);
			if (preview) this.addChild(new FixedLines(formatPreview(preview, theme, width)));
		} else {
			for (const activity of group.activities) {
				if (activity.type === "tool") {
					const view = toolViews.get(activity.toolCallId);
					const tool = group.tools.get(activity.toolCallId);
					if (view) this.addChild(view);
					else if (tool) this.addChild(new Text(toolHeader(tool), 0, 0));
				} else if (activity.type === "error") {
					this.addChild(new Spacer(1));
					// Text wraps the complete diagnostic; only the summary is folded.
					this.addChild(new Text(theme.fg("error", `Error: ${activity.output}`), 0, 0));
				} else if (activity.type === "custom") {
					// The captured view carries the component's own leading spacer and box.
					if (activity.view) this.addChild(activity.view);
					else {
						this.addChild(new Spacer(1));
						this.addChild(new Text(safeThemeFg("customMessageLabel", `[${activity.label}]`), 0, 0));
					}
				} else if (activity.type === "customEntry") {
					// Archival entries without a renderer never bind a view; stay invisible.
					if (activity.view) this.addChild(activity.view);
				} else if (activity.type === "notification") {
					// The delegate view carries the status line's own leading spacer.
					this.addChild(activity.view);
				} else {
					this.addChild(new Spacer(1));
					const content = activity.isExpanded
						? new Markdown(activity.output, 0, 0, this.markdownTheme, {
								color: (text) => theme.fg("thinkingText", text),
								italic: true,
							})
						: new Text(theme.italic(theme.fg("thinkingText", t("activity.thinkingPending"))), 0, 0);
					this.addChild(
						createRenderedMouseRegion(content, (event, line) => {
							if (event.button !== "left" || event.type !== "click") return;
							const blank = handleBlankTurnClick(event, line, group.id);
							if (blank) return blank;
							activity.isExpanded = !activity.isExpanded;
							group.refresh?.();
							return { handled: true };
						}),
					);
				}
			}
		}
		this.lastLines = super.render(width);
		return this.lastLines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const result = super.handleMouse(event);
		if (result) return result;
		const group = turnStates.get(this.groupId);
		if (!group?.expanded || !handleBlankTurnClick(event, this.lastLines[event.y], group.id)) return undefined;
		return {
			handled: true,
			target: {
				component: this,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}
}

// Pi does not expose an assistant renderer hook. Keep private-field access in this adapter only.
interface AssistantInternals {
	contentContainer: Container;
	markdownTheme: MarkdownTheme;
	hiddenThinkingLabel: string;
	outputPad: number;
	markdownTransformers: readonly MarkdownTransformer[];
	messageId?: string;
	timestamp?: string;
	lastMessage?: AssistantMessage;
	isStreaming: boolean;
}

interface AssistantSlice {
	component: AssistantMessageComponent;
	content: Container;
	text: string;
	streaming: boolean;
	attached: boolean;
}

interface AssistantSliceCache {
	state: MessageState;
	outputPad: number;
	slices: Map<number, AssistantSlice>;
}

interface ToolInternals {
	toolCallId: string;
	updateDisplay(): void;
}

// CustomMessageComponent keeps its message private; the claim key re-derives from it.
interface CustomInternals {
	message?: { customType?: string; timestamp?: number };
	rebuild(): void;
}

export function installActivityComponents(): () => void {
	const assistantPrototype = AssistantMessageComponent.prototype;
	const toolPrototype = ToolExecutionComponent.prototype;
	const toolInternals = toolPrototype as unknown as ToolInternals;
	const originalUpdate = assistantPrototype.updateContent;
	const originalAssistantInvalidate = assistantPrototype.invalidate;
	const originalRender = toolPrototype.render;
	const originalMouse = toolPrototype.handleMouse;
	const originalDisplay = toolInternals.updateDisplay;
	const originalExpanded = toolPrototype.setExpanded;
	const previousExpanded = Object.getOwnPropertyDescriptor(assistantPrototype, "setExpanded");
	const sliceCaches = new WeakMap<AssistantMessageComponent, AssistantSliceCache>();
	const refreshes = new WeakMap<AssistantMessageComponent, () => void>();
	const nativeToolViews = new WeakMap<ToolExecutionComponent, ToolView>();
	const setExpanded = function (this: AssistantMessageComponent, value: boolean): void {
		setAllGlobalExpanded(value);
	};
	Object.defineProperty(assistantPrototype, "setExpanded", { configurable: true, writable: true, value: setExpanded });

	const update = function (this: AssistantMessageComponent, message: AssistantMessage, streaming?: boolean): void {
		const state = getMessageState(message);
		if (!state) {
			sliceCaches.delete(this);
			originalUpdate.call(this, message, streaming);
			return;
		}
		const internals = this as unknown as AssistantInternals;
		const isStreaming = streaming ?? internals.isStreaming;
		// Retain native stop diagnostics. Claimed errors render in the activity
		// timeline instead, so they must not also appear below the collapsed group.
		originalUpdate.call(
			this,
			{ ...message, content: message.content.filter((block) => block.type === "toolCall") },
			isStreaming,
		);
		const diagnostics = [...internals.contentContainer.children];
		internals.contentContainer.clear();
		internals.lastMessage = message;
		let cache = sliceCaches.get(this);
		// Pi constructs Markdown with its output padding. A new message or a
		// changed padding must not inherit the old slice's native Markdown slots.
		if (!cache || cache.state !== state || cache.outputPad !== internals.outputPad) {
			cache = { state, outputPad: internals.outputPad, slices: new Map() };
			sliceCaches.set(this, cache);
		}
		const previousSlices = cache.slices;
		const slices = new Map<number, AssistantSlice>();
		cache.slices = slices;
		let refresh = refreshes.get(this);
		if (!refresh) {
			// A fold refresh changes placement, not Markdown styling. Avoid Pi's
			// full invalidation, which would drop the unchanged slices' render caches.
			refresh = () => {
				if (internals.lastMessage) update.call(this, internals.lastMessage);
			};
			refreshes.set(this, refresh);
		}
		state.refresh = refresh;
		const process = state.process;
		const fold = process?.fold;
		if (process && fold?.anchorMessageId === state.id) {
			internals.contentContainer.addChild(new Spacer(1));
			internals.contentContainer.addChild(createProcessFoldHeader(process));
		}
		const body = new Container();
		if (process && fold && process.expanded) internals.contentContainer.addChild(createProcessFoldBody(body, process));
		for (let index = 0; index < state.parts.length; index++) {
			const part = state.parts[index];
			const isFinal = fold?.finalMessageId === state.id && index >= fold.finalPartIndex;
			const previous = part.type === "text" ? previousSlices.get(part.index) : undefined;
			if (fold && !isFinal && !process?.expanded) {
				if (part.type === "text" && previous && message.content[part.index]?.type === "text") {
					previous.attached = false;
					slices.set(part.index, previous);
				}
				continue;
			}
			const container = fold && !isFinal ? body : internals.contentContainer;
			if (fold?.finalMessageId === state.id && index === fold.finalPartIndex) {
				container.addChild(new Spacer(1));
				container.addChild(createProcessFoldSeparator());
			}
			if (part.type === "group") {
				const group = turnStates.get(part.groupId);
				if (!group) continue;
				group.refresh = refresh;
				container.addChild(new Spacer(1));
				container.addChild(new ActivityGroupComponent(group.id, internals.markdownTheme));
			} else {
				const block = message.content[part.index];
				if (block?.type !== "text") continue;
				let slice = previous;
				if (!slice) {
					const component = new AssistantMessageComponent(
						undefined,
						true,
						internals.markdownTheme,
						internals.hiddenThinkingLabel,
						internals.outputPad,
						internals.markdownTransformers,
						internals.messageId,
						internals.timestamp,
					);
					slice = {
						component,
						content: (component as unknown as AssistantInternals).contentContainer,
						text: block.text,
						streaming: isStreaming,
						attached: true,
					};
				}
				// Calling Pi's native update on the same slice reuses its Markdown
				// slot; skipping unchanged input also keeps its rendered line cache.
				if (!previous || slice.text !== block.text || slice.streaming !== isStreaming) {
					originalUpdate.call(slice.component, { ...message, content: [block], stopReason: "stop" }, isStreaming);
					slice.text = block.text;
					slice.streaming = isStreaming;
				}
				slice.attached = true;
				slices.set(part.index, slice);
				container.addChild(slice.content);
			}
		}
		// Cancellation and length notices keep their native standalone presentation.
		if (!state.error) {
			for (const diagnostic of diagnostics) internals.contentContainer.addChild(diagnostic);
		}
	};
	assistantPrototype.updateContent = update;
	const invalidateAssistant = function (this: AssistantMessageComponent): void {
		for (const slice of sliceCaches.get(this)?.slices.values() ?? []) {
			// Pi only invalidates mounted children; hidden slices still need to
			// see theme/etc. invalidation before they are shown again.
			if (!slice.attached) slice.content.invalidate();
		}
		originalAssistantInvalidate.call(this);
	};
	assistantPrototype.invalidate = invalidateAssistant;

	const display = function (this: ToolExecutionComponent): void {
		originalDisplay.call(this);
		const id = (this as unknown as ToolInternals).toolCallId;
		const turnId = toolCallTurnMap.get(id);
		if (turnId === undefined) return;
		let view = nativeToolViews.get(this);
		if (!view) {
			const region = createRenderedMouseRegion({
				render: (width) => originalRender.call(this, width),
				handleMouse: (event) => originalMouse.call(this, event),
				invalidate: () => this.invalidate(),
			}, (event, line) => handleBlankTurnClick(event, line, turnId));
			// Native mouse dispatch runs first and retains its exact target/box
			// coordinates. The fallback covers padding outside the child regions.
			view = Object.assign(region, { setExpanded: (value: boolean) => originalExpanded.call(this, value) });
			nativeToolViews.set(this, view);
		}
		toolViews.set(id, view);
	};
	toolInternals.updateDisplay = display;
	const render = function (this: ToolExecutionComponent, width: number): readonly string[] {
		return toolCallTurnMap.has((this as unknown as ToolInternals).toolCallId) ? [] : originalRender.call(this, width);
	};
	toolPrototype.render = render;

	// ── CustomMessageComponent: claimed notes render empty in place and reappear inside the group ──
	// The class defines neither render nor handleMouse, so the captured originals are
	// Container's; deleting our own render property on dispose restores the inheritance.
	const customPrototype = CustomMessageComponent.prototype as unknown as CustomInternals;
	const originalCustomRebuild = customPrototype.rebuild;
	const inheritedCustomRender = CustomMessageComponent.prototype.render;
	const inheritedCustomMouse = CustomMessageComponent.prototype.handleMouse;
	const originalCustomSetExpanded = CustomMessageComponent.prototype.setExpanded;

	const captureCustomView = (component: CustomMessageComponent) => {
		const message = (component as unknown as CustomInternals).message;
		if (!message) return;
		const record = customClaims.get(customMessageKey(message.customType, message.timestamp));
		if (!record || record.view) return;
		record.view = {
			render: (width) => inheritedCustomRender.call(component, width),
			handleMouse: (event: TuiMouseEvent) => inheritedCustomMouse.call(component, event),
			invalidate: () => component.invalidate(),
			setExpanded: (value) => originalCustomSetExpanded.call(component, value),
		};
	};

	const customRebuild = function (this: CustomMessageComponent): void {
		originalCustomRebuild.call(this);
		captureCustomView(this);
	};
	customPrototype.rebuild = customRebuild;

	const customRender = function (this: CustomMessageComponent, width: number): readonly string[] {
		const message = (this as unknown as CustomInternals).message;
		const record = message && customClaims.get(customMessageKey(message.customType, message.timestamp));
		if (!record) return inheritedCustomRender.call(this, width);
		if (!record.view) {
			// The component can precede the claim on session reload; capture lazily and
			// refresh the group once the real view exists.
			captureCustomView(this);
			queueMicrotask(() => record.refresh?.());
		}
		return [];
	};
	CustomMessageComponent.prototype.render = customRender;

	return () => {
		if (assistantPrototype.updateContent === update) assistantPrototype.updateContent = originalUpdate;
		if (assistantPrototype.invalidate === invalidateAssistant) assistantPrototype.invalidate = originalAssistantInvalidate;
		if (toolPrototype.render === render) toolPrototype.render = originalRender;
		if (toolInternals.updateDisplay === display) toolInternals.updateDisplay = originalDisplay;
		if (customPrototype.rebuild === customRebuild) customPrototype.rebuild = originalCustomRebuild;
		if (Object.getOwnPropertyDescriptor(CustomMessageComponent.prototype, "render")?.value === customRender)
			Reflect.deleteProperty(CustomMessageComponent.prototype, "render");
		if (Object.getOwnPropertyDescriptor(assistantPrototype, "setExpanded")?.value === setExpanded) {
			if (previousExpanded) Object.defineProperty(assistantPrototype, "setExpanded", previousExpanded);
			else Reflect.deleteProperty(assistantPrototype, "setExpanded");
		}
	};
}
