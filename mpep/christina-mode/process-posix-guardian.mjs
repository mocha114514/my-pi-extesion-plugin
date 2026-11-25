import { isMainThread } from "node:worker_threads";
import { isAbsolute } from "node:path";

// Resident launchers reopen this filename after an in-place upgrade. The original
// argv layout names its private directory and program; its successor sends both
// over sealed control pipes. Neither parser should consume the other's packet.
const args = process.argv.slice(2);
if (!isMainThread || args.length === 0 || (args.length === 1 && args[0] === "--writer-gate")) {
	await import("./process-posix-guardian-b31dc5f.mjs");
} else if (args.length >= 2 && isAbsolute(args[0])) {
	await import("./process-posix-guardian-3608556.mjs");
} else {
	throw new Error("Unrecognized legacy POSIX christina launch protocol.");
}
