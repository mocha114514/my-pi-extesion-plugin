/**
 * Session-tree and conversation-history formatters for christina_status.
 *
 * The worker returns the full SessionTreeNode[] hierarchy with stable
 * entry IDs. Rendering that entire payload verbatim would quickly blow up the
 * foreground christina agent's context window, so we provide:
 *   1. `formatTreeIndex`: a compact one-line-per-node outline across the whole
 *      tree (preserving branches and current leaf marker).
 *   2. `formatNodeDetail`: paginated inspection of one specific entryId.
 *   3. `formatLatestTurns`: bounded view of the latest N conversation turns.
 */

import { pageHistoryText } from "./history-text-page.ts";
import { formatHistoricalToolDeclaration } from "./history-tool-declarations.ts";

export interface TreeEntryLike {
	type?: unknown;
	id?: unknown;
	parentId?: unknown;
	timestamp?: unknown;
	message?: unknown;
	summary?: unknown;
	tokensBefore?: unknown;
	provider?: unknown;
	modelId?: unknown;
	thinkingLevel?: unknown;
	customType?: unknown;
	content?: unknown;
	name?: unknown;
	targetId?: unknown;
	replacement?: unknown;
}

export interface TreeNodeLike {
	entry?: TreeEntryLike;
	children?: TreeNodeLike[];
	label?: string;
}

const DEFAULT_PREVIEW_CHARS = 90;

function singleLineParts(parts: Iterable<string>, maxChars = DEFAULT_PREVIEW_CHARS): string {
	let preview = "";
	const whitespace = /\s+/y;
	for (const part of parts) {
		let separate = preview.length > 0;
		for (let offset = 0; offset < part.length;) {
			// Skip whitespace runs without spending the output budget on indentation.
			whitespace.lastIndex = offset;
			if (whitespace.test(part)) {
				offset = whitespace.lastIndex;
				separate = preview.length > 0;
				continue;
			}
			if (separate) preview += " ";
			const width = part.codePointAt(offset)! > 0xffff ? 2 : 1;
			preview += part.slice(offset, offset + width);
			offset += width;
			if (preview.length > maxChars) {
				const end = maxChars - 3;
				const cutoff = preview.codePointAt(end - 1)! > 0xffff ? end - 1 : end;
				return `${preview.slice(0, cutoff).trimEnd()}...`;
			}
			separate = false;
		}
	}
	return preview;
}

function singleLine(text: string, maxChars = DEFAULT_PREVIEW_CHARS): string {
	return singleLineParts([text], maxChars);
}

/** Extract concatenated text blocks from Pi message content (string or blocks). */
export function extractTextBlocks(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text);
		}
	}
	return parts.join("\n");
}

/** Show attachments as placeholders, never by serializing the original content. */
function formatMessageContent(content: unknown): string {
	if (typeof content === "string") return String(redactAttachmentFields("", content));
	if (content == null) return "";
	if (!Array.isArray(content)) return "[Non-text content omitted]";
	const parts: string[] = [];
	for (const block of content) {
		const item = block as Record<string, unknown> | null;
		switch (item?.type) {
			case "text":
				if (typeof item.text === "string" && item.text.trim()) parts.push(String(redactAttachmentFields("", item.text)));
				break;
			case "thinking":
			case "toolCall":
				// Rendered separately where appropriate.
				break;
			case "image":
				parts.push("[Image omitted]");
				break;
			default:
				parts.push("[Non-text content omitted]");
		}
	}
	return parts.join("\n");
}

