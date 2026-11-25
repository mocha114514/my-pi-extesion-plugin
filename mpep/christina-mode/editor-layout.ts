import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, type Component } from "@earendil-works/pi-tui";

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: Rect;
	clip: Rect;
	lineOffset?: number;
	children: readonly LayoutBox[];
}

interface EditorFrame {
	editor: CustomEditor;
	x: number;
	y: number;
	width: number;
	clip: Rect;
}

interface ContainerMouseLayout {
	width: number;
	children: readonly { component: Component; height: number }[];
}

interface ContainerChildLines {
	width: number;
	children: readonly Component[];
	parts: readonly (readonly string[])[];
}

function renderedChildHeights(container: Container, width: number): readonly number[] | undefined {
	// The fixed dock treats the ordinary editor Container as a layout leaf.
	// Pi 1.6 reuses concatenated child lines; Pi 0.85 reuses mouse heights.
	// Validate either cache against the present child list and never re-render
	// to measure: editor rendering can change both geometry and mouse state.
	const lines = Reflect.get(container, "childLines") as ContainerChildLines | undefined;
	if (lines) {
		if (lines.width !== width || lines.children.length !== container.children.length ||
			lines.parts.length !== lines.children.length ||
			!lines.children.every((child, index) => child === container.children[index])) return undefined;
		return lines.parts.map((part) => part.length);
	}
	const layout = Reflect.get(container, "mouseLayout") as ContainerMouseLayout | undefined;
	if (!layout || layout.width !== width || layout.children.length !== container.children.length ||
		!layout.children.every((child, index) => child.component === container.children[index])) return undefined;
	return layout.children.map((child) => child.height);
}

function findInRenderedContainer(component: Component, x: number, y: number, width: number, clip: Rect): EditorFrame | undefined {
	if (component instanceof CustomEditor) return { editor: component, x, y, width, clip };
	if (!(component instanceof Container) || component instanceof ScrollView) return undefined;

	const heights = renderedChildHeights(component, width);
	if (!heights) return undefined;
	let childY = y + heights.reduce((total, height) => total + height, 0);
	for (let index = heights.length - 1; index >= 0; index--) {
		const height = heights[index]!;
		childY -= height;
		if (height <= 0) continue;
		const top = Math.max(clip.y, childY);
		const bottom = Math.min(clip.y + clip.height, childY + height);
		if (top >= bottom) continue;
		const found = findInRenderedContainer(component.children[index]!, x, childY, width, { ...clip, y: top, height: bottom - top });
		if (found) return found;
	}
	return undefined;
}

export function findChristinaEditorFrame(box: LayoutBox): EditorFrame | undefined {
	if (box.clip.height <= 0 || box.clip.width <= 0 || box.component instanceof ScrollView) return undefined;
	for (let index = box.children.length - 1; index >= 0; index--) {
		const frame = findChristinaEditorFrame(box.children[index]!);
		if (frame) return frame;
	}
	if (box.children.length > 0) return undefined;
	const { x, y, width } = box.rect;
	return findInRenderedContainer(box.component, x, y - (box.lineOffset ?? 0), width, box.clip);
}
