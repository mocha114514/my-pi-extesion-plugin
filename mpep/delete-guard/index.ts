import { realpathSync } from "node:fs";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { DELETE_GUARD_CHILD_ENV, type DeleteApprovalRequest } from "../shared/delete-approval.ts";
import { t } from "../shared/i18n/index.ts";
import { ApprovalQueue, askHuman, askSupervisor } from "./approval.ts";
import { detectDeletion } from "./detection.ts";

const SLOT = Symbol.for("mpep.delete-guard.dispose.v1");
/** Shared across extensions in the same process to recover original MCP tool labels after 64-char truncation. */
const MCP_LABELS_SLOT = Symbol.for("mpep.mcpToolLabels.v1");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;
const blocked = (reason: string) => ({ block: true as const, reason });
const doNotBypass = "Do not automatically retry, disguise the command, or delegate it to a subagent to bypass approval.";

function detectToolDeletion(pi: ExtensionAPI, toolName: string, input: unknown, cwd: string) {
	const labels = (globalThis as unknown as Record<symbol, Map<string, string> | undefined>)[MCP_LABELS_SLOT];
	const recordedLabel = labels?.get(toolName);
	const info = pi.getAllTools().find((candidate) => candidate.name === toolName);
	return detectDeletion(toolName, input, cwd, recordedLabel ? [recordedLabel] : [], info);
}

