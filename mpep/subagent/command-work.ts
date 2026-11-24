import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const NOTICE = "mpep:subagent-command-work:";
export const COMMAND_WORK_EVENT = "mpep_command_work";
export interface CommandWorkState {
	open: boolean;
	registered: boolean;
	pending: number;
	error?: string;
}

/** Internal, launch-bound notifications use the same ordered RPC stdout as prompt receipts.
 * A later unrelated notification must never keep a completed dispatch open. */
export function readCommandWork(token: string | undefined, message: unknown): CommandWorkState | undefined {
	if (!token || typeof message !== "string" || !message.startsWith(`${NOTICE}${token}:`)) return;
	try {
		const value = JSON.parse(message.slice(NOTICE.length + token.length + 1));
		if (typeof value?.open !== "boolean" || typeof value.registered !== "boolean" || !Number.isSafeInteger(value.pending) || value.pending < 0 ||
			(value.error !== undefined && typeof value.error !== "string")) return;
		return { open: value.open, registered: value.registered, pending: value.pending, error: value.error };
	} catch { return; }
}

const installed = new WeakSet<AgentSession>();

/** Pi's fire-and-forget sendUserMessage enters session.prompt synchronously, even if a slow
 * input hook delays the first model event. Track the submitted promise rather than guessing
 * that a few seconds of RPC idle means the command did not schedule it. No prototype patch:
 * another SDK session or an unrelated prompt in this process has no interest in this job. */
export function observeCommandWork(session: AgentSession, token: string, notify: (message: string) => void): void {
	if (installed.has(session)) return;
	installed.add(session);
	const current = new AsyncLocalStorage<CommandWorkState>();
	const publish = (state: CommandWorkState) => notify(`${NOTICE}${token}:${JSON.stringify(state)}`);
	const track = async (state: CommandWorkState, action: () => Promise<void>) => {
		state.pending++;
		publish(state);
		try { await action(); }
		catch (error) {
			state.error ??= error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			state.pending--;
			publish(state);
		}
	};
	const prompt = session.prompt.bind(session);
	session.prompt = async (text, options) => {
		if (options?.source === "rpc" && text.startsWith("/")) {
			// Older Pi returns a bare success for commands and model prompts alike. Capture
			// command registration in the child before its handler can reload the session.
			const space = text.indexOf(" ");
			const name = text.slice(1, space < 0 ? undefined : space);
			const registered = Boolean(session.extensionRunner.getCommand(name));
			const state: CommandWorkState = { open: true, registered, pending: 0 };
			try { await current.run(state, () => prompt(text, options)); }
			finally { state.open = false; publish(state); }
			return;
		}
		const state = current.getStore();
		if (state && (state.open || state.pending) && options?.source === "extension") {
			return track(state, () => prompt(text, options));
		}
		return prompt(text, options);
	};
	const custom = session.sendCustomMessage.bind(session);
	session.sendCustomMessage = (message, options) => {
		const state = current.getStore();
		return state && (state.open || state.pending) && options?.triggerTurn && options.deliverAs !== "nextTurn"
			? track(state, () => custom(message, options)) : custom(message, options);
	};
}
