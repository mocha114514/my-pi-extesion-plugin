// Captures terminal-bound stderr while Pi is rendering the interactive UI.

import type { TUI } from "@earendil-works/pi-tui";
import { stderrBuffer } from "./buffer.ts";
import { isStderrModalActive, showStderrModal } from "./modal.ts";
import { dismissStderrToast, showStderrToast } from "./toast.ts";

const patchSlot = Symbol.for("mpep.stderr-guard.interceptor");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

type WriteCallback = (error?: Error | null) => void;

function isTuiRendering(tui: TUI): boolean {
	// Pi v1.9.0 has no public running-state getter. Its interactive TUI proxy forwards
	// reads to the current renderer, including after a regular/fullscreen switch.
	// ownsTerminal excludes pre-start; stopped flips at the start of stop(), before
	// terminal cleanup can throw and before uncaughtCrash prints to stderr.
	const state = tui as TUI & { readonly ownsTerminal?: boolean; readonly stopped?: boolean };
	return state.ownsTerminal === true && state.stopped === false;
}

export function installStderrInterceptor(getTui: () => TUI | undefined): () => void {
	// Restore the previous guard before capturing the write method to avoid stacking.
	patches[patchSlot]?.();

	const stderr = process.stderr;
	if (stderr.isTTY !== true) return () => {};

	const originalDescriptor = Object.getOwnPropertyDescriptor(stderr, "write");
	const originalWrite = stderr.write;
	let disposed = false;

	const guardedWrite = function (
		this: typeof stderr,
		chunk: string | Uint8Array,
		encodingOrCb?: BufferEncoding | WriteCallback,
		cb?: WriteCallback,
	): boolean {
		const tui = !disposed && stderr.isTTY === true ? getTui() : undefined;
		if (!tui || !isTuiRendering(tui) || (typeof chunk !== "string" && !(chunk instanceof Uint8Array))) {
			return Reflect.apply(originalWrite, this, arguments);
		}

		const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		const addedCount = stderrBuffer.append(text);
		if (addedCount > 0 && !isStderrModalActive()) {
			showStderrToast(tui, () => showStderrModal(tui), addedCount);
		}

		const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		if (typeof callback === "function") process.nextTick(callback, null);
		return true;
	};

	stderr.write = guardedWrite;

	const dispose = () => {
		if (disposed) return;
		disposed = true;
		// Do not overwrite a later wrapper. If it retained ours, disposed keeps it a passthrough.
		if (stderr.write === guardedWrite) {
			if (originalDescriptor) Object.defineProperty(stderr, "write", originalDescriptor);
			else Reflect.deleteProperty(stderr, "write");
		}
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
		dismissStderrToast();
	};

	patches[patchSlot] = dispose;
	return dispose;
}
