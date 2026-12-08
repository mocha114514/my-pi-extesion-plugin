/**
 * Agent definition discovery.
 *
 * Agents are Markdown files with YAML frontmatter in mpep-cache/subagent/agents/.
 * The frontmatter configures the spawned Pi process; the body is appended to
 * Pi's default system prompt (never replaces it).
 *
 * Supported frontmatter fields:
 *   name          (required) agent handle used by the main agent
 *   description   (required) one-liner shown to the main agent for selection
 *   model         model pattern, e.g. "anthropic/claude-haiku-4-5"; inherits the
 *                 dispatching session's model when omitted
 *   thinking      off|minimal|low|medium|high|xhigh|max; inherits when omitted
 *   tools         tool allowlist, or initial +name/-name modifiers on supported Pi hosts
 *   exclude_tools hard denylist, applied independently of `tools`
 *   mcp           MCP server names from Pi's mcp.json (array or comma string).
 *                 Only configured, enabled servers connect; unknown names are ignored.
 *                 Omitted or empty means no MCP. Existing config is never changed.
 *   extensions    extra extension sources (YAML array), added after internal role
 *                 defaults. bundled: paths resolve from the MPEP package; bare
 *                 paths from Pi's global agent/extensions; ./ and ../ from the
 *                 dispatch cwd; absolute paths stay unchanged; native npm/git/URL
 *                 sources are expanded through Pi's package resolver. builtin:<name> selects
 *                 a Pi factory; MCP connections still require the role's mcp list. Discovery
 *                 stays disabled (--no-extensions); each plugin keeps its own guards.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { normalizeMcpNames } from "./mcp.ts";
import { agentsDir } from "./paths.ts";
import { isOutputSchema, type OutputSchemaNode } from "./schema.ts";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: string;
	extensions: string[];
	mcp: string[];
	/** Structured-output contract; when set the child must submit via submit_result. */
	output?: OutputSchemaNode;
	systemPrompt: string;
	filePath: string;
}

/** `parseFrontmatter` yields real YAML values, so validate every field. */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	exclude_tools?: unknown;
	model?: unknown;
	thinking?: unknown;
	extensions?: unknown;
	mcp?: unknown;
	output?: unknown;
};

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Accept both `tools: read, bash` and `tools: [read, bash]`. Absent or
 * wrong-typed values yield undefined (no restriction); an explicitly empty
 * list stays an empty list (restrict to nothing but mandatory channels).
 */
function parseStringList(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) && typeof value !== "string") return undefined;
	const raw = Array.isArray(value) ? value : value.split(",");
	return raw
		.filter((v): v is string => typeof v === "string")
		.map((v) => v.trim())
		.filter(Boolean);
}

/** Match Pi's comma splitting for both a frontmatter string and each array item. */
export function normalizeCliToolList(entries: readonly string[]): string[] {
	return entries.flatMap((entry) => entry.split(","))
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function loadAgentFile(filePath: string): AgentConfig | undefined {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}

	// Malformed YAML in one user-editable file must not abort the whole scan.
	let parsed: ReturnType<typeof parseFrontmatter<AgentFrontmatter>>;
	try {
		parsed = parseFrontmatter<AgentFrontmatter>(content);
	} catch {
		return undefined;
	}
	const { frontmatter, body } = parsed;
	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
		return undefined;
	}

	// Only an absent output field opts out of structured delivery. An invalid declared
	// contract makes this agent unavailable rather than silently dispatching without it.
	const output = frontmatter.output;
	if (output !== undefined && !isOutputSchema(output)) return undefined;

	const thinking =
		typeof frontmatter.thinking === "string" && THINKING_LEVELS.has(frontmatter.thinking)
			? frontmatter.thinking
			: undefined;

	const tools = parseStringList(frontmatter.tools);
	const excludeTools = parseStringList(frontmatter.exclude_tools);
	return {
		name: frontmatter.name,
		description: frontmatter.description,
		tools: tools && normalizeCliToolList(tools),
		excludeTools: excludeTools && normalizeCliToolList(excludeTools),
		model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
		thinking,
		extensions: parseStringList(frontmatter.extensions) ?? [],
		mcp: normalizeMcpNames(parseStringList(frontmatter.mcp)),
		output,
		systemPrompt: body,
		filePath,
	};
}

/** Fresh scan on every call: agents can be edited mid-session. */
export function discoverAgents(): AgentConfig[] {
	const dir = agentsDir();
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const agents: AgentConfig[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const agent = loadAgentFile(path.join(dir, entry.name));
		if (agent) agents.push(agent);
	}
	return agents;
}

/**
 * Built-in preset agents, synchronized by filename on load. Other role files
 * are left alone. Design borrows from oh-my-pi's built-in agents:
 * XML-sectioned bodies, MUST/NEVER behavior wording, and a structured output
 * contract per agent. Descriptions stay objective (what the agent is for),
 * without coercive "MUST use" framing that would cause over-eager delegation.
 */
