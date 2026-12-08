import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { registerWorkerTreeChannel } from "./navigation-tree.ts";

export const NAVIGATION_COMMAND = "mpep-christina-navigate-idle";
export const NAVIGATION_CAPABILITY = "Internal christina-mode command: idle tree navigation with instance-bound requests and correlated receipts (v2).";
export const NAVIGATION_PREFIX = "MPEP_CHRISTINA_NAVIGATE:";

export type NavigationRequest = {
	targetId: string;
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
};

export type NavigationInput = NavigationRequest & { expectedSessionId: string; expectedInstanceId: string };

export type NavigationResult = {
	outcome: "navigated" | "noop" | "not_found" | "busy" | "cancelled" | "error" | "unknown";
	targetId: string;
	sessionId: string;
	oldLeafId?: string | null;
	newLeafId?: string | null;
	editorText?: string;
	summary?: { id: string; text: string };
	warnings?: string[];
	message?: string;
};

const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_COMMAND_BYTES = MAX_REQUEST_BYTES + 4 * 1024;
// Match the live receipt cache so large but retainable drafts and summaries can be paged.
export const MAX_NAVIGATION_RECEIPT_BYTES = 16 * 1024 * 1024;
const MAX_RECEIPT_BYTES = MAX_NAVIGATION_RECEIPT_BYTES;
// Reserve room for leaf IDs and diagnostics even if hooks change the landing leaf.
const MAX_EDITOR_JSON_BYTES = MAX_RECEIPT_BYTES - 16 * 1024;
const MAX_NONCE_LENGTH = 128;
const COMMAND_VERSION = 2;
const COMMAND_FIELDS = new Set(["version", "expectedSessionId", "expectedInstanceId", "request"]);
const REQUEST_FIELDS = new Set(["targetId", "summarize", "customInstructions", "replaceInstructions", "label"]);
const RESULT_FIELDS = new Set([
	"outcome", "targetId", "sessionId", "oldLeafId", "newLeafId", "editorText", "summary", "warnings", "message",
]);
const SUMMARY_FIELDS = new Set(["id", "text"]);
const OUTCOMES = new Set(["navigated", "noop", "not_found", "busy", "cancelled", "error", "unknown"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type SessionReader = ExtensionCommandContext["sessionManager"];
type LeafId = string | null;

function isRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function hasOnly(record: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
	return Reflect.ownKeys(record).every((key) => typeof key === "string" && fields.has(key));
}

function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f\x7f]/u.test(value);
}

function isLeafId(value: unknown): value is LeafId {
	return value === null || isId(value);
}

function isNonce(value: string): boolean {
	return value.length > 0 && value.length <= MAX_NONCE_LENGTH && !/[^A-Za-z0-9_-]/u.test(value);
}

function allowedOptional(
	record: Record<string, unknown>,
	key: string,
	check: (value: unknown) => boolean,
): boolean {
	return !Object.hasOwn(record, key) || check(record[key]);
}

function jsonBytes(json: string): number {
	return Buffer.byteLength(json, "utf8");
}

export function validateExpectedSessionId(value: unknown): string {
	if (!isId(value)) throw new Error("Navigation requires a valid expectedSessionId from the same christina_status tree response as targetId.");
	return value;
}

export function validateExpectedInstanceId(value: unknown): string {
	if (!isId(value)) throw new Error("Navigation requires a valid expectedInstanceId from the same christina_status tree response as targetId.");
	return value;
}

export function validateNavigationRequest(input: unknown): NavigationRequest {
	if (!isRecord(input) || !hasOnly(input, REQUEST_FIELDS) || !Object.hasOwn(input, "targetId") || !isId(input.targetId)) {
		throw new Error("Navigation requires a valid targetId and accepts only known fields.");
	}
	const request: NavigationRequest = { targetId: input.targetId };
	for (const key of ["summarize", "replaceInstructions"] as const) {
		if (!Object.hasOwn(input, key)) continue;
		const value = input[key];
		if (typeof value !== "boolean") throw new Error(`Navigation ${key} must be a boolean.`);
		request[key] = value;
	}
	if (Object.hasOwn(input, "customInstructions")) {
		const value = input.customInstructions;
		if (typeof value !== "string" || value.length > MAX_REQUEST_BYTES) {
			throw new Error("Navigation customInstructions must be a bounded string.");
		}
		request.customInstructions = value;
	}
	if (Object.hasOwn(input, "label")) {
		const value = input.label;
		if (typeof value !== "string" || value.length > 256 || !value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) {
			throw new Error("Navigation label must be nonblank text of at most 256 characters, without terminal control codes.");
		}
		request.label = value;
	}
	if (!request.summarize && (request.customInstructions !== undefined || request.replaceInstructions !== undefined)) {
		throw new Error("Navigation summary instructions require summarize: true.");
	}
	if (request.replaceInstructions && !request.customInstructions?.trim()) {
		throw new Error("Navigation replaceInstructions requires nonblank customInstructions.");
	}
	if (jsonBytes(JSON.stringify(request)) > MAX_REQUEST_BYTES) throw new Error("Navigation request is too large.");
	return request;
}

