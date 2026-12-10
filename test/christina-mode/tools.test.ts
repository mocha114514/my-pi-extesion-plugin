import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { FleetSession } from "../../mpep/christina-mode/fleet-session.ts";
import {
	CHRISTINA_PROTOCOL_SOURCE,
	CHRISTINA_PROTOCOL_VERSION,
	type ChristinaToolErrorEnvelope,
	type ChristinaToolSuccessEnvelope,
} from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRoster, ChristinaWorkerStartError } from "../../mpep/christina-mode/roster.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import type { ChristinaRosterRow } from "../../mpep/christina-mode/roster-types.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import type { ChristinaWorkerManager, WorkerSnapshot } from "../../mpep/christina-mode/worker/index.ts";
import { WorkerApprovalBroker, type WorkerApprovalDelivery } from "../../mpep/christina-mode/worker/approvals.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/unread-events.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const ctx = {} as ExtensionToolContext;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
type WorkerStub = Partial<Pick<ChristinaWorkerManager,
	"sendInstruction" | "getSnapshot" | "fetchTree" |
	"control" | "navigate" | "readNavigationReceipt" | "listApprovals" | "readApprovalDetail" | "decideInspectedApproval"
>> & { listApprovalDeliveries?(): WorkerApprovalDelivery[] };
const TOOL_NAMES = ["christina_worker", "christina_send", "christina_status", "christina_control", "christina_approval"];

function snapshot(status: WorkerSnapshot["status"] = "idle"): WorkerSnapshot {
	return {
		status,
		alive: status !== "crashed",
		physicalAlive: status !== "crashed",
		sessionId: "private-session",
		cwd: "/private-workspace",
		contextTokens: null,
		turns: 0,
		silenceSeconds: 0,
		stallTimeoutSeconds: 0,
		finalOutput: "private final output",
		recentItems: [{ type: "text", text: "private recent activity" }],
		pendingApprovals: [],
	};
}

function fixture(options: {
	active?: boolean;
	rows?: ChristinaRosterRow[];
	workers?: Record<string, WorkerStub>;
	manage?: ChristinaToolsHost["manage"];
	getLaunchOptions?: ChristinaToolsHost["getLaunchOptions"];
	getRow?: ChristinaToolsHost["getRow"];
	useWorker?: ChristinaToolsHost["useWorker"];
	recover?: ChristinaToolsHost["recover"];
	listUnreadPage?: ChristinaToolsHost["listUnreadPage"];
	consumeUnread?: ChristinaToolsHost["consumeUnread"];
	getOutput?: ChristinaToolsHost["getOutput"];
	getLatestOutput?: ChristinaToolsHost["getLatestOutput"];
} = {}) {
	const registrations: Array<RegisteredTool & { exposure?: string }> = [];
	const lookups: string[] = [];
	const leased = new Set<string>();
	const rows = options.rows ?? [];
	const pi = { registerTool: (tool: RegisteredTool) => registrations.push(tool) } as unknown as ExtensionAPI;
	const host: ChristinaToolsHost = {
		isActive: () => options.active ?? true,
		getRow(context, workerId) {
			assert.equal(context, ctx);
			lookups.push(`row:${workerId}`);
			if (options.getRow) return options.getRow(context, workerId);
			const row = rows.find((entry) => entry.workerId === workerId);
			if (!row) throw new Error("Unknown worker.");
			return row;
		},
		async useWorker(context, workerId, operation) {
			assert.equal(context, ctx);
			lookups.push(`lease:${workerId}`);
			if (options.useWorker) return options.useWorker(context, workerId, operation);
			if (rows.some((row) => row.workerId === workerId && row.state === "released")) {
				throw new Error("Worker is released; wake it first.");
			}
			const worker = options.workers?.[workerId];
			if (!worker) throw new Error("Unknown worker.");
			leased.add(workerId);
			try {
				return await operation(worker as ChristinaWorkerManager);
			} finally {
				leased.delete(workerId);
			}
		},
		async recover(context, workerId, action, signal) {
			assert.equal(context, ctx);
			lookups.push(`recover:${workerId}:${action}`);
			if (rows.some((row) => row.workerId === workerId && row.state === "released")) {
				throw new Error("Worker is released; wake it first.");
			}
			assert.ok(options.recover, "Unexpected spawning recovery");
			return options.recover(context, workerId, action, signal);
		},
		listUnreadPage: options.listUnreadPage,
		consumeUnread: options.consumeUnread,
		getOutput: options.getOutput,
		getLatestOutput: options.getLatestOutput,
		getLaunchOptions: options.getLaunchOptions,
		manage: options.manage ?? (async (context, action) => {
			assert.equal(context, ctx);
			assert.equal(action, "list");
			return { workers: rows, aliveCount: rows.filter(({ state }) => state === "live").length, limit: 3 };
		}),
	};
	const controller = registerChristinaTools(pi, host);
	const tool = (name: string) => {
		const definition = registrations.findLast((entry) => entry.name === name);
		assert.ok(definition, `Missing ${name}`);
		return definition;
	};
	const execute = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
		tool(name).execute("call", args, signal, undefined, ctx);
	return { controller, registrations, lookups, leased, tool, execute };
}

function textOf(result: Awaited<ReturnType<RegisteredTool["execute"]>>) {
	assert.equal(result.content.length, 1, "Plan A tool results must emit exactly one text content block");
	const first = result.content[0];
	assert.equal(first?.type, "text");
	return first.text;
}

function parseSuccess<TData = Record<string, any>>(
	result: Awaited<ReturnType<RegisteredTool["execute"]>>,
): ChristinaToolSuccessEnvelope<TData> {
	const raw = textOf(result);
	const parsed = JSON.parse(raw) as ChristinaToolSuccessEnvelope<TData>;
	assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
	assert.equal(parsed.source, CHRISTINA_PROTOCOL_SOURCE);
	assert.equal(parsed.kind, "tool_result");
	assert.equal(parsed.ok, true);
	return parsed;
}

async function expectToolError(
	promise: Promise<unknown>,
	expected: { tool?: string; workerId?: string; code?: string; message: RegExp },
): Promise<ChristinaToolErrorEnvelope> {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof Error, `Expected promise to reject with Error, got ${String(caught)}`);
	const parsed = JSON.parse(caught.message) as ChristinaToolErrorEnvelope;
	assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
	assert.equal(parsed.source, CHRISTINA_PROTOCOL_SOURCE);
	assert.equal(parsed.kind, "tool_error");
	assert.equal(parsed.ok, false);
	if (expected.tool !== undefined) assert.equal(parsed.tool, expected.tool);
	if (expected.workerId !== undefined) assert.equal(parsed.workerId, expected.workerId);
	if (expected.code !== undefined) assert.equal(parsed.error.code, expected.code);
	assert.match(parsed.error.message, expected.message);
	return parsed;
}

test("registers five tools and switches Pi 1.8 exposure without duplicate registrations", () => {
	const { controller, registrations } = fixture();
	assert.deepEqual(registrations.map(({ name }) => name), TOOL_NAMES);
	for (const tool of registrations) {
		assert.equal(tool.exposure, "hidden");
		const schema = tool.parameters as { additionalProperties?: boolean; required?: string[] };
		assert.equal(schema.additionalProperties, false);
		assert.equal(schema.required?.includes("workerId"), tool.name !== "christina_worker");
		assert.ok(tool.renderCall);
		assert.ok(tool.renderResult);
	}
	controller.setExposure("direct");
	controller.setExposure("direct");
	controller.setExposure("hidden");
	assert.deepEqual(registrations.map(({ exposure }) => exposure), [
		...TOOL_NAMES.map(() => "hidden"),
		...TOOL_NAMES.map(() => "direct"),
		...TOOL_NAMES.map(() => "hidden"),
	]);
});

