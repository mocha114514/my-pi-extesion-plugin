import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getDefaultTemplate, parseRelayConfigText, synchronizeRelayConfig } from "../../mpep/relay-mode/config.ts";
import { resolveLaunchSettings } from "../../mpep/relay-mode/worker/launch-settings.ts";

const en = getDefaultTemplate("en");
const zh = getDefaultTemplate("zh-CN");

for (const [locale, template, other] of [["en", en, zh], ["zh-CN", zh, en]]) {
	test(`${locale}: upgrade runtime prompts without writing back an old snapshot of user YAML`, (t) => {
		const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "relay-mode.md");
		synchronizeRelayConfig(file, other);
		assert.equal(readFileSync(file, "utf8"), other);
		const header = "\uFEFF---\r\n# My settings — do not regenerate\r\nmodel: custom/model\r\nthinking: high\r\nremind_interval_percent: 7\r\nstall_timeout_seconds: 73\r\n---\r\n";
		const expectedBody = template.slice(template.indexOf("\n<relay-mode>") + 1).trim();
		writeFileSync(file, header + "\r\n<relay-mode>old single worker</relay-mode>");
		const config = synchronizeRelayConfig(file, template);
		assert.equal(config.warning, undefined);
		assert.equal(config.model, "custom/model");
		assert.equal(config.thinking, "high");
		assert.equal(config.remindIntervalPercent, 7);
		assert.equal(config.stallTimeoutSeconds, 73);
		assert.match(config.relayPrompt, /relay_worker/);
		assert.match(config.remindPrompt, /workerId/);
		assert.equal(config.relayPrompt, expectedBody.match(/<relay-mode>([\s\S]*?)<\/relay-mode>/)![1]!.trim());
		assert.equal(readFileSync(file, "utf8"), header + "\r\n<relay-mode>old single worker</relay-mode>");
		const equivalent = header + "\n\n" + expectedBody + "\n\n ";
		writeFileSync(file, equivalent);
		const mtime = statSync(file).mtimeMs;
		synchronizeRelayConfig(file, template);
		assert.equal(readFileSync(file, "utf8"), equivalent);
		assert.equal(statSync(file).mtimeMs, mtime);
	});
}

test("the YAML parser leaves colon-bearing model references intact for catalog-aware launch resolution", () => {
	const model = "provider/team/vendor/model:high";
	const config = parseRelayConfigText(`---\nmodel: '${model}'\nthinking: 'off'\n---\n`, "relay-mode.md");
	assert.equal(config.model, model);
	assert.equal(config.thinking, "off");
	assert.deepEqual(resolveLaunchSettings(config, { thinking: "low" }, [{ provider: "provider/team", id: "vendor/model:high" }]), {
		model, provider: "provider/team", modelId: "vendor/model:high", thinking: "off",
	});
});

test("an unclosed YAML fence cannot silently erase user settings", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "relay-mode.md");
	const malformed = "---\n# user is still editing this\nmodel: my/provider\n";
	writeFileSync(file, malformed);
	assert.match(synchronizeRelayConfig(file, en).warning ?? "", /Unclosed YAML/);
	assert.equal(readFileSync(file, "utf8"), malformed);
});
