import assert from "node:assert/strict";
import test from "node:test";
import { NavigationReceiptStore } from "../../mpep/christina-mode/navigation-receipts.ts";
import { ApprovalDetailsIncompleteError, WorkerApprovalBroker } from "../../mpep/christina-mode/worker/approvals.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const result = { outcome: "noop", targetId: "entry", sessionId: "session" } as const;

test("receipt store evicts by count and bytes and drops evicted late references", () => {
	const store = new NavigationReceiptStore();
	const client = {};
	store.bind(client, 1, result.sessionId);
	const first = store.record(client, 1, result, true)!;
	assert.deepEqual(store.latestLate()?.result, result);
	for (let i = 0; i < 16; i++) store.record(client, 1, result, false);
	assert.equal(store.read(first), undefined);
	assert.equal(store.latestLate(), undefined);

	const large = { ...result, editorText: "🗂".repeat(3 * 1024 * 1024) };
	const firstLarge = store.record(client, 1, large, false)!;
	const secondLarge = store.record(client, 1, large, false)!;
	assert.equal(store.read(firstLarge), undefined);
	assert.equal(store.read(secondLarge)?.editorText?.length, large.editorText.length);
	assert.equal(store.record({}, 1, result, false), undefined);
	assert.equal(store.record(client, 2, result, false), undefined);
	store.bind(client, 1, "new-session");
	assert.equal(store.read(secondLarge), undefined);
	assert.equal(store.record(client, 1, result, false), undefined);
});

const request = (toolCallId: string) => ({
	method: "select",
	options: ["deny", "approve"],
	title: encodeDeleteRequest({
		toolCallId, toolName: "fixture", cwd: "/workspace", command: "fixture 🗂",
		reasons: ["fixture"], arguments: { marker: "🗂" },
	}),
});

test("both approval decisions require full contiguous details for that exact request", async () => {
	const broker = new WorkerApprovalBroker();
	const responses: unknown[] = [];
	const respond = async (answer: unknown) => { responses.push(answer); return true; };
	const { requestId } = broker.tryCaptureDeletePrompt(request("one"), respond)!;
	const other = broker.tryCaptureDeletePrompt(request("two"), respond)!;
	const detail = broker.readDetail(requestId)!;
	assert.deepEqual(JSON.parse(detail.text), detail.approval.request);
	await assert.rejects(broker.decide(requestId, "approve", "fixture", true, undefined, true), ApprovalDetailsIncompleteError);
	assert.equal(detail.recordDelivery(15, detail.text.length), false);
	assert.equal(detail.recordDelivery(0, 10), true);
	assert.equal(detail.recordDelivery(0, 8), true);
	await assert.rejects(broker.decide(requestId, "deny", "fixture", true, undefined, true), { nextOffset: 10 });
	assert.equal(responses.length, 0);
	assert.equal(detail.recordDelivery(10, detail.text.length), true);
	await assert.rejects(broker.decide(other.requestId, "approve", "fixture", true, undefined, true), ApprovalDetailsIncompleteError);
	assert.equal((await broker.decide(requestId, "deny", "fixture", true, undefined, true)).delivery, "submitted_not_acknowledged");
	assert.equal(responses.length, 1);
	assert.equal(detail.recordDelivery(0, detail.text.length), false);
});

test("cancellation invalidates an uncommitted inline delivery", async () => {
	const broker = new WorkerApprovalBroker();
	const respond = async () => true;
	const { requestId } = broker.tryCaptureDeletePrompt(request("cancelled"), respond)!;
	const detail = broker.readDetail(requestId)!;
	assert.ok(broker.cancel("cancelled"));
	assert.equal(detail.recordDelivery(0, detail.text.length), false);
	await assert.rejects(broker.decide(requestId, "approve", "fixture", true, undefined, true), /Unknown or expired/);
});
