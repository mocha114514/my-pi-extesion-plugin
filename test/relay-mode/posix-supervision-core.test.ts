import assert from "node:assert/strict";
import { basename, dirname, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
	choosePosixRelayInterpreter,
	encodePosixRelayBootstrap,
	matchesPosixRelayDrain,
	posixRelayTempPrefix,
	readPosixRelayWriter,
	requirePosixRelayPipes,
} from "../../mpep/relay-mode/process-posix-control.ts";
import { FORCE, STOP, stopPinnedPosixRelayWriter } from "../../mpep/relay-mode/process-posix-guardian-pin.mjs";
import { POSIX_RELAY_TERM_GRACE_MS, posixRelayGroupDrained, posixRelayStopAction } from "../../mpep/relay-mode/process-posix-proof.mjs";
import {
	confirmPosixRelayTopology,
	parseLinuxPosixStat,
	posixProcMountIdentity,
	type PosixProcessRow,
} from "../../mpep/relay-mode/process-posix-table.mjs";

test("POSIX bootstrap isolates writer arguments and preloads from the supervisor environment", () => {
	const env = { NODE_OPTIONS: "--require=/writer/preload", MPEP_RELAY_PROCESS_SCOPE: "forged", MPEP_RELAY_POSIX_NODE_OPTIONS: "obsolete" };
	const spec = { cwd: "/relay/workdir", command: "/pi", args: ["--fixture", "embedded\nnewline"], env };
	const dir = resolve("relative", "receipt");
	const receiptKey = "a".repeat(64);
	const data = encodePosixRelayBootstrap(spec, dir, receiptKey);
	assert.equal(data.split("\n").length, 2, "only the final newline can frame a control message");
	assert.deepEqual(JSON.parse(data), { dir, receiptKey, command: spec.command, args: spec.args, env: { NODE_OPTIONS: env.NODE_OPTIONS } });
	assert.equal(env.MPEP_RELAY_PROCESS_SCOPE, "forged", "encoding cannot alter the host or writer's source environment");

	const prefix = posixRelayTempPrefix("relative-tmp");
	assert.equal(dirname(prefix), resolve("relative-tmp"));
	assert.equal(basename(prefix), "mpep-relay-group-");
});

test("POSIX supervision rejects missing/aliased pipes and never interprets a Bun binary as a script runner", () => {
	const pipes = Array.from({ length: 5 }, () => new PassThrough());
	try {
		const [stdin, stdout, stderr, owner, force] = pipes;
		assert.deepEqual(requirePosixRelayPipes(stdin, stdout, stderr, owner, force), { owner, force });
		for (let index = 0; index < pipes.length; index++) {
			const [input, output, errors, parentLife, forceStop] = pipes.map((pipe, i) => index === i ? null : pipe);
			assert.throws(() => requirePosixRelayPipes(input, output, errors, parentLife, forceStop), /stdio/);
		}
		assert.throws(() => requirePosixRelayPipes(stdin, stdout, stderr, owner, stdout), /stdio/);
		stdout.destroy();
		assert.throws(() => requirePosixRelayPipes(stdin, stdout, stderr, owner, force), /stdio/);
	} finally {
		for (const pipe of pipes) pipe.destroy();
	}
});

test("POSIX supervision uses the host Node or a verified install, never the compiled Pi or a relative runtime", () => {
	const runnable = (path: string, host: boolean) => host ? path : path === "/usr/bin/node" ? "/bin/canonical-node" : undefined;
	assert.equal(choosePosixRelayInterpreter("linux", "/opt/runtime/node", runnable), "/opt/runtime/node");
	assert.equal(choosePosixRelayInterpreter("linux", "/opt/compiled/pi", runnable), "/bin/canonical-node");
	assert.equal(choosePosixRelayInterpreter("linux", "./node", runnable), "/bin/canonical-node");
	assert.equal(choosePosixRelayInterpreter("darwin", undefined, path => path === "/opt/homebrew/bin/node" ? path : undefined), "/opt/homebrew/bin/node");
	assert.throws(() => choosePosixRelayInterpreter("linux", undefined, () => undefined), /trusted local Node/);
	assert.throws(() => choosePosixRelayInterpreter("freebsd", undefined, () => assert.fail("unexpected probe")), /trusted local Node/);
});

test("POSIX PID and drain receipts require the exact supervisor and registered writer", () => {
	assert.equal(readPosixRelayWriter("91", 90), 91);
	for (const invalid of ["", "1", "90", "0091", "91\n", "2147483648"]) {
		assert.throws(() => readPosixRelayWriter(invalid, 90), /PID announcement/);
	}
	const key = "d".repeat(64);
	assert.equal(matchesPosixRelayDrain(`90:91:${key}`, 90, 91, key), true);
	assert.equal(matchesPosixRelayDrain(`90:empty:${key}`, 90, undefined, key), true);
	assert.equal(matchesPosixRelayDrain(`90:empty:${key}`, 90, 91, key), false);
	assert.equal(matchesPosixRelayDrain(`90:91:${key}`, 90, undefined, key), false);
	assert.equal(matchesPosixRelayDrain(`90:91:${key}\n`, 90, 91, key), false);
	assert.equal(matchesPosixRelayDrain(`89:91:${key}`, 90, 91, key), false);
	assert.equal(matchesPosixRelayDrain("90:91", 90, 91, key), false);
	assert.equal(matchesPosixRelayDrain(`90:91:${"c".repeat(64)}`, 90, 91, key), false);
	assert.equal(matchesPosixRelayDrain("", 90, 91, key), false);
});

