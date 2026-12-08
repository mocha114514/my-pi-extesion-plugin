import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../../../mpep/subagent/index.ts";

/** Each test owns its Pi state; no real user roles, sessions or providers are loaded. */
export function sandbox(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-lifecycle-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const cleanup: (() => Promise<void>)[] = [];
	t.after(async () => {
		try { for (const end of cleanup.reverse()) await end(); }
		finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	function runner(id = randomUUID()) {
		type Event = Record<string, any>;
		type Hook = (event: Event, context: ExtensionContext) => any;
		type Tool = { name: string; description: string; execute: (...args: any[]) => Promise<any> };
		const handlers = new Map<string, Hook[]>();
		const tools = new Map<string, Tool>();
		const notices: string[] = [];
		const context = { cwd: root, hasUI: false, isIdle: () => false, isProjectTrusted: () => false,
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => id } } as unknown as ExtensionContext;
		extension({
			on(name: string, hook: Hook) { handlers.set(name, [...(handlers.get(name) ?? []), hook]); },
			registerTool(tool: Tool) { tools.set(tool.name, tool); },
			getActiveTools: () => [...tools.keys()],
			sendMessage: (message: { content: string }) => notices.push(message.content),
		} as unknown as ExtensionAPI);
		async function emit(type: string, event: Event = {}) {
			let result: Event | undefined;
			for (const hook of handlers.get(type) ?? []) {
				const next = await hook({ type, ...event, ...result }, context);
				if (next) result = { ...result, ...next };
			}
			return result;
		}
		let closed = false;
		const shutdown = async () => { if (!closed) { closed = true; await emit("session_shutdown", { reason: "reload" }); } };
		cleanup.push(shutdown);
		return { id, emit, tools, notices, shutdown, context,
			call: (name: string, args: object) => tools.get(name)!.execute("call", args, undefined, undefined, context) };
	}
	return { root, runner };
}
