import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container,
	getKeybindings,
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
const isolatedAgentDir = join(tmpdir(), `christina-ui-test-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { CustomEditor, getAgentDir } = await import("@earendil-works/pi-coding-agent");
const { createChatViewport } = await import(new URL(
	"./modes/interactive/chat-viewport.js",
	import.meta.resolve("@earendil-works/pi-coding-agent"),
).href);
assert.equal(getAgentDir(), isolatedAgentDir);
const { createEditorBorder } = await import("../../mpep/shared/editor-border.ts");
const { findChristinaEditorFrame } = await import("../../mpep/christina-mode/editor-layout.ts");
const { ChristinaModePanel } = await import("../../mpep/christina-mode/panel.ts");
const { formatChristinaRosterRow } = await import("../../mpep/christina-mode/roster-format.ts");
const { createChristinaBorderBadge } = await import("../../mpep/christina-mode/widget.ts");
import type { ChristinaRosterRow } from "../../mpep/christina-mode/roster-types.ts";
import type { WorkerSnapshot } from "../../mpep/christina-mode/worker/index.ts";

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

function panelFixture(rows: number, roster: () => readonly ChristinaRosterRow[], getInputHost?: () => TUI) {
	let session = false;
	let defaultEnabled = false;
	let closed = false;
	const panel = new ChristinaModePanel({
		theme, rows: () => rows, readRoster: roster, getInputHost,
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
	setProgramStatus(_status: Parameters<Terminal["setProgramStatus"]>[0]) {}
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
	let dockMeasurements = 0;
	let dockPrefixHeight = 1;
	const editorContainer = new Container();
	const nested = new Container();
	const transcript: Component = {
		render: () => Array.from({ length: terminal.rows }, () => "Transcript"),
		invalidate() {},
		handleMouse(e) {
			if (e.type === "click") underlyingClicks++;
			return e.type === "press" || e.type === "click" ? { handled: true, focus: false } : undefined;
		},
	};
	if (tui instanceof TuiAltScreen) {
		editorContainer.addChild({
			render() {
				dockMeasurements++;
				return Array.from({ length: dockPrefixHeight }, () => "Dock prefix");
			},
			invalidate() {},
		});
		editorContainer.addChild(nested);
		nested.addChild(editor);
		const pendingMessages = new Container();
		const status = new Container();
		const footer = new Container();
		const { root } = createChatViewport({
			document: transcript,
			pendingMessages,
			status,
			widgetsAbove: widgetContainer,
			editor: editorContainer,
			footer,
			scrollbar: "hidden",
		});
		// InteractiveMode mounts the linear components and sets a distinct layout root.
		for (const component of [transcript, pendingMessages, status, widgetContainer, editorContainer, footer]) {
			tui.addChild(component);
		}
		tui.setLayoutRoot(root);
	} else {
		tui.addChild(new VStack([
			{ component: transcript, grow: 1, basis: 0 },
			{ component: widgetContainer },
			{ component: editor, minSize: 3 },
		]));
	}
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
		setStatus() { assert.fail("christina must not register a footer status"); },
	} } as unknown as ExtensionContext;
	tui.start();
	const screen = () => (Reflect.get(tui, "previousScreen") as string[]).map(stripTerminalSequences);
	const label = () => {
		const y = screen().findIndex((line) => line.includes(" Christina Mode ──"));
		assert.ok(y >= 0, `badge is painted in this frame:\n${screen().join("\n")}`);
		return { y, x: screen()[y]!.indexOf("Christina Mode") };
	};
	return {
		tui, terminal, editor, editorContainer, nested, ctx, overlays, screen, label,
		underlyingClicks: () => underlyingClicks,
		dockMeasurements: () => dockMeasurements,
		setDockPrefixHeight: (height: number) => { dockPrefixHeight = height; },
	};
}

test("shared formatter distinguishes lifecycle, navigation, and running details without terminal controls", () => {
	const row: ChristinaRosterRow = {
		workerId: "\x1b]0;injected\x07worker\nA", state: "live",
		snapshot: snapshot("running", { activeTool: "\x1b[31mread\x1b[0m", runStartedAt: 0, navigation: "pending" }),
	};
	assert.equal(formatChristinaRosterRow(row, theme, 65_000), "worker A — Running read 1m5s");
	assert.equal(formatChristinaRosterRow({ ...row, name: "\x1b[31m审阅\x1b[0m\nLead\u202e" }, theme, 65_000),
		"审阅 Lead (worker A) — Running read 1m5s");
	assert.equal(formatChristinaRosterRow({ workerId: "w1", name: "\x1b[31m\x1b[0m", state: "released" }, theme),
		"w1 — Released");
	assert.equal(formatChristinaRosterRow({ ...row, state: "released" }, theme), "worker A — Released");
	assert.equal(formatChristinaRosterRow({ ...row, state: "releasing" }, theme), "worker A — Releasing…");
	assert.equal(formatChristinaRosterRow({ ...row, state: "starting" }, theme), "worker A — Starting…");
	assert.equal(formatChristinaRosterRow({ ...row, state: "crashed" }, theme), "worker A — Crashed");
	const uncertain = snapshot("crashed", { shutdownUncertain: true });
	assert.equal(formatChristinaRosterRow({ ...row, state: "crashed", snapshot: uncertain }, theme), "worker A — Shutdown unconfirmed");
	assert.equal(formatChristinaRosterRow({ ...row, state: "released", snapshot: uncertain }, theme), "worker A — Released");
	assert.equal(formatChristinaRosterRow({ ...row, state: "starting", snapshot: uncertain }, theme), "worker A — Starting…");
	assert.equal(formatChristinaRosterRow({ ...row, state: "releasing", snapshot: uncertain }, theme), "worker A — Releasing…");
	assert.equal(formatChristinaRosterRow({ ...row, snapshot: snapshot("error", { navigation: "unknown" }) }, theme),
		"worker A — Tree navigation unconfirmed");
});

test("shared roster and panel keep archive and compaction warnings distinct from worker lifecycle", () => {
	const blocked: ChristinaRosterRow = {
		workerId: "blocked", state: "crashed", snapshot: snapshot("crashed", {
			archiveRecoveryBlocked: true, shutdownUncertain: true,
		}),
	};
	const compact: ChristinaRosterRow = {
		workerId: "compact", state: "live", snapshot: snapshot("idle", { compaction: { pending: true } }),
	};
	const crashed: ChristinaRosterRow = {
		workerId: "crashed", state: "crashed", snapshot: snapshot("crashed", { compaction: { pending: true } }),
	};
	const released: ChristinaRosterRow = { ...crashed, workerId: "parked", name: "Archivist", state: "released" };
	assert.equal(formatChristinaRosterRow(blocked, theme), "blocked — Shutdown unconfirmed · Archive recovery blocked");
	assert.match(formatChristinaRosterRow(compact, theme), /Idle · Compaction pending confirmation/);
	assert.match(formatChristinaRosterRow(crashed, theme), /Crashed · Compaction pending confirmation/);
	assert.equal(formatChristinaRosterRow(released, theme), "Archivist (parked) — Released");
	const closing: ChristinaRosterRow = { ...blocked, workerId: "closing", state: "releasing" };
	const f = panelFixture(32, () => [blocked, compact, crashed, released, closing]);
	const screen = f.panel.render(68).join("\n");
	assert.match(screen, /Shutdown unconfirmed · Archive recovery blocked/);
	assert.match(screen, /Crashed · Compaction pending confirmation/);
	assert.match(screen, /Archivist \(parked\) — Released/);
	assert.doesNotMatch(screen, /parked[^\n]*Compaction pending confirmation/);
	assert.match(screen, /closing — Releasing…/);
	assert.doesNotMatch(screen, /closing[^\n]*(?:Archive recovery blocked|Shutdown unconfirmed)/);
	closing.state = "crashed";
	assert.match(f.panel.render(68).join("\n"), /closing — Shutdown unconfirmed · Archive recovery blocked/);
	assert.match(screen, /Done/);
});

test("inactive narrow panel scrolls a tall roster without moving or disabling its controls", () => {
	let roster: ChristinaRosterRow[] = Array.from({ length: 40 }, (_, index) => ({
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
	assert.match(render().join("\n"), /No Christina/);
	f.panel.handleMouse(event("click", doneRow));
	assert.equal(f.closed(), true);
});

test("the 23 x 8 empty-roster panel preserves the one-way warning with overlay margins", () => {
	const f = tuiFixture(true, 23);
	f.terminal.rows = 8;
	const { panel } = panelFixture(f.terminal.rows, () => []);
	try {
		const overlay = f.tui.showOverlay(panel, { width: 68, maxHeight: "80%", margin: { left: 1, right: 1 } });
		f.tui.renderNow();
		assert.equal(overlay.getBounds()?.width, 21);
		assert.ok(overlay.getBounds()!.height <= 6);
		const text = f.screen().join("\n");
		assert.match(text, /cannot turn off/);
		assert.match(text, /Default/);
		assert.match(text, /Done/);
		assert.match(text, /No Christina workers/);
	} finally {
		f.tui.stop();
	}
});

test("roster pagination honors remapped Pi selection keys before local aliases", () => {
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.pageUp": "k",
		"tui.select.pageDown": "space",
		"tui.select.confirm": "y",
		"tui.select.cancel": "q",
	});
	let toggles = 0;
	let rows = 24;
	const panel = new ChristinaModePanel({
		theme, rows: () => rows,
		matches: (data, action) => keys.matches(data, action),
		getKeys: (action) => keys.getKeys(action),
		readRoster: () => Array.from({ length: 30 }, (_, n) => ({ workerId: `r${n + 1}`, state: "released" })),
		getSessionEnabled: () => false, getDefaultEnabled: () => false, isBusy: () => false,
		onToggleSession: () => toggles++, onToggleDefault: () => toggles++, close() {},
	});
	const hints = panel.render(68).join("\n");
	assert.match(hints, /Click\/Y activate · Q close/);
	assert.match(hints, /Wheel\/K\/Space scroll workers/);
	assert.doesNotMatch(hints, /PgUp|PgDn|Enter|Esc/);
	rows = 9;
	assert.match(panel.render(30).join("\n"), /r1 — Released/);
	panel.handleInput("\x1b[6~");
	assert.match(panel.render(30).join("\n"), /r1 — Released/);
	panel.handleInput(" ");
	assert.doesNotMatch(panel.render(30).join("\n"), /r1 — Released/);
	panel.handleInput("k");
	assert.match(panel.render(30).join("\n"), /r1 — Released/);
	assert.equal(toggles, 0);
});

test("shortcut hints assign Enter/Return and reordered modifiers to the first dispatch action", () => {
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.confirm": ["enter", "return", "shift+ctrl+f"],
		"tui.select.pageUp": ["ctrl+shift+f", "pageUp"],
		"tui.select.pageDown": "return",
		"tui.select.cancel": ["esc", "escape"],
	});
	const previous = getKeybindings();
	setKeybindings(keys);
	try {
		const f = panelFixture(24, () => Array.from({ length: 30 }, (_, n) => ({ workerId: `r${n + 1}`, state: "released" })));
		const text = () => f.panel.render(88).join("\n");
		assert.match(text(), /Click\/Enter\/Ctrl\+Shift\+F activate · Esc close/);
		assert.match(text(), /Wheel\/PgUp scroll workers/);
		assert.doesNotMatch(text(), /Return|Esc\/Esc|PgDn/);
		f.panel.handleInput("\x1b[B"); // Select Default.
		f.panel.handleInput("\r"); // Matches both confirm and the hidden Page Down binding.
		assert.equal(f.defaultEnabled(), true);
		assert.match(text(), /r1 — Released/); // It did not page the roster.
	} finally {
		setKeybindings(previous);
	}
});

test("fullscreen suppresses the host search shortcut but leaves viewport paging available to the panel", () => {
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.pageUp": ["shift+ctrl+d", "pageUp"],
		"tui.select.pageDown": ["shift+ctrl+f", "pageDown"],
	}));
	try {
		for (const fullscreen of [false, true]) {
			const { tui, terminal } = tuiFixture(fullscreen, 100);
			let debugCalls = 0;
			tui.onDebug = () => { debugCalls++; };
			try {
				const f = panelFixture(24, () => Array.from({ length: 40 }, (_, n) => ({ workerId: `r${n + 1}`, state: "released" })), () => tui);
				tui.showOverlay(f.panel, { width: 90 });
				const text = () => f.panel.render(90).join("\n");
				assert.match(text(), fullscreen ? /Wheel\/PgUp\/PgDn scroll workers/ : /Wheel\/PgUp\/Ctrl\+Shift\+F\/PgDn scroll workers/);
				assert.doesNotMatch(text(), /Ctrl\+Shift\+D/);
				terminal.send("\x1b[100;6u"); // Ctrl+Shift+D is global when the renderer has a debug handler.
				assert.equal(debugCalls, 1);
				assert.match(text(), /r1 — Released/);
				terminal.send("\x1b[6~"); // A focused overlay still receives Page Down in fullscreen.
				assert.doesNotMatch(text(), /r1 — Released/);
				terminal.send("\x1b[5~");
				assert.match(text(), /r1 — Released/);
				terminal.send("\x1b[102;6u"); // Ctrl+Shift+F goes to fullscreen search before the overlay.
				assert.equal(text().includes("r1 — Released"), fullscreen);
			} finally {
				tui.stop();
			}
		}
	} finally {
		setKeybindings(previous);
	}
});

test("fullscreen uses the host's rendered Container dock cache and never measures during a hover hit", () => {
	const f = tuiFixture(true);
	const badge = createChristinaBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => false, readRoster: () => [], onClick() {},
	})!;
	try {
		f.setDockPrefixHeight(3);
		f.tui.renderNow();
		const layout = () => (Reflect.get(f.tui, "currentLayout") as { root: Parameters<typeof findChristinaEditorFrame>[0] }).root;
		const { x, y } = f.label();
		const cached = Reflect.get(f.editorContainer, "childLines");
		assert.deepEqual(cached.children, f.editorContainer.children);
		assert.equal(cached.parts[0].length, 3);
		assert.equal(Reflect.get(f.nested, "childLines").children[0], f.editor);
		const measurements = f.dockMeasurements();
		assert.equal(findChristinaEditorFrame(layout())?.y, y - 2);
		assert.equal(f.dockMeasurements(), measurements);
		f.terminal.mouse(35, x, y);
		assert.equal(f.tui.hasOverlay(), true);
		// Same width and number of children, but no longer the same painted dock.
		f.editorContainer.children[0] = { render: () => [], invalidate() {} };
		assert.equal(findChristinaEditorFrame(layout()), undefined);
	} finally {
		badge.dispose();
		f.tui.stop();
	}
});

test("regular mode can show the panel roster and never mounts a hover hook", () => {
	const f = tuiFixture(false);
	const nativeInput = Reflect.get(f.tui, "handleTerminalInput");
	const roster: ChristinaRosterRow[] = [{ workerId: "worker-A", state: "starting" }];
	const badge = createChristinaBorderBadge(f.ctx, {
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
	let roster: ChristinaRosterRow[] = [
		{ workerId: "run", name: "Reader", state: "live", snapshot: snapshot("running", { activeTool: "read" }) },
		{ workerId: "parked", state: "released" },
		{ workerId: "new", state: "starting" },
		{ workerId: "failed", state: "crashed" },
		// The bottom three preview rows overlap the dock, not the transcript.
		{ workerId: "closing", state: "releasing" },
	];
	const badge = createChristinaBorderBadge(f.ctx, {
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
		f.terminal.mouse(35, x + "Christina Mode".length, y); // trailing spacer is too
		f.terminal.mouse(35, x, y - 1);
		assert.equal(f.overlays.length, 0);
		const labelEnd = x + "Christina Mode".length;
		f.terminal.mouse(35, labelEnd - 1, y);
		f.terminal.mouse(35, labelEnd - 1, y - 5);
		assert.equal(f.tui.hasOverlay(), false, "released workers do not extend the pre-paint preview");
		f.terminal.mouse(35, labelEnd - 1, y);
		const preview = f.overlays.at(-1)!;
		assert.equal(preview.handle.getBounds(), undefined);
		f.terminal.mouse(35, labelEnd - 1, y - 1);
		assert.equal(f.tui.hasOverlay(), true, "the planned preview accepts motion before its first paint");
		f.tui.renderNow();
		const screen = f.screen().join("\n");
		assert.match(screen, /Reader \(run\) — Running read/);
		assert.match(screen, /new — Starting…/);
		assert.match(screen, /failed — Crashed/);
		assert.match(screen, /closing — Releasing…/);
		assert.doesNotMatch(screen, /parked/);
		assert.equal(preview.options?.nonCapturing, true);
		assert.equal(preview.handle.isFocused(), false);
		const bounds = preview.handle.getBounds()!;
		assert.equal(bounds.row + bounds.height, y);
		assert.equal(bounds.col + bounds.width, labelEnd);
		f.terminal.mouse(35, bounds.col, bounds.row);
		f.terminal.mouse(35, x, y);
		f.terminal.mouse(35, labelEnd - 1, y - 1);
		assert.equal(f.overlays.length, 2);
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
		assert.match(f.screen().join("\n"), /No active workers/);
		assert.doesNotMatch(f.screen().join("\n"), /finished/);
		assert.equal(f.overlays.at(-1)!.handle.getBounds()?.height, 1);
		roster = [];
		badge.sync();
		f.tui.renderNow();
		assert.match(f.screen().join("\n"), /No active workers/);
		f.terminal.mouse(0, x, y);
		f.terminal.mouse(0, x, y, true);
		assert.equal(clicks, 1);
		f.terminal.mouse(35, x, y);
		assert.equal(f.tui.hasOverlay(), false);

		panelOpen = false;
		f.terminal.mouse(35, x, y);
		f.tui.renderNow();
		f.terminal.columns = 25;
		const setText = Reflect.get(f.editor, "setTextInternal") as (text: string, cursor: string) => void;
		setText.call(f.editor, Array.from({ length: 30 }, () => "line").join("\n"), "start");
		f.tui.renderNow();
		await Promise.resolve();
		assert.equal(f.tui.hasOverlay(), false);
		const hiddenRow = f.screen().findIndex((line) => line.includes("↓"));
		assert.ok(hiddenRow >= 0);
		assert.doesNotMatch(f.screen()[hiddenRow]!, /Christina Mode/);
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
		assert.doesNotMatch(f.screen().join("\n"), /Christina Mode/);
		f.terminal.mouse(35, f.terminal.columns - 4, y);
		assert.equal(f.tui.hasOverlay(), false);
	} finally {
		badge.dispose();
		f.tui.stop();
	}
});

test("hover fills the usable height and yields to open settings without losing settings focus", async () => {
	const f = tuiFixture(true);
	let roster: ChristinaRosterRow[] = [];
	let settingsOpen = false;
	const badge = createChristinaBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => settingsOpen, readRoster: () => roster, onClick() {},
	})!;
	try {
		f.tui.renderNow();
		const { x, y } = f.label();
		assert.ok(y > 8);
		roster = Array.from({ length: y }, (_, index) => ({ workerId: `worker-${index + 1}`, state: "starting" }));
		roster.splice(1, 0, { workerId: "parked", state: "released" });
		f.terminal.mouse(35, x, y);
		f.terminal.mouse(35, x, 0); // hit the full-height preview before paint
		f.tui.renderNow();
		const preview = f.overlays.at(-1)!.handle;
		assert.equal(preview.getBounds()?.row, 0);
		assert.equal(preview.getBounds()?.height, y);
		assert.match(f.screen()[y - 1]!, new RegExp(`worker-${y} — Starting…`));

		roster.push({ workerId: "overflow", state: "crashed" });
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
		assert.match(f.screen().join("\n"), /Christina Mode/);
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

test("hover follows the renderer facade when settings switches between regular and fullscreen", () => {
	const first = tuiFixture(true);
	const regular = tuiFixture(false);
	const second = tuiFixture(true);
	const nativeFirst = Reflect.get(first.tui, "handleTerminalInput");
	const nativeRegular = Reflect.get(regular.tui, "handleTerminalInput");
	const nativeSecond = Reflect.get(second.tui, "handleTerminalInput");
	let current: TUI = first.tui;
	const facade = new Proxy({} as TUI, {
		get(_target, key) {
			if (key === "valueOf") return () => current;
			const value = Reflect.get(current, key);
			return typeof value === "function" ? value.bind(current) : value;
		},
	});
	const ctx = { ...first.ctx, ui: {
		...first.ctx.ui,
		setWidget(key: string, factory?: (host: TUI) => Component) {
			const widget = factory?.(facade);
			for (const fixture of [first, regular, second]) {
				fixture.ctx.ui.setWidget(key, widget ? () => widget : undefined);
			}
		},
	} } as ExtensionContext;
	const badge = createChristinaBorderBadge(ctx, {
		isActive: () => true, isPanelOpen: () => false,
		readRoster: () => [{ workerId: "moved", state: "starting" }], onClick() {},
	})!;
	try {
		first.tui.renderNow();
		const originalBadge = first.label();
		first.terminal.mouse(35, originalBadge.x, originalBadge.y);
		first.tui.renderNow();
		assert.equal(first.tui.hasOverlay(), true);

		const oldRender = first.tui.renderNow.bind(first.tui);
		let staleRedraws = 0;
		first.tui.renderNow = (...args) => { staleRedraws++; oldRender(...args); };
		current = regular.tui;
		regular.tui.renderNow(); // no extension-side notification from settings
		assert.equal(first.tui.hasOverlay(), false);
		assert.equal(Reflect.get(first.tui, "handleTerminalInput"), nativeFirst);
		assert.equal(Reflect.get(regular.tui, "handleTerminalInput"), nativeRegular);
		assert.equal(staleRedraws, 0);

		current = second.tui;
		second.tui.renderNow();
		const movedBadge = second.label();
		second.terminal.mouse(35, movedBadge.x, movedBadge.y);
		second.tui.renderNow();
		assert.match(second.screen().join("\n"), /moved — Starting…/);
		badge.dispose();
		assert.doesNotMatch(second.screen().join("\n"), /moved — Starting…|Christina Mode/);
	} finally {
		badge.dispose();
		assert.equal(Reflect.get(second.tui, "handleTerminalInput"), nativeSecond);
		for (const fixture of [first, regular, second]) fixture.tui.stop();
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
	const badge = createChristinaBorderBadge(f.ctx, {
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
	const mount = () => createChristinaBorderBadge(f.ctx, {
		isActive: () => true, isPanelOpen: () => false, readRoster: () => [], onClick() {},
	})!;
	const first = mount();
	const christinaInput = Reflect.get(f.tui, "handleTerminalInput") as (data: string) => void;
	let seen = 0;
	const thirdParty = (data: string) => { seen++; christinaInput.call(f.tui, data); };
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
		// When the later hook restores its predecessor, christina can restore native.
		Reflect.set(f.tui, "handleTerminalInput", christinaInput);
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
