import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const NOTICE = "mpep:subagent-command-work:";
const PROMPT = "mpep:subagent-prompt:";
const PROMPT_ID = /^[a-f0-9-]{36}$/;
export const COMMAND_WORK_EVENT = "mpep_command_work";
export interface CommandWorkState {
	promptId: string;
	open: boolean;
	registered: boolean;
	pending: number;
	error?: string;
}

/** Native RPC forwards only the prompt text and known options. Unwrap this private
 * frame at the session boundary, before input hooks, command parsing or persistence. */
export function framePrompt(token: string, promptId: string, text: string): string {
	return `${PROMPT}${token}:${promptId}\n${text}`;
}

function unframePrompt(token: string, text: string): { promptId: string; text: string } | undefined {
	const prefix = `${PROMPT}${token}:`;
	if (!text.startsWith(prefix)) return;
	const promptId = text.slice(prefix.length, prefix.length + 36);
	const separator = prefix.length + promptId.length;
	if (PROMPT_ID.test(promptId) && text[separator] === "\n") return { promptId, text: text.slice(separator + 1) };
}

/** The launch token identifies the writer; the prompt ID identifies the scope.
 * Notifications and native prompt receipts share ordered RPC stdout. */
export function readCommandWork(token: string | undefined, message: unknown): CommandWorkState | undefined {
	if (!token || typeof message !== "string" || !message.startsWith(`${NOTICE}${token}:`)) return;
	try {
		const value = JSON.parse(message.slice(NOTICE.length + token.length + 1));
		if (typeof value?.promptId !== "string" || !PROMPT_ID.test(value.promptId) || typeof value.open !== "boolean" ||
			typeof value.registered !== "boolean" || !Number.isSafeInteger(value.pending) || value.pending < 0 ||
			(value.error !== undefined && typeof value.error !== "string")) return;
		return { promptId: value.promptId, open: value.open, registered: value.registered, pending: value.pending, error: value.error };
	} catch { return; }
}

const installed = new WeakSet<AgentSession>();

/** Track submitted extension work even before its first model event. Async context
 * follows all RPC roots, including plain input hooks and agent hooks, not just commands.
 * This wrapper belongs only to the supervised child session. */
export function observeCommandWork(session: AgentSession, token: string, notify: (message: string) => void): void {
	if (installed.has(session)) return;
	installed.add(session);
	const current = new AsyncLocalStorage<CommandWorkState>();
	const publish = (state: CommandWorkState) => {
		try { notify(`${NOTICE}${token}:${JSON.stringify(state)}`); }
		catch { /* A closed UI transport must not replace a prompt's result or error. */ }
	};
	const rememberFailure = (state: CommandWorkState, error: unknown) => {
		state.error ??= error instanceof Error ? error.message : String(error);
	};
	const track = async (state: CommandWorkState, action: () => Promise<void>) => {
		state.pending++;
		publish(state);
		try { await action(); }
		catch (error) {
			rememberFailure(state, error);
			throw error;
		} finally {
			state.pending--;
			publish(state);
		}
	};
	const prompt = session.prompt.bind(session);
	session.prompt = async (text, options) => {
		const root = options?.source === "rpc" ? unframePrompt(token, text) : undefined;
		if (root) {
			// Older Pi returns a bare success for commands and model prompts alike. Capture
			// command registration in the child before its handler can reload the session.
			const registered = root.text.startsWith("/") && options?.expandPromptTemplates !== false &&
				Boolean(session.extensionRunner.getCommand(root.text.slice(1).split(" ", 1)[0]!));
			const state: CommandWorkState = { promptId: root.promptId, open: true, registered, pending: 0 };
			publish(state);
			try { await current.run(state, () => prompt(root.text, options)); }
			catch (error) { rememberFailure(state, error); throw error; }
			finally { state.open = false; publish(state); }
			return;
		}
		// An already-scheduled callback can enter after this root closes. Its work
		// still belongs to the original prompt, never the next prompt on this child.
		const state = current.getStore();
		if (state && options?.source === "extension") {
			return track(state, () => prompt(text, options));
		}
		return prompt(text, options);
	};
	const custom = session.sendCustomMessage.bind(session);
	session.sendCustomMessage = (message, options) => {
		const state = current.getStore();
		return state && options?.triggerTurn && options.deliverAs !== "nextTurn"
			? track(state, () => custom(message, options)) : custom(message, options);
	};
}
