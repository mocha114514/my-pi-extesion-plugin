// A real stdio subprocess with deterministic Pi replies; never load credentials,
// call a model, or execute a worker tool in the caller's checkout.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const arg = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const directory = arg("--session-dir");
const resumed = arg("--session");
const id = resumed ? JSON.parse(readFileSync(resumed, "utf8").split("\n")[0]).id : arg("--session-id");
const sessionFile = resumed ?? join(directory, `${id}.jsonl`);
if (!existsSync(sessionFile)) {
	writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, cwd: process.cwd(), id, timestamp: new Date().toISOString() }) + "\n");
}
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
	const request = JSON.parse(line);
	const state = { sessionId: id, sessionFile, isStreaming: false, isCompacting: false, pendingMessageCount: 0,
		model: { provider: "test", id: `pid-${process.pid}` } };
	const releaseCommand = "mpep-christina-release-idle-v2";
	if (request.type === "prompt" && request.message.startsWith(`/${releaseCommand} `)) {
		const { nonce } = JSON.parse(Buffer.from(request.message.split(" ")[1], "base64url").toString());
		send({ type: "response", id: request.id, command: request.type, success: true, data: { disposition: "handled" } });
		send({ type: "extension_ui_request", id: nonce, method: "notify", message: `mpep-christina-release:v2:${nonce}:shutdown` });
		process.stdin.destroy();
		return;
	}
	const data = request.type === "get_state" ? state
		: request.type === "get_commands" ? { commands: [{ name: releaseCommand, source: "extension", description: process.env.MPEP_CHRISTINA_RELEASE_PUBLIC_KEY
			? "Internal christina-mode command: verify quiescence and request clean shutdown (signed admission v1, release proof v2)."
			: "Internal christina-mode command: verify quiescence and request clean shutdown (release proof v2)." }] }
		: request.type === "prompt" ? { disposition: "started" } : {};
	send({ type: "response", id: request.id, command: request.type, success: true, data });
	if (request.type === "prompt") {
		appendFileSync(sessionFile, JSON.stringify({ type: "custom", customType: "test", data: request.message }) + "\n");
		send({ type: "agent_start" });
		send({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: request.message }] }] });
		send({ type: "agent_settled" });
	}
});
