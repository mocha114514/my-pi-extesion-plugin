// Capture only nonsecret launch selections. Never persist argv or the API key.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const provider = value("--provider");
const key = value("--api-key");
const credential = key === null ? "missing" :
	provider === "example/nested" && key === "synthetic-bound-key" ? "accepted" : "unexpected";
writeFileSync(join(value("--session-dir"), "observed-launch.json"), JSON.stringify({
	model: value("--model"), provider, thinking: value("--thinking"),
	credential, scoped: args.includes("--models"),
}));
await import("./rpc-worker.mjs");
