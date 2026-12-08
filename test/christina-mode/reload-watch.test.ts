import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { attachWorkerId } from "../../mpep/christina-mode/protocol.ts";
import { ReloadWatch } from "../../mpep/christina-mode/reload-watch.ts";
import { claimForeground, forgetForegroundArchive, getSharedLifecycle, pendingFleetHandoff, releaseForeground, suspendForeground } from "../../mpep/christina-mode/foreground-lifecycle.ts";
import { buildWorkerSessionKey } from "../../mpep/christina-mode/paths.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

test("a loaded candidate pauses expiry through slow hooks without acquiring ownership", async () => {
	let expired = 0;
	const watch = new ReloadWatch(() => { expired++; }, 10, 250);
	const incoming = Symbol();
	const unrelated = Symbol();
	watch.arrive(incoming);
	watch.arrive(unrelated);
	watch.identify(unrelated, false);
	await delay(25);
	assert.equal(expired, 0);
	watch.identify(incoming, true);
	await delay(25);
	assert.equal(expired, 0);
});

test("a missing successor or an unrelated candidate still leaves a bounded abandonment timeout", async () => {
	let expired = 0;
	const missing = new ReloadWatch(() => { expired++; }, 10);
	const unrelated = new ReloadWatch(() => { expired++; }, 10);
	const token = Symbol();
	unrelated.arrive(token);
	unrelated.identify(token, false);
	await delay(35);
	assert.equal(expired, 2);
	missing.finish();
	unrelated.finish();
});

test("a delayed timer does not let a late candidate revive either reload deadline", () => {
	let now = 0;
	let expired = 0;
	const lateFactory = new ReloadWatch(() => { expired++; }, 10, 20, () => now);
	now = 11; // The scheduled callback has not run yet.
	lateFactory.arrive(Symbol());
	assert.equal(expired, 1);

	const lateConfirmation = new ReloadWatch(() => { expired++; }, 10, 20, () => now);
	const token = Symbol();
	lateConfirmation.arrive(token);
	now = 42;
	lateConfirmation.identify(token, true);
	assert.equal(expired, 2);
});

test("parked activation requires the same session and storage key, not just a reused manager", () => {
	const shared = getSharedLifecycle();
	let sessionId = "memory-parent";
	const manager = { getSessionId: () => sessionId, getSessionFile: () => undefined };
	const ctx = { hasUI: true, mode: "tui", sessionManager: manager } as unknown as ExtensionContext;
	const key = buildWorkerSessionKey(sessionId, undefined, "old-token");
	const activation = { persistEntry: true, key };
	const notices = [attachWorkerId("w1", {
		eventType: "worker_finished", elapsedSeconds: 0, hasTextOutput: false,
		summary: "parked notice", nextActions: [],
	})];
	const parked = shared.lateReload = {
		key, sessionManager: ctx.sessionManager, sessionId, activation, notices, stopped: Promise.resolve(),
	};
	const claim = (context = ctx) => {
		const owner = claimForeground(context, Symbol(), true)!;
		releaseForeground(owner);
		getSharedLifecycle().managerTokens.delete(context.sessionManager);
		return owner.activation;
	};
	try {
		sessionId = "memory-fork";
		parked.key = buildWorkerSessionKey(sessionId, undefined);
		assert.equal(claim(), undefined, "a fork cannot inherit intent even if the key matches");
		sessionId = "memory-parent";
		parked.key = key;
		assert.equal(claim(), undefined, "a reused ID with a different generation cannot inherit intent");
		shared.ephemeralTokens.set(sessionId, "old-token");
		assert.equal(claim({ ...ctx, sessionManager: { ...manager } as typeof ctx.sessionManager }), undefined,
			"a different manager cannot inherit intent even with the same ID and key");
		parked.activation = { ...activation, key: "other-archive" };
		assert.equal(claim(), undefined, "the activation's own archive key must agree with the parked record");
		parked.activation = activation;
		assert.equal(claim(), activation);
		const owner = claimForeground(ctx, Symbol(), true)!;
		try {
			assert.deepEqual(pendingFleetHandoff(key, owner)?.notices, notices);
		} finally {
			releaseForeground(owner);
			shared.managerTokens.delete(ctx.sessionManager);
		}
	} finally {
		shared.ephemeralTokens.delete("memory-parent");
		shared.lateReload = undefined;
	}
});

test("an unconfirmed factory expires and a different TUI can claim the abandoned owner", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const context = (id: string) => ({
		hasUI: true, mode: "tui", sessionManager: { getSessionId: () => id },
	}) as ExtensionContext;
	const old = claimForeground(context("obsolete"), Symbol(), false)!;
	const incoming = context("incoming");
	let replacement: ReturnType<typeof claimForeground>;
	try {
		suspendForeground(old);
		old.reloadWatch!.arrive(Symbol("factory without session_start"));
		t.mock.timers.tick(61_000);
		assert.equal(claimForeground(incoming, Symbol(), true), undefined, "an unconfirmed factory has not acquired ownership");
		old.reloadWatch!.arrive(Symbol("another unconfirmed factory"));
		t.mock.timers.tick(60_000);
		replacement = claimForeground(incoming, Symbol(), false);
		assert.ok(replacement, "abandonment must release the obsolete SessionManager identity");
	} finally {
		if (replacement) {
			releaseForeground(replacement);
			forgetForegroundArchive(replacement);
		} else releaseForeground(old);
	}
});