/** Bound what can appear when inspecting arbitrary tool/extension JSON metadata. */
function redactAttachmentFields(key: string, value: unknown): unknown {
	if (typeof value === "string") {
		if (/base64$/iu.test(key) || /^\s*data:[^;,]{0,128};base64,/iu.test(value)) return "[Base64 data omitted]";
		return value;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const record = value as Record<string, unknown>;
	if (record.type === "image") return "[Image omitted]";
	if (record.type === "audio" || record.type === "video" || record.type === "file" || record.type === "document") return "[Non-text content omitted]";
	if (record.encoding === "base64") return "[Base64 data omitted]";
	return value;
}

/** Consume text blocks lazily, preserving the preview budget across block boundaries. */
function outlineContent(content: unknown, extra: Iterable<string> = []): string {
	let attachment: string | undefined;
	function* parts() {
		if (typeof content === "string") yield String(redactAttachmentFields("", content));
		else if (Array.isArray(content)) {
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				if (block.type === "text" && typeof block.text === "string") {
					yield String(redactAttachmentFields("", block.text));
				} else if (block.type !== "toolCall" && block.type !== "thinking") {
					attachment ??= block.type === "image" ? "[Image omitted]" : "[Non-text content omitted]";
				}
			}
		}
		yield* extra;
	}
	return singleLineParts(parts()) || attachment || "";
}

/** Pi's persisted system messages can declare sections and tools or update them later. */
function* systemSections(msg: Record<string, unknown>): Generator<string> {
	if (msg.sections && typeof msg.sections === "object" && !Array.isArray(msg.sections)) {
		for (const [name, text] of Object.entries(msg.sections)) {
			if (text === null) yield `Removed system prompt section ${JSON.stringify(name)}.`;
			else if (typeof text === "string") {
				yield `System prompt section ${JSON.stringify(name)}:`;
				yield String(redactAttachmentFields("", text));
			}
		}
	}
}

function* systemToolDetails(msg: Record<string, unknown>, includeDeclarations = false): Generator<string> {
	for (const [field, heading] of [["toolsAdded", "Tools added"], ["toolsRemoved", "Tools removed"]] as const) {
		const tools = msg[field];
		if (!Array.isArray(tools)) continue;
		const declarations = tools.filter((tool): tool is { name: string } & Record<string, unknown> =>
			tool !== null && typeof tool === "object" && typeof tool.name === "string",
		);
		if (declarations.length === 0) continue;
		yield `${heading}: ${declarations.map(({ name }) => name).join(", ")}`;
		if (includeDeclarations && field === "toolsAdded") {
			for (const tool of declarations) yield formatHistoricalToolDeclaration(tool);
		}
	}
}

/** Extract thinking blocks from an assistant message's content array. */
function extractThinkingBlocks(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking.trim()) {
			parts.push(rec.thinking);
		}
	}
	return parts.join("\n");
}

/** Summarize tool calls inside an assistant message content array. */
function summarizeToolCalls(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const names: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "toolCall" && typeof rec.name === "string") {
			names.push(rec.name);
		}
	}
	return names;
}

function summarizeToolCounts(names: string[]): string {
	if (names.length === 0) return "";
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	const items = [...counts.entries()].map(([name, count]) => (count > 1 ? `${name}×${count}` : name));
	return `tools: ${items.join(", ")}`;
}

/** Format tool calls for detailed node/turn inspection (`fullArgs` preserves full JSON for node view). */
function formatDetailedToolCalls(content: unknown, fullArgs = false): string[] {
	if (!Array.isArray(content)) return [];
	const lines: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type !== "toolCall" || typeof rec.name !== "string") continue;
		let argsPreview = "";
		if (rec.arguments !== undefined) {
			try {
				argsPreview = fullArgs
					? JSON.stringify(rec.arguments, redactAttachmentFields, 2)
					: singleLine(JSON.stringify(rec.arguments, redactAttachmentFields), 220);
			} catch {
				argsPreview = "[unserializable arguments]";
			}
		}
		lines.push(fullArgs && argsPreview.includes("\n")
			? `- [toolCall ${rec.name}]\n${argsPreview}`
			: `- [toolCall ${rec.name}] ${argsPreview}`);
	}
	return lines;
}

