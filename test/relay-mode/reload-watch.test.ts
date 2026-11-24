import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ReloadWatch } from "../../mpep/relay-mode/reload-watch.ts";
import { claimForeground, releaseForeground, suspendForeground } from "../../mpep/relay-mode/foreground-lifecycle.ts";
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
		if (replacement) releaseForeground(replacement);
		else releaseForeground(old);
	}
});
