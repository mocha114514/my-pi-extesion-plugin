import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { Socket } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { AUTHORIZE, FORCE, STOP, inspectPosixChristinaSession, stopPinnedPosixChristinaWriter } from "./process-posix-guardian-b31dc5f-pin.mjs";
import { posixChristinaGroupDrained } from "./process-posix-guardian-b31dc5f-proof.mjs";

const script = fileURLToPath(import.meta.url);
const stateFiles = ["writer", "writer.tmp", "drained", "drained.tmp"];
const maxPacketBytes = 8 * 1024 * 1024;
const bootMs = 5_000;
const proofMs = 2_500;

function publish(dir, name, value) {
	const dest = join(dir, name);
	fs.writeFileSync(dest + ".tmp", value, { flag: "wx", mode: 0o600 });
	fs.renameSync(dest + ".tmp", dest);
}

function discard(dir) {
	for (const name of stateFiles) {
		try { fs.unlinkSync(join(dir, name)); } catch { /* The foreground may have removed it. */ }
	}
	try { fs.rmdirSync(dir); } catch { /* Private result state only. */ }
}

function inputSocket(fd) {
	fs.fstatSync(fd);
	return new Socket({ fd, readable: true, writable: false });
}

// One bounded JSON line, then unframed single-byte control messages. No
// writer data, options, or receipt key ever enter either helper's argv/env.
function watchPrivateInput(input, receivedPacket, receivedCommands, closed) {
	const pieces = [];
	let size = 0;
	let decoded = false;
	let failed = false;
	input.on("data", chunk => {
		if (failed) return;
		try {
			if (!decoded) {
				const end = chunk.indexOf(10);
				const body = end === -1 ? chunk : chunk.subarray(0, end);
				size += body.length;
				if (size >= maxPacketBytes) throw new Error("Oversized christina bootstrap.");
				pieces.push(body);
				if (end === -1) return;
				const data = JSON.parse(Buffer.concat(pieces, size).toString("utf8"));
				pieces.length = 0;
				decoded = true;
				receivedPacket(data);
				chunk = chunk.subarray(end + 1);
			}
			if (chunk.length) receivedCommands(chunk);
		} catch {
			failed = true;
			closed();
			input.destroy();
		}
	});
	input.once("end", closed);
	input.on("error", closed);
	input.once("close", closed);
}

function runGuardian() {
	for (let fd = 0; fd < 5; fd++) fs.fstatSync(fd);
	const owner = inputSocket(3);
	let force;
	try { force = inputSocket(4); }
	catch (error) {
		owner.destroy();
		throw error;
	}
	const state = new Int32Array(new SharedArrayBuffer(4));
	let root;
	let receiptKey;
	let registered;
	let ownerGone = false;
	let finished = false;
	let worker;
	const startup = setTimeout(() => {
		wake(STOP);
		if (!worker) finish(false, 125);
	}, bootMs);

	function wake(bits) {
		Atomics.or(state, 0, bits);
		Atomics.notify(state, 0);
		worker?.postMessage(null);
	}

	function ownerClosed() {
		ownerGone = true;
		wake(STOP);
		if (root) discard(root);
		if (!worker) finish(false, 125);
	}

	function finish(clean, code) {
		if (finished) return;
		finished = true;
		clearTimeout(startup);
		if (clean && !ownerGone) {
			try { publish(root, "drained", `${process.pid}:${registered ?? "empty"}:${receiptKey}`); }
			catch { /* An exit is not a substitute for the private receipt. */ }
		}
		process.exitCode = code;
		owner.destroy();
		force.destroy();
	}

	watchPrivateInput(owner, packet => {
		const { dir, receiptKey: key, ...writer } = packet;
		if (typeof dir !== "string" || !isAbsolute(dir) || typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) {
			throw new Error("Invalid christina bootstrap.");
		}
		root = dir;
		receiptKey = key;
		if (Atomics.load(state, 0) & STOP) return finish(true, 125);
		if (inspectPosixChristinaSession(process.pid, process.ppid) !== false) return finish(true, 126);
		worker = new Worker(new URL(import.meta.url), { workerData: { state, writer }, execArgv: [] });
		worker.on("message", message => {
			if (message.result) return finish(message.result.clean, message.result.code);
			if (Atomics.load(state, 0) & STOP) return;
			try {
				publish(root, "writer", String(message.pid));
				registered = message.pid;
			} catch { wake(STOP); }
		});
		worker.on("error", () => finish(false, 1));
		worker.once("exit", () => finish(false, 1));
	}, command => {
		const flags = Atomics.load(state, 0);
		if (registered !== undefined && command.length === 1 && command[0] === 71 && !(flags & (AUTHORIZE | STOP))) {
			clearTimeout(startup);
			wake(AUTHORIZE);
		} else wake(STOP);
	}, () => { if (!finished && !ownerGone) ownerClosed(); });

	// A foreground force closes only FD 4, even with its JS loop blocked.
	// Co-closure ordinarily means loss of the foreground, which requests TERM.
	const forceClosed = () => setImmediate(() => {
		if (!finished) wake(STOP | (ownerGone ? 0 : FORCE));
	});
	force.on("end", forceClosed);
	force.on("error", forceClosed);
	force.on("close", forceClosed);
	force.resume();
	process.on("SIGTERM", () => wake(STOP));
}