function isIncludedInOutline(node: TreeNodeLike, leafId: string | null, includeTools: boolean): boolean {
	const entry = node.entry;
	if (!entry) return false;
	const id = typeof entry.id === "string" ? entry.id : "";
	if (id && id === leafId) return true;
	if (node.label) return true;
	if ((node.children?.length ?? 0) > 1) return true;

	const entryType = typeof entry.type === "string" ? entry.type : "";
	if (entryType === "compaction" || entryType === "branch_summary" || entryType === "custom_message" || entryType === "context_edit") {
		return true;
	}
	if (entryType !== "message") {
		// Hide routine metadata entries (thinking_level_change, custom, etc.) unless branched/labeled.
		return false;
	}
	const msg = entry.message as Record<string, unknown> | undefined;
	const role = typeof msg?.role === "string" ? msg.role : "";
	if (role === "toolResult") return includeTools;
	return role === "user" || role === "assistant" || role === "system" || role === "custom" || role === "bashExecution";
}

interface CollapsedNode {
	node: TreeNodeLike;
	children: CollapsedNode[];
}

/**
 * Collapse skipped nodes iteratively while preserving branching topology for
 * visible nodes (immune to deep-session stack overflow).
 */
function collapseTree(nodes: TreeNodeLike[], leafId: string | null, includeTools: boolean): CollapsedNode[] {
	const rootTarget: CollapsedNode[] = [];
	const stack: Array<{ node: TreeNodeLike; target: CollapsedNode[]; childrenTarget: CollapsedNode[]; visited: boolean }> = [];
	for (let i = nodes.length - 1; i >= 0; i--) {
		const node = nodes[i]!;
		stack.push({ node, target: rootTarget, childrenTarget: [], visited: false });
	}

	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (!frame.visited) {
			frame.visited = true;
			stack.push(frame);
			const children = frame.node.children ?? [];
			for (let i = children.length - 1; i >= 0; i--) {
				stack.push({ node: children[i]!, target: frame.childrenTarget, childrenTarget: [], visited: false });
			}
			continue;
		}
		if (isIncludedInOutline(frame.node, leafId, includeTools)) {
			frame.target.push({ node: frame.node, children: frame.childrenTarget });
		} else {
			for (const child of frame.childrenTarget) frame.target.push(child);
		}
	}
	return rootTarget;
}

function summarizeEntryLine(node: TreeNodeLike, leafId: string | null): string {
	const entry = node.entry ?? {};
	const id = typeof entry.id === "string" ? entry.id : "?";
	// Preserve the full label on the entry, but keep a multiline label on one outline row.
	const label = node.label ? ` [label: ${singleLine(node.label)}]` : "";
	const leafMark = id === leafId ? "  <-- current" : "";
	const entryType = typeof entry.type === "string" ? entry.type : "entry";

	if (entryType === "compaction") {
		const tokens = typeof entry.tokensBefore === "number" ? ` (${entry.tokensBefore} tokens)` : "";
		const preview = singleLine(String(entry.summary ?? ""));
		return `[${id}] compaction${tokens}${label}: ${preview || "(compacted)"}${leafMark}`;
	}
	if (entryType === "branch_summary") {
		const preview = singleLine(String(entry.summary ?? ""));
		return `[${id}] branch_summary${label}: ${preview || "(branch summary)"}${leafMark}`;
	}
	if (entryType === "context_edit") {
		const target = typeof entry.targetId === "string" ? entry.targetId : "?";
		const action = entry.replacement === null ? "omit from context" : "replace context content";
		return `[${id}] context_edit${label}: ${action} for [${target}]${leafMark}`;
	}
	if (entryType === "custom_message") {
		const customType = typeof entry.customType === "string" ? entry.customType : "custom";
		const preview = outlineContent(entry.content);
		return `[${id}] custom(${customType})${label}: ${preview || "(empty)"}${leafMark}`;
	}
	if (entryType !== "message") {
		return `[${id}] ${entryType}${label}${leafMark}`;
	}

	const msg = (entry.message ?? {}) as Record<string, unknown>;
	const role = typeof msg.role === "string" ? msg.role : "message";

	if (role === "system") {
		const preview = outlineContent(msg.content, systemSections(msg));
		// Keep declaration names discoverable even if the instruction preview
		// already filled its budget. Declarations themselves belong in node view.
		const names = singleLineParts(systemToolDetails(msg));
		return `[${id}] system${label}: ${[preview, names].filter(Boolean).join(" ") || "(empty)"}${leafMark}`;
	}
	if (role === "user") {
		const preview = outlineContent(msg.content);
		return `[${id}] user${label}: ${preview || "(empty)"}${leafMark}`;
	}
	if (role === "assistant") {
		const tools = summarizeToolCounts(summarizeToolCalls(msg.content));
		const stopReason = typeof msg.stopReason === "string" && msg.stopReason !== "stop" && msg.stopReason !== "toolUse"
			? ` [${msg.stopReason}]`
			: "";
		const errorText = typeof msg.errorMessage === "string" ? msg.errorMessage : "";
		const preview = errorText ? singleLine(errorText) : outlineContent(msg.content);
		const tag = tools ? ` (${tools})` : "";
		return `[${id}] assistant${tag}${stopReason}${label}: ${preview || "(no text)"}${leafMark}`;
	}
	if (role === "toolResult") {
		const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
		const err = msg.isError ? " ERROR" : "";
		const preview = outlineContent(msg.content);
		return `[${id}] toolResult(${toolName}${err})${label}: ${preview || "(empty)"}${leafMark}`;
	}
	if (role === "bashExecution") {
		const cmd = singleLine(readBashField(msg, "command"), 60);
		return `[${id}] bash${label}: $ ${cmd}${leafMark}`;
	}

	const preview = outlineContent(msg.content);
	return `[${id}] ${role}${label}: ${preview || "(empty)"}${leafMark}`;
}