test("lists compact roster status and forwards create/release/wake with the right target", async () => {
	const rows: ChristinaRosterRow[] = [
		{ workerId: "w1", state: "live", snapshot: snapshot("running") },
		{ workerId: "w2", state: "released" },
		{ workerId: "w3", state: "crashed", snapshot: snapshot("crashed") },
	];
	const calls: unknown[][] = [];
	const signal = new AbortController().signal;
	const { execute, tool } = fixture({ rows, manage: async (context, action, workerId, receivedSignal, _overrides, name) => {
		assert.equal(context, ctx);
		calls.push([action, workerId, receivedSignal, name]);
		const target = action === "create" ? "w4" : workerId;
		const row = rows.find((entry) => entry.workerId === target);
		if (action === "create") rows.push({ workerId: "w4", name, state: "live", snapshot: snapshot() });
		if (action === "release" && row) row.state = "released";
		if (action === "wake" && row) row.state = "live";
		return { workers: rows, aliveCount: rows.filter(({ state }) => state === "live").length, limit: 3, workerId: target };
	} });

	const list = await execute("christina_worker", { action: "list" });
	assert.deepEqual(list.details, {
		action: "list",
		workers: [
			{ workerId: "w1", state: "live", status: "running" },
			{ workerId: "w2", state: "released" },
			{ workerId: "w3", state: "crashed", status: "crashed" },
		],
		aliveCount: 1,
		limit: 3,
	});
	const listJson = parseSuccess(list);
	assert.equal(listJson.tool, "christina_worker");
	assert.equal(listJson.action, "list");
	assert.equal(listJson.trust, "plugin_data");
	assert.equal(listJson.data.aliveCount, 1);
	assert.equal(listJson.data.limit, 3);
	assert.deepEqual(listJson.data.workers, [
		{ workerId: "w1", state: "live", status: "running" },
		{ workerId: "w2", state: "released" },
		{ workerId: "w3", state: "crashed", status: "crashed" },
	]);
	assert.doesNotMatch(textOf(list), /private/);

	const createArgs = { action: "create", name: " Mei " };
	const renderer = tool("christina_worker");
	type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Parameters<CallRenderer>[1];
	const renderContext = { state: {} } as Parameters<CallRenderer>[2];
	const title = renderer.renderCall!(createArgs, theme, renderContext);
	assert.match(title.render(80).join("\n"), /\[Mei · create\]/);
	const created = await execute("christina_worker", createArgs);
	assert.deepEqual(created.details, { workerId: "w4", name: "Mei", action: "create", aliveCount: 2, limit: 3 });
	const createdJson = parseSuccess(created);
	assert.equal(createdJson.workerId, "w4");
	assert.equal(createdJson.name, "Mei");
	assert.equal(createdJson.action, "create");
	assert.deepEqual(createdJson.data.worker, { workerId: "w4", name: "Mei", state: "live", status: "idle" });
	const collapsed = renderer.renderResult!(created, { expanded: false, isPartial: false }, theme, renderContext);
	assert.match(collapsed.render(80).join("\n"), /^Mei \(w4\)/);
	assert.match(title.render(80).join("\n"), /\[Mei \(w4\) · create\]/);
	const expanded = renderer.renderResult!(created, { expanded: true, isPartial: false }, theme, renderContext);
	assert.equal(expanded.render(2000).join("\n").trimEnd(), textOf(created));
	const relisted = parseSuccess(await execute("christina_worker", { action: "list" }));
	assert.equal(relisted.data.workers.find((row: ChristinaRosterRow) => row.workerId === "w4").name, "Mei");
	assert.equal(Object.hasOwn(relisted.data.workers[0], "name"), false);

	const released = await execute("christina_worker", { action: "release", workerId: " w1 " }, signal);
	const releasedJson = parseSuccess(released);
	assert.equal(releasedJson.workerId, "w1");
	assert.equal(releasedJson.action, "release");
	assert.equal(releasedJson.data.worker.state, "released");
	assert.match(releasedJson.data.guidance, /saved session is archived/);
	assert.deepEqual(releasedJson.data.nextAction, { tool: "christina_worker", args: { action: "wake", workerId: "w1" } });

	const woken = await execute("christina_worker", { action: "wake", workerId: "w2" });
	const wokenJson = parseSuccess(woken);
	assert.equal(wokenJson.workerId, "w2");
	assert.equal(wokenJson.action, "wake");
	assert.equal(wokenJson.data.worker.state, "live");
	assert.deepEqual(calls, [
		["list", undefined, undefined, undefined], ["create", undefined, undefined, "Mei"],
		["list", undefined, undefined, undefined], ["release", "w1", signal, undefined], ["wake", "w2", undefined, undefined],
	]);
});

test("uses roster status and delegates restart and reset to capacity-checked recovery without leasing", async () => {
	const failed: ChristinaRosterRow = { workerId: "w2", state: "crashed", snapshot: snapshot("crashed") };
	const signal = new AbortController().signal;
	const { execute, lookups } = fixture({
		rows: [{ workerId: "w1", state: "released", snapshot: snapshot("running") }, failed],
		recover: async (_context, workerId, action, receivedSignal) => {
			assert.equal(workerId, "w2");
			assert.equal(receivedSignal, signal);
			if (action === "reset") throw new Error("Worker process limit reached.");
			// A crashed worker may have no leaseable manager until recovery succeeds.
			failed.state = "live";
			failed.snapshot = snapshot();
			return "Worker restarted.";
		},
	});
	const archived = await execute("christina_status", { workerId: "w1" });
	assert.deepEqual(archived.details, { workerId: "w1", view: "summary", state: "released" });
	const archivedJson = parseSuccess(archived);
	assert.equal(archivedJson.workerId, "w1");
	assert.equal(archivedJson.view, "summary");
	assert.equal(archivedJson.data.rosterState, "released");
	assert.match(archivedJson.data.guidance, /No live process/);
	assert.deepEqual(archivedJson.data.nextAction, { tool: "christina_worker", args: { action: "wake", workerId: "w1" } });
	assert.equal(archivedJson.data.snapshot, undefined);
	assert.doesNotMatch(textOf(archived), /process_alive|private/);
	assert.deepEqual(lookups, ["row:w1"]);
	await expectToolError(execute("christina_status", { workerId: "w1", view: "latest" }), {
		tool: "christina_status", workerId: "w1", code: "invalid_arguments", message: /Unknown christina_status view/,
	});
	await expectToolError(execute("christina_control", { workerId: "w1", action: "restart" }), {
		tool: "christina_control", workerId: "w1", message: /released/,
	});

	const crashed = await execute("christina_status", { workerId: "w2" });
	const crashedJson = parseSuccess(crashed);
	assert.equal(crashedJson.data.rosterState, "crashed");
	assert.deepEqual(crashedJson.data.nextAction, { tool: "christina_control", args: { action: "restart", workerId: "w2" } });
	assert.equal(crashedJson.data.snapshot.status, "crashed");
	assert.equal(crashedJson.data.snapshot.connection, "no_live_process");

	const restarted = await execute("christina_control", { workerId: "w2", action: "restart" }, signal);
	assert.deepEqual(restarted.details, { workerId: "w2", action: "restart", status: "idle" });
	const restartedJson = parseSuccess(restarted);
	assert.equal(restartedJson.workerId, "w2");
	assert.equal(restartedJson.data.message, "Worker restarted.");
	await expectToolError(execute("christina_control", { workerId: "w2", action: "reset" }, signal), {
		tool: "christina_control", workerId: "w2", message: /Worker process limit reached/,
	});
	assert.deepEqual(lookups, [
		"row:w1", "row:w1", "recover:w1:restart", "row:w1",
		"row:w2", "recover:w2:restart", "row:w2", "recover:w2:reset", "row:w2",
	]);
});

