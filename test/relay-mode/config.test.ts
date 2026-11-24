import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	getBuiltInPrompts,
	getDefaultTemplate,
	parseRelayConfigText,
	synchronizeRelayConfig,
} from "../../mpep/relay-mode/config.ts";
import { resolveLaunchSettings } from "../../mpep/relay-mode/worker/launch-settings.ts";

const en = getDefaultTemplate("en");
const zh = getDefaultTemplate("zh-CN");

for (const [locale, template, other] of [["en", en, zh], ["zh-CN", zh, en]] as const) {
	test(`${locale}: creates YAML-only config, strips legacy prompt body while preserving user YAML, and loads built-in prompts`, (t) => {
		const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "relay-mode.md");
		synchronizeRelayConfig(file, other);
		assert.equal(readFileSync(file, "utf8"), other);
		assert.equal(other.slice(other.lastIndexOf("---") + 3).trim(), "");

		const header = "\uFEFF---\r\n# My settings — do not regenerate\r\nmodel: custom/model\r\nthinking: high\r\nremind_interval_percent: 7\r\nstall_timeout_seconds: 73\r\n---\r\n";
		const builtIn = getBuiltInPrompts(locale);
		writeFileSync(file, header + "\r\n<relay-mode>old single worker</relay-mode>");
		const config = synchronizeRelayConfig(file, template, locale);
		assert.equal(config.warning, undefined);
		assert.equal(config.model, "custom/model");
		assert.equal(config.thinking, "high");
		assert.equal(config.remindIntervalPercent, 7);
		assert.equal(config.stallTimeoutSeconds, 73);
		assert.match(config.relayPrompt, /relay_worker/);
		const navigate = config.relayPrompt.split("\n").find((line) => line.includes('"navigate"')) ?? "";
		assert.match(navigate, /entryId.*targetId.*sessionId.*expectedSessionId.*instanceId.*expectedInstanceId/);
		assert.match(config.relayPrompt, /"tree".*entryId.*sessionId.*instanceId/);
		assert.match(config.relayPrompt, /"unread".*consumeIds.*workerId.*nextCursor.*cursor.*nextOffset.*offset.*consumeIds/);
		assert.match(config.relayPrompt, /不带分页参数|without pagination arguments/);
		assert.match(config.relayPrompt, /未选中的事件仍保留|Unselected events remain unread/);
		assert.match(config.relayPrompt, /"node".*entryId.*(?:脱敏后的工具声明|redacted tool declarations).*(?:只显示名称|names only).*nextOffset.*offset/);
		assert.match(config.relayPrompt, /通知不保证启动新回合|notification does not guarantee a new turn/);
		assert.match(config.relayPrompt, /"branch_summary".*receiptAt/);
		assert.match(config.remindPrompt, /workerId/);
		assert.equal(config.relayPrompt, builtIn.relayPrompt);
		assert.equal(config.remindPrompt, builtIn.remindPrompt);
		// Legacy prompt body is stripped while user YAML header bytes stay intact.
		assert.equal(readFileSync(file, "utf8"), header);

		// Re-reading an already YAML-only file does not rewrite disk bytes.
		const mtime = statSync(file).mtimeMs;
		synchronizeRelayConfig(file, template, locale);
		assert.equal(readFileSync(file, "utf8"), header);
		assert.equal(statSync(file).mtimeMs, mtime);
	});
}

test("first publication stages a complete config and cannot replace a racing editor", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "relay-mode.md");
	const user = "---\nmodel: racing/editor\n---\n";
	const link = fs.linkSync;
	const race = t.mock.method(fs, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
		assert.equal(target, file);
		assert.equal(existsSync(file), false);
		assert.equal(readFileSync(source, "utf8"), en);
		writeFileSync(file, user, { flag: "wx" });
		return link(source, target);
	});
	syncBuiltinESMExports();
	try {
		const config = synchronizeRelayConfig(file, en);
		assert.equal(config.model, "racing/editor");
		assert.equal(config.warning, undefined);
		assert.equal(readFileSync(file, "utf8"), user);
		assert.deepEqual(readdirSync(dir), ["relay-mode.md"]);
	} finally {
		race.mock.restore();
		syncBuiltinESMExports();
	}
});

test("failed first publication leaves no partial config", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "relay-mode.md");
	const deny = t.mock.method(fs, "linkSync", () => {
		throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		assert.match(synchronizeRelayConfig(file, en).warning ?? "", /hard links unavailable/);
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(synchronizeRelayConfig(file, en).warning, undefined);
	assert.equal(readFileSync(file, "utf8"), en);
});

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

test("parses multi-value YAML lists for model and thinking, using the first entry as default", () => {
	const raw = [
		"---",
		"model:",
		"- provider/primary",
		"- provider/secondary",
		"- provider/primary",
		"thinking:",
		"  - high",
		"  - medium",
		"  - low",
		"---",
		"",
	].join("\n");
	const config = parseRelayConfigText(raw, "relay-mode.md");
	assert.equal(config.warning, undefined);
	assert.equal(config.model, "provider/primary");
	assert.deepEqual(config.models, ["provider/primary", "provider/secondary"]);
	assert.equal(config.thinking, "high");
	assert.deepEqual(config.thinkings, ["high", "medium", "low"]);
});

test("retains backward compatibility for scalar and empty model/thinking fields and warns on invalid list entries", () => {
	const scalar = parseRelayConfigText("---\nmodel: single/model\nthinking: low\n---\n", "relay-mode.md");
	assert.equal(scalar.warning, undefined);
	assert.equal(scalar.model, "single/model");
	assert.deepEqual(scalar.models, ["single/model"]);
	assert.equal(scalar.thinking, "low");
	assert.deepEqual(scalar.thinkings, ["low"]);

	const empty = parseRelayConfigText("---\nmodel:\nthinking:\n---\n", "relay-mode.md");
	assert.equal(empty.warning, undefined);
	assert.equal(empty.model, undefined);
	assert.deepEqual(empty.models, []);
	assert.equal(empty.thinking, undefined);
	assert.deepEqual(empty.thinkings, []);

	const partial = parseRelayConfigText(
		"---\nmodel:\n  - valid/one\n  - 123\nthinking:\n  - bogus\n  - medium\n  - low\n---\n",
		"relay-mode.md",
	);
	assert.deepEqual(partial.models, ["valid/one"]);
	assert.equal(partial.model, "valid/one");
	assert.deepEqual(partial.thinkings, ["medium", "low"]);
	assert.equal(partial.thinking, "medium");
	assert.match(partial.warning ?? "", /non-string model/i);
	assert.match(partial.warning ?? "", /Unsupported thinking level "bogus"/);
});

test("default prompt templates guide the agent to omit model/thinking by default and inspect list when customizing", () => {
	for (const locale of ["en", "zh-CN"] as const) {
		const { relayPrompt } = getBuiltInPrompts(locale);
		assert.match(relayPrompt, /model.*thinking/);
		assert.match(relayPrompt, /action: "list"/);
	}
});