export function formatTreeIndex(
	workerId: string,
	tree: unknown[],
	leafId: string | null,
	includeTools = false,
	offset = 0,
	limit = 200,
): string {
	// A null leaf can coexist with recorded branches; it is not an empty-tree signal.
	const beforeRoot = leafId === null ? ["Current leaf: null (before-root; no active entry)"] : [];
	if (!Array.isArray(tree) || tree.length === 0) {
		return ["Worker session tree is empty (no messages recorded yet).", ...beforeRoot].join("\n");
	}
	const collapsed = collapseTree(tree as TreeNodeLike[], leafId, includeTools);
	if (collapsed.length === 0) {
		return ["Worker session tree has no visible conversation nodes yet.", ...beforeRoot].join("\n");
	}

	const lines: string[] = [];
	const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
	const start = Math.max(0, Math.floor(offset));
	let count = 0;
	let leafLine: string | undefined;
	// Keep linear chains flush at the current indent; only indent when a parent
	// actually forks into multiple sibling branches. Iterative stack avoids recursion limits.
	const renderStack: Array<{
		item: CollapsedNode;
		prefix: string;
		isLast: boolean;
		isBranchChild: boolean;
	}> = [];
	const rootsBranch = collapsed.length > 1;
	for (let i = collapsed.length - 1; i >= 0; i--) {
		renderStack.push({
			item: collapsed[i]!,
			prefix: "",
			isLast: i === collapsed.length - 1,
			isBranchChild: rootsBranch,
		});
	}

	while (renderStack.length > 0) {
		const frame = renderStack.pop()!;
		const connector = frame.isBranchChild ? (frame.isLast ? "└─ " : "├─ ") : "";
		const inPage = count >= start && count < start + safeLimit;
		const isLeaf = leafId !== null && frame.item.node.entry?.id === leafId;
		if (inPage || isLeaf) {
			const line = `${frame.prefix}${connector}${summarizeEntryLine(frame.item.node, leafId)}`;
			if (inPage) lines.push(line);
			else leafLine = line;
		}
		count++;
		const childPrefix = frame.isBranchChild
			? `${frame.prefix}${frame.isLast ? "   " : "│  "}`
			: frame.prefix;
		const childCount = frame.item.children.length;
		const childrenBranch = childCount > 1;
		for (let i = childCount - 1; i >= 0; i--) {
			renderStack.push({
				item: frame.item.children[i]!,
				prefix: childPrefix,
				isLast: i === childCount - 1,
				isBranchChild: childrenBranch,
			});
		}
	}

	const safeOffset = Math.min(start, count);
	if (safeOffset === 0 && count <= safeLimit) {
		return [`Worker session tree (${count} entries):`, ...beforeRoot, ...lines].join("\n");
	}

	const nextOffset = safeOffset + lines.length;
	const header =
		`Worker session tree (${count} entries; showing ${lines.length ? safeOffset + 1 : safeOffset}..${nextOffset}` +
		`${leafId ? `, current leaf: ${leafId}` : ""}):`;
	const footer = nextOffset < count
		? `--- [More tree entries available: call christina_status({ workerId: ${JSON.stringify(workerId)}, view: "tree", includeTools: ${includeTools}, offset: ${nextOffset}, limit: ${safeLimit} })]`
		: "--- [End of session tree]";

	const includeLeafHint = leafLine
		? [`Current leaf node: ${leafLine.trim()}`]
		: [];
	return [header, ...beforeRoot, ...includeLeafHint, ...lines, footer].join("\n");
}