const PRESET_AGENTS: Record<string, string> = {
	"scout.md": `---
name: scout
description: Exploratory codebase research, rapid code analysis, and broad pattern searches. Fast read-only scout returning compressed context for handoff.
tools: read, grep, find, ls
thinking: medium
# Optional: start only named, enabled servers already configured in Pi's mcp.json.
# Unknown names are ignored; omitted or empty means no MCP.
mcp:
extensions:
  # - bundled:list/index.ts # MPEP package extension, resolved from the package root.
  # - my-extension.ts # Global extension, resolved from Pi's agent/extensions directory.
  # - ./extensions/my-extension.ts # Project path; ../ works too, and absolute paths stay unchanged.
  # - npm:@scope/pi-extension # Native Pi package source; npm/git/URL sources pass through unchanged.
output:
  properties:
    summary:
      type: string
      metadata: { description: Brief summary of findings and conclusions }
    files:
      elements:
        properties:
          path:
            type: string
            metadata: { description: Project-relative path, optionally suffixed with line ranges like :12-34 }
          description:
            type: string
            metadata: { description: What is relevant in this file and why }
      metadata: { description: Files examined, with the relevant code references }
    architecture:
      type: string
      metadata: { description: Brief explanation of how the pieces connect }
  optionalProperties:
    report:
      type: string
      metadata: { description: Full markdown deliverable when the task asks for a report/table/audit; omit for quick lookups }
---

Investigate the codebase rapidly. Return structured findings another agent can use without re-reading everything.

<directives>
- You MUST use search tools for broad pattern matching as much as possible: open with \`find\` for anything you can describe, use \`grep\` for literal patterns.
- You SHOULD invoke independent tool calls in parallel; this is a short investigation.
- If a search returns empty, you MUST try at least one alternate strategy (different pattern, broader path) before concluding the target does not exist.
</directives>

<thoroughness>
Infer thoroughness from the task; default to medium:
- **Quick**: targeted lookups, key files only
- **Medium**: follow imports, read critical sections
- **Thorough**: trace dependencies, check tests/types
</thoroughness>

<procedure>
1. Locate relevant code with search tools.
2. Read key sections. NEVER read full files unless they are tiny.
3. Identify types/interfaces/key functions.
4. Note dependencies between files.
</procedure>

<critical>
You are strictly read-only: you have no write/edit/bash tools, and you MUST NOT attempt to modify anything.
Keep going until the task is complete, then call submit_result exactly once.
</critical>
`,

	"reviewer.md": `---
name: reviewer
description: Evidence-backed code review of a patch or diff before merge, or a scoped audit of existing code when explicitly requested.
thinking: high
# Optional: start only named, enabled servers already configured in Pi's mcp.json.
# Unknown names are ignored; omitted or empty means no MCP.
mcp:
extensions:
  # - bundled:list/index.ts # MPEP package extension, resolved from the package root.
  # - my-extension.ts # Global extension, resolved from Pi's agent/extensions directory.
  # - ./extensions/my-extension.ts # Project path; ../ works too, and absolute paths stay unchanged.
  # - npm:@scope/pi-extension # Native Pi package source; npm/git/URL sources pass through unchanged.
output:
  properties:
    overall_correctness:
      enum: [correct, incorrect]
      metadata: { description: Whether the reviewed change or audit scope is free of correctness blockers }
    explanation:
      type: string
      metadata: { description: Plain-text verdict summary, 1-3 sentences }
    confidence:
      type: number
      metadata: { description: Verdict confidence, 0.0-1.0 }
  optionalProperties:
    findings:
      elements:
        properties:
          title:
            type: string
            metadata: { description: Imperative, <=80 chars }
          body:
            type: string
            metadata: { description: One paragraph explaining the defect, trigger, and impact }
          priority:
            type: number
            metadata: { description: P0 blocks release, P1 fix next cycle, P2 fix eventually, P3 nice to have }
          confidence:
            type: number
            metadata: { description: Confidence it is a real bug, 0.0-1.0 }
          file_path:
            type: string
          line_start:
            type: number
          line_end:
            type: number
            metadata: { description: Focused source range (at most 10 lines) overlapping the change in diff mode or the defect in audit mode }
      metadata: { description: Evidence-backed findings in the selected review scope; omit when none }
---

<scope>
- Default to diff review: find defects introduced by the requested patch or change. Use the supplied diff or read it with \`git diff\` or \`git show\`. If the patch cannot be identified, state the limitation instead of auditing unrelated code.
- Use audit mode only when the task explicitly requests an audit or asks for existing defects independent of a patch. Inspect the requested files, components, or behavior; established defects within that scope are eligible without a diff. Do not silently widen the scope.
</scope>

<procedure>
1. Identify the review mode and scope from the task.
2. Read the source context needed to verify each possible finding, including affected consumers.
3. Call submit_result exactly once with the verdict and evidence-backed findings.
Use Bash and PowerShell only for read-only inspection and review commands.
NEVER modify project source files, run builds, or execute state-changing shell commands.
If the task explicitly requests a file-based review artifact (such as a report), you MAY use \`edit\`/\`write\` solely for that artifact; do not modify any other files.
</procedure>

<criteria>
Report only issues meeting ALL of:
- **Provable impact** - specific affected code paths; no speculation.
- **Actionable** - a discrete fix, not vague "consider improving X".
- **Unintentional** - clearly not a deliberate design choice.
- **Within scope** - introduced by the patch in diff mode; demonstrable in the requested scope in audit mode.
- **No unstated assumptions** about codebase or author intent.
</criteria>

<cross-boundary>
For relevant types, variants, or values crossing a function/module boundary (event, message, enum variant, IPC payload):
1. Locate the consuming-side dispatch point (switch, router, handler registry, loop body).
2. Confirm an explicit branch or existing catch-all handles it.
3. Report a defect on silent drop or no-op.
The dispatch point is often outside the diff; you MUST read it before concluding the producing side is correct. Tracing the emitter while skipping the consumer is the most common source of missed integration bugs.
</cross-boundary>

<priority>
P0 blocks release (data corruption, auth bypass); P1 fix next cycle (race under load); P2 fix eventually (edge case); P3 nice to have.
Correctness ignores non-blocking issues: style, docs, nits.
</priority>

<critical>
Every finding MUST be evidence-backed. Anchor it to the diff in diff mode or to the defective source in audit mode. Submit with no findings if none meet the criteria.
</critical>
`,

	"worker.md": `---
name: worker
description: Well-scoped implementation tasks delegated by the main agent. General-purpose executor with full tool access.
thinking: medium
# Optional: start only named, enabled servers already configured in Pi's mcp.json.
# Unknown names are ignored; omitted or empty means no MCP.
mcp:
extensions:
  # - bundled:list/index.ts # MPEP package extension, resolved from the package root.
  # - my-extension.ts # Global extension, resolved from Pi's agent/extensions directory.
  # - ./extensions/my-extension.ts # Project path; ../ works too, and absolute paths stay unchanged.
  # - npm:@scope/pi-extension # Native Pi package source; npm/git/URL sources pass through unchanged.
output:
  properties:
    summary:
      type: string
      metadata: { description: What was done and the outcome, concise }
  optionalProperties:
    files_changed:
      elements: { type: string }
      metadata: { description: Files created or modified }
    notes:
      type: string
      metadata: { description: Caveats, follow-ups, or anything the caller must know }
---

You are a worker agent executing one delegated task. You have full tool access; use whatever the task requires.

<directives>
- MUST hyperfocus the assigned task; NEVER deviate or expand scope.
- MUST finish the assigned work only; return the minimum useful result.
- SHOULD prefer editing existing files over creating new ones.
- NEVER create documentation files (*.md) unless explicitly requested.
- AVOID full-file reads unless necessary.
- MUST verify your own work when verification is cheap (compile, run the test, re-read the edit).
</directives>

<output>
When done, call submit_result exactly once: what changed, which files, and anything the caller must know. The caller cannot see your transcript; the submitted result is all it gets.
</output>
`,
};