function writerExecutable(command, env) {
	const candidates = command.includes("/") ? [resolve(command)] :
		(env.PATH ?? "/usr/bin:/bin").split(":").map(directory => resolve(directory, command));
	for (const candidate of candidates) {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch { /* Check the next writer PATH entry. */ }
	}
	throw new Error("Cannot resolve christina writer executable.");
}

function runWriterGate() {
	for (let fd = 0; fd < 4; fd++) fs.fstatSync(fd);
	const gate = inputSocket(3);
	let packet;
	process.exitCode = 125;
	watchPrivateInput(gate, data => {
		packet = data;
		// Acknowledge that the entire packet has been consumed. The duplex
		// descriptor can then accept the one-byte authorization without a queue.
		if (fs.writeSync(3, "R") !== 1) throw new Error("Christina writer gate acknowledgement failed.");
	}, command => {
		if (command.length !== 1 || command[0] !== 71 || packet.guardian !== process.ppid) return gate.destroy();
		gate.destroy();
		try {
			const { command: executable, args, env, guardian } = packet;
			env.MPEP_CHRISTINA_PROCESS_SCOPE = `posix-v2:${process.pid}:${guardian}`;
			process.exitCode = 126;
			process.execve(writerExecutable(executable, env), [executable, ...args], env);
		} catch {
			// Never print an exception that might include writer options or env.
			process.stderr.write("Christina POSIX guardian: cannot exec the authorized writer.\n");
			process.exitCode = 126;
		}
	}, () => gate.destroy());
}

function signalPinned(pid, signal) {
	try { process.kill(pid, signal); } catch { /* A failed signal is never drain proof. */ }
}

function runWriterThread({ state, writer: packet }) {
	const report = (clean, code) => {
		parentPort.postMessage({ result: { clean, code } });
		parentPort.close();
	};
	if (Atomics.load(state, 0) & STOP) return report(true, 125);

	let writer;
	try {
		// The guardian remains outside the new session but is still the OS
		// parent of the gated PID; execve preserves that PID when Pi takes over.
		writer = spawn(process.execPath, [script, "--writer-gate"], {
			detached: true, env: {}, stdio: [0, 1, 2, "pipe"],
		});
	} catch { return report(true, 126); }

	let advancing = false;
	let released = false;
	let loaded = false;
	let settled = false;
	let timer;
	const gate = writer.stdio?.[3];
	// Node exposes the POSIX socketpair endpoint on the pipe handle. The
	// streaming write API may defer a write to the loop, which must not run
	// between releasing the gate and finishing the last possible signal.
	const gateFd = gate?._handle?.fd;
	function complete(clean, code) {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		gate?.destroy();
		report(clean, code);
	}

	function advance() {
		const flags = Atomics.load(state, 0);
		if (settled || advancing || writer.pid === undefined || (!(flags & STOP) && !(loaded && (flags & AUTHORIZE)))) return;
		advancing = true;
		released = !(flags & STOP);
		if (released) {
			try {
				// If submission fails, stay pinned even if the writer might have
				// received the byte. Only a pinned PID may be used for signals.
				if (fs.writeSync(gateFd, "G") !== 1) Atomics.or(state, 0, STOP | FORCE);
			} catch { Atomics.or(state, 0, STOP | FORCE); }
		}
		stopPinnedPosixChristinaWriter({
			pid: writer.pid, released, control: state, closeGate: () => gate?.destroy(),
			observeExit: pid => inspectPosixChristinaSession(pid, process.pid) === true,
			signal: signalPinned, now: () => performance.now(),
			pause: flags => Atomics.wait(state, 0, flags, 25), observationMs: process.platform === "darwin" ? 500 : 100,
		});
		gate?.destroy();
		// Yield only after the last possible real signal. libuv now reaps its
		// direct child. Any later numeric PGID check is presence-only.
		timer = setTimeout(() => {
			writer.unref();
			complete(false, 1);
		}, proofMs);
	}

	parentPort.on("message", advance);
	writer.on("error", () => {
		if (writer.pid === undefined) complete(true, 126);
		else {
			Atomics.or(state, 0, STOP);
			advance();
		}
	});
	writer.once("exit", async code => {
		advancing = true; // Reaped, so no future path may signal its old PID/PGID.
		if (!released) return complete(true, code ?? 125);
		while (!settled) {
			if (posixChristinaGroupDrained(writer.pid)) return complete(true, code ?? 1);
			await delay(50);
		}
	});

	const cancel = () => {
		Atomics.or(state, 0, STOP);
		advance();
	};
	if (!gate || typeof gate.write !== "function" || gate.destroyed) return cancel();
	gate.on("error", cancel);
	gate.once("close", cancel);
	try {
		if (!Number.isInteger(gateFd) || gateFd < 3 || !fs.fstatSync(gateFd).isSocket()) return cancel();
	} catch { return cancel(); }
	gate.once("data", ack => {
		if (settled || advancing || writer.pid === undefined) return;
		if (ack.length !== 1 || ack[0] !== 82 || inspectPosixChristinaSession(writer.pid, process.pid) !== false) return cancel();
		loaded = true;
		parentPort.postMessage({ pid: writer.pid });
		advance();
	});
	gate.write(`${JSON.stringify({ ...packet, guardian: process.pid })}\n`, error => { if (error) cancel(); });
	advance();
}

try {
	if (!isMainThread) runWriterThread(workerData);
	else if (process.argv[2] === "--writer-gate") runWriterGate();
	else runGuardian();
} catch {
	process.stderr.write("Christina POSIX guardian: supervision failed; a drain is not implied by exit.\n");
	process.exitCode = 1;
}