function findNode(nodes: TreeNodeLike[], targetId: string): TreeNodeLike | undefined {
	const stack: TreeNodeLike[] = [];
	for (let i = nodes.length - 1; i >= 0; i--) {
		stack.push(nodes[i]!);
	}
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node.entry?.id === targetId) return node;
		const children = node.children ?? [];
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push(children[i]!);
		}
	}
	return undefined;
}

function renderEntryBody(node: TreeNodeLike): string {
	const entry = node.entry ?? {};
	const lines: string[] = [
		`Entry ID: ${String(entry.id ?? "?")}`,
		`Parent ID: ${entry.parentId ? String(entry.parentId) : "(root)"}`,
		`Type: ${String(entry.type ?? "unknown")}`,
	];
	if (typeof entry.timestamp === "string") lines.push(`Timestamp: ${entry.timestamp}`);
	if (node.label) lines.push(`Label: ${node.label}`);

	if (entry.type === "compaction") {
		if (typeof entry.tokensBefore === "number") lines.push(`Tokens Before: ${entry.tokensBefore}`);
		lines.push("", "--- Compaction Summary ---", String(entry.summary ?? "(empty)"));
		return lines.join("\n");
	}
	if (entry.type === "branch_summary") {
		lines.push("", "--- Branch Summary ---", String(entry.summary ?? "(empty)"));
		return lines.join("\n");
	}
	if (entry.type === "custom_message") {
		lines.push(`Custom Type: ${String(entry.customType ?? "")}`);
		lines.push("", formatMessageContent(entry.content) || "(empty)");
		return lines.join("\n");
	}
	if (entry.type === "context_edit") {
		lines.push(`Target Entry ID: ${typeof entry.targetId === "string" ? entry.targetId : "(unknown)"}`);
		if (entry.replacement === null) lines.push("Effect: omitted from model context; original entry remains in history.");
		else {
			const replacement = (entry.replacement as { content?: unknown } | undefined)?.content;
			const content = formatMessageContent(replacement);
			const thinking = extractThinkingBlocks(replacement);
			const calls = formatDetailedToolCalls(replacement, true);
			lines.push("Effect: replaced in model context; original entry remains in history.");
			if (thinking) lines.push("", "--- Replacement Thinking ---", thinking);
			if (calls.length) lines.push("", "--- Replacement Tool Calls ---", ...calls);
			if (content || (!thinking && !calls.length)) lines.push("", "--- Replacement Content ---", content || "(empty)");
		}
		return lines.join("\n");
	}
	if (entry.type !== "message") {
		const { content, ...metadata } = entry;
		lines.push("", JSON.stringify(metadata, redactAttachmentFields, 2));
		if (content !== undefined) lines.push("", formatMessageContent(content) || "(empty)");
		return lines.join("\n");
	}

	const msg = (entry.message ?? {}) as Record<string, unknown>;
	const role = typeof msg.role === "string" ? msg.role : "unknown";
	lines.push(`Role: ${role}`);

	if (role === "assistant") {
		if (typeof msg.model === "string") lines.push(`Model: ${msg.model}`);
		if (typeof msg.stopReason === "string") lines.push(`Stop Reason: ${msg.stopReason}`);
		if (typeof msg.errorMessage === "string" && msg.errorMessage) {
			lines.push(`Error: ${msg.errorMessage}`);
		}
		const thinking = extractThinkingBlocks(msg.content);
		if (thinking) {
			lines.push("", "--- Thinking ---", thinking);
		}
		const toolLines = formatDetailedToolCalls(msg.content, true);
		if (toolLines.length > 0) {
			lines.push("", "--- Tool Calls ---", ...toolLines);
		}
		const content = formatMessageContent(msg.content);
		if (content) {
			lines.push("", "--- Assistant Content ---", content);
		}
		return lines.join("\n");
	}

	if (role === "toolResult") {
		lines.push(`Tool: ${String(msg.toolName ?? "unknown")}`);
		if (msg.isError) lines.push("Status: ERROR");
		lines.push("", "--- Tool Output ---", formatMessageContent(msg.content) || "(empty)");
		return lines.join("\n");
	}

	lines.push("", formatMessageBody(msg));
	return lines.join("\n");
}