/** Preserve visible content while preventing command text from controlling the terminal. */
function visible(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, char =>
		`\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function describeRequest(request: DeleteApprovalRequest): string {
	const { command: _command, cmd: _cmd, commands: _commands, script: _script, ...other } = request.arguments;
	return [
		t("deleteGuard.tool", { name: request.toolName }),
		t("deleteGuard.cwd", { path: request.cwd }),
		t("deleteGuard.rules", { rules: request.reasons.join(", ") }),
		"",
		request.command,
		...(Object.keys(other).length ? ["", t("deleteGuard.arguments"), JSON.stringify(other, null, 2)] : []),
	].join("\n");
}

function managedEntry(): string | undefined {
	const entry = process.env[DELETE_GUARD_CHILD_ENV];
	const finalExtension = process.argv.lastIndexOf("--extension");
	// An inherited marker alone must not suppress a normal Pi's manual guard.
	return entry && entry !== "1" && finalExtension >= 0 && process.argv[finalExtension + 1] === entry ? entry : undefined;
}

interface RunnerExtension {
	path: string;
	handlers: ReadonlyMap<string, readonly unknown[]>;
}

function getRunnerExtensions(ctx: ExtensionContext): readonly RunnerExtension[] | undefined {
	// Pi 1.9 doesn't expose the runner through ExtensionContext. Its synchronous
	// isIdle callback reads the owning AgentSession getter, which lets us locate
	// this session's runner without leaving a patch installed across an event.
	const proto = AgentSession.prototype;
	const property = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const get = property?.get;
	if (!property?.configurable || !get) return;
	const manager = ctx.sessionManager;
	let extensions: readonly RunnerExtension[] | undefined;
	Object.defineProperty(proto, "isIdle", {
		...property,
		get(this: AgentSession) {
			if (this.sessionManager === manager) {
				const runner = this.extensionRunner as unknown as { extensions?: readonly RunnerExtension[] };
				if (Array.isArray(runner.extensions)) extensions = runner.extensions;
			}
			return get.call(this);
		},
	});
	try { ctx.isIdle(); }
	finally { Object.defineProperty(proto, "isIdle", property); }
	return extensions;
}

function pathKey(path: string): string {
	const normalized = normalize(path);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function makeOrderWarning(entry: string): (ctx: ExtensionContext) => void {
	let canonicalEntry = entry;
	try { canonicalEntry = realpathSync(entry); } catch { /* Keep the loader's original path. */ }
	const guardKey = pathKey(canonicalEntry);
	let extensions: readonly RunnerExtension[] | undefined;
	let lastWarning: string | undefined;

	return (ctx) => {
		try {
			// Use the live handler maps, not configured paths or declared extensions.
			// on()/unsubscribe() may change these maps without replacing the runner.
			extensions ??= getRunnerExtensions(ctx);
			if (!extensions) return;
			const guardIndex = extensions.findIndex(ext => pathKey(ext.path) === guardKey && ext.handlers.get("tool_call")?.length);
			if (guardIndex < 0) return;
			const later = extensions.slice(guardIndex + 1)
				.filter(ext => ext.handlers.get("tool_call")?.length)
				.map(ext => ext.path);
			if (!later.length) {
				lastWarning = undefined;
				return;
			}
			const signature = JSON.stringify(later);
			if (signature === lastWarning) return;
			const message = t("deleteGuard.hookOrderWarning", { extensions: later.map(visible).join(", ") });
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(message);
			lastWarning = signature;
		} catch {
			// Unknown runner shape or unavailable UI must not alter approval behavior.
		}
	};
}

export default function deleteGuard(pi: ExtensionAPI): void {
	// A native package may reintroduce this file after preflight. Only the
	// distinct, final CLI entry may register the guard in a managed subagent.
	if (managedEntry()) return;
	registerDeleteGuard(pi, process.env[DELETE_GUARD_CHILD_ENV] === "1", fileURLToPath(import.meta.url));
}

export function installManagedDeleteGuard(pi: ExtensionAPI, entryUrl: string): void {
	const entry = fileURLToPath(entryUrl);
	if (managedEntry() !== entry) return;
	registerDeleteGuard(pi, true, entry);
}

function registerDeleteGuard(pi: ExtensionAPI, child: boolean, entry: string): void {
	installations[SLOT]?.();
	if (!isPluginEnabled("delete-guard")) return;
	const queue = new ApprovalQueue();
	const warnAboutOrder = makeOrderWarning(entry);
	let active = true;
	let sessionId: string | undefined;
	let lifetime = new AbortController();

	const bind = (ctx: ExtensionContext) => {
		const nextId = ctx.sessionManager.getSessionId();
		if (sessionId === nextId) return;
		lifetime.abort();
		lifetime = new AbortController();
		sessionId = nextId;
	};

	pi.on("tool_call", async (event, ctx) => {
		// Superseded handlers leave new calls to the current installation. Any
		// already-pending call still observes its aborted lifetime below.
		if (!active) return;
		warnAboutOrder(ctx);
		try {
			const intent = detectToolDeletion(pi, event.toolName, event.input, ctx.cwd);
			if (!intent) return;
			bind(ctx);
			const { parentToolCallId } = event;
			const request: DeleteApprovalRequest = {
				...intent,
				toolCallId: event.toolCallId,
				...(typeof parentToolCallId === "string" && parentToolCallId.length > 0 ? { parentToolCallId } : {}),
				arguments: structuredClone(event.input),
			};
			const originalInput = JSON.stringify(event.input);
			const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifetime.signal]) : lifetime.signal;
			if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");

			if (child) {
				// The upstream host owns this one pending call, without an approval
				// deadline. Its answer is never cached for a future invocation.
				if (!ctx.hasUI || ctx.mode !== "rpc") return blocked("Deletion approval channel is unavailable. Nothing was executed.");
				const decision = await askSupervisor(ctx.ui, request, signal);
				if (signal.aborted) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (decision.decision !== "approve") {
					const detail = decision.reason.trim();
					const reasonSuffix = detail ? `: ${detail}${/[.!?。！？]$/.test(detail) ? "" : "."}` : ".";
					return blocked(`Deletion was not approved${reasonSuffix} Nothing was executed. ${doNotBypass}`);
				}
				if (JSON.stringify(event.input) !== originalInput) return blocked("Tool arguments changed during approval. The changed command was not approved.");
				return;
			}

			// Serialize only dialogs that are currently pending. Once a call
			// settles, no permission, denial, timeout record or pause is retained.
			return await queue.run(async () => {
				if (signal.aborted || !active) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (!ctx.hasUI) return blocked("Deletion blocked: no interactive approval UI is available. Nothing was executed.");
				const decision = await askHuman(ctx.ui, {
					title: t("deleteGuard.title"),
					body: visible([
						describeRequest(request),
						"",
						t("deleteGuard.hint"),
					].join("\n")),
					labels: {
						deny: t("deleteGuard.deny"),
						approve: t("deleteGuard.approve"),
					},
				}, signal, ctx.mode);
				if (signal.aborted || !active) return blocked("Deletion approval was cancelled. Nothing was executed.");
				if (decision === "timeout") {
					return blocked("Deletion blocked: the user did not respond within 60 seconds and may be away from the window. " +
						"Nothing was executed. This request has ended; any later invocation requires a fresh approval.");
				}
				if (decision === "approved") {
					if (JSON.stringify(event.input) !== originalInput) return blocked("Tool arguments changed during approval. The changed command was not approved.");
					return;
				}
				return blocked(`Deletion ${decision === "denied" ? "rejected by the user" : "cancelled without approval"}. Nothing was executed. ${doNotBypass}`);
			});
		} catch (error) {
			// Pi 1.9 propagates tool_call exceptions and blocks execution. Return an
			// explicit block to give detection/UI failures a consistent approval reason.
			return blocked(`Deletion approval could not be completed; the operation was NOT executed. ${String(error)} ${doNotBypass}`);
		}
	});

	pi.on("session_start", (_event, ctx) => bind(ctx));
	// Pi emits this after session_start handlers finish, including on reload.
	pi.on("resources_discover", (_event, ctx) => {
		if (active) warnAboutOrder(ctx);
	});
	pi.on("session_shutdown", () => {
		lifetime.abort();
		sessionId = undefined;
	});
	const dispose = () => {
		active = false;
		lifetime.abort();
		if (installations[SLOT] === dispose) delete installations[SLOT];
	};
	installations[SLOT] = dispose;
}
