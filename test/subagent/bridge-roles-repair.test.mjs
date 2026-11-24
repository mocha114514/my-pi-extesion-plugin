import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverAgents, seedPresets } from "../../mpep/subagent/agents.ts";
import { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { CHILD_CAPABILITY_NOTICE } from "../../mpep/subagent/extension-guard.ts";
import { MCP_DIAGNOSTIC_NOTICE, MCP_DIAGNOSTICS, MCP_SERVERS_ENV } from "../../mpep/subagent/mcp.ts";
import { agentsDir } from "../../mpep/subagent/paths.ts";

test("built-in roles repair by content without rewriting unchanged or custom roles", (t) => {
	const temp = mkdtempSync(join(tmpdir(), "mpep-roles-repair-"));
	const prior = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	t.after(() => {
		if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prior;
		rmSync(temp, { recursive: true, force: true });
	});
	const dir = agentsDir();
	mkdirSync(dir, { recursive: true });
	seedPresets();
	const builtins = ["reviewer.md", "scout.md", "worker.md"];
	const originals = new Map(builtins.map((file) => [file, readFileSync(join(dir, file), "utf8")]));
	const reviewer = join(dir, "reviewer.md");
	const worker = join(dir, "worker.md");
	const scout = join(dir, "scout.md");
	const custom = join(dir, "custom.md");
	const customText = "---\nname: custom\ndescription: Custom fixture\n---\nLeave this role alone.\n";
	writeFileSync(custom, customText);
	writeFileSync(reviewer, originals.get("reviewer.md").replace("Default to diff review", "Default to past review"));
	assert.equal(statSync(reviewer).size, Buffer.byteLength(originals.get("reviewer.md")));
	unlinkSync(scout);
	const oldTime = new Date("2000-01-01T00:00:00Z");
	utimesSync(worker, oldTime, oldTime);
	utimesSync(custom, oldTime, oldTime);
	const workerBefore = statSync(worker, { bigint: true });
	const customBefore = statSync(custom, { bigint: true });

	seedPresets();
	for (const [file, expected] of originals) assert.equal(readFileSync(join(dir, file), "utf8"), expected);
	assert.equal(readFileSync(custom, "utf8"), customText);
	assert.equal(statSync(custom, { bigint: true }).mtimeNs, customBefore.mtimeNs);
	assert.equal(statSync(worker, { bigint: true }).mtimeNs, workerBefore.mtimeNs);
	assert.equal(statSync(worker, { bigint: true }).ino, workerBefore.ino);
	assert.deepEqual(readdirSync(dir).sort(), ["custom.md", ...builtins]);
	const role = discoverAgents().find((entry) => entry.name === "reviewer");
	assert.match(role.systemPrompt, /Default to diff review/);
	assert.match(role.systemPrompt, /audit mode only when the task explicitly requests an audit/);
	assert.match(role.systemPrompt, /Anchor it to the diff in diff mode or to the defective source in audit mode/);
	assert.ok(role.output, "both modes retain structured delivery");
});

function clientFixture(t) {
	const client = new RpcSubprocess(process.cwd(), [], { [MCP_SERVERS_ENV]: '["selected"]' });
	client.alive = true;
	const token = client.capabilityToken = "guard:bridge-test";
	t.mock.method(client, "kill", () => {});
	function notice(prefix, payload) {
		client.handleLine(JSON.stringify({
			type: "extension_ui_request", id: "fixture", method: "notify",
			message: `${prefix}${token}:${JSON.stringify(payload)}`,
		}));
	}
	return { client, capability: (payload) => notice(CHILD_CAPABILITY_NOTICE, payload), diagnostic: (payload) => notice(MCP_DIAGNOSTIC_NOTICE, payload) };
}

test("MCP readiness requires the filtered bridge for the current capability generation", (t) => {
	const { client, capability } = clientFixture(t);
	const base = { phase: "ready", guard: "registered", bash: null };
	capability({ generation: 1, phase: "loading" });
	capability({ generation: 1, ...base, mcp: "filtered" });
	assert.doesNotThrow(() => client.assertReadyCapabilities());
	capability({ generation: 2, phase: "loading" });
	assert.throws(() => client.assertReadyCapabilities(), /did not confirm/);
	capability({ generation: 2, ...base });
	assert.equal(client.alive, false, "guard-only readiness is invalid for an MCP-enabled child");
});

test("parent MCP diagnostics accept only bounded current-generation codes", (t) => {
	const { client, capability, diagnostic } = clientFixture(t);
	diagnostic([0, "unavailable"]);
	capability({ generation: 1, phase: "loading" });
	diagnostic([1, "config"]);
	diagnostic([1, "config"]);
	diagnostic([1, "fixture-secret"]);
	diagnostic([1, "attention", "fixture-secret".repeat(1_000)]);
	capability({ generation: 2, phase: "loading" });
	diagnostic([1, "unavailable"]);
	diagnostic([2, "attention"]);
	assert.deepEqual(client.mcpDiagnostics(), [MCP_DIAGNOSTICS.config, MCP_DIAGNOSTICS.attention]);
	assert.doesNotMatch(client.stderrText(), /fixture-secret/);
});
