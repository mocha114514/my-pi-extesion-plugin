import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	getBuiltInPrompts,
	getDefaultTemplate,
	parseChristinaConfigText,
	synchronizeChristinaConfig,
} from "../../mpep/christina-mode/config.ts";
import { resolveLaunchSettings } from "../../mpep/christina-mode/worker/launch-settings.ts";

const en = getDefaultTemplate("en");
const zh = getDefaultTemplate("zh-CN");

for (const [locale, template, other] of [["en", en, zh], ["zh-CN", zh, en]] as const) {
	test(`${locale}: creates YAML-only config, strips legacy prompt body while preserving user YAML, and loads built-in prompts`, (t) => {
		const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "christina-mode.md");
		synchronizeChristinaConfig(file, other);
		assert.equal(readFileSync(file, "utf8"), other);
		assert.equal(other.slice(other.lastIndexOf("---") + 3).trim(), "");

		const header = "\uFEFF---\r\n# My settings — do not regenerate\r\nmodel: custom/model\r\nthinking: high\r\nremind_interval_percent: 7\r\nstall_timeout_seconds: 73\r\n---\r\n";
		const builtIn = getBuiltInPrompts(locale);
		writeFileSync(file, header + "\r\n<christina-mode>old single worker</christina-mode>");
		const config = synchronizeChristinaConfig(file, template, locale);
		assert.equal(config.warning, undefined);
		assert.equal(config.model, "custom/model");
		assert.equal(config.thinking, "high");
		assert.equal(config.remindIntervalPercent, 7);
		assert.equal(config.stallTimeoutSeconds, 73);
		assert.match(config.christinaPrompt, /christina_worker/);
		const navigate = config.christinaPrompt.split("\n").find((line) => line.includes('"navigate"')) ?? "";
		assert.match(navigate, /entryId.*targetId.*sessionId.*expectedSessionId.*instanceId.*expectedInstanceId/);
		assert.match(config.christinaPrompt, /"tree".*entryId.*sessionId.*instanceId/);
		assert.match(config.christinaPrompt, /"unread".*consumeIds.*workerId.*nextCursor.*cursor.*nextOffset.*offset.*consumeIds/);
		assert.match(config.christinaPrompt, /不带分页参数|without pagination arguments/);
		assert.match(config.christinaPrompt, /未选中的事件仍保留|Unselected events remain unread/);
		assert.match(config.christinaPrompt, /"node".*entryId.*(?:脱敏后的工具声明|redacted tool declarations).*(?:只显示名称|names only).*nextOffset.*offset/);
		assert.match(config.christinaPrompt, /通知不保证启动新回合|notification does not guarantee a new turn/);
		assert.match(config.christinaPrompt, /"navigation_receipt".*receiptId.*"draft".*"branch_summary".*nextOffset/);
		assert.match(config.christinaPrompt, /"output".*outputId.*65,536.*nextOffset/);
		assert.doesNotMatch(config.christinaPrompt, /receiptAt|"latest"|^\s*- `"(?:draft|branch_summary)"`[:：]/m);
		assert.match(config.remindPrompt, /workerId/);
		assert.equal(config.christinaPrompt, builtIn.christinaPrompt);
		assert.equal(config.remindPrompt, builtIn.remindPrompt);
		// Legacy prompt body is stripped while user YAML header bytes stay intact.
		assert.equal(readFileSync(file, "utf8"), header);

		// Re-reading an already YAML-only file does not rewrite disk bytes.
		const mtime = statSync(file).mtimeMs;
		synchronizeChristinaConfig(file, template, locale);
		assert.equal(readFileSync(file, "utf8"), header);
		assert.equal(statSync(file).mtimeMs, mtime);
	});
}

test("first publication stages a complete config and cannot replace a racing editor", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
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
		const config = synchronizeChristinaConfig(file, en);
		assert.equal(config.model, "racing/editor");
		assert.equal(config.warning, undefined);
		assert.equal(readFileSync(file, "utf8"), user);
		assert.deepEqual(readdirSync(dir), ["christina-mode.md"]);
	} finally {
		race.mock.restore();
		syncBuiltinESMExports();
	}
});