test("leases the worker for send, inspection, and normal control while preserving result attribution", async () => {
	const signal = new AbortController().signal;
	const { execute, tool, lookups, leased } = fixture({ rows: [{ workerId: "w8", name: "Mei", state: "live" }], workers: {
		w8: {
			getSnapshot: () => {
				assert.ok(leased.has("w8"));
				return snapshot("running");
			},
			sendInstruction: async (...args) => {
				assert.deepEqual(args, ["continue", "followUp", signal]);
				await Promise.resolve();
				assert.ok(leased.has("w8"));
				return "Queued.";
			},
			control: async (...args) => {
				assert.deepEqual(args, ["abort_retry", signal]);
				return "Retry aborted.";
			},
			fetchTree: async (receivedSignal) => {
				assert.equal(receivedSignal, signal);
				return {
					tree: [{ entry: { id: "entry", type: "message", message: { role: "user", content: "fixture message body" } }, children: [] }],
					leafId: "entry",
					sessionId: "s8",
					instanceId: "instance-8",
				};
			},
		},
		w9: { navigate: async (request, receivedSignal) => {
			assert.deepEqual(request, { targetId: "entry", expectedSessionId: "s9", expectedInstanceId: "instance-9", summarize: true });
			assert.equal(receivedSignal, signal);
			return { outcome: "navigated", targetId: "entry", sessionId: "s9", newLeafId: "summary", summary: { id: "summary", text: "branch text" } };
		} },
	} });
	const args = { workerId: "w8", message: "continue", mode: "followUp" };
	const sent = await execute("christina_send", args, signal);
	assert.deepEqual(sent.details, { workerId: "w8", name: "Mei", mode: "followUp", status: "running" });
	const sentJson = parseSuccess(sent);
	assert.equal(sentJson.tool, "christina_send");
	assert.equal(sentJson.workerId, "w8");
	assert.equal(sentJson.name, "Mei");
	assert.equal(sentJson.data.mode, "followUp");
	assert.equal(sentJson.data.status, "running");
	assert.equal(sentJson.data.message, "Queued.");

	const sendTool = tool("christina_send");
	type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Parameters<CallRenderer>[1];
	const callContext = {} as Parameters<CallRenderer>[2];
	assert.match(sendTool.renderCall!(args, theme, callContext).render(80).join("\n"), /christina_send.*w8.*followUp.*continue/);
	assert.match(sendTool.renderResult!(sent, { expanded: false, isPartial: false }, theme, callContext).render(80).join("\n"), /"workerId":"w8"/);

	const tree = await execute("christina_status", { workerId: "w8", view: "tree", includeTools: true }, signal);
	assert.deepEqual(tree.details, { workerId: "w8", name: "Mei", view: "tree", sessionId: "s8", instanceId: "instance-8", leafId: "entry" });
	const treeJson = parseSuccess(tree);
	assert.equal(treeJson.trust, "untrusted_worker_data");
	assert.equal(treeJson.name, "Mei");
	assert.equal(treeJson.data.sessionId, "s8");
	assert.equal(treeJson.data.instanceId, "instance-8");
	assert.equal(treeJson.data.entries[0].entryId, "entry");
	assert.equal(treeJson.data.entries[0].preview, "fixture message body");

	const node = await execute("christina_status", { workerId: "w8", view: "node", entryId: "entry" }, signal);
	assert.deepEqual(node.details, { workerId: "w8", name: "Mei", view: "node", entryId: "entry", sessionId: "s8" });
	const nodeJson = parseSuccess(node);
	assert.equal(nodeJson.trust, "untrusted_worker_data");
	assert.equal(nodeJson.data.found, true);
	assert.match(nodeJson.data.content, /le: user\n\nfixture message body/);

	const missing = await execute("christina_status", { workerId: "w8", view: "node", entryId: "missing" }, signal);
	const missingJson = parseSuccess(missing);
	assert.equal(missingJson.data.found, false);
	assert.equal(missingJson.data.entryId, "missing");
	assert.deepEqual(missingJson.data.nextAction, { tool: "christina_status", args: { workerId: "w8", view: "tree" } });

	const nav = await execute("christina_control", {
		workerId: "w9", action: "navigate", targetId: "entry", expectedSessionId: "s9", expectedInstanceId: "instance-9", summarize: true,
	}, signal);
	const navJson = parseSuccess(nav);
	assert.equal(navJson.workerId, "w9");
	assert.equal(navJson.trust, "untrusted_worker_data");
	assert.equal(navJson.data.outcome, "navigated");
	assert.deepEqual(navJson.data.untrustedBranchSummary, {
		id: "summary",
		trust: "untrusted_worker_data",
		text: "branch text", totalLength: 11, truncated: false,
	});
	assert.deepEqual(nav.details, {
		workerId: "w9", action: "navigate", outcome: "navigated", targetId: "entry",
		sessionId: "s9", newLeafId: "summary", summaryId: "summary", instanceId: "instance-9",
	});

	const stopped = await execute("christina_control", { workerId: "w8", action: "abort_retry" }, signal);
	assert.deepEqual(stopped.details, { workerId: "w8", name: "Mei", action: "abort_retry", status: "running" });
	assert.equal(parseSuccess(stopped).data.message, "Retry aborted.");
	assert.deepEqual(lookups.filter(lookup => lookup.startsWith("lease:")), ["lease:w8", "lease:w8", "lease:w8", "lease:w8", "lease:w9", "lease:w8"]);
	assert.equal(leased.size, 0);
});

test("the new christina_send rejects reserved commands before leasing a retained old manager", async () => {
	const received: string[] = [];
	const oldManager = {
		async startReady() {},
		hasLiveProcess: () => true,
		getSnapshot: () => snapshot(),
		async sendInstruction(message: string) { received.push(message); return "Dispatched by predecessor."; },
	} as unknown as ChristinaWorkerManager;
	const roster = new ChristinaRoster({ ids: () => ["w1"], allocate: () => assert.fail("Unexpected allocation") }, () => oldManager, () => {});
	await roster.manage("wake", "w1");
	ChristinaRoster.adopt(roster, () => assert.fail("Old manager must be retained"));
	assert.equal(roster.getWorker("w1"), oldManager);
	const { execute, lookups } = fixture({ useWorker: (_ctx, id, operation) => roster.useWorker(id, operation) });
	for (const [message, hint] of [
		["  /mpep-christina-release-idle-v2\tfixture", /christina_worker.*release/],
		["\n/mpep-christina-release-idle invalid", /christina_worker.*release/],
		["/mpep-christina-compact-idle", /christina_control.*compact/],
		["/mpep-christina-navigate-idle\nfixture", /christina_control.*navigate/],
	] as const) {
		for (const mode of ["prompt", "steer", "followUp"]) {
			await expectToolError(execute("christina_send", { workerId: "w1", mode, message }), {
				tool: "christina_send", workerId: "w1", code: "reserved_command", message: hint,
			});
		}
	}
	assert.deepEqual(received, []);
	assert.ok(lookups.every(lookup => lookup === "row:w1"), "rejections may look up a name, but never lease the manager");
	for (const message of ["Explain /mpep-christina-release-idle-v2", "/mpep-christina-release-idle-v2-note"]) {
		assert.equal(parseSuccess(await execute("christina_send", { workerId: "w1", message })).data.message, "Dispatched by predecessor.");
	}
	assert.deepEqual(received, ["Explain /mpep-christina-release-idle-v2", "/mpep-christina-release-idle-v2-note"]);
});

test("lists navigation maintenance and reports RPC disconnect separately from process exit", async () => {
	const { execute } = fixture({ rows: [
		{ workerId: "pending", state: "live", snapshot: { ...snapshot(), navigation: "pending" } },
		{ workerId: "unknown", state: "live", snapshot: { ...snapshot(), navigation: "unknown" } },
		{ workerId: "disconnected", state: "crashed", snapshot: { ...snapshot("crashed"), physicalAlive: true, shutdownUncertain: true } },
		{ workerId: "failed-start", state: "crashed", startupError: "startup fixture error" },
	] });
	const listed = await execute("christina_worker", { action: "list" });
	const listJson = parseSuccess(listed);
	const byId = Object.fromEntries(listJson.data.workers.map((row: ChristinaRosterRow) => [row.workerId, row]));
	assert.equal(byId.pending.navigation, "pending");
	assert.equal(byId.unknown.navigation, "unknown");
	assert.equal(byId.disconnected.shutdownUncertain, true);
	assert.doesNotMatch(textOf(listed), /startup fixture error|private/);

	const disconnected = parseSuccess(await execute("christina_status", { workerId: "disconnected" }));
	assert.equal(disconnected.data.rosterState, "shutdown_uncertain");
	assert.equal(disconnected.data.snapshot.status, "shutdown_uncertain");
	assert.equal(disconnected.data.snapshot.connection, "rpc_disconnected_process_alive");

	const failedStart = parseSuccess(await execute("christina_status", { workerId: "failed-start" }));
	assert.equal(failedStart.data.untrustedStartupError.text, "startup fixture error");
});

