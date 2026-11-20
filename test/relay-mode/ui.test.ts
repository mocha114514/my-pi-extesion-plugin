import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container,
	KeybindingsManager,
	setKeybindings,
	stripTerminalSequences,
	TuiAltScreen,
	TuiMainScreen,
	TUI_KEYBINDINGS,
	visibleWidth,
	VStack,
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type Terminal,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

// Locale lookup is read-only and must not consult a real Pi/MPEP cache.
const isolatedAgentDir = join(tmpdir(), `relay-ui-test-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
process.env.LC_ALL = "en_US.UTF-8";
const { CustomEditor, getAgentDir } = await import("@earendil-works/pi-coding-agent");
assert.equal(getAgentDir(), isolatedAgentDir);
const { createEditorBorder } = await import("../../mpep/shared/editor-border.ts");
const { RelayModePanel } = await import("../../mpep/relay-mode/panel.ts");
const { formatRelayRosterRow } = await import("../../mpep/relay-mode/roster-format.ts");
const { createRelayBorderBadge } = await import("../../mpep/relay-mode/widget.ts");
import type { RelayRosterRow } from "../../mpep/relay-mode/roster-types.ts";
import type { WorkerSnapshot } from "../../mpep/relay-mode/worker/index.ts";

setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
const identity = (text: string) => text;
const theme = { fg: (_color: string, text: string) => text, bold: identity };

function snapshot(status: WorkerSnapshot["status"], extras: Partial<WorkerSnapshot> = {}): WorkerSnapshot {
	return {
		status, alive: true, sessionId: "test", cwd: ".", contextTokens: null,
		turns: 0, silenceSeconds: 0, stallTimeoutSeconds: 0, finalOutput: "",
		recentItems: [], pendingApprovals: [], ...extras,
	};
}

function event(type: TuiMouseEvent["type"], y: number, extra: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	return {
		type, button: "left", x: 4, y, screenX: 4, screenY: y, width: 60, height: 20,
		shift: false, alt: false, ctrl: false, ...extra,
	};
}

function panelFixture(rows: number, roster: () => readonly RelayRosterRow[]) {
	let session = false;
	let defaultEnabled = false;
	let closed = false;
	const panel = new RelayModePanel({
		theme, rows: () => rows, readRoster: roster,
		getSessionEnabled: () => session, getDefaultEnabled: () => defaultEnabled, isBusy: () => false,
		onToggleSession: (next) => { session = next; },
		onToggleDefault: (next) => { defaultEnabled = next; },
		close: () => { closed = true; },
	});
	return { panel, session: () => session, defaultEnabled: () => defaultEnabled, closed: () => closed };
}

class MemoryTerminal implements Terminal {
	kittyProtocolActive = false;
	columns: number;
	rows: number;
	private input?: (data: string) => void;

	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void) { this.input = onInput; }
	stop() { this.input = undefined; }
	async drainInput() {}
	write() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	send(data: string) { this.input?.(data); }
	mouse(button: number, x: number, y: number, release = false) {
		this.send(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
	}
}

function tuiFixture(fullscreen: boolean, width = 72) {
	const terminal = new MemoryTerminal(width, 24);
	const tui = fullscreen ? new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false }) : new TuiMainScreen(terminal);
	const widgetContainer = new Container();
	// The synthetic editor does not dispatch app-level keybindings.
	const appKeys = { matches: () => false } as unknown as AppKeys;
	const editor = new CustomEditor(tui, {
		borderColor: (text) => `\x1b[90m${text}\x1b[39m`,
		selectList: { selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity },
	}, appKeys);
	let underlyingClicks = 0;
	const transcript: Component = {
		render: () => Array.from({ length: terminal.rows }, () => "Transcript"),
		invalidate() {},
		handleMouse(e) {
			if (e.type === "click") underlyingClicks++;
			return e.type === "press" || e.type === "click" ? { handled: true, focus: false } : undefined;
		},
	};
	const root = new VStack([
		{ component: transcript, grow: 1, basis: 0 },
		{ component: widgetContainer },
		{ component: editor, minSize: 3 },
	]);
	tui.addChild(root);
	if (tui instanceof TuiAltScreen) tui.setLayoutRoot(root);
	tui.setFocus(editor);

	const overlays: { options: OverlayOptions | undefined; handle: OverlayHandle }[] = [];
	const showOverlay = tui.showOverlay.bind(tui);
	tui.showOverlay = (component, options) => {
		const handle = showOverlay(component, options);
		overlays.push({ options, handle });
		return handle;
	};
	let widget: Component | undefined;
	const ctx = { hasUI: true, mode: "tui", ui: {
		theme,
		setWidget(_key: string, factory?: (tui: TUI) => Component) {
			if (widget) widgetContainer.removeChild(widget);
			widget = factory?.(tui);
			if (widget) widgetContainer.addChild(widget);
		},
		setStatus() { assert.fail("relay must not register a footer status"); },
	} } as unknown as ExtensionContext;
	tui.start();
	const screen = () => (Reflect.get(tui, "previousScreen") as string[]).map(stripTerminalSequences);
	const label = () => {
		const y = screen().findIndex((line) => line.includes(" relay mode ──"));
		assert.ok(y >= 0, "badge is painted in this frame");
		return { y, x: screen()[y]!.indexOf("relay mode") };
	};
	return { tui, terminal, editor, ctx, overlays, screen, label, underlyingClicks: () => underlyingClicks };
}

test("shared formatter distinguishes lifecycle, navigation, and running details without terminal controls", () => {
	const row: RelayRosterRow = {
		workerId: "\x1b]0;injected\x07worker\nA", state: "live",
		snapshot: snapshot("running", { activeTool: "\x1b[31mread\x1b[0m", runStartedAt: 0, navigation: "pending" }),
	};
	assert.equal(formatRelayRosterRow(row, theme, 65_000), "worker A — Running read 1m5s");
	assert.equal(formatRelayRosterRow({ ...row, state: "released" }, theme), "worker A — Released");
	assert.equal(formatRelayRosterRow({ ...row, state: "releasing" }, theme), "worker A — Releasing…");
	assert.equal(formatRelayRosterRow({ ...row, state: "starting" }, theme), "worker A — Starting…");
	assert.equal(formatRelayRosterRow({ ...row, state: "crashed" }, theme), "worker A — Crashed");
	assert.equal(formatRelayRosterRow({ ...row, snapshot: snapshot("error", { navigation: "unknown" }) }, theme),
		"worker A — Tree navigation unconfirmed");
});

test("inactive narrow panel scrolls a tall roster without moving or disabling its controls", () => {
	let roster: RelayRosterRow[] = Array.from({ length: 40 }, (_, index) => ({
		workerId: `w${String(index + 1).padStart(2, "0")}`, state: "released",
	}));
	const f = panelFixture(9, () => roster);
	const render = () => {
		const lines = f.panel.render(15);
		assert.ok(lines.length <= 7);
		assert.ok(lines.every((line) => visibleWidth(line) <= 15));
		return lines;
	};
	let lines = render();
	assert.match(lines.join("\n"), /w01 — Released/);
	assert.match(lines.join("\n"), /↕ 1/);
	const defaultRow = lines.findIndex((line) => line.includes("Default"));
	const doneRow = lines.findIndex((line) => line.includes("Done"));
	assert.ok(defaultRow >= 0 && doneRow >= 0);
	f.panel.handleInput("\x1b[6~"); // Page Down
	assert.doesNotMatch(render().join("\n"), /w01 — Released/);
	f.panel.handleInput("\x1b[5~"); // Page Up
	assert.match(render().join("\n"), /w01 — Released/);
	assert.deepEqual(f.panel.handleMouse(event("wheel", defaultRow, { wheelDelta: 100 })), { handled: true, render: true });
	lines = render();
	assert.match(lines.join("\n"), /w40 — Released/);
	assert.ok(lines[defaultRow]?.includes("Default") && lines[doneRow]?.includes("Done"));
	f.panel.handleMouse(event("click", defaultRow));
	assert.equal(f.defaultEnabled(), true);
	f.panel.handleInput("\x1b[A"); // Session above Default
	f.panel.handleInput("\r");
	assert.equal(f.session(), true);
	roster = [];
	assert.match(render().join("\n"), /No relay/);
	f.panel.handleMouse(event("click", doneRow));
	assert.equal(f.closed(), true);
});

test("regular mode can show the panel roster and never mounts a hover hook", () => {
	const f = tuiFixture(false);
	const nativeInput = Reflect.get(f.tui, "handleTerminalInput");
	const roster: RelayRosterRow[] = [{ workerId: "worker-A", state: "starting" }];
	const badge = createRelayBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => false, readRoster: () => roster, onClick() {},
	});
	try {
		assert.equal(Reflect.get(f.tui, "handleTerminalInput"), nativeInput);
		const { panel } = panelFixture(f.terminal.rows, () => roster);
		const overlay = f.tui.showOverlay(panel, { width: 68, maxHeight: "80%" });
		f.tui.renderNow();
		const rendered = (Reflect.get(f.tui, "previousLines") as string[]).join("\n");
		assert.match(rendered, /worker-A — Starting…/);
		overlay.hide();
	} finally {
		badge?.dispose();
		f.tui.stop();
	}
});

test("fullscreen hover uses the painted label cells, yields clicks, and hides across resize and deactivation", async () => {
	const f = tuiFixture(true);
	let active = false;
	let panelOpen = false;
	let clicks = 0;
	let roster: RelayRosterRow[] = [
		{ workerId: "run", state: "live", snapshot: snapshot("running", { activeTool: "read" }) },
		{ workerId: "parked", state: "released" },
		{ workerId: "new", state: "starting" },
	];
	const badge = createRelayBorderBadge(f.ctx, {
		isActive: () => active, isPanelOpen: () => panelOpen, readRoster: () => roster,
		onClick() { clicks++; panelOpen = true; badge?.sync(); },
	})!;
	try {
		f.tui.renderNow();
		let { x, y } = f.label();
		f.terminal.mouse(35, x, y);
		assert.equal(f.overlays.length, 0);
		active = true;
		badge.sync();
		f.tui.renderNow();
		f.terminal.mouse(35, x - 1, y); // leading spacer is outside the hit
		f.terminal.mouse(35, x + "relay mode".length, y); // trailing spacer is too
		f.terminal.mouse(35, x, y - 1);
		assert.equal(f.overlays.length, 0);
		const labelEnd = x + "relay mode".length;
		f.terminal.mouse(35, labelEnd - 1, y);
		const preview = f.overlays.at(-1)!;
		assert.equal(preview.handle.getBounds(), undefined);
		f.terminal.mouse(35, labelEnd - 1, y - 1);
		assert.equal(f.tui.hasOverlay(), true, "the planned preview accepts motion before its first paint");
		f.tui.renderNow();
		assert.match(f.screen().join("\n"), /run — Running read/);
		assert.equal(preview.options?.nonCapturing, true);
		assert.equal(preview.handle.isFocused(), false);
		const bounds = preview.handle.getBounds()!;
		assert.equal(bounds.row + bounds.height, y);
		assert.equal(bounds.col + bounds.width, labelEnd);
		f.terminal.mouse(35, bounds.col, bounds.row);
		f.terminal.mouse(35, x, y);
		f.terminal.mouse(35, labelEnd - 1, y - 1);
		assert.equal(f.overlays.length, 1);
		assert.deepEqual(preview.handle.getBounds(), bounds);
		f.terminal.mouse(35, labelEnd, y - 1);
		assert.equal(f.tui.hasOverlay(), false, "motion outside both the badge and preview closes it");
		f.terminal.mouse(35, labelEnd - 1, y - 1);
		assert.equal(f.tui.hasOverlay(), false, "only the badge can reopen the preview");

		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		const clickPreview = f.overlays.at(-1)!;
		// No intervening move or render: a press inside the last painted preview
		// must still hit the transcript component under the preview.
		f.terminal.mouse(0, bounds.col + 1, bounds.row);
		f.terminal.mouse(0, bounds.col + 1, bounds.row, true);
		assert.equal(f.underlyingClicks(), 1);
		assert.equal(clickPreview.handle.getBounds(), undefined);

		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		roster = [{ workerId: "finished", state: "released" }];
		badge.sync();
		f.tui.renderNow();
		assert.match(f.screen().join("\n"), /finished — Released/);
		f.terminal.mouse(0, x, y);
		f.terminal.mouse(0, x, y, true);
		assert.equal(clicks, 1);
		f.terminal.mouse(35, x, y);
		assert.equal(f.tui.hasOverlay(), false);

		panelOpen = false;
		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		f.terminal.columns = 21;
		const setText = Reflect.get(f.editor, "setTextInternal") as (text: string, cursor: string) => void;
		setText.call(f.editor, Array.from({ length: 30 }, () => "line").join("\n"), "start");
		f.tui.renderNow();
		await Promise.resolve();
		assert.equal(f.tui.hasOverlay(), false);
		const hiddenRow = f.screen().findIndex((line) => line.includes("↓"));
		assert.ok(hiddenRow >= 0);
		assert.doesNotMatch(f.screen()[hiddenRow]!, /relay mode/);
		f.terminal.mouse(35, f.terminal.columns - 4, hiddenRow);
		assert.equal(f.tui.hasOverlay(), false);

		f.editor.setText("");
		f.tui.renderNow();
		({ x, y } = f.label());
		f.terminal.mouse(35, x, y);
		assert.equal(f.tui.hasOverlay(), true);
		active = false;
		badge.sync();
		await Promise.resolve();
		assert.equal(f.tui.hasOverlay(), false);
		f.terminal.columns = 16; // the shared border cannot draw the badge
		active = true;
		badge.sync();
		f.tui.renderNow();
		assert.doesNotMatch(f.screen().join("\n"), /relay mode/);
		f.terminal.mouse(35, f.terminal.columns - 4, y);
		assert.equal(f.tui.hasOverlay(), false);
	} finally {
		badge.dispose();
		f.tui.stop();
	}
});

test("hover fills the usable height and yields to open settings without losing settings focus", async () => {
	const f = tuiFixture(true);
	let roster: RelayRosterRow[] = [];
	let settingsOpen = false;
	const badge = createRelayBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => settingsOpen, readRoster: () => roster, onClick() {},
	})!;
	try {
		f.tui.renderNow();
		const { x, y } = f.label();
		assert.ok(y > 8);
		roster = Array.from({ length: y }, (_, index) => ({ workerId: `worker-${index + 1}`, state: "released" }));
		f.terminal.mouse(35, x, y);
		f.terminal.mouse(35, x, 0); // hit the full-height preview before paint
		f.tui.renderNow();
		const preview = f.overlays.at(-1)!.handle;
		assert.equal(preview.getBounds()?.row, 0);
		assert.equal(preview.getBounds()?.height, y);
		assert.match(f.screen()[y - 1]!, new RegExp(`worker-${y} — Released`));

		roster.push({ workerId: "overflow", state: "released" });
		badge.sync();
		f.tui.renderNow();
		assert.equal(preview.getBounds()?.height, y);
		assert.match(f.screen()[y - 1]!, /\+2 more/);

		// Simulate opening settings directly (e.g. a shortcut), while the pointer
		// is still within the preview and without first sending it a click.
		settingsOpen = true;
		badge.sync();
		const { panel } = panelFixture(f.terminal.rows, () => roster);
		const overlay = f.tui.showOverlay(panel, { maxHeight: "80%" });
		f.terminal.mouse(35, x, 0);
		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		await Promise.resolve();
		assert.equal(preview.getBounds(), undefined);
		assert.equal(overlay.isFocused(), true);
		assert.equal(f.overlays.length, 2);
		assert.match(f.screen().join("\n"), /Relay Mode/);
		overlay.hide();
		settingsOpen = false;
		f.tui.renderNow();
		f.terminal.mouse(35, x, y);
		assert.equal(f.overlays.length, 3);
	} finally {
		badge.dispose();
		f.tui.stop();
	}
});

test("a throwing hover observer still dispatches the original terminal input with its receiver", () => {
	const f = tuiFixture(true);
	const native = Reflect.get(f.tui, "handleTerminalInput") as (this: TUI, data: string) => void;
	const dispatched: { receiver: TUI; data: string }[] = [];
	const predecessor = function (this: TUI, data: string) {
		dispatched.push({ receiver: this, data });
		native.call(this, data);
	};
	Reflect.set(f.tui, "handleTerminalInput", predecessor);
	const failure = new Error("synthetic roster failure");
	const badge = createRelayBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => false, readRoster() { throw failure; }, onClick() {},
	})!;
	try {
		f.tui.renderNow();
		const { x, y } = f.label();
		const data = `\x1b[<35;${x + 1};${y + 1}M`;
		assert.throws(() => f.terminal.send(data), failure);
		assert.equal(dispatched.length, 1);
		assert.equal(dispatched[0]!.receiver, f.tui);
		assert.equal(dispatched[0]!.data, data);
		assert.equal(f.tui.hasOverlay(), false);
	} finally {
		badge.dispose();
		assert.equal(Reflect.get(f.tui, "handleTerminalInput"), predecessor);
		f.tui.stop();
	}
});

test("reload coexists with later terminal input hooks and another editor border contribution", () => {
	const f = tuiFixture(true);
	const before = Reflect.get(f.tui, "handleTerminalInput");
	const otherBorder = createEditorBorder(f.tui, { position: "right", label: () => "other" });
	otherBorder.sync();
	const mount = () => createRelayBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => false, readRoster: () => [], onClick() {},
	})!;
	const first = mount();
	const relayInput = Reflect.get(f.tui, "handleTerminalInput") as (data: string) => void;
	let seen = 0;
	const thirdParty = (data: string) => { seen++; relayInput.call(f.tui, data); };
	Reflect.set(f.tui, "handleTerminalInput", thirdParty);
	let next: ReturnType<typeof mount> | undefined;
	try {
		f.tui.renderNow();
		const { x, y } = f.label();
		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		assert.equal(f.tui.hasOverlay(), true);
		first.dispose();
		assert.equal(Reflect.get(f.tui, "handleTerminalInput"), thirdParty);
		assert.equal(f.tui.hasOverlay(), false);
		f.terminal.mouse(35, x, y);
		assert.equal(f.tui.hasOverlay(), false);
		assert.match(f.screen().join("\n"), /other/);
		next = mount();
		assert.equal(Reflect.get(f.tui, "handleTerminalInput"), thirdParty);
		f.tui.renderNow();
		f.terminal.mouse(35, x, y);
		assert.equal(seen, 3);
		assert.equal(f.overlays.length, 2);
		assert.equal(f.tui.hasOverlay(), true);
		// When the later hook restores its predecessor, relay can restore native.
		Reflect.set(f.tui, "handleTerminalInput", relayInput);
		next.dispose();
		assert.equal(Reflect.get(f.tui, "handleTerminalInput"), before);
		assert.equal(Object.hasOwn(f.tui, "handleTerminalInput"), false);
	} finally {
		next?.dispose();
		first.dispose();
		otherBorder.dispose();
		f.tui.stop();
	}
});