test("failed first publication leaves no partial config", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	const deny = t.mock.method(fs, "linkSync", () => {
		throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		assert.match(synchronizeChristinaConfig(file, en).warning ?? "", /hard links unavailable/);
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(synchronizeChristinaConfig(file, en).warning, undefined);
	assert.equal(readFileSync(file, "utf8"), en);
});

test("the YAML parser leaves colon-bearing model references intact for catalog-aware launch resolution", () => {
	const model = "provider/team/vendor/model:high";
	const config = parseChristinaConfigText(`---\nmodel: '${model}'\nthinking: 'off'\n---\n`, "christina-mode.md");
	assert.equal(config.model, model);
	assert.equal(config.thinking, "off");
	assert.deepEqual(resolveLaunchSettings(config, { thinking: "low" }, [{ provider: "provider/team", id: "vendor/model:high" }]), {
		model, provider: "provider/team", modelId: "vendor/model:high", thinking: "off",
	});
});

test("an unclosed YAML fence cannot silently erase user settings", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	const malformed = "---\n# user is still editing this\nmodel: my/provider\n";
	writeFileSync(file, malformed);
	assert.match(synchronizeChristinaConfig(file, en).warning ?? "", /Unclosed YAML/);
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
	const config = parseChristinaConfigText(raw, "christina-mode.md");
	assert.equal(config.warning, undefined);
	assert.equal(config.model, "provider/primary");
	assert.deepEqual(config.models, ["provider/primary", "provider/secondary"]);
	assert.equal(config.thinking, "high");
	assert.deepEqual(config.thinkings, ["high", "medium", "low"]);
});

test("retains backward compatibility for scalar and empty model/thinking fields and warns on invalid list entries", () => {
	const scalar = parseChristinaConfigText("---\nmodel: single/model\nthinking: low\n---\n", "christina-mode.md");
	assert.equal(scalar.warning, undefined);
	assert.equal(scalar.model, "single/model");
	assert.deepEqual(scalar.models, ["single/model"]);
	assert.equal(scalar.thinking, "low");
	assert.deepEqual(scalar.thinkings, ["low"]);

	const empty = parseChristinaConfigText("---\nmodel:\nthinking:\n---\n", "christina-mode.md");
	assert.equal(empty.warning, undefined);
	assert.equal(empty.model, undefined);
	assert.deepEqual(empty.models, []);
	assert.equal(empty.thinking, undefined);
	assert.deepEqual(empty.thinkings, []);

	const partial = parseChristinaConfigText(
		"---\nmodel:\n  - valid/one\n  - 123\nthinking:\n  - bogus\n  - medium\n  - low\n---\n",
		"christina-mode.md",
	);
	assert.deepEqual(partial.models, ["valid/one"]);
	assert.equal(partial.model, "valid/one");
	assert.deepEqual(partial.thinkings, ["medium", "low"]);
	assert.equal(partial.thinking, "medium");
	assert.match(partial.warning ?? "", /non-string model/i);
	assert.match(partial.warning ?? "", /Unsupported thinking level "bogus"/);
});

test("built-in prompts distinguish explicit worker startup and zero-worker release", () => {
	const zh = getBuiltInPrompts("zh-CN").christinaPrompt;
	assert.match(zh, /默认没有运行中的员工/);
	assert.match(zh, /存活数可以降为 0/);
	assert.doesNotMatch(zh, /自动拉起 1 号员工|至少.*保留 1 个存活员工/);

	const en = getBuiltInPrompts("en").christinaPrompt;
	assert.match(en, /no workers are running by default/);
	assert.match(en, /zero live workers/);
	assert.doesNotMatch(en, /started automatically by default|at least (?:\*\*)?1 alive worker/);
});

test("built-in prompts explain worker naming, ID addressing, and default launch options", () => {
	const zh = getBuiltInPrompts("zh-CN").christinaPrompt;
	assert.match(zh, /^- 员工编队与生命周期规则：\n(?:  - [^\n]+\n)+- 核心使用技巧：\n  - 灵活地调度员工，[^\n]+\n  - 恰到好处地为每一个员工命名，[^\n]+\n\n#### 统一 JSON 通信协议/m);
	assert.ok(zh.includes("（`workerId`、`name`、运行/休眠状态、当前存活数与上限）"));
	assert.match(zh, /`"create"`：.*必须传入 `name` 参数.*当前会话内不重复.*使用 `workerId` 寻址.*省略 `model` 与 `thinking` 参数.*action: "list"/);
	assert.match(zh, /`"wakeup_batch"`：.*`workerId`、`name`（如有）/);

	const en = getBuiltInPrompts("en").christinaPrompt;
	assert.match(en, /^- Worker Roster & Lifecycle Rules:\n(?:  - [^\n]+\n)+- Core Usage Tips:\n  - Dispatch workers flexibly[^\n]+\n  - Name every worker thoughtfully[^\n]+\n\n#### Unified JSON Communication Protocol/m);
	assert.ok(en.includes("(`workerId`, `name`, live/released state, current alive count and limit)"));
	assert.match(en, /`"create"`:.*You must pass `name`.*unique within the current session.*strictly by `workerId`.*omit `model` and `thinking`.*action: "list"/);
	assert.match(en, /`"wakeup_batch"`:.*`workerId`, `name` \(when present\)/);
});