test("a release in progress wins over the temporary archive fence and shutdown uncertainty", async () => {
	const entered = Promise.withResolvers<void>();
	const terminal = Promise.withResolvers<void>();
	let releaseEvidence = false;
	const roster = new ChristinaRoster({ ids: () => ["w1", "w2"], allocate: () => assert.fail("No allocation expected") }, (id) => ({
		async startReady() {},
		hasLiveProcess: () => true,
		getSnapshot: () => id === "w2" && releaseEvidence
			? { ...snapshot("crashed"), physicalAlive: true, shutdownUncertain: true, archiveRecoveryBlocked: true, compaction: { pending: true } }
			: snapshot(),
		async releaseIdle() {
			releaseEvidence = true;
			entered.resolve();
			await terminal.promise;
			throw new Error("release fixture did not prove archive identity");
		},
	}) as unknown as ChristinaWorkerManager, () => {});
	await roster.manage("wake", "w2");
	const { execute } = fixture({
		getRow: (_ctx, id) => roster.row(id),
		manage: (_ctx, action, id, signal) => {
			if (action === "create") assert.fail("Unexpected create in release fixture");
			return roster.manage(action, id, signal);
		},
	});
	const release = execute("christina_worker", { action: "release", workerId: "w2" });
	const rejected = expectToolError(release, {
		tool: "christina_worker", workerId: "w2", message: /did not prove archive identity/,
	});
	try {
		await Promise.race([entered.promise, release]);
		const listed = await execute("christina_worker", { action: "list" });
		const listedJson = parseSuccess(listed);
		assert.equal(listedJson.data.workers[1].state, "releasing");
		assert.match(listedJson.data.workers[1].guidance, /Release is in progress\. Wait for it to settle/);
		assert.equal(listedJson.data.workers[1].shutdownUncertain, undefined);
		assert.equal(listedJson.data.workers[1].archiveRecoveryBlocked, undefined);
		assert.deepEqual((listed.details as { workers: unknown[] }).workers[1], listedJson.data.workers[1]);

		const status = await execute("christina_status", { workerId: "w2" });
		const statusJson = parseSuccess(status);
		assert.equal(statusJson.data.rosterState, "releasing");
		assert.match(statusJson.data.guidance, /Release is in progress\. Wait for it to settle/);
		assert.equal(statusJson.data.snapshot, undefined);
		assert.deepEqual(status.details, { workerId: "w2", view: "summary", state: "releasing" });
	} finally {
		terminal.resolve();
		await rejected;
	}
	const settled = parseSuccess(await execute("christina_status", { workerId: "w2" }));
	assert.equal(settled.data.rosterState, "shutdown_uncertain");
	assert.match(settled.data.guidance, /Archive recovery is blocked/);
});

test("reports archive recovery blocks and compaction settlement without treating them as idle work", async () => {
	const { execute } = fixture({ rows: [
		{ workerId: "blocked", state: "crashed", snapshot: { ...snapshot("crashed"), archiveRecoveryBlocked: true } },
		{ workerId: "pending", state: "live", snapshot: { ...snapshot(), compaction: { pending: true } } },
		{ workerId: "settled", state: "live", snapshot: { ...snapshot(), compaction: { pending: false, lastOutcome: "ok" } } },
		{ workerId: "parked", state: "released", snapshot: { ...snapshot(), compaction: { pending: true } } },
	] });
	const listedJson = parseSuccess(await execute("christina_worker", { action: "list" }));
	assert.equal(listedJson.data.workers[0].archiveRecoveryBlocked, true);
	assert.equal(listedJson.data.workers[2].compactionPending, true);
	assert.equal(listedJson.data.workers[1].compactionPending, undefined);

	const blocked = await execute("christina_status", { workerId: "blocked" });
	const blockedJson = parseSuccess(blocked);
	assert.match(blockedJson.data.guidance, /Preserve the archive.*only if the user explicitly authorizes discarding worker history/);
	assert.deepEqual(blockedJson.data.nextAction, { tool: "christina_control", args: { action: "reset", workerId: "blocked" } });
	assert.equal((blocked.details as { archiveRecoveryBlocked: boolean }).archiveRecoveryBlocked, true);

	const pending = await execute("christina_status", { workerId: "pending" });
	const pendingJson = parseSuccess(pending);
	assert.deepEqual(pendingJson.data.snapshot.compaction, { pending: true });
	assert.deepEqual((pending.details as { compaction: unknown }).compaction, { pending: true });

	const settledJson = parseSuccess(await execute("christina_status", { workerId: "settled" }));
	assert.deepEqual(settledJson.data.snapshot.compaction, { pending: false, lastOutcome: { trust: "untrusted_worker_data", text: "ok", truncated: false, totalLength: 2 } });
});

test("unread tool pages the real archived fleet across acknowledgments, new arrivals, and a large Unicode body", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "christina-tool-unread-"));
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	let closeFleet: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await closeFleet?.(); }
		finally {
			if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldAgent;
			rmSync(root, { recursive: true, force: true });
		}
	});
	const seed = ChristinaRosterStore.open("unread-tool", root, { cwd: root });
	const w1 = seed.allocate();
	const w2 = seed.allocate();
	assert.ok(seed.close());
	const fleet = FleetSession.open("unread-tool", false, root, { cwd: root }, {
		make: () => assert.fail("Unread must not start an archived worker"), wake: () => assert.fail("Unread must not replay"), changed() {},
	});
	closeFleet = () => fleet.waitForRelease(fleet.retire());
	const events = ChristinaUnreadEvents.open(fleet.store);
	const body = `${"🧪中文\\\"\n\x01\u009b\u202e".repeat(4_000)}--body-end--`;
	const short = Array.from({ length: 24 }, (_, i) => ({ id: `event-${i}`, workerId: w1, message: `message ${i}`, createdAt: i + 1 }));
	events.persist([
		...short,
		{ id: "long", workerId: w1, message: body, createdAt: 25 },
		{ id: "foreign", workerId: w2, message: "another worker event", createdAt: 26 },
	]);
	const name = "🧪".repeat(40);
	const { execute, lookups } = fixture({
		rows: [{ workerId: w1, name, state: "released" }],
		listUnreadPage: (_ctx, id, options) => fleet.listUnreadPage(id, options),
		consumeUnread: (_ctx, id, ids) => fleet.consumeUnread(id, ids),
	});
	const args = { workerId: w1, view: "unread" };
	const read = async (page: { cursor?: string; offset?: number; limit?: number } = {}) => {
		const result = await execute("christina_status", { ...args, ...page });
		const text = textOf(result);
		assert.ok(Buffer.byteLength(text, "utf8") <= 8_192);
		assert.doesNotMatch(text, /[\x01\u009b\u202e]/u);
		assert.ok(Buffer.byteLength(JSON.stringify(result.details), "utf8") <= 700);
		const json = parseSuccess<{
			events: Array<{ id: string; offset: number; truncated: boolean; chunk?: string; event?: unknown }>;
			pagination: { hasMore: boolean; nextCursor?: string; nextOffset?: number; nextAction?: unknown };
		}>(result);
		assert.equal(json.trust, "untrusted_worker_data");
		assert.equal(json.name, name);
		const details = result.details as { name?: string; count: number; nextCursor?: string; nextOffset?: number };
		assert.equal(details.name, name);
		assert.ok(!("events" in details));
		assert.equal(json.data.events.length, details.count);
		if (details.nextCursor) {
			assert.equal(json.data.pagination.hasMore, true);
			assert.equal(json.data.pagination.nextCursor, details.nextCursor);
			assert.ok(json.data.pagination.nextAction);
		}
		return { text, rows: json.data.events, details };
	};
	assert.equal(fleet.roster.row(w1).state, "released");
	const first = await read();
	assert.deepEqual(first.rows.map(({ id }) => id), short.slice(0, 10).map(({ id }) => id));
	assert.equal(events.list(w1).length, 25, "listing did not acknowledge anything");

	for (const consumeIds of [[], [" "], ["event-0", "event-0"], "event-0"]) {
		await expectToolError(execute("christina_status", { ...args, consumeIds }), {
			tool: "christina_status", workerId: w1, code: "invalid_arguments", message: /nonempty list of distinct, exact event IDs/,
		});
	}
	for (const page of [{ offset: 1 }, { limit: 21 }, { cursor: "long", offset: -1 }, { cursor: "long", offset: 1.5 }]) {
		await expectToolError(execute("christina_status", { ...args, ...page }), {
			tool: "christina_status", workerId: w1, code: "invalid_arguments", message: /Unread (limit|offset)/,
		});
	}
	await expectToolError(execute("christina_status", { ...args, view: "summary", consumeIds: ["event-0"] }), {
		tool: "christina_status", workerId: w1, code: "invalid_arguments", message: /not accepted for this status view/,
	});
	await expectToolError(execute("christina_status", { ...args, consumeIds: ["event-0"] }, AbortSignal.abort()), {
		tool: "christina_status", workerId: w1, code: "aborted", message: /abort/i,
	});
	await expectToolError(execute("christina_status", { ...args, consumeIds: ["event-0"], cursor: first.details.nextCursor }), {
		tool: "christina_status", workerId: w1, code: "invalid_arguments", message: /separate call/,
	});
	await expectToolError(execute("christina_status", { ...args, workerId: w2, cursor: first.details.nextCursor }), {
		tool: "christina_status", workerId: w2, message: /Invalid christina unread cursor/,
	});
	assert.equal(events.list(w1).length, 25);

	const consumed = await execute("christina_status", { ...args, consumeIds: ["event-0", "event-9", "foreign"] });
	assert.deepEqual(consumed.details, { ...args, name, requestedCount: 3 });
	assert.equal(parseSuccess(consumed).data.consumed, true);
	assert.deepEqual(events.list(w2).map(({ id }) => id), ["foreign"]);
	const w2Unread = parseSuccess(await execute("christina_status", { workerId: w2, view: "unread" }));
	assert.equal(w2Unread.data.events[0].chunk, "another worker event");

	events.persist([{ id: "arrival", workerId: w1, message: "arrived after listing", createdAt: 27 }]);
	const middle = await read({ cursor: first.details.nextCursor });
	assert.deepEqual(middle.rows.map(({ id }) => id), short.slice(10, 20).map(({ id }) => id));
	const lastShort = await read({ cursor: middle.details.nextCursor, limit: 20 });
	assert.deepEqual(lastShort.rows.map(({ id }) => id), short.slice(20).map(({ id }) => id));
	assert.equal(lastShort.details.nextCursor, "long", "the byte budget deferred a body rather than dropping its event");

	let reconstructed = "";
	let cursor: string | undefined = lastShort.details.nextCursor;
	let offset: number | undefined;
	let continued = 0;
	const tail: string[] = [];
	while (cursor !== undefined) {
		assert.ok(continued++ < 30, "cursor must make progress");
		const page = await read({ cursor, offset });
		for (const row of page.rows) {
			if (row.id !== "long") { tail.push(row.id); continue; }
			assert.equal(row.offset, reconstructed.length);
			assert.equal(typeof row.chunk, "string");
			assert.doesNotMatch(row.chunk!, /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u);
			reconstructed += row.chunk!;
		}
		({ nextCursor: cursor, nextOffset: offset } = page.details);
	}
	assert.ok(continued > 2);
	assert.equal(reconstructed, body);
	assert.deepEqual(tail, ["arrival"]);
	assert.equal(events.list(w1).length, 24, "only the two selected local events were removed");
	assert.ok(lookups.every(lookup => lookup.startsWith("row:")), "unread never leases a live worker");

	const legacy = fixture();
	await expectToolError(legacy.execute("christina_status", args), {
		tool: "christina_status", workerId: w1, message: /Unread event listing is unavailable/,
	});
	await expectToolError(legacy.execute("christina_status", { ...args, consumeIds: ["long"] }), {
		tool: "christina_status", workerId: w1, message: /Unread event consumption is unavailable/,
	});
});

