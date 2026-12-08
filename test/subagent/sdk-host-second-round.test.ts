import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const piRoot = fileURLToPath(new URL("../", import.meta.resolve("@earendil-works/pi-coding-agent")));

test("Pi 1.8 handles a command in the supervised child, then continues the same warm session", { timeout: 35_000 }, async t => {
	const { sandbox } = await import("./helpers/lifecycle-runner.ts");
	const { agentsDir } = await import("../../mpep/subagent/paths.ts");
	const { InstancePool } = await import("../../mpep/subagent/pool.ts");
	const { getPiInvocation } = await import("../../mpep/subagent/pi-invocation.ts");
	const { root, runner } = sandbox(t);
	const r = runner();
	const launch = getPiInvocation([]);
	assert.ok(launch.args.includes(path.join(piRoot, "dist", "bundle", "rpc-entry.js")));
	const add = t.mock.method(InstancePool.prototype, "add");
	const extensionFile = path.join(root, "local-command.mjs");
	fs.writeFileSync(extensionFile, `export default pi => {
		pi.registerCommand("local-only", { description: "test", handler: async () => {} });
		pi.registerCommand("local-error", { description: "test", handler: async () => { throw new Error("command failed in child"); } });
	};`);
	fs.writeFileSync(path.join(agentsDir(), "plain-rpc.md"), ["---", "name: plain-rpc", "description: local test",
		"extensions:", `  - ${JSON.stringify(extensionFile)}`, "---", "Test."].join("\n"));
	const id = "plain-rpc-real";
	await r.emit("session_start");
	try {
		const launched = await r.call("subagent", { agent: "plain-rpc", name: "real", task: "/local-only" });
		const instance = add.mock.calls.at(-1)?.arguments[0];
		assert.ok(instance, launched.content[0].text);
		const writer = instance.client;
		assert.ok(writer, "dispatch must have a live child to reuse");
		for (let round = 0; round < 2; round++) {
			if (round) await r.call("subagent", { instance: id, task: "/local-only" });
			await instance.runPromise;
			assert.equal(instance.client, writer);
			const checked = await r.call("subagent_check", { instance: id });
			assert.match(checked.content[0].text, /no model turn started/);
			await r.call("subagent_decide", { instance: id, decision: "keep" });
		}
		await r.call("subagent", { instance: id, task: "/local-error" });
		await instance.runPromise;
		const failure = await r.call("subagent_check", { instance: id });
		assert.match(failure.content[0].text, /command failed in child/);
		assert.doesNotMatch(failure.content[0].text, /no model turn started/);
	} finally {
		if (add.mock.calls.length && fs.existsSync(add.mock.calls[0].arguments[0].dir)) {
			await r.call("subagent_decide", { instance: id, decision: "drop" });
		}
	}
});