function encodeJson(json: string): string {
	return Buffer.from(json, "utf8").toString("base64url");
}

function decodeEnvelope(value: string, limit: number): { nonce: string; payload: unknown } | undefined {
	const maxEncodedLength = Math.ceil(limit * 4 / 3);
	if (value.length > MAX_NONCE_LENGTH + 1 + maxEncodedLength) return undefined;
	const separator = value.indexOf(":");
	if (separator <= 0 || separator > MAX_NONCE_LENGTH) return undefined;
	const nonce = value.slice(0, separator);
	const body = value.slice(separator + 1);
	if (!isNonce(nonce) || !body || body.length > maxEncodedLength || /[^A-Za-z0-9_-]/u.test(body)) return undefined;
	try {
		const bytes = Buffer.from(body, "base64url");
		// Node's decoder accepts noncanonical trailing bits, so check the round trip.
		if (bytes.length > limit || bytes.toString("base64url") !== body) return undefined;
		return { nonce, payload: JSON.parse(utf8.decode(bytes)) as unknown };
	} catch {
		return undefined;
	}
}

export function encodeNavigationCommand(
	nonce: string, request: NavigationRequest, expectedSessionId: string, expectedInstanceId: string,
): string {
	if (typeof nonce !== "string" || !isNonce(nonce)) throw new Error("Invalid christina navigation nonce.");
	// Keep the registered name stable so an older helper consumes the prompt and
	// rejects v2, rather than Pi interpreting a renamed command as model input.
	const payload = {
		version: COMMAND_VERSION,
		expectedSessionId: validateExpectedSessionId(expectedSessionId),
		expectedInstanceId: validateExpectedInstanceId(expectedInstanceId),
		request: validateNavigationRequest(request),
	};
	const json = JSON.stringify(payload);
	if (jsonBytes(json) > MAX_COMMAND_BYTES) throw new Error("Navigation command is too large.");
	return `/${NAVIGATION_COMMAND} ${nonce}:${encodeJson(json)}`;
}

function isNavigationResult(value: unknown): value is NavigationResult {
	return isRecord(value) && hasOnly(value, RESULT_FIELDS) &&
		Object.hasOwn(value, "outcome") && typeof value.outcome === "string" && OUTCOMES.has(value.outcome) &&
		Object.hasOwn(value, "targetId") && isId(value.targetId) &&
		Object.hasOwn(value, "sessionId") && isId(value.sessionId) &&
		(value.outcome !== "navigated" || (isLeafId(value.oldLeafId) && isLeafId(value.newLeafId))) &&
		allowedOptional(value, "oldLeafId", isLeafId) && allowedOptional(value, "newLeafId", isLeafId) &&
		allowedOptional(value, "editorText", (text) => typeof text === "string") &&
		allowedOptional(value, "message", (message) => typeof message === "string" && message.length <= 1024) &&
		allowedOptional(value, "warnings", (warnings) => Array.isArray(warnings) && warnings.length <= 16 &&
			warnings.every((warning: unknown) => typeof warning === "string" && warning.length > 0 && warning.length <= 512)) &&
		allowedOptional(value, "summary", (summary) => isRecord(summary) && hasOnly(summary, SUMMARY_FIELDS) &&
			Object.hasOwn(summary, "id") && isId(summary.id) && Object.hasOwn(summary, "text") && typeof summary.text === "string");
}

export function decodeNavigationReceipt(message: string): { nonce: string; result: NavigationResult } | undefined {
	if (typeof message !== "string" || !message.startsWith(NAVIGATION_PREFIX)) return undefined;
	const envelope = decodeEnvelope(message.slice(NAVIGATION_PREFIX.length), MAX_RECEIPT_BYTES);
	if (!envelope || !isNavigationResult(envelope.payload)) return undefined;
	return { nonce: envelope.nonce, result: envelope.payload };
}

function selectedBase(entry: SessionEntry): LeafId {
	if (entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user")) {
		return entry.parentId;
	}
	return entry.id;
}

