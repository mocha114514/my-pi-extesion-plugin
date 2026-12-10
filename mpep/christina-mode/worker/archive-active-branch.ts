import { isDeepStrictEqual } from "node:util";

type BranchEntry = Record<string, unknown> & { id: string; parentId: string | null };

function isBranchEntry(value: unknown): value is BranchEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<BranchEntry>;
	return typeof entry.id === "string" && entry.id.length > 0 &&
		(entry.parentId === null || (typeof entry.parentId === "string" && entry.parentId.length > 0));
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function messageContent(content: unknown, kinds: readonly string[]): boolean {
	return Array.isArray(content) && content.every((value) => {
		const part = record(value);
		if (!part || typeof part.type !== "string" || !kinds.includes(part.type)) return false;
		switch (part.type) {
			case "text": return typeof part.text === "string";
			case "image": return typeof part.data === "string" && typeof part.mimeType === "string";
			case "thinking": return typeof part.thinking === "string";
			case "toolCall": return typeof part.id === "string" && typeof part.name === "string" && !!record(part.arguments);
			default: return false;
		}
	});
}

function usableToolDeclaration(value: unknown): boolean {
	const tool = record(value);
	if (!tool || typeof tool.name !== "string" || typeof tool.description !== "string" || !record(tool.parameters)) return false;
	if (tool.constrainedSampling === undefined || tool.constrainedSampling === false) return true;
	const sampling = record(tool.constrainedSampling);
	if (sampling?.type === "json_schema") return sampling.strict === "prefer" || sampling.strict === "require";
	if (sampling?.type !== "grammar") return false;
	const variants = record(sampling.variants);
	return !!variants && ["openai_lark", "openai_regex"].every(key =>
		variants[key] === undefined || typeof variants[key] === "string");
}

function usableSystemMessage(message: Record<string, unknown>): boolean {
	const { content, sections, toolsAdded, toolsRemoved, timestamp } = message;
	const promptSections = record(sections);
	// Pi's context builder restores missing or null content as an empty string.
	return typeof timestamp === "number" && Number.isFinite(timestamp) &&
		(content == null || typeof content === "string" || messageContent(content, ["text"])) &&
		(sections === undefined || (!!promptSections && Object.values(promptSections).every(value =>
			value === null || typeof value === "string"))) &&
		(toolsAdded === undefined || (Array.isArray(toolsAdded) && toolsAdded.every(usableToolDeclaration))) &&
		(toolsRemoved === undefined || (Array.isArray(toolsRemoved) && toolsRemoved.every(tool =>
			typeof record(tool)?.name === "string")));
}

function usableContextEntry(entry: Record<string, unknown>, version: number): boolean {
	if (entry.type === "custom_message") {
		return typeof entry.customType === "string" && (entry.content == null || typeof entry.content === "string" ||
			messageContent(entry.content, ["text", "image"]));
	}
	if (entry.type === "compaction" || entry.type === "branch_summary") return typeof entry.summary === "string";
	if (entry.type !== "message") return true;
	const message = record(entry.message);
	if (!message) return false;
	const { role, content } = message;
	// Pi can normalize nullish content, but not a missing message object or
	// non-message-shaped content.
	switch (role) {
		case "system": return usableSystemMessage(message);
		case "user": return content == null || typeof content === "string" || messageContent(content, ["text", "image"]);
		case "assistant": return typeof message.provider === "string" && typeof message.model === "string" &&
			(content == null || messageContent(content, ["text", "thinking", "toolCall"]));
		case "toolResult": return typeof message.toolCallId === "string" && typeof message.toolName === "string" &&
			(content == null || messageContent(content, ["text", "image"]));
		case "bashExecution": return typeof message.command === "string" && typeof message.output === "string";
		case "compactionSummary": case "branchSummary": return typeof message.summary === "string";
		case "hookMessage": if (version >= 3) return false; // Pi only renames this role during v1/v2 migration.
			// fall through
		case "custom": return typeof message.customType === "string" &&
			(typeof content === "string" || messageContent(content, ["text", "image"]));
		default: return false;
	}
}

/** Prove the persisted tip can be loaded by Pi, including the payloads on its active path. */
export function recordedBranchProof(version = 3): { visit(entry: unknown): void; complete(): boolean } {
	const parents = new Map<string, { id: string | null; usable: boolean }>();
	let leaf: string | null = null;
	let valid = true;
	return {
		visit(value) {
			const entry = record(value);
			if (!entry || (entry.type === "message" && !record(entry.message))) { valid = false; return; }
			// Pi v1 had no tree: migration puts every record on a linear path.
			if (version === 1) { valid &&= usableContextEntry(entry, version); return; }
			if (!isBranchEntry(entry) || parents.has(entry.id)) { valid = false; return; }
			parents.set(entry.id, { id: entry.parentId, usable: usableContextEntry(entry, version) });
			leaf = entry.id;
		},
		complete() {
			if (!valid) return false;
			const seen = new Set<string>();
			for (let id = leaf; id !== null;) {
				const parent = parents.get(id);
				if (!parent?.usable || seen.has(id)) return false;
				seen.add(id);
				id = parent.id;
			}
			return true;
		},
	};
}

/** Compare what Pi would restore, without retaining the disk transcript or just trusting its last ID. */
export function activeBranchProof(entries: readonly unknown[], leaf: string | null): {
	visit(entry: unknown): void;
	matches(): boolean;
} | undefined {
	const byId = new Map<string, BranchEntry>();
	let last: string | null = null;
	for (const entry of entries) {
		if (!isBranchEntry(entry) || byId.has(entry.id)) return undefined;
		byId.set(entry.id, entry);
		last = entry.id;
	}
	if (last !== leaf) return undefined;
	const expected = new Map<string, BranchEntry>();
	for (let id = leaf; id !== null;) {
		const entry = byId.get(id);
		if (!entry || expected.has(id)) return undefined; // Missing parent or cycle.
		expected.set(id, entry);
		id = entry.parentId;
	}

	let diskLeaf: string | null = null;
	let valid = true;
	const seen = new Set<string>();
	return {
		visit(entry) {
			if (!valid) return;
			if (!isBranchEntry(entry)) { valid = false; return; }
			diskLeaf = entry.id;
			const memory = expected.get(entry.id);
			if (!memory) return;
			// Pi loads entries through JSON.parse without reserializing them. For
			// example, an archived -0 is still -0 in memory, but stringify changes
			// it to 0. Also accept the serialization of newly appended entries,
			// which may still have undefined fields or non-JSON prototypes.
			if (seen.has(entry.id) || (!isDeepStrictEqual(entry, memory) &&
				!isDeepStrictEqual(entry, JSON.parse(JSON.stringify(memory))))) valid = false;
			seen.add(entry.id);
		},
		matches: () => valid && diskLeaf === leaf && seen.size === expected.size,
	};
}