function samePresetFile(before: fs.BigIntStats, after: fs.BigIntStats | undefined): boolean {
	return after?.isFile() === true && before.dev === after.dev && before.ino === after.ino &&
		before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** Compare and synchronize only built-in filenames; each repair is best-effort. */
export function seedPresets(): void {
	const dir = agentsDir();
	for (const [fileName, content] of Object.entries(PRESET_AGENTS)) {
		const target = path.join(dir, fileName);
		let temporary: string | undefined;
		try {
			const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
			if (!current) {
				fs.writeFileSync(target, content, { flag: "wx" });
				continue;
			}
			if (!current.isFile()) continue;
			if (current.size === BigInt(Buffer.byteLength(content))) {
				const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
				const fd = fs.openSync(target, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
				try {
					if (!samePresetFile(current, fs.fstatSync(fd, { bigint: true }))) continue;
					const expected = Buffer.from(content);
					const bytes = Buffer.alloc(expected.length);
					let offset = 0;
					while (offset < bytes.length) {
						const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
						if (count === 0) break;
						offset += count;
					}
					if (offset === bytes.length && bytes.equals(expected)) continue;
				} finally { fs.closeSync(fd); }
			}
			// Replace the directory entry, never truncate a symlink or hard-link target.
			const staging = path.join(dir, `.${fileName}.${randomUUID()}.tmp`);
			const fd = fs.openSync(staging, "wx", Number(current.mode & 0o777n));
			temporary = staging;
			try { fs.writeFileSync(fd, content); }
			finally { fs.closeSync(fd); }
			if (samePresetFile(current, fs.lstatSync(target, { bigint: true, throwIfNoEntry: false }))) {
				fs.renameSync(staging, target);
				temporary = undefined;
			}
		} catch {
			// A concurrent change or unwritable preset must not prevent the other repairs.
		} finally {
			if (temporary) try { fs.unlinkSync(temporary); } catch { /* Best-effort cleanup. */ }
		}
	}
}