/** Read the original target, not a replay or an edited context projection. Match Pi's empty text separator. */
function readEditorContent(entry: SessionEntry): { editorText?: string; omittedAttachments: boolean } {
	let content: unknown;
	if (entry.type === "message" && entry.message.role === "user") content = entry.message.content;
	else if (entry.type === "custom_message") content = entry.content;
	else return { omittedAttachments: false };

	let text: string;
	let omittedAttachments = false;
	const tooLarge = () => new Error("Navigation editor text is too large to return intact; the worker did not move.");
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		const parts: string[] = [];
		let length = 0;
		for (const block of content) {
			if (!isRecord(block)) throw new Error("Navigation target has invalid editor content.");
			if (block.type !== "text") {
				omittedAttachments = true;
				continue;
			}
			if (typeof block.text !== "string") throw new Error("Navigation target has invalid editor text.");
			length += block.text.length;
			if (length > MAX_EDITOR_JSON_BYTES) throw tooLarge();
			if (block.text.length > 0) parts.push(block.text);
		}
		text = parts.join("");
	} else {
		throw new Error("Navigation target has invalid editor content.");
	}
	if (text.length > MAX_EDITOR_JSON_BYTES || jsonBytes(JSON.stringify(text)) > MAX_EDITOR_JSON_BYTES) throw tooLarge();
	return { editorText: text, omittedAttachments };
}

function landingMatches(session: SessionReader, leafId: LeafId, base: LeafId, labelTargetId: string): boolean {
	if (leafId === base) return true;
	// A label append can advance Pi's real leaf beyond the selected entry or summary.
	const leaf = leafId === null ? undefined : session.getEntry(leafId);
	return leaf?.type === "label" && leaf.parentId === base && leaf.targetId === labelTargetId;
}

interface TreeCapture {
	session: SessionReader;
	sessionId: string;
	oldLeafId: LeafId;
	targetId: string;
	base: LeafId;
	summarize: boolean;
	open: boolean;
	possibleStarts: number;
	events: number;
	matches: number;
	match?: { leafId: LeafId; summary?: NavigationResult["summary"] };
}

function readLeaf(session: SessionReader): LeafId {
	const leaf = session.getLeafId();
	if (!isLeafId(leaf)) throw new Error("Worker returned an invalid leaf ID.");
	return leaf;
}

function sameSession(ctx: ExtensionContext, capture: TreeCapture): boolean {
	try {
		return ctx.sessionManager === capture.session && capture.session.getSessionId() === capture.sessionId;
	} catch {
		// A hook can replace the session and invalidate the extension context.
		return false;
	}
}

function observedLeaf(ctx: ExtensionCommandContext, capture: TreeCapture): LeafId | undefined {
	if (!sameSession(ctx, capture)) return undefined;
	try {
		return readLeaf(capture.session);
	} catch {
		return undefined;
	}
}

function* effectiveMessages(session: SessionReader): Iterable<unknown> {
	// New hosts project context edits as well as compaction. The older read-only
	// API can only tell us the compacted range; don't guess how to apply edits there.
	const projectable = session as SessionReader & { buildSessionProjection?: () => { messages: unknown[] } };
	if (typeof projectable.buildSessionProjection === "function") {
		yield* projectable.buildSessionProjection().messages;
		return;
	}
	const entries = session.buildContextEntries();
	if (entries.some((entry) => (entry.type as string) === "context_edit")) {
		throw new Error("This host cannot project context edits.");
	}
	for (const entry of entries) {
		if (entry.type === "message") yield entry.message;
	}
}

