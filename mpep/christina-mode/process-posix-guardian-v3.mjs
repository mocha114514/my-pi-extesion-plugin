import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { Socket } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { AUTHORIZE, FORCE, OWNER_GONE, STOP, inspectPosixChristinaSession, stopPinnedPosixChristinaWriter } from "./process-posix-guardian-pin.mjs";
import { inspectPosixChristinaGroup } from "./process-posix-proof.mjs";

const script = fileURLToPath(import.meta.url);
const stateFiles = ["writer", "writer.tmp", "drained", "drained.tmp"];
const maxHandshakeBytes = 8 * 1024;
const maxPacketBytes = 8 * 1024 * 1024;
const bootMs = 5_000;
const reapMs = 2_500;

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

// Bounded JSON lines, then single-byte commands. No writer data or receipt
// key enters either helper's argv/env. v3 authenticates its empty result
// from the first line, even if the writer packet has not arrived yet.
function watchPrivateInput(input, packets, receivedCommands, closed, invalid) {
	const pieces = [];
	let size = 0;
	let index = 0;
	let failed = false;
	input.on("data", chunk => {
		if (failed) return;
		try {
			while (index < packets.length && chunk.length) {
				const [limit, received] = packets[index];
				const end = chunk.indexOf(10);
				const body = end === -1 ? chunk : chunk.subarray(0, end);
				size += body.length;
				if (size >= limit) throw new Error("Oversized christina bootstrap.");
				pieces.push(body);
				if (end === -1) return;
				const data = JSON.parse(Buffer.concat(pieces, size).toString("utf8"));
				pieces.length = 0;
				size = 0;
				index++;
				received(data);
				if (input.destroyed) return;
				chunk = chunk.subarray(end + 1);
			}
			if (chunk.length) receivedCommands(chunk);
		} catch {
			failed = true;
			pieces.length = 0;
			invalid();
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
		if (!worker) finish(root !== undefined, 125);
	}, bootMs);

	function wake(bits) {
		Atomics.or(state, 0, bits);
		Atomics.notify(state, 0);
		worker?.postMessage(null);
	}

	function ownerClosed() {
		ownerGone = true;
		wake(OWNER_GONE | STOP);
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

	function cancel(bits = STOP) {
		if (finished) return;
		wake(bits | STOP);
		if (root && !worker) finish(true, 125);
	}

	function readHandshake(packet) {
		const { dir, receiptKey: key } = packet;
		if (typeof dir !== "string" || !isAbsolute(dir) || typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) {
			throw new Error("Invalid christina bootstrap.");
		}
		root = dir;
		receiptKey = key;
		if (Atomics.load(state, 0) & STOP) finish(true, 125);
	}

	function loadWriter(writer) {
		if (inspectPosixChristinaSession(process.pid, process.ppid) !== "live") return finish(true, 126);
		try {
			worker = new Worker(new URL(import.meta.url), { workerData: { state, writer }, execArgv: [] });
		} catch {
			// A synchronous constructor failure did not create a thread or a
			// writer. An asynchronous Worker error cannot make that promise.
			return finish(true, 126);
		}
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
	}

	watchPrivateInput(owner, [[maxHandshakeBytes, readHandshake], [maxPacketBytes, loadWriter]], command => {
		const flags = Atomics.load(state, 0);
		if (registered !== undefined && command.length === 1 && command[0] === 71 && !(flags & (AUTHORIZE | STOP))) {
			clearTimeout(startup);
			wake(AUTHORIZE);
		} else wake(STOP);
	}, () => { if (!finished && !ownerGone) ownerClosed(); }, () => {
		if (root) cancel();
		else finish(false, 125);
	});

	// F is the only force request. EOF/error can arrive in any order on the
	// two sockets after owner death and must never select SIGKILL early.
	force.on("data", bytes => {
		const explicitForce = bytes.includes(70) && bytes.every(byte => byte === 70 || byte === 83);
		cancel(explicitForce ? FORCE : STOP);
	});
	force.on("end", () => cancel());
	force.on("error", () => cancel());
	force.on("close", () => cancel());
	process.on("SIGTERM", () => cancel());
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
	// The worker adds the guardian PID on this inner hop.
	watchPrivateInput(gate, [[maxPacketBytes + 64, data => {
		packet = data;
		// Acknowledge that the entire packet has been consumed. The duplex
		// descriptor can then accept the one-byte authorization without a queue.
		if (fs.writeSync(3, "R") !== 1) throw new Error("Christina writer gate acknowledgement failed.");
	}]], command => {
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
	}, () => gate.destroy(), () => gate.destroy());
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
			observeExit: pid => inspectPosixChristinaSession(pid, process.pid),
			signal: signalPinned, now: () => performance.now(),
			pause: flags => Atomics.wait(state, 0, flags, 25), observationMs: process.platform === "darwin" ? 500 : 100,
		});
		gate?.destroy();
		// Yield only after the last possible real signal. libuv now reaps its
		// direct child. Any later numeric PGID check is presence-only.
		timer = setTimeout(() => {
			writer.unref();
			complete(false, 1);
		}, reapMs);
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
		clearTimeout(timer);
		if (!released) return complete(true, code ?? 125);
		// Bound the wait for the direct child, not the lifetime of its proof.
		// A descendant (even a zombie awaiting its OS parent) may still occupy
		// the group after the foreground stop times out. Only ESRCH proves
		// absence. Keep probing, without signalling, until proof or owner loss.
		const fastUntil = performance.now() + reapMs;
		while (!(Atomics.load(state, 0) & OWNER_GONE)) {
			if (inspectPosixChristinaGroup(writer.pid) === "absent") return complete(true, code ?? 1);
			await delay(performance.now() < fastUntil ? 50 : 250);
		}
		complete(false, 1);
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
		if (ack.length !== 1 || ack[0] !== 82 || inspectPosixChristinaSession(writer.pid, process.pid) !== "live") return cancel();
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