test("named unread pages reserve envelope bytes and resume by ID without a manager", async () => {
	const name = "🧪".repeat(40);
	const body = '\\"\n🧪'.repeat(3_000);
	const { execute, lookups } = fixture({
		rows: [{ workerId: "w1", name, state: "released" }],
		listUnreadPage: (_ctx, id, { offset = 0 }) => ({
			events: [{ id: "event", workerId: id, createdAt: 1, message: body.slice(offset), offset, totalLength: body.length, truncated: false }],
			hasMore: false,
		}),
	});
	let args: Record<string, unknown> | undefined = { workerId: "w1", view: "unread" };
	let text = "";
	let pages = 0;
	while (args) {
		assert.ok(++pages <= 10);
		assert.equal(args.workerId, "w1");
		assert.equal(Object.hasOwn(args, "name"), false);
		const result = await execute("christina_status", args);
		assert.ok(Buffer.byteLength(textOf(result)) <= 8_192);
		const envelope = parseSuccess(result);
		assert.equal(envelope.name, name);
		assert.equal((result.details as { name?: string }).name, name);
		assert.equal(envelope.data.events[0].offset, text.length);
		text += envelope.data.events[0].chunk;
		args = envelope.data.pagination.nextAction?.args;
	}
	assert.ok(pages > 1);
	assert.equal(text, body);
	assert.ok(lookups.every(lookup => lookup === "row:w1"));
});

test("late receipts expose a metadata pointer and losslessly page either part by receipt ID", async () => {
	const text = "x".repeat(7_399) + "🔑" + "\n\u202e".repeat(2_000);
	const receipt = {
		outcome: "navigated" as const, targetId: "target", sessionId: "s-before",
		editorText: text, summary: { id: "summary", text },
	};
	const row: ChristinaRosterRow = {
		workerId: "w1", state: "live",
		snapshot: { ...snapshot(), lateNavigation: { receiptId: "r42", receivedAt: 42, result: receipt } },
	};
	const { execute } = fixture({ rows: [row], workers: { w1: {
		readNavigationReceipt: id => id === "r42" ? receipt : undefined,
	} } });
	const summary = await execute("christina_status", { workerId: "w1" });
	const status = parseSuccess(summary).data.lateNavigation;
	assert.equal(status.receiptId, "r42");
	assert.equal(status.receivedAt, 42);
	assert.doesNotMatch(textOf(summary), /xxxxxx/);
	for (const [hint, entryId] of [[status.draftAction, "target"], [status.branchSummaryAction, "summary"]]) {
		let args = hint.args;
		let reconstructed = "";
		let first = true;
		while (args) {
			const page = parseSuccess(await execute("christina_status", args));
			assert.equal(page.trust, "untrusted_worker_data");
			assert.equal(page.data.entryId, entryId);
			const chunk = page.data.untrustedReceiptText.text;
			if (first) assert.equal(page.data.page.nextOffset, 7_399);
			first = false;
			reconstructed += chunk;
			args = page.data.page.nextAction?.args;
		}
		assert.equal(reconstructed, text);
	}
	row.state = "released";
	await expectToolError(execute("christina_status", status.draftAction.args), {
		workerId: "w1", message: /expired.*tree\/node/,
	});
});

test("propagates actionable navigation errors but keeps an unknown outcome inspectable", async () => {
	const workers: Record<string, WorkerStub> = {};
	for (const outcome of ["busy", "not_found", "error", "unknown"] as const) {
		workers[outcome] = { navigate: async (params) => ({
			outcome, targetId: params.targetId, sessionId: params.expectedSessionId,
			...(outcome === "error" ? { message: "Worker switched sessions." } : {}),
			...(outcome === "unknown" ? { warnings: ["Confirmation was not received."] } : {}),
		}) };
	}
	const { execute } = fixture({ workers });
	const navigate = (workerId: string) => execute("christina_control", {
		workerId, action: "navigate", targetId: "entry", expectedSessionId: "session", expectedInstanceId: "instance",
	});
	for (const [outcome, guidance] of [["busy", /wait until the worker is idle/],
		["not_found", /Refresh the session tree.*expectedSessionId.*expectedInstanceId/],
		["error", /Inspect summary and refresh the tree/]] as const) {
		const { data } = parseSuccess(await navigate(outcome));
		assert.equal(data.outcome, outcome);
		assert.match(data.guidance, guidance);
	}
	const unknown = await navigate("unknown");
	const unknownJson = parseSuccess(unknown);
	assert.equal(unknownJson.data.outcome, "unknown");
	assert.deepEqual(unknownJson.data.warnings, ["Confirmation was not received."]);
	assert.equal(unknownJson.data.nextActions.length, 2);
	assert.equal((unknown.details as { outcome: string }).outcome, "unknown");
});

test("approval list exposes uncertainty separately from pending requests", async () => {
	const delivery = { requestId: "attempt", decision: "deny", attemptedAt: 42, delivery: "submission_unknown" } as const;
	const { execute } = fixture({ workers: { w1: { listApprovals: () => [], listApprovalDeliveries: () => [delivery] } } });
	const result = await execute("christina_approval", { workerId: "w1", action: "list" });
	const json = parseSuccess(result);
	assert.equal(json.trust, "untrusted_worker_data");
	assert.deepEqual(json.data.pending, []);
	assert.deepEqual(json.data.submitting, []);
	assert.deepEqual(json.data.recentDeliveries, [delivery]);
	assert.deepEqual(result.details, { action: "list", pending: [], submitting: [], recentDeliveries: [delivery], workerId: "w1" });
});