function countUnpairedCalls(session: SessionReader): number {
	const pending = new Map<string, number>();
	let unpaired = 0;
	for (const message of effectiveMessages(session)) {
		if (!isRecord(message)) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			// Error and aborted assistant output is not replayed as a completed tool turn.
			if (message.stopReason === "error" || message.stopReason === "aborted") continue;
			for (const block of message.content) {
				if (!isRecord(block) || block.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
				pending.set(block.id, (pending.get(block.id) ?? 0) + 1);
				unpaired++;
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const count = pending.get(message.toolCallId) ?? 0;
			if (count === 0) continue;
			if (count === 1) pending.delete(message.toolCallId);
			else pending.set(message.toolCallId, count - 1);
			unpaired--;
		}
	}
	return unpaired;
}

function sendReceipt(ui: ExtensionCommandContext["ui"], nonce: string, result: NavigationResult): void {
	// A summary may come from any extension and cannot be sized before navigation.
	// Omit it if necessary, keeping the success and the original editor text intact.
	let json = result.summary && result.summary.text.length > MAX_RECEIPT_BYTES ? undefined : JSON.stringify(result);
	if (result.summary && (json === undefined || jsonBytes(json) > MAX_RECEIPT_BYTES)) {
		const { summary, ...rest } = result;
		const warning = `The branch summary was too large to return; read entry ${summary.id} with christina_status(view: 'node').`;
		json = JSON.stringify({ ...rest, warnings: [...(rest.warnings ?? []), warning] });
	}
	if (json === undefined || jsonBytes(json) > MAX_RECEIPT_BYTES) {
		// Do not emit an over-budget receipt the parent cannot recognize as terminal.
		json = JSON.stringify({
			outcome: "unknown", sessionId: result.sessionId, targetId: result.targetId,
			message: "The worker could not return a bounded navigation receipt. Inspect the current tree.",
		} satisfies NavigationResult);
	}
	ui.notify(`${NAVIGATION_PREFIX}${nonce}:${encodeJson(json)}`, "info");
}

/** Register only inside the RPC worker. The command owns one navigation at a time. */
export function registerWorkerNavigation(pi: ExtensionAPI): void {
	const readInstanceId = registerWorkerTreeChannel(pi);
	// Separate unrelated tree operations from those initiated by our command.
	// Descendant hooks can still navigate, so each event also needs a structural match.
	const activeTree = new AsyncLocalStorage<TreeCapture>();
	let navigating = false;

	pi.on("session_before_tree", (event, ctx) => {
		const capture = activeTree.getStore();
		if (!capture?.open || !sameSession(ctx, capture) || event.preparation.oldLeafId !== capture.oldLeafId) return;
		const preparedTarget = event.preparation.targetId;
		if (preparedTarget === capture.targetId) {
			capture.possibleStarts++;
		} else {
			const entry = capture.session.getEntry(preparedTarget);
			if (entry && selectedBase(entry) === capture.base) capture.possibleStarts++;
		}
	});
	pi.on("session_tree", (event, ctx) => {
		const capture = activeTree.getStore();
		if (!capture?.open) return;
		capture.events++;
		if (!sameSession(ctx, capture) || event.oldLeafId !== capture.oldLeafId || !isLeafId(event.newLeafId)) return;

		// Use the event's leaf, not the current live leaf. An earlier hook may
		// already have appended a message or performed a nested navigation.
		let summary: NavigationResult["summary"];
		const entry = event.summaryEntry;
		if (entry) {
			if (!capture.summarize || entry.type !== "branch_summary" || !isId(entry.id) ||
				entry.parentId !== capture.base || typeof entry.summary !== "string" ||
				!landingMatches(capture.session, event.newLeafId, entry.id, entry.id)) return;
			summary = { id: entry.id, text: entry.summary };
		} else if (!landingMatches(capture.session, event.newLeafId, capture.base, capture.targetId)) {
			return;
		}
		capture.matches++;
		if (capture.matches === 1) capture.match = { leafId: event.newLeafId, summary };
	});

	pi.registerCommand(NAVIGATION_COMMAND, {
		description: NAVIGATION_CAPABILITY,
		handler: async (args, ctx) => {
			const envelope = decodeEnvelope(args, MAX_COMMAND_BYTES);
			const ui = ctx.ui;
			const payload = envelope?.payload;
			if (!envelope || !isRecord(payload) || !Object.hasOwn(payload, "expectedSessionId") || !isId(payload.expectedSessionId) ||
				!isRecord(payload.request) || !Object.hasOwn(payload.request, "targetId") || !isId(payload.request.targetId)) {
				ui.notify("Invalid christina navigation command.", "error");
				return;
			}
			const { expectedSessionId: sessionId, expectedInstanceId, request: options } = payload;
			const targetId = payload.request.targetId;
			const reply = (result: Omit<NavigationResult, "targetId" | "sessionId">) => {
				sendReceipt(ui, envelope.nonce, { ...result, targetId, sessionId });
			};
			if (!hasOnly(payload, COMMAND_FIELDS) || !Object.hasOwn(payload, "version") || payload.version !== COMMAND_VERSION ||
				!Object.hasOwn(payload, "expectedInstanceId") || !isId(expectedInstanceId)) {
				// A v1 caller still receives a correlated, terminal refusal.
				reply({ outcome: "error", message: "Unsupported or unbound navigation command. No navigation was performed; read the current tree again." });
				return;
			}
			// Even the same archive and entry IDs can belong to a new worker binding.
			// Check the live instance before reading the target or invoking Pi's mutation.
			const staleInstance = () => readInstanceId() !== expectedInstanceId;
			const staleInstanceResult = {
				outcome: "error", message: "Worker tree instance changed or is unavailable. No navigation was performed; read the current tree again.",
			} as const;
			if (staleInstance()) {
				reply(staleInstanceResult);
				return;
			}
			let session: SessionReader;
			let oldLeafId: LeafId | undefined;
			let request: NavigationRequest;
			let base: LeafId;
			let editor: ReturnType<typeof readEditorContent>;
			try {
				session = ctx.sessionManager;
				const currentSessionId = session.getSessionId();
				if (!isId(currentSessionId) || currentSessionId !== sessionId) {
					reply({ outcome: "error", message: "Worker session identity changed or is unavailable. No navigation was performed; read the current tree again." });
					return;
				}
				request = validateNavigationRequest(options);
				oldLeafId = readLeaf(session);
				if (navigating || !ctx.isIdle() || ctx.hasPendingMessages()) {
					reply({ outcome: "busy", oldLeafId, newLeafId: oldLeafId });
					return;
				}
				const entry = session.getEntry(targetId);
				if (!entry) {
					reply({ outcome: "not_found", oldLeafId, newLeafId: oldLeafId });
					return;
				}
				base = selectedBase(entry);
				// A selected user/custom message is restored to the editor and the
				// tree moves to its parent, even when that message is the current leaf.
				if (targetId === oldLeafId && base === targetId) {
					reply({ outcome: "noop", oldLeafId, newLeafId: oldLeafId });
					return;
				}
				if (request.summarize && !ctx.model) throw new Error("No worker model is available for summarization.");
				if (!isLeafId(base)) throw new Error("Navigation target has an invalid parent ID.");
				editor = readEditorContent(entry);
			} catch (error) {
				reply({
					outcome: "error", oldLeafId, newLeafId: oldLeafId,
					message: error instanceof Error ? error.message.slice(0, 1024) : "Navigation preflight failed.",
				});
				return;
			}

			if (staleInstance()) {
				reply(staleInstanceResult);
				return;
			}
			const capture: TreeCapture = {
				session, sessionId, oldLeafId, targetId, base, summarize: request.summarize === true,
				open: true, possibleStarts: 0, events: 0, matches: 0,
			};
			let cancelled: boolean | undefined;
			let navigationError: string | undefined;
			navigating = true;
			try {
				const { targetId: _targetId, ...options } = request;
				// RPC exposes only cancellation here; the tree event carries the summary.
				const result = await activeTree.run(capture, () => ctx.navigateTree(targetId, options));
				cancelled = result.cancelled;
			} catch (error) {
				// A hook/write may throw after partially changing the tree. Preserve the diagnostic
				// without claiming the change was rolled back just because the leaf still looks familiar.
				navigationError = (error instanceof Error ? error.message : String(error)).slice(0, 800);
			} finally {
				capture.open = false;
				navigating = false;
			}

			const newLeafId = staleInstance() ? undefined : observedLeaf(ctx, capture);
			if (cancelled !== false) {
				if (cancelled === true && capture.events === 0 && newLeafId === oldLeafId) {
					reply({ outcome: "cancelled", oldLeafId, newLeafId });
				} else {
					reply({
						outcome: "unknown", oldLeafId, newLeafId,
						message: `Navigation did not complete cleanly; the worker state may have changed.${navigationError ? ` Cause: ${navigationError}` : ""}`,
					});
				}
				return;
			}

			// Hooks can recurse into the same landing (e.g. two user messages with
			// the same parent). Don't attribute a summary when the event is ambiguous.
			const match = capture.matches === 1 && capture.possibleStarts <= 1 ? capture.match : undefined;
			const warnings: string[] = [];
			if (editor.omittedAttachments) warnings.push("Non-text attachments were omitted from the returned editor text.");
			if (!match) warnings.push("Could not uniquely match the navigation's session_tree event.");
			if (newLeafId === undefined) warnings.push("The worker session changed or its final leaf could not be read.");
			else if ((match && newLeafId !== match.leafId) || capture.events > 1) {
				warnings.push("Session hooks changed the tree during navigation; newLeafId is the worker's final observed leaf.");
			}
			if (newLeafId !== undefined && newLeafId !== null) {
				try {
					const count = countUnpairedCalls(session);
					if (count > 0) warnings.push(`The selected path has ${count} unpaired tool call(s) without a subsequent result.`);
				} catch {
					warnings.push("Could not inspect the selected path for unpaired tool calls.");
				}
			}
			reply({
				outcome: newLeafId === undefined ? "unknown" : "navigated",
				oldLeafId,
				newLeafId,
				editorText: editor.editorText,
				summary: match?.summary,
				warnings: warnings.length ? warnings : undefined,
			});
		},
	});
}
