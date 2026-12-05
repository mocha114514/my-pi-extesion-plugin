import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession, VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observeLegacyPrompt } from "../../mpep/christina-mode/legacy-prompt-gate.ts";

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
	} finally { detach.stop(); }
	assert.equal(session.prompt, original);
	assert.equal(Object.getOwnPropertyDescriptor(session, "prompt")?.writable, false);
});

test("prompt options retain their prototype and non-enumerable and inherited getters", async () => {
	const manager = {};
	const reads: string[] = [];
	class Options {
		#source = "inherited";
		get source() { reads.push("inherited"); return this.#source; }
		preflightResult(ok: boolean) { reads.push(`callback from ${this.#source}: ${ok}`); }
	}
	const options = new Options();
	Object.defineProperties(options, {
		streamingBehavior: { get() { reads.push("own"); return "followUp"; } },
		preflightResult: { value: options.preflightResult },
	});
	Object.freeze(options);
	const original = async (_text: string, observed: Options & {
		streamingBehavior: string; preflightResult(ok: boolean): void;
	}) => {
		assert.equal(Object.getPrototypeOf(observed), Options.prototype);
		assert.equal(Object.getOwnPropertyDescriptor(observed, "streamingBehavior")?.enumerable, false);
		assert.equal(observed.source, "inherited");
		assert.equal(observed.streamingBehavior, "followUp");
		observed.preflightResult(true);
	};
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager }, prompt: { value: original, configurable: true },
	});
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const detach = observeLegacyPrompt(ctx, () => reads.push("enter"), () => reads.push("leave"));
	assert.ok(detach);
	try { await session.prompt("sample", options); }
	finally { detach.stop(); }
	assert.deepEqual(reads, ["enter", "inherited", "own", "leave", "callback from inherited: true"]);
});

test("observer failures cannot interrupt the prompt or mask its rejection", async () => {
	const manager = {};
	const original = async () => { throw new Error("host rejected prompt"); };
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager },
		prompt: { value: original, configurable: true },
	});
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const detach = observeLegacyPrompt(ctx,
		() => { throw new Error("observer enter failed"); },
		() => { throw new Error("observer leave failed"); },
	);
	assert.ok(detach);
	try { await assert.rejects(session.prompt("sample"), /host rejected prompt/); }
	finally { detach.stop(); }
	assert.equal(session.prompt, original);
});

test("a reload observes a replacement prompt instead of subscribing to the detached wrapper", async () => {
	const manager = {};
	const stop = new Map<string, () => void>();
	const deferred = (key: string) => new Promise<void>(resolve => stop.set(key, resolve));
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager },
		prompt: { value: () => deferred("old"), configurable: true },
	});
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const before = observeLegacyPrompt(ctx, () => {}, () => {})!;
	const old = session.prompt("old");
	const unpin = before.stop(true)!;
	const replacement = () => deferred("new");
	session.prompt = replacement;
	const events: string[] = [];
	const detach = observeLegacyPrompt(ctx, () => events.push("enter"), () => events.push("leave"));
	assert.ok(detach);
	try {
		unpin();
		assert.deepEqual(events, ["enter"], "replacement must inherit the detached wrapper's existing preflight");
		const next = session.prompt("new");
		stop.get("old")!();
		await old;
		assert.deepEqual(events, ["enter"], "settling the old wrapper cannot release the replacement's preflight");
		stop.get("new")!();
		await next;
		assert.deepEqual(events, ["enter", "leave"]);
	} finally { detach.stop(); unpin(); for (const resolve of stop.values()) resolve(); }
	assert.equal(session.prompt, replacement);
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
	const unpin = first.stop(true)!;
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
	second.stop();
	assert.equal(session.prompt, original);
});

test("stale policy cleanup falls back for unrecognized layout, live override, and ambiguous insertion", {
	skip: VERSION !== "0.85.1",
}, () => {
	const manager = {};
	const session = Object.create(AgentSession.prototype, {
		sessionManager: { value: manager },
		agent: { value: { state: { systemPrompt: "prefixbase\n\npolicysuffix" } } },
		_systemPromptOverride: { value: "live", writable: true },
	});
	const ctx = { sessionManager: manager, isIdle: () => session.isIdle } as ExtensionContext;
	const observation = observeLegacyPrompt(ctx, () => {}, () => {})!;
	const state = session.agent.state;
	const original = state.systemPrompt;
	try {
		observation.recordPolicyInsertion("base", "\n\npolicy");
		observation.sendWakeup(() => assert.equal(state.systemPrompt, original));
		session._systemPromptOverride = undefined;
		Object.defineProperty(session, "sendCustomMessage", { configurable: true, value() {} });
		observation.sendWakeup(() => assert.equal(state.systemPrompt, original));
		Reflect.deleteProperty(session, "sendCustomMessage");

		state.systemPrompt = original.repeat(2);
		observation.sendWakeup(() => assert.equal(state.systemPrompt, original.repeat(2)));
		state.systemPrompt = original;
		assert.throws(() => observation.sendWakeup(() => {
			assert.equal(state.systemPrompt, "prefixbasesuffix");
			throw new Error("dispatch failed");
		}), /dispatch failed/);
		assert.equal(state.systemPrompt, original, "a dispatch that threw before starting a turn is rolled back");
		state.systemPrompt += "\n\npolicy"; // A second extension added identical text at a different boundary.
		observation.sendWakeup(() => assert.equal(state.systemPrompt, "prefixbasesuffix\n\npolicy"));
	} finally { observation.stop(); }
});