test("approval submission is queryable but no longer decidable while the local write is in progress", async () => {
	const broker = new WorkerApprovalBroker();
	let complete!: (written: boolean) => void;
	const write = new Promise<boolean>(resolve => { complete = resolve; });
	let writeCount = 0;
	const pending = broker.tryCaptureDeletePrompt({
		method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({ toolCallId: "approval-test", toolName: "test", cwd: "/", command: "fixture", reasons: ["fixture"], arguments: {} }),
	}, () => {
		writeCount++;
		return write;
	});
	assert.ok(pending);
	const { execute } = fixture({ workers: { w1: {
		listApprovals: () => broker.list(),
		listApprovalDeliveries: () => broker.listDeliveries(),
		readApprovalDetail: id => broker.readDetail(id),
		decideInspectedApproval: (id, decision, reason, signal) => broker.decide(id, decision, reason, true, signal, true),
	} } });
	const args = { workerId: "w1", requestId: pending.requestId, reason: "synthetic fixture" };
	await execute("christina_approval", { workerId: "w1", action: "list" });
	const first = execute("christina_approval", { ...args, action: "deny" });
	const listed = await execute("christina_approval", { workerId: "w1", action: "list" });
	const listedJson = parseSuccess(listed);
	assert.deepEqual(listedJson.data.pending, []);
	assert.equal(listedJson.data.submitting.length, 1);
	assert.equal(listedJson.data.submitting[0].requestId, pending.requestId);
	assert.equal(listedJson.data.submitting[0].delivery, "submitting");
	const details = listed.details as { pending: unknown[]; submitting: WorkerApprovalDelivery[] };
	assert.deepEqual(details.pending, []);
	assert.equal(details.submitting[0]?.delivery, "submitting");
	assert.equal(details.submitting[0]?.requestId, pending.requestId);
	assert.equal(broker.size, 1);
	await expectToolError(execute("christina_approval", { ...args, action: "approve" }), {
		tool: "christina_approval", workerId: "w1", message: /already being submitted/,
	});
	assert.equal(writeCount, 1);
	complete(true);
	await first;
	assert.equal(broker.size, 0);
	assert.equal(broker.listDeliveries()[0]?.delivery, "submitted_not_acknowledged");
});

test("approval lists and decisions never cross worker boundaries, even with the same requestId", async () => {
	const decisionSignal = new AbortController().signal;
	const decisions: string[][] = [];
	function approvals(workerId: string): WorkerStub {
		const pending = {
			requestId: "shared",
			requestedAt: 1,
			request: { toolCallId: "call", toolName: "bash", cwd: "/test", command: `synthetic-command-${workerId}`, reasons: [], arguments: {} },
		};
		return {
			listApprovals: () => [pending],
			readApprovalDetail: () => undefined,
			decideInspectedApproval: async (requestId, decision, reason, signal) => {
				assert.equal(signal, decisionSignal);
				decisions.push([workerId, requestId, decision, reason]);
				return { ...pending, delivery: "submitted_not_acknowledged" };
			},
		};
	}
	const { execute, lookups } = fixture({ workers: { w1: approvals("w1"), w2: approvals("w2") } });
	const pending = await execute("christina_approval", { workerId: "w2", action: "list" });
	const pendingJson = parseSuccess(pending);
	assert.equal(pendingJson.workerId, "w2");
	assert.equal(pendingJson.trust, "untrusted_worker_data");
	assert.equal(pendingJson.data.pending[0].request.command, "synthetic-command-w2");
	assert.doesNotMatch(JSON.stringify(pending), /synthetic-command-w1/);
	assert.equal((pending.details as { workerId: string }).workerId, "w2");

	const decision = await execute("christina_approval", { workerId: "w2", action: "deny", requestId: " shared ", reason: " declined " }, decisionSignal);
	assert.deepEqual(decisions, [["w2", "shared", "deny", "declined"]]);
	const decisionJson = parseSuccess(decision);
	assert.equal(decisionJson.workerId, "w2");
	assert.equal(decisionJson.data.decision, "deny");
	assert.equal(decisionJson.data.requestId, "shared");
	assert.equal(decisionJson.data.command, undefined, "the command is not repeated at decision time");
	assert.equal(decisionJson.data.delivery, "submitted_not_acknowledged");
	assert.deepEqual(lookups, ["lease:w2", "row:w2", "lease:w2", "row:w2"]);
});

test("rejects missing IDs and attributes lookup, validation, inactive and cancellation errors", async () => {
	const { execute, lookups } = fixture();
	for (const [name, params] of [
		["christina_worker", { action: "release" }],
		["christina_worker", { action: "wake" }],
		["christina_send", { message: "hello" }],
		["christina_status", {}],
		["christina_control", { action: "abort" }],
		["christina_approval", { action: "list" }],
	] as const) {
		await expectToolError(execute(name, { ...params, workerId: "  " }), {
			tool: name, code: "invalid_arguments", message: /workerId is required/,
		});
	}
	await expectToolError(execute("christina_worker", { action: "create", workerId: "w1" }), {
		tool: "christina_worker", workerId: "w1", code: "invalid_arguments", message: /does not accept workerId/,
	});
	await expectToolError(execute("christina_control", { action: "abort", workerId: "w1", targetId: "entry" }), {
		tool: "christina_control", workerId: "w1", code: "invalid_arguments", message: /for navigate only/,
	});
	await expectToolError(execute("christina_control", { action: "navigate", workerId: "w1", targetId: "entry" }), {
		tool: "christina_control", workerId: "w1", message: /requires a valid expectedSessionId/,
	});
	const navigation = { action: "navigate", workerId: "w1", targetId: "entry", expectedSessionId: "session" };
	await expectToolError(execute("christina_control", navigation), {
		tool: "christina_control", workerId: "w1", message: /requires a valid expectedInstanceId/,
	});
	await expectToolError(execute("christina_control", { ...navigation, expectedInstanceId: "invalid id" }), {
		tool: "christina_control", workerId: "w1", message: /requires a valid expectedInstanceId/,
	});
	await expectToolError(execute("christina_control", { action: "abort", workerId: "w1", expectedInstanceId: "instance" }), {
		tool: "christina_control", workerId: "w1", code: "invalid_arguments", message: /does not accept expectedInstanceId/,
	});
	await expectToolError(execute("christina_approval", { action: "approve", workerId: "w1" }, AbortSignal.abort()), {
		tool: "christina_approval", workerId: "w1", code: "aborted", message: /cancelled/,
	});
	assert.ok(lookups.every(lookup => lookup === "row:w1"), "invalid calls never lease or recover a worker");
	await expectToolError(execute("christina_send", { workerId: "unknown", message: "hello" }), {
		tool: "christina_send", workerId: "unknown", code: "unknown_worker", message: /Unknown worker/,
	});
	await expectToolError(execute("christina_status", { workerId: "unknown" }), {
		tool: "christina_status", workerId: "unknown", code: "unknown_worker", message: /Unknown worker/,
	});

	const inactive = fixture({ active: false });
	await expectToolError(inactive.execute("christina_status", { workerId: "w1" }), {
		tool: "christina_status", workerId: "w1", code: "inactive", message: /only active in interactive TUI/,
	});
	assert.deepEqual(inactive.lookups, []);
});

test("names are create-only, and named errors preserve their original cause and worker scope", async () => {
	const { execute, lookups, tool } = fixture({ rows: [{ workerId: "w1", name: "Mei", state: "live" }] });
	for (const name of [undefined, "  ", "Mei\n", "Mei\x1b[31m", "Mei\u202e", "🧪".repeat(41), 42]) {
		await expectToolError(execute("christina_worker", { action: "create", name }), {
			code: "invalid_arguments", message: /^Invalid worker name:/,
		});
	}
	for (const action of ["list", "wake", "release"]) {
		await expectToolError(execute("christina_worker", { action, name: "Mei", ...(action === "list" ? {} : { workerId: "w1" }) }), {
			code: "invalid_arguments", message: /does not accept name/,
		});
	}
	const args = { workerId: "w1", message: "/mpep-christina-compact-idle" };
	const error = await expectToolError(execute("christina_send", args), { code: "reserved_command", message: /Reserved worker command/ });
	assert.equal(error.name, "Mei");
	assert.ok(lookups.every(lookup => lookup === "row:w1"));

	type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Parameters<CallRenderer>[1];
	const renderer = tool("christina_send");
	const errorContext = { state: {} } as Parameters<CallRenderer>[2];
	const errorTitle = renderer.renderCall!(args, theme, errorContext);
	const result = { content: [{ type: "text" as const, text: JSON.stringify(error) }], details: undefined };
	assert.match(renderer.renderResult!(result, { expanded: false, isPartial: false }, theme, errorContext).render(80)[0]!, /^Mei \(w1\)/);
	assert.match(errorTitle.render(80)[0]!, /\[Mei \(w1\) · prompt\]/);

	const historicalContext = { state: {} } as Parameters<CallRenderer>[2];
	const historicalTitle = renderer.renderCall!(args, theme, historicalContext);
	const { name: _name, ...historicalError } = error;
	result.content[0]!.text = JSON.stringify(historicalError);
	const oldResult = renderer.renderResult!(result, { expanded: false, isPartial: false }, theme, historicalContext);
	assert.match(historicalTitle.render(80)[0]!, /\[w1 · prompt\]/);
	assert.equal(oldResult.render(80)[0]!.trimEnd(), "w1");
	assert.doesNotMatch(oldResult.render(80).join("\n"), /Mei/);

	const list = await execute("christina_worker", { action: "list" });
	const listPreview = tool("christina_worker").renderResult!(list, { expanded: false, isPartial: false }, theme, errorContext);
	assert.match(listPreview.render(80)[0]!, /^Mei \(w1\)/);
});