function readBashField(msg: Record<string, unknown>, field: "command" | "output"): string {
	const value = msg[field];
	if (typeof msg[`${field}Base64`] === "string" || msg[`${field}Encoding`] === "base64" ||
		(field === "output" && msg.encoding === "base64") || redactAttachmentFields(field, value) !== value) {
		return "[Base64 data omitted]";
	}
	return typeof value === "string" ? value : "";
}

function formatMessageBody(msg: Record<string, unknown>): string {
	if (msg.role === "system") {
		const content = formatMessageContent(msg.content);
		return [content, ...systemSections(msg), ...systemToolDetails(msg, true)].filter(Boolean).join("\n\n") || "(empty)";
	}
	if (msg.role === "bashExecution") {
		const command = readBashField(msg, "command");
		const output = readBashField(msg, "output");
		return [
			command ? `$ ${command}` : "",
			output,
			typeof msg.exitCode === "number" ? `Exit code: ${msg.exitCode}` : "",
			msg.cancelled === true ? "Cancelled by worker." : "",
			msg.truncated === true ? "Output truncated by worker." : "",
			typeof msg.fullOutputPath === "string" ? `Full output path (not read): ${redactAttachmentFields("", msg.fullOutputPath)}` : "",
			typeof msg.fullOutputError === "string" && msg.fullOutputError.trim()
				? `Full output not saved: ${redactAttachmentFields("", msg.fullOutputError)}`
				: "",
			msg.excludeFromContext === true ? "Excluded from model context." : "",
		].filter(Boolean).join("\n") || "(empty)";
	}
	if (typeof msg.summary === "string" && (msg.role === "compactionSummary" || msg.role === "branchSummary")) {
		return msg.summary || "(empty)";
	}
	return formatMessageContent(msg.content) || "(empty)";
}

export function formatNodePage(workerId: string, tree: unknown[], entryId: string, requestedOffset = 0, maxBytes = 8_000): {
	text: string;
	nextOffset?: number;
} {
	const node = Array.isArray(tree) ? findNode(tree as TreeNodeLike[], entryId.trim()) : undefined;
	if (!node) {
		return { text: `Entry ${JSON.stringify(entryId)} not found in worker session tree. Call christina_status({ workerId: ${JSON.stringify(workerId)}, view: "tree" }) to list valid entry IDs.` };
	}

	const fullText = renderEntryBody(node);
	const { offset, end, nextOffset, text } = pageHistoryText(fullText, requestedOffset, Math.max(500, Math.min(20_000, Math.floor(maxBytes))));
	if (offset === 0 && nextOffset === undefined) return { text };
	const hint = nextOffset === undefined ? "; end of entry]" :
		`; call christina_status({ workerId: ${JSON.stringify(workerId)}, view: "node", entryId: ${JSON.stringify(entryId)}, offset: ${nextOffset} }) for more]`;
	return { text: `${text}\n\n--- [Showing UTF-16 offsets ${offset}..${end} of ${fullText.length}${hint}`, nextOffset };
}

