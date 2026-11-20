import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getDefaultTemplate, synchronizeRelayConfig } from "../../mpep/relay-mode/config.ts";

const en = getDefaultTemplate("en");
const zh = getDefaultTemplate("zh-CN");

for (const [locale, template, other] of [["en", en, zh], ["zh-CN", zh, en]]) {
	test(`${locale}: create, upgrade only the managed body, then avoid rewriting an equivalent file`, (t) => {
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
		const synced = readFileSync(file, "utf8");
		assert.ok(synced.startsWith(header));
		assert.equal(synced.slice(header.length).trim().replaceAll("\r\n", "\n"), expectedBody);
		const equivalent = header + "\n\n" + expectedBody + "\n\n ";
		writeFileSync(file, equivalent);
		const mtime = statSync(file).mtimeMs;
		synchronizeRelayConfig(file, template);
		assert.equal(readFileSync(file, "utf8"), equivalent);
		assert.equal(statSync(file).mtimeMs, mtime);
	});
}

test("an unclosed YAML fence cannot silently erase user settings", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "relay-mode.md");
	const malformed = "---\n# user is still editing this\nmodel: my/provider\n";
	writeFileSync(file, malformed);
	assert.match(synchronizeRelayConfig(file, en).warning ?? "", /Unclosed YAML/);
	assert.equal(readFileSync(file, "utf8"), malformed);
});