test("a failed create returns the identity of its reserved slot", async () => {
	const { execute } = fixture({
		rows: [{ workerId: "w1", name: "Reviewer", state: "crashed" }],
		manage: async () => { throw new ChristinaWorkerStartError("w1", "Worker did not start."); },
	});
	const error = await expectToolError(execute("christina_worker", { action: "create", name: "Reviewer" }), {
		tool: "christina_worker", workerId: "w1", code: "tool_execution_error", message: /did not start/,
	});
	assert.equal(error.name, "Reviewer");
});

test("christina_worker list displays configured launch option tables and create validates per-worker overrides", async () => {
	const rows: ChristinaRosterRow[] = [{ workerId: "w1", state: "live", snapshot: snapshot("idle") }];
	const received: Array<{ action: string; overrides?: { model?: string; thinking?: string } }> = [];
	const options = {
		models: ["provider/default-model", "provider/fast-model"],
		thinkings: ["high", "medium", "low"],
	};
	const { execute } = fixture({
		rows,
		getLaunchOptions: () => options,
		manage: async (_context, action, workerId, _signal, launchOverrides) => {
			received.push({ action, overrides: launchOverrides });
			if (action === "create") {
				rows.push({ workerId: `w${rows.length + 1}`, state: "live", snapshot: snapshot("idle") });
				return { workers: rows, aliveCount: rows.length, limit: 6, workerId: `w${rows.length}` };
			}
			return { workers: rows, aliveCount: rows.length, limit: 6, workerId };
		},
	});

	const listed = await execute("christina_worker", { action: "list" });
	const listJson = parseSuccess(listed);
	assert.deepEqual(listJson.data.launchOptions.models, {
		configured: true,
		default: "provider/default-model",
		available: ["provider/default-model", "provider/fast-model"],
	});
	assert.deepEqual(listJson.data.launchOptions.thinkings, {
		configured: true,
		default: "high",
		available: ["high", "medium", "low"],
	});
	assert.deepEqual((listed.details as { launchOptions?: unknown }).launchOptions, listJson.data.launchOptions);

	const defaultCreated = parseSuccess(await execute("christina_worker", { action: "create", name: "Default" }));
	assert.equal(defaultCreated.data.launchOverrides, undefined);

	const customCreated = parseSuccess(await execute("christina_worker", {
		action: "create",
		name: "Custom",
		model: " provider/fast-model ",
		thinking: " low ",
	}));
	assert.deepEqual(customCreated.data.launchOverrides, { model: "provider/fast-model", thinking: "low" });
	assert.deepEqual(received, [
		{ action: "list", overrides: undefined },
		{ action: "create", overrides: undefined },
		{ action: "create", overrides: { model: "provider/fast-model", thinking: "low" } },
	]);

	await expectToolError(execute("christina_worker", { action: "create", name: "Test", model: "provider/unlisted" }), {
		tool: "christina_worker", code: "invalid_arguments", message: /Unsupported model 'provider\/unlisted'/,
	});
	await expectToolError(execute("christina_worker", { action: "create", name: "Test", thinking: "xhigh" }), {
		tool: "christina_worker", code: "invalid_arguments", message: /Unsupported thinking level 'xhigh'/,
	});
	await expectToolError(execute("christina_worker", { action: "create", name: "Test", model: "   " }), {
		tool: "christina_worker", code: "invalid_arguments", message: /Parameter 'model' must be a non-empty string/,
	});
	await expectToolError(execute("christina_worker", { action: "wake", workerId: "w1", model: "provider/fast-model" }), {
		tool: "christina_worker", workerId: "w1", code: "invalid_arguments", message: /does not accept model or thinking/,
	});
	await expectToolError(execute("christina_worker", { action: "list", thinking: "low" }), {
		tool: "christina_worker", code: "invalid_arguments", message: /does not accept model or thinking/,
	});

	const unconfigured = fixture({
		rows: [{ workerId: "w1", state: "live", snapshot: snapshot("idle") }],
		getLaunchOptions: () => ({ models: [], thinkings: [] }),
	});
	const emptyList = parseSuccess(await unconfigured.execute("christina_worker", { action: "list" }));
	assert.deepEqual(emptyList.data.launchOptions.models, { configured: false, default: null, available: [] });
	assert.deepEqual(emptyList.data.launchOptions.thinkings, { configured: false, default: null, available: [] });
	await expectToolError(unconfigured.execute("christina_worker", { action: "create", name: "Test", model: "any/model" }), {
		tool: "christina_worker", code: "invalid_arguments", message: /no models are configured in christina-mode\.md/,
	});
	await expectToolError(unconfigured.execute("christina_worker", { action: "create", name: "Test", thinking: "low" }), {
		tool: "christina_worker", code: "invalid_arguments", message: /no thinking levels are configured in christina-mode\.md/,
	});
});


test("output is scoped, paginates exact UTF-16 text, and never echoes it in summary", async () => {
	const body = "x".repeat(65_535) + "🔑" + "last\u0000";
	const exact = "x".repeat(65_534) + "🧪";
	const latest = { outputId: "first", completedAt: 12, totalLength: body.length };
	const { execute, lookups } = fixture({
		rows: [{ workerId: "w1", state: "released" }],
		getLatestOutput: () => latest,
		getOutput: (_context, workerId, outputId) => workerId === "w1" && ["first", "exact"].includes(outputId)
			? { outputId, completedAt: 12, text: outputId === "first" ? body : exact } : undefined,
	});
	const summary = parseSuccess(await execute("christina_status", { workerId: "w1" }));
	assert.equal(summary.data.latestOutput.totalLength, body.length);
	assert.equal(Object.hasOwn(summary.data, "untrustedLatestCompletedOutput"), false);
	const args = summary.data.latestOutput.nextAction.args;
	const first = parseSuccess(await execute("christina_status", args));
	assert.equal(first.trust, "untrusted_worker_data");
	assert.equal(first.data.untrustedOutput.text.length, 65_535);
	assert.equal(first.data.page.nextOffset, 65_535);
	const rest = parseSuccess(await execute("christina_status", first.data.page.nextAction.args));
	assert.equal(first.data.untrustedOutput.text + rest.data.untrustedOutput.text, body);
	assert.equal(rest.data.page.nextOffset, undefined);
	const boundary = parseSuccess(await execute("christina_status", { ...args, outputId: "exact" }));
	assert.equal(boundary.data.untrustedOutput.text, exact);
	assert.equal(boundary.data.page.truncated, false);
	for (const offset of [-1, 1.5, 65_536, body.length + 1]) {
		await expectToolError(execute("christina_status", { ...args, offset }), { code: "invalid_arguments", message: /Offset/ });
	}
	for (const extra of [{ includeTools: false }, { entryId: "other" }, { receiptAt: 1 }, { other: 1 }]) {
		await expectToolError(execute("christina_status", { ...args, ...extra }), { code: "invalid_arguments", message: /not accepted/ });
	}
	await expectToolError(execute("christina_status", { ...args, workerId: "w2" }), { message: /No persisted report/ });
	assert.ok(lookups.every(lookup => lookup.startsWith("row:")), "reports never lease a live worker");
});

