import assert from "node:assert/strict";
import { basename, dirname, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
	choosePosixChristinaInterpreter,
	encodePosixChristinaBootstrap,
	encodePosixChristinaHandshake,
	matchesPosixChristinaDrain,
	posixChristinaTempPrefix,
	readPosixChristinaWriter,
	requirePosixChristinaPipes,
} from "../../mpep/christina-mode/process-posix-control-v3.ts";
import { FORCE, STOP, stopPinnedPosixChristinaWriter } from "../../mpep/christina-mode/process-posix-guardian-pin.mjs";
import { POSIX_CHRISTINA_TERM_GRACE_MS, POSIX_CHRISTINA_UNKNOWN_GRACE_MS, inspectPosixChristinaGroup, posixChristinaStopAction } from "../../mpep/christina-mode/process-posix-proof.mjs";
import {
	confirmPosixChristinaTopology,
	parseLinuxPosixStat,
	posixProcMountIdentity,
	type PosixProcessRow,
} from "../../mpep/christina-mode/process-posix-table.mjs";

test("POSIX bootstrap isolates writer arguments and preloads from the supervisor environment", () => {
	const env = { NODE_OPTIONS: "--require=/writer/preload", MPEP_CHRISTINA_PROCESS_SCOPE: "forged", MPEP_CHRISTINA_POSIX_NODE_OPTIONS: "obsolete" };
	const spec = { cwd: "/christina/workdir", command: "/pi", args: ["--fixture", "embedded\nnewline"], env };
	const dir = resolve("relative", "receipt");
	const receiptKey = "a".repeat(64);
	const header = encodePosixChristinaHandshake(dir, receiptKey).toString();
	const data = encodePosixChristinaBootstrap(spec);
	assert.equal(header.split("\n").length, 2);
	assert.deepEqual(JSON.parse(header), { dir, receiptKey });
	assert.equal(data.split("\n").length, 2, "only the final newline can frame a control message");
	assert.deepEqual(JSON.parse(data), { command: spec.command, args: spec.args, env: { NODE_OPTIONS: env.NODE_OPTIONS } });
	assert.equal(env.MPEP_CHRISTINA_PROCESS_SCOPE, "forged", "encoding cannot alter the host or writer's source environment");

	const prefix = posixChristinaTempPrefix("relative-tmp");
	assert.equal(dirname(prefix), resolve("relative-tmp"));
	assert.equal(basename(prefix), "mpep-christina-group-");
});

test("POSIX supervision rejects missing/aliased pipes and never interprets a Bun binary as a script runner", () => {
	const pipes = Array.from({ length: 5 }, () => new PassThrough());
	try {
		const [stdin, stdout, stderr, owner, force] = pipes;
		assert.deepEqual(requirePosixChristinaPipes(stdin, stdout, stderr, owner, force), { owner, force });
		for (let index = 0; index < pipes.length; index++) {
			const [input, output, errors, parentLife, forceStop] = pipes.map((pipe, i) => index === i ? null : pipe);
			assert.throws(() => requirePosixChristinaPipes(input, output, errors, parentLife, forceStop), /stdio/);
		}
		assert.throws(() => requirePosixChristinaPipes(stdin, stdout, stderr, owner, stdout), /stdio/);
		stdout.destroy();
		assert.throws(() => requirePosixChristinaPipes(stdin, stdout, stderr, owner, force), /stdio/);
	} finally {
		for (const pipe of pipes) pipe.destroy();
	}
});

test("POSIX supervision uses the host Node or a verified install, never the compiled Pi or a relative runtime", () => {
	const runnable = (path: string) => path === "/opt/runtime/node" ? path : path === "/usr/bin/node" ? "/bin/canonical-node" : undefined;
	assert.equal(choosePosixChristinaInterpreter("linux", "/opt/runtime/node", runnable), "/opt/runtime/node");
	assert.equal(choosePosixChristinaInterpreter("linux", "/opt/compiled/pi", runnable), "/bin/canonical-node");
	assert.equal(choosePosixChristinaInterpreter("linux", "./node", runnable), "/bin/canonical-node");
	assert.equal(choosePosixChristinaInterpreter("darwin", undefined, path => path === "/opt/homebrew/bin/node" ? path : undefined), "/opt/homebrew/bin/node");
	assert.throws(() => choosePosixChristinaInterpreter("linux", undefined, () => undefined), /trusted local Node/);
	assert.throws(() => choosePosixChristinaInterpreter("freebsd", undefined, () => assert.fail("unexpected probe")), /trusted local Node/);
});

test("POSIX PID and drain receipts require the exact supervisor and registered writer", () => {
	assert.equal(readPosixChristinaWriter("91", 90), 91);
	for (const invalid of ["", "1", "90", "0091", "91\n", "2147483648"]) {
		assert.throws(() => readPosixChristinaWriter(invalid, 90), /PID announcement/);
	}
	const key = "d".repeat(64);
	assert.equal(matchesPosixChristinaDrain(`90:91:${key}`, 90, 91, key), true);
	assert.equal(matchesPosixChristinaDrain(`90:empty:${key}`, 90, undefined, key), true);
	assert.equal(matchesPosixChristinaDrain(`90:empty:${key}`, 90, 91, key), false);
	assert.equal(matchesPosixChristinaDrain(`90:91:${key}`, 90, undefined, key), false);
	assert.equal(matchesPosixChristinaDrain(`90:91:${key}\n`, 90, 91, key), false);
	assert.equal(matchesPosixChristinaDrain(`89:91:${key}`, 90, 91, key), false);
	assert.equal(matchesPosixChristinaDrain("90:91", 90, 91, key), false);
	assert.equal(matchesPosixChristinaDrain(`90:91:${"c".repeat(64)}`, 90, 91, key), false);
	assert.equal(matchesPosixChristinaDrain("", 90, 91, key), false);
});

