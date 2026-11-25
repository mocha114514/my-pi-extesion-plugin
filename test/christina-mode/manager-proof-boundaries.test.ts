import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { COMPACT_COMMAND } from "../../mpep/christina-mode/worker/manager-compact.ts";
import { RELEASE_COMMAND, RELEASE_CAPABILITY } from "../../mpep/christina-mode/worker/release-guard.ts";
import { META_FILE, CHRISTINA_COMPACT_PREFIX, type WorkerMeta } from "../../mpep/christina-mode/worker/types.ts";
import { ChristinaRpcClient, RpcDeliveryUnknownError, type RpcUIResponder } from "../../mpep/christina-mode/rpc-client.ts";

/** Exercise the manager's commit boundaries without starting, signalling or probing an OS process. */
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "christina-proof-boundary-"));
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
		rmSync(root, { recursive: true, force: true });
	});
	const worker = new ChristinaWorkerManager("main", "main", root, root, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", false, false, { onWakeup() {}, onStateChange() {} });
	const core = worker as unknown as {
		meta: WorkerMeta;
		client: ChristinaRpcClient;
		retiringClient?: ChristinaRpcClient;
		status: string;
		dirLock: {
			verifyCurrentOwnership(): { ok: boolean };
			updateLockWorkerPid(pid: number | undefined): boolean;
		};
		handleUIRequest(client: ChristinaRpcClient, event: Record<string, unknown>, respond: RpcUIResponder): boolean;
	};
	core.status = "idle";
	return { worker, core };
}

test("release cannot turn a disappeared verified file into a lazy session", async t => {
	const { worker, core } = fixture(t);
	mkdirSync(worker.dir, { recursive: true });
	const id = core.meta.sessionId;
	const saved = join(worker.dir, `${id}.jsonl`);
	core.meta.sessionFile = saved;
	const metadata = join(worker.dir, META_FILE);
	writeFileSync(metadata, JSON.stringify(core.meta));
	const sent: string[] = [];
	core.client = {
		alive: true,
		hasExited: () => false,
		hasOutstandingRemoteCommands: () => false,
		hasOutstandingRemoteRequests: () => false,
		async sendWithTimeout({ type }: { type: string }) {
			sent.push(type);
			if (type === "get_commands") return { commands: [{ name: RELEASE_COMMAND, source: "extension", description: RELEASE_CAPABILITY }] };
			if (type === "get_state") return { sessionId: id, sessionFile: saved, isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
			assert.fail(`Unexpected dispatch: ${type}`);
		},
	} as unknown as ChristinaRpcClient;
	core.dirLock.verifyCurrentOwnership = () => ({ ok: true });
	await assert.rejects(worker.releaseIdle(), /verified worker transcript is missing/i);
	assert.deepEqual(sent, ["get_commands", "get_state"]);
	assert.equal(JSON.parse(readFileSync(metadata, "utf8")).sessionFile, saved);
	assert.equal(core.meta.sessionFile, saved);
});

test("cancelling a stats wait cannot change a confirmed successful compaction", async t => {
	const { worker, core } = fixture(t);
	const cancellation = new AbortController();
	const refresh = Promise.withResolvers<Record<string, unknown>>();
	const sampling = Promise.withResolvers<void>();
	const client = core.client = new ChristinaRpcClient(worker.dir, []);
	client.alive = true;
	client.hasExited = () => false;
	client.getCommands = async () => ({ commands: [{ name: COMPACT_COMMAND, source: "extension" }] });
	client.prompt = async command => {
		const nonce = command.split(" ")[1];
		core.handleUIRequest(client, { method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` }, async () => false);
		return { disposition: "handled" };
	};
	client.getState = () => { sampling.resolve(); return refresh.promise; };
	client.getSessionStats = async () => ({});
	const result = worker.control("compact", cancellation.signal);
	await sampling.promise;
	cancellation.abort();
	try { assert.match(await result, /compaction completed/); }
	finally { refresh.resolve({}); }
});

test("a delayed stop confirmation retires only the old client's pending compaction", async t => {
	const { worker, core } = fixture(t);
	const compactClient = () => {
		const client = new ChristinaRpcClient(worker.dir, []);
		const requested = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Record<string, unknown>>();
		client.alive = true;
		client.getCommands = async () => ({ commands: [{ name: COMPACT_COMMAND, source: "extension" }] });
		client.prompt = () => { requested.resolve(); return reply.promise; };
		return { client, requested, reply };
	};
	const old = compactClient();
	core.client = old.client;
	let confirmedDead = false;
	old.client.isProcessConfirmedDead = () => confirmedDead;
	old.client.gracefulStop = async () => {
		old.client.alive = false;
		old.reply.reject(new RpcDeliveryUnknownError("Disconnected before compaction was confirmed"));
	};
	let drain: (() => void) | undefined;
	const listeners = new Set<() => void>();
	old.client.onProcessExit = callback => {
		drain = callback;
		listeners.add(callback);
		return () => { listeners.delete(callback); };
	};
	const leaseWrites: Array<number | undefined> = [];
	core.dirLock.updateLockWorkerPid = pid => { leaseWrites.push(pid); return true; };

	const compact = assert.rejects(worker.control("compact"), /compaction outcome is unknown/);
	await old.requested.promise;
	await assert.rejects(worker.control("restart"), /refusing to spawn a second writer/);
	await compact;
	assert.equal(core.retiringClient, old.client);
	assert.equal(worker.getSnapshot().physicalAlive, true);
	assert.deepEqual(worker.getSnapshot().compaction, { pending: true });
	assert.deepEqual(leaseWrites, []);
	assert.equal(listeners.size, 1);
	assert.ok(drain);

	confirmedDead = true;
	drain();
	assert.equal(core.retiringClient, undefined);
	assert.equal(worker.getSnapshot().physicalAlive, false);
	assert.deepEqual(worker.getSnapshot().compaction, {
		pending: false, lastOutcome: "unknown: Worker stopped before compaction was confirmed.",
	});
	assert.deepEqual(leaseWrites, [undefined]);
	assert.equal(listeners.size, 0);

	const replacement = compactClient();
	core.client = replacement.client;
	core.status = "idle";
	const cancellation = new AbortController();
	const next = assert.rejects(worker.control("compact", cancellation.signal), /compaction outcome is unknown/);
	await replacement.requested.promise;
	try {
		const before = worker.getSnapshot().compaction;
		assert.equal(before?.pending, true);
		drain(); // Simulate a delivery already captured before the listener detached.
		assert.deepEqual(worker.getSnapshot().compaction, before);
		assert.equal(core.client, replacement.client);
		assert.deepEqual(leaseWrites, [undefined]);
	} finally {
		cancellation.abort();
		replacement.reply.reject(new RpcDeliveryUnknownError("Test cleanup"));
		await next;
	}
});