test("summary bounds diagnostic text and excludes completed body", async () => {
	const diagnostic = "🔑".repeat(700) + "x";
	const { execute } = fixture({ rows: [{ workerId: "w1", state: "live", snapshot: {
		...snapshot("retrying"), lastStderr: diagnostic, lastError: diagnostic, activeTool: diagnostic,
		retryAttempt: 3, retryReason: diagnostic, recentItems: [{ type: "event", text: diagnostic }],
	} }] });
	const result = await execute("christina_status", { workerId: "w1" });
	const data = parseSuccess(result).data.snapshot;
	for (const [value, limit] of [[data.untrustedStderrTail, 1200], [data.untrustedLastError, 1200],
		[data.activeTool, 240], [data.retry.reason, 600], [data.untrustedRecentActivity[0], 240]]) {
		assert.ok(value.text.length <= limit);
		assert.equal(value.totalLength, diagnostic.length);
		assert.equal(value.truncated, true);
		assert.doesNotMatch(value.text, /[\uD800-\uDFFF]/u);
		if (value === data.untrustedStderrTail || value === data.retry.reason) assert.match(value.guidance, /runtime diagnostic/);
		else assert.equal(value.nextAction.args.view, "tree");
	}
	assert.doesNotMatch(textOf(result), /private final output/);
});

test("sorted roster pages stay within 16 KiB and preserve oversized configuration candidates", async () => {
	const rows = Array.from({ length: 95 }, (_, i) => ({
		workerId: "w" + (95 - i), name: `員工${i}`, state: "released" as const,
	}));
	const huge = "\n🔑".repeat(9_000);
	const { execute } = fixture({ rows, getLaunchOptions: () => ({ models: [huge, "small"], thinkings: ["high"] }) });
	let args: Record<string, unknown> | undefined = { action: "list" };
	const ids: string[] = [];
	const chunks: string[] = [];
	const options: string[] = [];
	let pages = 0;
	while (args) {
		assert.ok(++pages < 20);
		const result = await execute("christina_worker", args);
		assert.ok(Buffer.byteLength(textOf(result)) <= 16 * 1024);
		const { data } = parseSuccess(result);
		assert.equal(data.limit, 3);
		assert.ok(data.workers.length <= 32);
		for (const row of data.workers as ChristinaRosterRow[]) {
			assert.equal(row.name, rows.find(({ workerId }) => workerId === row.workerId)?.name);
			ids.push(row.workerId);
		}
		if (data.optionTextPage) chunks.push(data.optionTextPage.text);
		options.push(...data.launchOptions.models.available, ...data.launchOptions.thinkings.available);
		args = data.pagination?.nextAction.args;
	}
	assert.deepEqual(ids, rows.map(row => row.workerId).sort());
	assert.equal(chunks.join(""), huge);
	assert.deepEqual(options, ["small", "high"]);
	await expectToolError(execute("christina_worker", { action: "create", limit: 2 }), { code: "invalid_arguments", message: /only accepted with list/ });
});

test("long deletion details require contiguous actual delivery before either decision", async () => {
	const name = "🧪".repeat(40);
	const broker = new WorkerApprovalBroker();
	const request = { toolCallId: "long", toolName: "fixture", cwd: "/fixture", command: "synthetic " + "\n🚧".repeat(8_000), reasons: ["fixture"], arguments: { exact: "body" } };
	let writes = 0;
	const pending = broker.tryCaptureDeletePrompt({ method: "select", options: ["deny", "approve"], title: encodeDeleteRequest(request) }, async () => { writes++; return true; })!;
	const { execute } = fixture({ rows: [{ workerId: "w1", name, state: "live" }], workers: { w1: {
		listApprovals: () => broker.list(), listApprovalDeliveries: () => broker.listDeliveries(),
		readApprovalDetail: id => broker.readDetail(id),
		decideInspectedApproval: (id, decision, reason, signal) => broker.decide(id, decision, reason, true, signal, true),
	} } });
	const list = parseSuccess(await execute("christina_approval", { workerId: "w1", action: "list" }));
	assert.equal(list.name, name);
	assert.equal(list.data.pending[0].request, undefined);
	let args: Record<string, unknown> | undefined = list.data.pending[0].nextAction.args;
	const tryDecision = (action: string) => execute("christina_approval", { workerId: "w1", requestId: pending.requestId, action, reason: "fixture" });
	for (const action of ["approve", "deny"]) await expectToolError(tryDecision(action), { message: /Read the full details/ });
	await expectToolError(execute("christina_approval", { ...args, offset: 1 }), { message: /Invalid approval detail offset/ });
	let text = "";
	while (args) {
		const result = await execute("christina_approval", args);
		assert.ok(Buffer.byteLength(textOf(result)) <= 16 * 1024);
		const { data, name: pageName } = parseSuccess(result);
		assert.equal(pageName, name);
		assert.equal(Object.hasOwn(args, "name"), false);
		text += data.untrustedRequestText;
		args = data.page.nextAction?.args;
		if (args) await expectToolError(tryDecision("deny"), { message: /Read the full details/ });
	}
	assert.ok(text === JSON.stringify(request, null, 2), "the exact request is reconstructed without omission");
	assert.equal(writes, 0);
	assert.equal(parseSuccess(await tryDecision("deny")).name, name);
	assert.equal(writes, 1);
});

test("sync navigation fits 16 KiB and continues both receipt parts without another mutation", async () => {
	const draft = "original historical draft\n".repeat(900) + "🔑";
	const summary = "\u202e\n中文".repeat(3_000);
	const receipt = {
		outcome: "navigated" as const, receiptId: "sync-receipt", targetId: "entry", sessionId: "session",
		oldLeafId: "old", newLeafId: "landed", warnings: ["The landing leaf was checked."],
		editorText: draft, summary: { id: "branch-summary", text: summary },
	};
	let mutations = 0;
	const name = "導航員🧭".repeat(10);
	const { execute } = fixture({ rows: [{ workerId: "w1", name, state: "live" }], workers: { w1: {
		navigate: async () => { mutations++; return receipt; },
		readNavigationReceipt: id => id === receipt.receiptId ? receipt : undefined,
	} } });
	const result = await execute("christina_control", { workerId: "w1", action: "navigate", targetId: "entry",
		expectedSessionId: "session", expectedInstanceId: "instance" });
	assert.ok(Buffer.byteLength(textOf(result)) <= 16 * 1024);
	const envelope = parseSuccess(result);
	assert.equal(envelope.name, name);
	const { data } = envelope;
	assert.equal(data.sessionId, "session");
	assert.equal(data.instanceId, "instance");
	assert.equal(data.newLeafId, "landed");
	assert.deepEqual(data.warnings, receipt.warnings);
	assert.equal(data.receiptId, receipt.receiptId);
	for (const [first, expected] of [[data.untrustedEditorDraft, draft], [data.untrustedBranchSummary, summary]]) {
		assert.ok(first.text.length > 0);
		assert.equal(first.truncated, true);
		let text = first.text;
		let args = first.page.nextAction.args;
		while (args) {
			assert.equal(Object.hasOwn(args, "name"), false);
			const envelope = parseSuccess(await execute("christina_status", args));
			assert.equal(envelope.name, name);
			const page = envelope.data;
			text += page.untrustedReceiptText.text;
			args = page.page.nextAction?.args;
		}
		assert.equal(text, expected);
	}
	assert.equal(mutations, 1);
});

test("approval roster pages are bounded and account for every pending request", async () => {
	const broker = new WorkerApprovalBroker();
	const expected = Array.from({ length: 37 }, (_, i) => broker.tryCaptureDeletePrompt({
		method: "select", options: ["deny", "approve"], title: encodeDeleteRequest({
			toolCallId: "pending-" + i, toolName: "fixture", cwd: "/fixture",
			command: "fixture " + "x".repeat(3_500), reasons: ["fixture"], arguments: {},
		}),
	}, async () => true)!.requestId).sort();
	const { execute } = fixture({ workers: { w1: {
		listApprovals: () => broker.list(), readApprovalDetail: id => broker.readDetail(id),
	} } });
	const seen: string[] = [];
	let args: Record<string, unknown> | undefined = { workerId: "w1", action: "list" };
	let pages = 0;
	while (args) {
		assert.ok(++pages < 10);
		const result = await execute("christina_approval", args);
		assert.ok(Buffer.byteLength(textOf(result)) <= 16 * 1024);
		const { data } = parseSuccess(result);
		assert.ok(data.pending.length > 0 && data.pending.length <= 10);
		seen.push(...data.pending.map((entry: { requestId: string }) => entry.requestId));
		args = data.pagination?.nextAction.args;
	}
	assert.deepEqual(seen, expected);
});