export function formatNodeDetail(workerId: string, tree: unknown[], entryId: string, offset = 0, maxBytes = 8_000): string {
	return formatNodePage(workerId, tree, entryId, offset, maxBytes).text;
}

function formatMessageForLatest(msg: Record<string, unknown>): string {
	const role = typeof msg.role === "string" ? msg.role : "unknown";
	if (role === "user") {
		return `[USER]\n${formatMessageContent(msg.content) || "(empty)"}`;
	}
	if (role === "assistant") {
		const parts: string[] = [];
		const toolLines = formatDetailedToolCalls(msg.content);
		if (toolLines.length > 0) parts.push(...toolLines);
		const content = formatMessageContent(msg.content);
		if (content) parts.push(content);
		if (typeof msg.errorMessage === "string" && msg.errorMessage) {
			parts.push(`[ERROR: ${msg.errorMessage}]`);
		}
		return `[WORKER]\n${parts.join("\n") || "(no output)"}`;
	}
	if (role === "toolResult") {
		const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
		const output = formatMessageContent(msg.content);
		const clipped = output.length > 1200 ? `${output.slice(0, 1200)}\n... (${output.length - 1200} chars omitted)` : output;
		return `[TOOL RESULT: ${toolName}${msg.isError ? " ERROR" : ""}]\n${clipped || "(empty)"}`;
	}
	if (role === "compactionSummary") {
		return `[COMPACTION SUMMARY]\n${String(msg.summary ?? "")}`;
	}
	return `[${role.toUpperCase()}]\n${formatMessageBody(msg)}`;
}

function isVisibleInLatest(msg: Record<string, unknown>): boolean {
	const role = typeof msg.role === "string" ? msg.role : "";
	// Instruction changes are available by node; latest is a conversation view.
	if (role === "system") return false;
	if (role === "custom" && msg.display === false) return false;
	return true;
}

export function formatLatestTurns(workerId: string, messages: unknown[], limit = 2, maxChars = 12_000): string {
	if (!Array.isArray(messages) || messages.length === 0) {
		return "Worker has no conversation messages yet.";
	}
	const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
	const visibleMessages = messages.filter(
		(m): m is Record<string, unknown> => Boolean(m && typeof m === "object" && isVisibleInLatest(m as Record<string, unknown>)),
	);
	if (visibleMessages.length === 0) {
		return "Worker has no visible conversation turns yet.";
	}

	// Split backward by user messages so each "turn" spans one user prompt and all its tool/assistant follow-ups.
	const turnStarts: number[] = [];
	for (let i = 0; i < visibleMessages.length; i++) {
		if (visibleMessages[i]?.role === "user") turnStarts.push(i);
	}
	const startIdx = turnStarts.length >= safeLimit
		? turnStarts[turnStarts.length - safeLimit]!
		: 0;

	const slice = visibleMessages.slice(startIdx);
	const formatted = slice
		.map(formatMessageForLatest)
		.join("\n\n");

	if (formatted.length <= maxChars) return formatted;
	const tail = formatted.slice(formatted.length - maxChars);
	const workerArg = `workerId: ${JSON.stringify(workerId)}`;
	return `... (${formatted.length - maxChars} earlier chars omitted; see christina_status({ ${workerArg}, view: "tree" }), then christina_status({ ${workerArg}, view: "node", entryId: "<entry ID>" }) for full history) ...\n\n${tail}`;
}