test("POSIX escalation waits from the actual TERM attempt and never signals an unpinned PID", () => {
	let now = 0;
	const control = new Int32Array(new SharedArrayBuffer(4));
	const calls: Array<[number, string, number]> = [];
	stopPinnedPosixRelayWriter({
		pid: 91, released: true, control, now: () => now, observationMs: 100,
		observeExit: () => { now += 400; return true; },
		closeGate: () => assert.fail("already authorized"),
		signal: (pid: number, signal: string) => {
			if (signal === "SIGTERM") now += 200;
			calls.push([pid, signal, now]);
		},
		pause: () => { now += 25; },
	});
	assert.deepEqual(calls, [[-91, "SIGTERM", 600], [-91, "SIGKILL", 600 + POSIX_RELAY_TERM_GRACE_MS]]);
	assert.equal(posixRelayStopAction({ pinned: false, released: true, writerExited: true, force: true, termAt: 0, now: 10_000 }), undefined);
});

test("POSIX cancellation never opens the gate and bounds escalation to the pinned writer", () => {
	for (const [exits, force, expected] of [
		[true, false, [[0, "close", 0]]],
		[false, false, [[0, "close", 0], [91, "SIGKILL", POSIX_RELAY_TERM_GRACE_MS]]],
		[false, true, [[91, "SIGKILL", 0]]],
	] as const) {
		let now = 0;
		const control = new Int32Array(new SharedArrayBuffer(4));
		Atomics.store(control, 0, STOP | (force ? FORCE : 0));
		const calls: Array<[number, string, number]> = [];
		stopPinnedPosixRelayWriter({
			pid: 91, released: false, control, now: () => now, observationMs: 100,
			observeExit: () => exits && now >= 100,
			closeGate: () => calls.push([0, "close", now]),
			signal: (pid: number, signal: string) => calls.push([pid, signal, now]),
			pause: () => { now += 25; },
		});
		assert.deepEqual(calls, expected);
	}
});

test("POSIX drain proof distinguishes group absence from incomplete platform information", () => {
	const error = (code: string) => () => { throw Object.assign(new Error(), { code }); };
	assert.equal(posixRelayGroupDrained(91, (pgid: number, signal: number) => {
		assert.deepEqual([pgid, signal], [-91, 0]);
		return error("ESRCH")();
	}), true);
	assert.equal(posixRelayGroupDrained(91, error("EPERM")), false);
	assert.equal(posixRelayGroupDrained(91, error("ENOSYS")), false);
	assert.equal(posixRelayGroupDrained(91, () => true), false);
	assert.equal(posixRelayGroupDrained(91, () => false), false);
	assert.equal(posixRelayGroupDrained(1, () => assert.fail("unsafe process group")), false);
});

test("Linux process inspection rejects hidden or masked procfs", () => {
	const mount = "21 1 0:10 / /proc rw,nosuid,nodev,noexec - proc proc rw";
	const other = "22 1 0:11 / /sys ro - sysfs sysfs ro";
	assert.equal(posixProcMountIdentity(`${mount}\n${other}\n`), mount);
	assert.equal(posixProcMountIdentity(`${mount},hidepid=0`), `${mount},hidepid=0`);
	for (const option of ["hidepid=1", "hidepid=2", "hidepid=invisible", "hidepid=ptraceable"]) {
		assert.equal(posixProcMountIdentity(`${mount},${option}`), undefined);
	}
	assert.equal(posixProcMountIdentity(`${mount}\n23 21 0:1 / /proc/91/stat ro - tmpfs tmpfs ro`), undefined);
	assert.equal(posixProcMountIdentity(mount.replace(" / /proc ", " /123 /proc ")), undefined);
});

test("Linux does not mark a zombie thread-group leader as dead while other threads remain", () => {
	const stat = (threads: number) => `91 (a weird ) name\n) Z 90 91 91 ${Array(13).fill(0).join(" ")} ${threads} 0 0`;
	assert.deepEqual(parseLinuxPosixStat(stat(2), 91), { pid: 91, ppid: 90, pgid: 91, sid: 91, zombie: false });
	assert.equal(parseLinuxPosixStat(stat(1), 91)?.zombie, true);
	assert.equal(parseLinuxPosixStat(stat(0), 91), undefined);
	assert.equal(parseLinuxPosixStat(stat(1), 92), undefined);
});

test("release topology requires a live direct supervisor outside the writer's session", () => {
	const rows = new Map<number, PosixProcessRow>([
		[90, { pid: 90, ppid: 5, pgid: 90, sid: 90, zombie: false }],
		[91, { pid: 91, ppid: 90, pgid: 91, sid: 91, zombie: false }],
		[92, { pid: 92, ppid: 91, pgid: 91, sid: 91, zombie: false }],
	]);
	assert.equal(confirmPosixRelayTopology(rows, "posix-v2:91:90", 91), 91);
	assert.equal(confirmPosixRelayTopology(rows, "posix:90", 91), undefined);
	assert.equal(confirmPosixRelayTopology(rows, "posix-v2:91:89", 91), undefined);
	assert.equal(confirmPosixRelayTopology(rows, "posix-v2:91:90", 92), undefined);
	const supervisor = rows.get(90)!;
	rows.set(90, { ...supervisor, zombie: true });
	assert.equal(confirmPosixRelayTopology(rows, "posix-v2:91:90", 91), undefined);
	rows.set(90, supervisor);
	rows.set(92, { pid: 92, ppid: 91, pgid: 91, sid: 92, zombie: false });
	assert.equal(confirmPosixRelayTopology(rows, "posix-v2:91:90", 91), undefined);
});
