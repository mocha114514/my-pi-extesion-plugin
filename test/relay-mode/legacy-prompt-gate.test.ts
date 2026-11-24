import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observeLegacyPrompt } from "../../mpep/relay-mode/legacy-prompt-gate.ts";

// Exercise the installed host's actual isIdle getter and the caller's pending promise.
// No session manager, model, API key or transcript is loaded by this fixture.
test("prompt gate tracks the owning session through asynchronous failure and restores its descriptor", async () => {
	const manager = {};
	let fail!: (err: Error) => void;
	const pending = new Promise<void>((_, reject) => { fail = reject; });
	const original = async () => pending;
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager },
		prompt: { value: original, configurable: true },
	});
	const changes: string[] = [];
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const detach = observeLegacyPrompt(ctx, () => changes.push("enter"), () => changes.push("leave"));
	assert.ok(detach);
	try {
		const running = session.prompt("sample");
		await Promise.resolve();
		assert.deepEqual(changes, ["enter"]);
		fail(new Error("preflight error"));
		await assert.rejects(running, /preflight error/);
		assert.deepEqual(changes, ["enter", "leave"]);
	} finally { detach(); }
	assert.equal(session.prompt, original);
	assert.equal(Object.getOwnPropertyDescriptor(session, "prompt")?.writable, false);
});

test("reload keeps a single gate across overlapping prompt preflights without holding an admitted run", async () => {
	const manager = {};
	const settling = new Map<string, (success: boolean) => void>();
	const finish = new Map<string, () => void>();
	const original = (text: string, options: { preflightResult: (success: boolean) => void }) => {
		settling.set(text, options.preflightResult);
		return new Promise<void>(resolve => { finish.set(text, resolve); });
	};
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager }, prompt: { value: original, configurable: true },
	});
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const events: string[] = [];
	const first = observeLegacyPrompt(ctx, () => events.push("old enter"), () => events.push("old leave"))!;
	const wrapper = session.prompt;
	const beforeReload = session.prompt("old", { preflightResult: (ok: boolean) => events.push(`old callback: ${ok}`) });
	const unpin = first(true)!;
	const duringReload = session.prompt("during reload");
	const second = observeLegacyPrompt(ctx, () => events.push("new enter"), () => events.push("new leave"))!;
	unpin();
	assert.equal(session.prompt, wrapper, "the new runtime subscribed to the existing live prompt wrapper");
	settling.get("old")!(true);
	finish.get("old")!();
	await beforeReload;
	assert.deepEqual(events, ["old enter", "new enter", "old callback: true"], "the older prompt cannot settle the newer preflight");
	settling.get("during reload")!(true);
	assert.deepEqual(events, ["old enter", "new enter", "old callback: true", "new leave"]);
	finish.get("during reload")!();
	await duringReload;
	second();
	assert.equal(session.prompt, original);
});
