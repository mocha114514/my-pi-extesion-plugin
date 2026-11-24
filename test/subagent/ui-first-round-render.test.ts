import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Instance, InstancePool } from "../../mpep/subagent/pool.ts";
import {
	aggregateUsage, renderSubagentResult, terminalStopError, terminalStopReason,
	type SubagentRenderDetails,
} from "../../mpep/subagent/render.ts";

// Leave the user's locale settings untouched.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `subagent-ui-test-${randomUUID()}`);
process.env.LC_ALL = "en_US.UTF-8";
process.env.LANGUAGE = "en";
const { installSubagentWidget } = await import("../../mpep/subagent/widget.ts");

const theme = { fg: (_color: ThemeColor, text: string) => text, bold: (text: string) => text };
const details: SubagentRenderDetails = {
	instanceId: "child", agent: "fixture", displayItems: [], finalOutput: "", usage: aggregateUsage([]),
};
const text = (value: string) => ({ type: "text", text: value });

test("running and starting render as distinct progress states, not successes", () => {
	for (const expanded of [false, true]) {
		for (const status of ["running", "starting"] as const) {
			const view = renderSubagentResult({
				details: { ...details, status },
				content: [text("Progress, not a finished result.")],
			}, { expanded }, theme).render(100).join("\n");
			assert.match(view, new RegExp(`\\[${status}\\]`));
			assert.doesNotMatch(view, /✓/);
			if (expanded) assert.match(view, /Progress, not a finished result/);
		}
	}
});

test("foreign expanded results keep the exact notice and all original text blocks", () => {
	const output = `Original paragraph.\n\n${"x".repeat(250)}\nLast line.`;
	const foreign = { ...details, foreignOwnerPid: 0, finalOutput: output };
	const notice = `[Subagent instance "child" is read-only: the previous writer was not confirmed stopped.]`;
	const raw = `Started: fixture\n${notice}\n${output}`;
	const render = (expanded: boolean) => renderSubagentResult({
		details: foreign, content: [text(raw), text("Additional original block.")],
	}, { expanded }, theme).render(400).map(line => stripTerminalSequences(line).trimEnd()).join("\n");
	const collapsed = render(false);
	const expanded = render(true);
	assert.match(collapsed, /foreign, read-only/);
	assert.doesNotMatch(collapsed, /✓/);
	assert.match(expanded, /foreign, read-only/);
	assert.ok(expanded.includes(`${raw}\nAdditional original block.`));
	assert.equal(expanded.split(output).length, 2); // No duplicate finalOutput.
});

test("stop helpers only classify the last assistant turn", () => {
	const earlier = { role: "assistant", stopReason: "error", errorMessage: "old provider error" };
	const trailing = { role: "toolResult" };
	for (const stopReason of ["stop", "aborted", "length", "toolUse"]) {
		const messages = [earlier, { role: "assistant", stopReason }, trailing];
		assert.equal(terminalStopReason(messages), stopReason);
		assert.equal(terminalStopError(messages), undefined);
	}
	assert.equal(terminalStopReason([earlier, { role: "assistant" }, trailing]), undefined);
	assert.equal(terminalStopReason([earlier, trailing]), "error");
	assert.equal(terminalStopError([earlier, trailing]), "old provider error");
	assert.match(terminalStopError([{ role: "assistant", stopReason: "error" }]) ?? "", /provider error/);
});

test("indicator and overlay display pool transitions ahead of committed status", () => {
	const makeInstance = (id: string, status: Instance["meta"]["status"]) => ({
		meta: { id, status, model: `provider/${"m".repeat(80)}` },
	}) as Instance;
	const starting = makeInstance("warming-up", "kept");
	const deleting = makeInstance("removing", "running");
	const running = makeInstance("working", "running");
	let items = [starting, deleting, running];
	const transitions = new Map<Instance, ReturnType<InstancePool["listTransition"]>>([
		[starting, "starting"], [deleting, "deleting"],
	]);
	let poolChange: (() => void) | undefined;
	const pool = {
		list: () => items,
		listTransition: (instance: Instance) => transitions.get(instance),
		onChange: (listener: () => void) => {
			poolChange = listener;
			return () => { poolChange = undefined; };
		},
	} as InstancePool;

	let indicator: Component | undefined;
	let overlay: Component | undefined;
	let renders = 0;
	const tui = {
		terminal: { columns: 30 },
		requestRender: () => { renders++; },
		showOverlay: (component: Component, options: { width: number }) => {
			assert.ok(options.width <= 30, "do not ask for a panel wider than the terminal");
			overlay = component;
			return { hide: () => { overlay = undefined; } };
		},
	} as unknown as TUI;
	const ctx = {
		mode: "tui", hasUI: true, ui: {
			theme,
			setWidget: (_key: string, create?: (tui: TUI) => Component) => { indicator = create?.(tui); },
		},
	} as unknown as ExtensionContext;

	const widget = installSubagentWidget(ctx, pool);
	try {
		assert.match(indicator?.render(80)[0] ?? "", /3 subagents.*deleting/);
		const click = indicator?.handleMouse?.({
			type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 15,
			width: 80, height: 1, shift: false, alt: false, ctrl: false,
		});
		assert.ok(click?.handled);
		const rows = overlay?.render(42) ?? [];
		assert.match(rows[1], /warming-up.*starting/);
		assert.match(rows[2], /removing.*deleting/);
		assert.match(rows[3], /working.*running/);
		for (const width of [28, 12, 10, 8, 3, 1, 0]) {
			const narrow = overlay!.render(width);
			assert.ok(narrow.every(line => visibleWidth(line) <= width), `overflows ${width} cells`);
			for (const status of ["deleting", "starting", "running"]) {
				assert.ok(narrow.some(line => stripTerminalSequences(line).includes(status.slice(0, width))));
			}
		}

		transitions.delete(deleting);
		widget.refresh();
		assert.ok(renders > 0);
		assert.match(indicator?.render(80)[0] ?? "", /starting/);
		assert.match(overlay?.render(42)[2] ?? "", /removing.*running/);
		items = [];
		poolChange?.();
		assert.deepEqual(indicator?.render(80), []);
		assert.equal(overlay, undefined);
	} finally {
		widget.dispose();
	}
});
