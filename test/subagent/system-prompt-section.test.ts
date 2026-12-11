import assert from "node:assert/strict";
import test from "node:test";
import { DELETE_APPROVAL_SUPERVISOR_PROMPT } from "../../mpep/subagent/delete-approvals.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

// Regression: this hook used to return `{ systemPrompt: event.systemPrompt + ... }`.
// A forced prompt freezes the text at this hook, so every section that a later
// hook adds (Pi's built-in codemode, Christina Mode's policy, ...) reached the
// transcript but never the request. The rule must therefore be a named section.
test("subagent adds its supervisor rule as a prompt section and never forces the system prompt", async t => {
	const { runner } = sandbox(t);
	const host = runner();
	const sections: Record<string, string> = {};
	const options = {
		cwd: host.context.cwd, selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
		promptGuidelines: [], appendSystemPrompt: "", sections, contextFiles: [], skills: [],
	};

	const result = await host.emit("before_agent_start", {
		messageType: "user", prompt: "fixture prompt", systemPrompt: "Fixture base system prompt", systemPromptOptions: options,
	});

	assert.equal(result, undefined, "the hook returns nothing, so no whole-prompt override masks later sections");
	assert.deepEqual(sections, { "subagent-delete-supervision": DELETE_APPROVAL_SUPERVISOR_PROMPT });
});
