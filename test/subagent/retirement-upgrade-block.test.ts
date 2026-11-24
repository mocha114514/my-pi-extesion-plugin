import assert from "node:assert/strict";
import test from "node:test";
import { retirementBlockReason } from "../../mpep/subagent/retired-pools.ts";

// The restart requirement is deliberately irreversible, so this case owns a
// separate test process. Model the immediately preceding version, not just v1.
test("upgrading a v2 queue with an unverified prior quarantine requires a full restart", t => {
	const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
	const old = Object.getOwnPropertyDescriptor(globalThis, slot);
	const unknown = { reapBeforeExit() { assert.fail("must not invoke a quarantined callback"); } };
	const historical = {
		pending: new Map(), quarantined: new Set([unknown]),
		listeners: new Map(), projected: new Map(), exiting: false,
		hasProjected() { return false; },
	};
	Reflect.set(globalThis, slot, historical);
	t.after(() => {
		if (old) Object.defineProperty(globalThis, slot, old);
		else Reflect.deleteProperty(globalThis, slot);
	});
	const warned = t.mock.method(process, "emitWarning", () => {});
	assert.match(retirementBlockReason() ?? "", /completely exit and restart Pi/i);
	assert.deepEqual([...historical.quarantined], [unknown]);
	assert.match(retirementBlockReason() ?? "", /reloading.*will not reset/i);
	assert.equal(warned.mock.callCount(), 1);
});
