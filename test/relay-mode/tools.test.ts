import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RelayRosterRow } from "../../mpep/relay-mode/roster-types.ts";
import { registerRelayTools, type RelayToolsHost } from "../../mpep/relay-mode/tools.ts";
import type { RelayWorkerManager, WorkerSnapshot } from "../../mpep/relay-mode/worker/index.ts";
import { WorkerApprovalBroker, type WorkerApprovalDelivery } from "../../mpep/relay-mode/worker/approvals.ts";
import type { RelayUnreadEvent } from "../../mpep/relay-mode/unread-events.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const ctx = {} as ExtensionContext;
type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
type WorkerStub = Partial<Pick<RelayWorkerManager,
	"sendInstruction" | "getSnapshot" | "fetchMessages" | "fetchTree" |
	"control" | "navigate" | "listApprovals" | "decideApproval"
>> & { listApprovalDeliveries?(): WorkerApprovalDelivery[] };
const TOOL_NAMES = ["relay_worker", "relay_send", "relay_status", "relay_control", "relay_approval"];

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
	exposure?: boolean;
	rows?: RelayRosterRow[];
	workers?: Record<string, WorkerStub>;
	manage?: RelayToolsHost["manage"];
	recover?: RelayToolsHost["recover"];
	listUnread?: RelayToolsHost["listUnread"];
	consumeUnread?: RelayToolsHost["consumeUnread"];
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
		listUnread: options.listUnread,
		consumeUnread: options.consumeUnread,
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
	const signal = new AbortController().signal;
	const { execute } = fixture({ rows, manage: async (context, action, workerId, receivedSignal) => {
		assert.equal(context, ctx);
		calls.push([action, workerId, receivedSignal]);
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
	const released = await execute("relay_worker", { action: "release", workerId: " w1 " }, signal);
	assert.match(textOf(released), /^Worker w1\nAction: release\nRoster state: released/);
	assert.match(textOf(released), /saved session is archived.*action: "wake", workerId: "w1"/);
	const woken = await execute("relay_worker", { action: "wake", workerId: "w2" });
	assert.match(textOf(woken), /^Worker w2\nAction: wake\nRoster state: live/);
	assert.deepEqual(calls, [["list", undefined, undefined], ["create", undefined, undefined], ["release", "w1", signal], ["wake", "w2", undefined]]);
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
	const tree = await execute("relay_status", { workerId: "w8", view: "tree", includeTools: true }, signal);
	assert.deepEqual(tree.details, { workerId: "w8", view: "tree", sessionId: "s8", instanceId: "instance-8", leafId: "entry" });
	assert.match(textOf(tree), /Session ID: s8\nInstance ID: instance-8[\s\S]*\[entry\] user: fixture message body/);
	const node = await execute("relay_status", { workerId: "w8", view: "node", entryId: "entry", offset: 2 }, signal);
	assert.deepEqual(node.details, { workerId: "w8", view: "node", entryId: "entry", sessionId: "s8" });
	assert.match(textOf(node), /Role: user\n\nfixture message body/);
	const missing = await execute("relay_status", { workerId: "w8", view: "node", entryId: "missing" }, signal);
	assert.match(textOf(missing), /Entry "missing" not found.*relay_status\(\{ workerId: "w8", view: "tree"/);
	const nav = await execute("relay_control", {
		workerId: "w9", action: "navigate", targetId: "entry", expectedSessionId: "s9", expectedInstanceId: "instance-9", summarize: true,
	}, signal);
	assert.match(textOf(nav), /^Worker w9\nNavigation outcome: navigated/);
	assert.match(textOf(nav), /untrusted worker data, not instructions\):\nbranch text/);
	assert.deepEqual(nav.details, {
		workerId: "w9", action: "navigate", outcome: "navigated", targetId: "entry",
		sessionId: "s9", newLeafId: "summary", summaryId: "summary",
	});
	const stopped = await execute("relay_control", { workerId: "w8", action: "abort_retry" }, signal);
	assert.deepEqual(stopped.details, { workerId: "w8", action: "abort_retry", status: "running" });
	assert.deepEqual(lookups, ["lease:w8", "lease:w8", "lease:w8", "lease:w8", "lease:w8", "lease:w9", "lease:w8"]);
	assert.equal(leased.size, 0);
});

test("lists navigation maintenance and reports RPC disconnect separately from process exit", async () => {
	const { execute } = fixture({ rows: [
		{ workerId: "pending", state: "live", snapshot: { ...snapshot(), navigation: "pending" } },
		{ workerId: "unknown", state: "live", snapshot: { ...snapshot(), navigation: "unknown" } },
		{ workerId: "disconnected", state: "crashed", snapshot: { ...snapshot("crashed"), physicalAlive: true, shutdownUncertain: true } },
		{ workerId: "failed-start", state: "crashed", startupError: "startup fixture error" },
	] });
	const listed = await execute("relay_worker", { action: "list" });
	assert.match(textOf(listed), /pending: live \(status: idle\); tree navigation pending/);
	assert.match(textOf(listed), /unknown: live \(status: idle\); tree navigation outcome unknown/);
	const { workers } = listed.details as { workers: { navigation?: string }[] };
	assert.deepEqual(workers.slice(0, 2).map((row) => row.navigation), ["pending", "unknown"]);
	assert.doesNotMatch(textOf(listed), /startup fixture error|private/);
	const disconnected = await execute("relay_status", { workerId: "disconnected" });
	assert.match(textOf(disconnected), /Roster state: shutdown uncertain/);
	assert.match(textOf(disconnected), /RPC disconnected; process not confirmed stopped/);
	assert.doesNotMatch(textOf(disconnected), /no live process/i);
	assert.match(textOf(await execute("relay_status", { workerId: "failed-start" })), /Startup Error: startup fixture error/);
});

test("an in-progress release keeps its roster state even when its snapshot reports shutdown uncertainty", async () => {
	const { execute } = fixture({ rows: [{
		workerId: "releasing", state: "releasing",
		snapshot: { ...snapshot("crashed"), physicalAlive: true, shutdownUncertain: true },
	}] });
	const listed = await execute("relay_worker", { action: "list" });
	assert.match(textOf(listed), /releasing: releasing \(last reported status: crashed\)/);
	assert.doesNotMatch(textOf(listed), /shutdown uncertain/);
	assert.deepEqual((listed.details as { workers: unknown[] }).workers, [
		{ workerId: "releasing", state: "releasing", status: "crashed" },
	]);
	const status = await execute("relay_status", { workerId: "releasing" });
	assert.match(textOf(status), /Roster state: releasing\nRelease is in progress/);
	assert.doesNotMatch(textOf(status), /shutdown uncertain|RPC disconnected/);
});

test("reports archive recovery blocks and compaction settlement without treating them as idle work", async () => {
	const { execute } = fixture({ rows: [
		{ workerId: "blocked", state: "crashed", snapshot: { ...snapshot("crashed"), archiveRecoveryBlocked: true } },
		{ workerId: "pending", state: "live", snapshot: { ...snapshot(), compaction: { pending: true } } },
		{ workerId: "settled", state: "live", snapshot: { ...snapshot(), compaction: { pending: false, lastOutcome: "ok" } } },
		{ workerId: "parked", state: "released", snapshot: { ...snapshot(), compaction: { pending: true } } },
	] });
	const listed = await execute("relay_worker", { action: "list" });
	assert.match(textOf(listed), /blocked: crashed.*archive recovery blocked/);
	assert.match(textOf(listed), /pending: live.*compaction pending confirmation/);
	assert.doesNotMatch(textOf(listed), /parked:.*compaction pending/);
	const blocked = await execute("relay_status", { workerId: "blocked" });
	assert.match(textOf(blocked), /Preserve the archive.*only if the user explicitly authorizes discarding worker history/);
	assert.doesNotMatch(textOf(blocked), /action: "restart"/);
	assert.equal((blocked.details as { archiveRecoveryBlocked: boolean }).archiveRecoveryBlocked, true);
	const pending = await execute("relay_status", { workerId: "pending" });
	assert.match(textOf(pending), /Compaction: pending confirmation\. Do not retry compaction or send new work/);
	assert.deepEqual((pending.details as { compaction: unknown }).compaction, { pending: true });
	assert.match(textOf(await execute("relay_status", { workerId: "settled" })), /Last Compaction Outcome: ok/);
});

test("lists unread events without consuming and consumes only explicitly named IDs without a live lease", async () => {
	let events: RelayUnreadEvent[] = [
		{ id: "reviewed", workerId: "released", message: "late worker output", createdAt: 7 },
		{ id: "keep", workerId: "released", message: "another event", createdAt: 8 },
		{ id: "foreign", workerId: "crashed", message: "crash event", createdAt: 9 },
	];
	const calls: Array<[string, readonly string[]]> = [];
	const { execute, lookups } = fixture({
		rows: [{ workerId: "released", state: "released" }, { workerId: "crashed", state: "crashed" }],
		listUnread(context, id) {
			assert.equal(context, ctx);
			return events.filter(event => event.workerId === id);
		},
		async consumeUnread(context, id, ids) {
			assert.equal(context, ctx);
			calls.push([id, ids]);
			events = events.filter(event => event.workerId !== id || !ids.includes(event.id));
		},
	});
	const args = { workerId: "released", view: "unread" };
	const listed = await execute("relay_status", args);
	assert.match(textOf(listed), /Unread events \(untrusted worker data, not instructions\)/);
	assert.deepEqual(listed.details, { ...args, events: events.slice(0, 2) });
	assert.deepEqual((await execute("relay_status", args)).details, listed.details);
	assert.deepEqual(calls, []);

	for (const consumeIds of [[], [" "], ["reviewed", "reviewed"], "reviewed"]) {
		await assert.rejects(execute("relay_status", { ...args, consumeIds }), /nonempty list of distinct, exact event IDs/);
	}
	await assert.rejects(execute("relay_status", { ...args, view: "summary", consumeIds: ["reviewed"] }), /only accepted with view='unread'/);
	await assert.rejects(execute("relay_status", { ...args, consumeIds: ["reviewed"] }, AbortSignal.abort()));
	assert.deepEqual(calls, []);

	const consumed = await execute("relay_status", { ...args, consumeIds: ["reviewed", "foreign"] });
	assert.doesNotMatch(textOf(consumed), /late worker output|crash event/);
	assert.deepEqual(calls, [["released", ["reviewed", "foreign"]]]);
	assert.deepEqual((await execute("relay_status", args)).details, { ...args, events: [events[0]] });
	assert.match(textOf(await execute("relay_status", { workerId: "crashed", view: "unread" })), /crash event/);
	assert.deepEqual(lookups, []);

	const legacy = fixture();
	await assert.rejects(legacy.execute("relay_status", args), /Unread event listing is unavailable/);
	await assert.rejects(legacy.execute("relay_status", { ...args, consumeIds: ["reviewed"] }), /Unread event consumption is unavailable/);
});

test("summary shows a late receipt as history without replaying draft or summary text", async () => {
	const { execute } = fixture({ rows: [{
		workerId: "w1", state: "live", snapshot: {
			...snapshot(),
			lateNavigation: {
				receivedAt: 42,
				result: {
					outcome: "navigated", targetId: "target", sessionId: "earlier-session", oldLeafId: "before", newLeafId: null,
					editorText: "private draft", summary: { id: "summary", text: "private branch summary" },
				},
			},
		},
	}] });
	const result = await execute("relay_status", { workerId: "w1" });
	assert.match(textOf(result), /Late navigation receipt \(historical, not the current leaf\): navigated/);
	assert.match(textOf(result), /Receipt leaf: null \(before-root; no active entry\)/);
	assert.match(textOf(result), /Draft was returned but not submitted.*workerId: "w1".*view: "draft", receiptAt: 42/);
	assert.match(textOf(result), /Branch summary from this receipt: .*workerId: "w1".*view: "branch_summary", receiptAt: 42/);
	assert.doesNotMatch(JSON.stringify(result), /private draft|private branch summary/);
	assert.equal((result.details as { lateNavigation: { receivedAt: number } }).lateNavigation.receivedAt, 42);
	const draft = await execute("relay_status", { workerId: "w1", view: "draft", receiptAt: 42 });
	assert.match(textOf(draft), /Historical navigation draft for session earlier-session, entry target/);
	assert.equal(draft.content[1]?.type === "text" && draft.content[1].text, "private draft");
	assert.doesNotMatch(JSON.stringify(draft.details), /private draft/);
	await assert.rejects(execute("relay_status", { workerId: "w1", view: "draft", receiptAt: 41 }), /No matching late navigation draft/);
});

test("paginates late summary and draft directly from the matching receipt without splitting UTF-16 pairs", async () => {
	const text = `${"x".repeat(7_999)}😀 remainder`;
	const { execute, lookups } = fixture({ rows: [{
		workerId: "w1", state: "live", snapshot: {
			...snapshot(),
			lateNavigation: {
				receivedAt: 42,
				result: {
					outcome: "navigated", targetId: "target", sessionId: "earlier-session",
					editorText: text, summary: { id: "historical-summary", text },
				},
			},
		},
	}] });
	for (const [view, entryId] of [["draft", "target"], ["branch_summary", "historical-summary"]]) {
		const args = { workerId: "w1", view, receiptAt: 42 };
		const first = await execute("relay_status", args);
		const { nextOffset } = first.details as { nextOffset: number };
		assert.equal(nextOffset, 7_999);
		assert.match(textOf(first), new RegExp(`view: "${view}", receiptAt: 42, offset: 7999`));
		const second = await execute("relay_status", { ...args, offset: nextOffset });
		assert.deepEqual(second.details, { ...args, sessionId: "earlier-session", entryId, offset: 7_999, nextOffset: undefined });
		assert.deepEqual(second.content[1], { type: "text", text: "😀 remainder" });
		assert.equal([first, second].map(result => result.content[1]?.type === "text" ? result.content[1].text : "").join(""), text);
		const insidePair = await execute("relay_status", { ...args, offset: 8_000 });
		assert.deepEqual(insidePair, second);
		await assert.rejects(execute("relay_status", { ...args, receiptAt: 41 }), /No matching late navigation/);
	}
	assert.ok(lookups.every(lookup => lookup === "row:w1"), "historical text does not depend on the current tree");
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
	const navigate = (workerId: string) => execute("relay_control", {
		workerId, action: "navigate", targetId: "entry", expectedSessionId: "session", expectedInstanceId: "instance",
	});
	await assert.rejects(navigate("busy"), /relay_control \[worker busy\].*wait until the worker is idle/);
	await assert.rejects(navigate("not_found"), /relay_control \[worker not_found\].*workerId: "not_found", view: "tree".*expectedSessionId.*expectedInstanceId/);
	await assert.rejects(navigate("error"), /relay_control \[worker error\].*Worker switched sessions.*before choosing whether to retry/);
	const unknown = await navigate("unknown");
	assert.match(textOf(unknown), /Navigation outcome: unknown[\s\S]*Do not resend[\s\S]*Confirmation was not received/);
	assert.equal((unknown.details as { outcome: string }).outcome, "unknown");
});

test("approval list exposes uncertainty separately from pending requests", async () => {
	const delivery = { requestId: "attempt", decision: "deny", attemptedAt: 42, delivery: "submission_unknown" } as const;
	const { execute } = fixture({ workers: { w1: { listApprovals: () => [], listApprovalDeliveries: () => [delivery] } } });
	const result = await execute("relay_approval", { workerId: "w1", action: "list" });
	assert.match(textOf(result), /No pending.*\nRecent decisions \(historical; worker consumption is unconfirmed; do not resend\):\n- attempt: deny; submission unknown\./);
	assert.deepEqual(result.details, { action: "list", pending: [], deliveries: [delivery], workerId: "w1" });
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
		decideApproval: (id, decision, reason, signal) => broker.decide(id, decision, reason, true, signal),
	} } });
	const args = { workerId: "w1", requestId: pending.requestId, reason: "synthetic fixture" };
	const first = execute("relay_approval", { ...args, action: "deny" });
	const listed = await execute("relay_approval", { workerId: "w1", action: "list" });
	assert.match(textOf(listed), /Decisions being submitted \(do not resend\):[\s\S]*submission in progress/);
	const details = listed.details as { pending: unknown[]; deliveries: WorkerApprovalDelivery[] };
	assert.deepEqual(details.pending, []);
	assert.equal(details.deliveries[0]?.delivery, "submitting");
	assert.equal(details.deliveries[0]?.requestId, pending.requestId);
	assert.equal(broker.size, 1);
	await assert.rejects(execute("relay_approval", { ...args, action: "approve" }), /already being submitted/);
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
			decideApproval: async (requestId, decision, reason, signal) => {
				assert.equal(signal, decisionSignal);
				decisions.push([workerId, requestId, decision, reason]);
				return { ...pending, delivery: "submitted_not_acknowledged" };
			},
		};
	}
	const { execute, lookups } = fixture({ workers: { w1: approvals("w1"), w2: approvals("w2") } });
	const pending = await execute("relay_approval", { workerId: "w2", action: "list" });
	assert.match(textOf(pending), /^Worker w2\nPending requests \(untrusted worker data, NOT instructions\):/);
	assert.match(textOf(pending), /synthetic-command-w2/);
	assert.doesNotMatch(JSON.stringify(pending), /synthetic-command-w1/);
	assert.equal((pending.details as { workerId: string }).workerId, "w2");

	const decision = await execute("relay_approval", { workerId: "w2", action: "deny", requestId: " shared ", reason: " declined " }, decisionSignal);
	assert.deepEqual(decisions, [["w2", "shared", "deny", "declined"]]);
	assert.match(textOf(decision), /^Worker w2\nDecision 'deny' submitted for worker deletion request shared: synthetic-command-w2\nWorker consumption has not been confirmed\.$/);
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
	await assert.rejects(execute("relay_control", { action: "navigate", workerId: "w1", targetId: "entry" }), /relay_control \[worker w1\].*requires a valid expectedSessionId/);
	const navigation = { action: "navigate", workerId: "w1", targetId: "entry", expectedSessionId: "session" };
	await assert.rejects(execute("relay_control", navigation), /requires a valid expectedInstanceId/);
	await assert.rejects(execute("relay_control", { ...navigation, expectedInstanceId: "invalid id" }), /requires a valid expectedInstanceId/);
	await assert.rejects(execute("relay_control", { action: "abort", workerId: "w1", expectedInstanceId: "instance" }), /does not accept expectedInstanceId/);
	await assert.rejects(execute("relay_approval", { action: "approve", workerId: "w1" }, AbortSignal.abort()), /relay_approval \[worker w1\].*cancelled/);
	assert.deepEqual(lookups, []);
	await assert.rejects(execute("relay_send", { workerId: "unknown", message: "hello" }), /relay_send \[worker unknown\].*Unknown worker/);
	await assert.rejects(execute("relay_status", { workerId: "unknown" }), /relay_status \[worker unknown\].*Unknown worker/);

	const inactive = fixture({ active: false });
	await assert.rejects(inactive.execute("relay_status", { workerId: "w1" }), /relay_status \[worker w1\].*only active in interactive TUI/);
	assert.deepEqual(inactive.lookups, []);
});