test("POSIX escalation waits from the actual TERM attempt and never signals an unpinned PID", () => {
	let now = 0;
	const control = new Int32Array(new SharedArrayBuffer(4));
	const calls: Array<[number, string, number]> = [];
	stopPinnedPosixChristinaWriter({
		pid: 91, released: true, control, now: () => now, observationMs: 100,
		observeExit: () => { now += 400; return "exited"; },
		closeGate: () => assert.fail("already authorized"),
		signal: (pid: number, signal: string) => {
			if (signal === "SIGTERM") now += 200;
			calls.push([pid, signal, now]);
		},
		pause: () => { now += 25; },
	});
	assert.deepEqual(calls, [[-91, "SIGTERM", 600], [-91, "SIGKILL", 600 + POSIX_CHRISTINA_TERM_GRACE_MS]]);
	assert.equal(posixChristinaStopAction({ pinned: false, released: true, writerExited: true, force: true, termAt: 0, now: 10_000 }), undefined);
});

test("POSIX cancellation never opens the gate and bounds escalation to the pinned writer", () => {
	for (const [exits, force, expected] of [
		[true, false, [[0, "close", 0]]],
		[false, false, [[0, "close", 0], [91, "SIGKILL", POSIX_CHRISTINA_TERM_GRACE_MS]]],
		[false, true, [[91, "SIGKILL", 0]]],
	] as const) {
		let now = 0;
		const control = new Int32Array(new SharedArrayBuffer(4));
		Atomics.store(control, 0, STOP | (force ? FORCE : 0));
		const calls: Array<[number, string, number]> = [];
		stopPinnedPosixChristinaWriter({
			pid: 91, released: false, control, now: () => now, observationMs: 100,
			observeExit: () => exits && now >= 100 ? "exited" : "live",
			closeGate: () => calls.push([0, "close", now]),
			signal: (pid: number, signal: string) => calls.push([pid, signal, now]),
			pause: () => { now += 25; },
		});
		assert.deepEqual(calls, expected);
	}
});

test("POSIX supervision tolerates a transient unknown but bounds a persistent one while pinned", () => {
	let now = 0;
	const calls: Array<[number, string, number]> = [];
	stopPinnedPosixChristinaWriter({
		pid: 91, released: true, control: new Int32Array(new SharedArrayBuffer(4)),
		observeExit: () => now === 200 ? "live" : "unknown",
		observationMs: 100, now: () => now,
		closeGate: () => assert.fail("already authorized"),
		signal: (pid: number, signal: string) => calls.push([pid, signal, now]),
		pause: () => { now += 25; },
	});
	const stopping = 300 + POSIX_CHRISTINA_UNKNOWN_GRACE_MS;
	assert.deepEqual(calls, [[-91, "SIGTERM", stopping], [-91, "SIGKILL", stopping + POSIX_CHRISTINA_TERM_GRACE_MS]]);
});

test("POSIX drain proof distinguishes group absence from incomplete platform information", () => {
	const error = (code: string) => () => { throw Object.assign(new Error(), { code }); };
	assert.equal(inspectPosixChristinaGroup(91, (pgid: number, signal: number) => {
		assert.deepEqual([pgid, signal], [-91, 0]);
		return error("ESRCH")();
	}), "absent");
	assert.equal(inspectPosixChristinaGroup(91, error("EPERM")), "unknown");
	assert.equal(inspectPosixChristinaGroup(91, error("ENOSYS")), "unknown");
	assert.equal(inspectPosixChristinaGroup(91, () => true), "present");
	assert.equal(inspectPosixChristinaGroup(91, () => false), "unknown");
	assert.equal(inspectPosixChristinaGroup(1, () => assert.fail("unsafe process group")), "unknown");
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
	assert.equal(confirmPosixChristinaTopology(rows, "posix-v2:91:90", 91), 91);
	assert.equal(confirmPosixChristinaTopology(rows, "posix:90", 91), undefined);
	assert.equal(confirmPosixChristinaTopology(rows, "posix-v2:91:89", 91), undefined);
	assert.equal(confirmPosixChristinaTopology(rows, "posix-v2:91:90", 92), undefined);
	const supervisor = rows.get(90)!;
	rows.set(90, { ...supervisor, zombie: true });
	assert.equal(confirmPosixChristinaTopology(rows, "posix-v2:91:90", 91), undefined);
	rows.set(90, supervisor);
	rows.set(92, { pid: 92, ppid: 91, pgid: 91, sid: 92, zombie: false });
	assert.equal(confirmPosixChristinaTopology(rows, "posix-v2:91:90", 91), undefined);
});
