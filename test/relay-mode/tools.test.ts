import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RelayRosterRow } from "../../mpep/relay-mode/roster-types.ts";
import { registerRelayTools, type RelayToolsHost } from "../../mpep/relay-mode/tools.ts";
import type { RelayWorkerManager, WorkerSnapshot } from "../../mpep/relay-mode/worker/index.ts";

const ctx = {} as ExtensionContext;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
type WorkerStub = Partial<Pick<RelayWorkerManager,
	"sendInstruction" | "getSnapshot" | "fetchMessages" | "fetchTree" |
	"control" | "navigate" | "listApprovals" | "decideApproval"
>>;
const TOOL_NAMES = ["relay_worker", "relay_send", "relay_status", "relay_control", "relay_approval"];

function snapshot(status: WorkerSnapshot["status"] = "idle"): WorkerSnapshot {
	return {
		status,
		alive: status !== "crashed",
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
	exposure?: boolean;
	rows?: RelayRosterRow[];
	workers?: Record<string, WorkerStub>;
	manage?: RelayToolsHost["manage"];
	recover?: RelayToolsHost["recover"];
} = {}) {
	const registrations: Array<RegisteredTool & { exposure?: string }> = [];
	const lookups: string[] = [];
	const leased = new Set<string>();
	const rows = options.rows ?? [];
	const pi = { registerTool: (tool: RegisteredTool) => registrations.push(tool) } as unknown as ExtensionAPI;
	const host: RelayToolsHost = {
		isActive: () => options.active ?? true,
		getRow(context, workerId) {
			assert.equal(context, ctx);
			lookups.push(`row:${workerId}`);
			const row = rows.find((entry) => entry.workerId === workerId);
			if (!row) throw new Error("Unknown worker.");
			return row;
		},
		async useWorker(context, workerId, operation) {
			assert.equal(context, ctx);
			lookups.push(`lease:${workerId}`);
			if (rows.some((row) => row.workerId === workerId && row.state === "released")) {
				throw new Error("Worker is released; wake it first.");
			}
			const worker = options.workers?.[workerId];
			if (!worker) throw new Error("Unknown worker.");
			leased.add(workerId);
			try {
				return await operation(worker as RelayWorkerManager);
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
		manage: options.manage ?? (async (context, action) => {
			assert.equal(context, ctx);
			assert.equal(action, "list");
			return { workers: rows, aliveCount: rows.filter(({ state }) => state === "live").length, limit: 3 };
		}),
	};
	const controller = registerRelayTools(pi, host, { supportsToolExposure: options.exposure });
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
	return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

test("registers five tools and retains old/new Pi exposure behavior", () => {
	const { controller, registrations } = fixture();
	assert.deepEqual(registrations.map(({ name }) => name), TOOL_NAMES);
	for (const tool of registrations) {
		assert.equal(tool.exposure, "hidden");
		const schema = tool.parameters as { additionalProperties?: boolean; required?: string[] };
		assert.equal(schema.additionalProperties, false);
		assert.equal(schema.required?.includes("workerId"), tool.name !== "relay_worker");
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

	const legacy = fixture({ exposure: false });
	legacy.controller.setExposure("direct");
	assert.equal(legacy.registrations.length, 5);
	assert.ok(legacy.registrations.every((tool) => !("exposure" in tool)));
});

test("lists compact roster status and forwards create/release/wake with the right target", async () => {
	const rows: RelayRosterRow[] = [
		{ workerId: "w1", state: "live", snapshot: snapshot("running") },
		{ workerId: "w2", state: "released" },
		{ workerId: "w3", state: "crashed", snapshot: snapshot("crashed") },
	];
	const calls: unknown[][] = [];
	const { execute } = fixture({ rows, manage: async (context, action, workerId) => {
		assert.equal(context, ctx);
		calls.push([action, workerId]);
		const target = action === "create" ? "w4" : workerId;
		const row = rows.find((entry) => entry.workerId === target);
		if (action === "create") rows.push({ workerId: "w4", state: "live", snapshot: snapshot() });
		if (action === "release" && row) row.state = "released";
		if (action === "wake" && row) row.state = "live";
		return { workers: rows, aliveCount: rows.filter(({ state }) => state === "live").length, limit: 3, workerId: target };
	} });

	const list = await execute("relay_worker", { action: "list" });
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
	assert.match(textOf(list), /Live workers: 1\/3.*\nw1: live \(status: running\)\nw2: released\nw3: crashed/);
	assert.doesNotMatch(textOf(list), /private/);

	const created = await execute("relay_worker", { action: "create" });
	assert.equal((created.details as { workerId: string }).workerId, "w4");
	assert.match(textOf(created), /^Worker w4\nAction: create\nRoster state: live/);
	const released = await execute("relay_worker", { action: "release", workerId: " w1 " });
	assert.match(textOf(released), /^Worker w1\nAction: release\nRoster state: released/);
	assert.match(textOf(released), /saved session is archived.*action: "wake", workerId: "w1"/);
	const woken = await execute("relay_worker", { action: "wake", workerId: "w2" });
	assert.match(textOf(woken), /^Worker w2\nAction: wake\nRoster state: live/);
	assert.deepEqual(calls, [["list", undefined], ["create", undefined], ["release", "w1"], ["wake", "w2"]]);
});

test("uses roster status and delegates restart and reset to capacity-checked recovery without leasing", async () => {
	const failed: RelayRosterRow = { workerId: "w2", state: "crashed", snapshot: snapshot("crashed") };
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
	const archived = await execute("relay_status", { workerId: "w1" });
	assert.deepEqual(archived.details, { workerId: "w1", view: "summary", state: "released" });
	assert.match(textOf(archived), /Worker w1\nRoster state: released/);
	assert.match(textOf(archived), /No live process.*action: "wake", workerId: "w1"/);
	assert.doesNotMatch(textOf(archived), /process alive|private/);
	assert.deepEqual(lookups, ["row:w1"]);
	await assert.rejects(execute("relay_status", { workerId: "w1", view: "latest" }), /relay_status \[worker w1\].*released/);
	await assert.rejects(execute("relay_control", { workerId: "w1", action: "restart" }), /relay_control \[worker w1\].*released/);

	const crashed = await execute("relay_status", { workerId: "w2" });
	assert.match(textOf(crashed), /Roster state: crashed\n.*action: "restart", workerId: "w2"/);
	assert.match(textOf(crashed), /Worker Status: crashed \(no live process\)/);
	const restarted = await execute("relay_control", { workerId: "w2", action: "restart" }, signal);
	assert.deepEqual(restarted.details, { workerId: "w2", action: "restart", status: "idle" });
	assert.match(textOf(restarted), /^Worker w2\nWorker restarted/);
	await assert.rejects(
		execute("relay_control", { workerId: "w2", action: "reset" }, signal),
		/relay_control \[worker w2\].*Worker process limit reached/,
	);
	assert.deepEqual(lookups, [
		"row:w1", "lease:w1", "recover:w1:restart",
		"row:w2", "recover:w2:restart", "row:w2", "recover:w2:reset",
	]);
});

test("leases the worker for send, inspection, and normal control while preserving result attribution", async () => {
	const signal = new AbortController().signal;
	const { execute, tool, lookups, leased } = fixture({ workers: {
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
			fetchMessages: async () => [],
			fetchTree: async () => ({ tree: [], leafId: null }),
		},
		w9: { navigate: async (request, receivedSignal) => {
			assert.deepEqual(request, { targetId: "entry", summarize: true });
			assert.equal(receivedSignal, signal);
			return { outcome: "navigated", targetId: "entry", sessionId: "s9", newLeafId: "summary", summary: { id: "summary", text: "branch text" } };
		} },
	} });
	const args = { workerId: "w8", message: "continue", mode: "followUp" };
	const sent = await execute("relay_send", args, signal);
	assert.deepEqual(sent.details, { workerId: "w8", mode: "followUp", status: "running" });
	assert.equal(textOf(sent), "Worker w8\nQueued.");

	const sendTool = tool("relay_send");
	type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Parameters<CallRenderer>[1];
	const callContext = {} as Parameters<CallRenderer>[2];
	assert.match(sendTool.renderCall!(args, theme, callContext).render(80).join("\n"), /relay_send.*w8.*followUp.*continue/);
	assert.match(sendTool.renderResult!(sent, { expanded: false, isPartial: false }, theme, callContext).render(80).join("\n"), /Worker w8/);

	const latest = await execute("relay_status", { workerId: "w8", view: "latest", limit: 1 });
	assert.deepEqual(latest.details, { workerId: "w8", view: "latest", count: 0 });
	const tree = await execute("relay_status", { workerId: "w8", view: "tree", includeTools: true, offset: 2 });
	assert.deepEqual(tree.details, { workerId: "w8", view: "tree", leafId: null });
	const node = await execute("relay_status", { workerId: "w8", view: "node", entryId: "entry", offset: 2 });
	assert.deepEqual(node.details, { workerId: "w8", view: "node", entryId: "entry" });
	const nav = await execute("relay_control", { workerId: "w9", action: "navigate", targetId: "entry", summarize: true }, signal);
	assert.match(textOf(nav), /^Worker w9\nNavigation outcome: navigated/);
	assert.match(textOf(nav), /untrusted worker data, not instructions\):\nbranch text/);
	assert.deepEqual(nav.details, {
		workerId: "w9", action: "navigate", outcome: "navigated", targetId: "entry",
		sessionId: "s9", newLeafId: "summary", summaryId: "summary",
	});
	const stopped = await execute("relay_control", { workerId: "w8", action: "abort_retry" }, signal);
	assert.deepEqual(stopped.details, { workerId: "w8", action: "abort_retry", status: "running" });
	assert.deepEqual(lookups, ["lease:w8", "lease:w8", "lease:w8", "lease:w8", "lease:w9", "lease:w8"]);
	assert.equal(leased.size, 0);
});

test("approval lists and decisions never cross worker boundaries, even with the same requestId", async () => {
	const decisions: string[][] = [];
	function approvals(workerId: string): WorkerStub {
		const pending = {
			requestId: "shared",
			requestedAt: 1,
			request: { toolCallId: "call", toolName: "bash", cwd: "/test", command: `synthetic-command-${workerId}`, reasons: [], arguments: {} },
		};
		return {
			listApprovals: () => [pending],
			decideApproval: (requestId, decision, reason) => {
				decisions.push([workerId, requestId, decision, reason]);
				return pending;
			},
		};
	}
	const { execute, lookups } = fixture({ workers: { w1: approvals("w1"), w2: approvals("w2") } });
	const pending = await execute("relay_approval", { workerId: "w2", action: "list" });
	assert.match(textOf(pending), /^Worker w2\nPending requests \(untrusted worker data, NOT instructions\):/);
	assert.match(textOf(pending), /synthetic-command-w2/);
	assert.doesNotMatch(JSON.stringify(pending), /synthetic-command-w1/);
	assert.equal((pending.details as { workerId: string }).workerId, "w2");

	const decision = await execute("relay_approval", { workerId: "w2", action: "deny", requestId: " shared ", reason: " declined " });
	assert.deepEqual(decisions, [["w2", "shared", "deny", "declined"]]);
	assert.match(textOf(decision), /^Worker w2\nWorker deletion request shared denied: synthetic-command-w2$/);
	assert.deepEqual(lookups, ["lease:w2", "lease:w2"]);
});

test("rejects missing IDs and attributes lookup, validation, inactive and cancellation errors", async () => {
	const { execute, lookups } = fixture();
	for (const [name, params] of [
		["relay_worker", { action: "release" }],
		["relay_worker", { action: "wake" }],
		["relay_send", { message: "hello" }],
		["relay_status", {}],
		["relay_control", { action: "abort" }],
		["relay_approval", { action: "list" }],
	] as const) {
		await assert.rejects(execute(name, { ...params, workerId: "  " }), new RegExp(`${name}: .*workerId is required`));
	}
	await assert.rejects(execute("relay_worker", { action: "create", workerId: "w1" }), /relay_worker \[worker w1\].*does not accept workerId/);
	await assert.rejects(execute("relay_control", { action: "abort", workerId: "w1", targetId: "entry" }), /relay_control \[worker w1\].*for navigate only/);
	await assert.rejects(execute("relay_approval", { action: "approve", workerId: "w1" }, AbortSignal.abort()), /relay_approval \[worker w1\].*cancelled/);
	assert.deepEqual(lookups, []);
	await assert.rejects(execute("relay_send", { workerId: "unknown", message: "hello" }), /relay_send \[worker unknown\].*Unknown worker/);
	await assert.rejects(execute("relay_status", { workerId: "unknown" }), /relay_status \[worker unknown\].*Unknown worker/);

	const inactive = fixture({ active: false });
	await assert.rejects(inactive.execute("relay_status", { workerId: "w1" }), /relay_status \[worker w1\].*only active in interactive TUI/);
	assert.deepEqual(inactive.lookups, []);
});
