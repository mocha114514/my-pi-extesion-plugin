import { isDeepStrictEqual } from "node:util";

type BranchEntry = Record<string, unknown> & { id: string; parentId: string | null };

function isBranchEntry(value: unknown): value is BranchEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<BranchEntry>;
	return typeof entry.id === "string" && entry.id.length > 0 &&
		(entry.parentId === null || (typeof entry.parentId === "string" && entry.parentId.length > 0));
}

/** A legacy relocation must have a complete, unambiguous path back from its persisted tip. */
export function recordedBranchProof(): { visit(entry: unknown): void; complete(): boolean } {
	const parents = new Map<string, string | null>();
	let leaf: string | null = null;
	let valid = true;
	return {
		visit(entry) {
			if (!isBranchEntry(entry) || parents.has(entry.id)) { valid = false; return; }
			parents.set(entry.id, entry.parentId);
			leaf = entry.id;
		},
		complete() {
			if (!valid) return false;
			const seen = new Set<string>();
			for (let id = leaf; id !== null;) {
				const parent = parents.get(id);
				if (parent === undefined || seen.has(id)) return false;
				seen.add(id);
				id = parent;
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
			// Compare the JSON representation, not optional undefined fields or prototypes in memory.
			if (seen.has(entry.id) || !isDeepStrictEqual(entry, JSON.parse(JSON.stringify(memory)))) valid = false;
			seen.add(entry.id);
		},
		matches: () => valid && diskLeaf === leaf && seen.size === expected.size,
	};
}
