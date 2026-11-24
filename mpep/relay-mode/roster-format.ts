import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { formatCompactDuration } from "../shared/duration.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import type { RelayRosterRow } from "./roster-types.ts";

export function sanitizeRelayText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export type RelayRosterTheme = Pick<Theme, "fg">;

function workerStatus(row: RelayRosterRow, now: number): [Parameters<Theme["fg"]>[0], string] {
	// The roster owns confirmed lifecycle outcomes and in-flight transitions.
	// Don't surface a previous process's tool, navigation, or shutdown state
	// while a slot is parked, starting, or releasing.
	switch (row.state) {
		case "released": return ["dim", t("relay.roster.released")];
		case "starting": return ["dim", t("relay.status.starting")];
		case "releasing": return ["warning", t("relay.roster.releasing")];
	}
	const snapshot = row.snapshot;
	// An unconfirmed shutdown still occupies capacity, even though the slot
	// is otherwise reported as crashed.
	if (snapshot?.shutdownUncertain) {
		return ["warning", getLocale() === "zh-CN" ? "关闭状态未确认" : "Shutdown unconfirmed"];
	}
	if (row.state === "crashed") return ["error", t("relay.roster.crashed")];
	if (!snapshot) return ["dim", t("relay.roster.unavailable")];

	// Idle and previous-turn errors can coexist with maintenance. Genuine
	// activity, approval waits, and process failures remain visible instead.
	if ((snapshot.status === "idle" || snapshot.status === "error") && snapshot.navigation) {
		return snapshot.navigation === "pending"
			? ["accent", t("relay.status.navigating")]
			: ["warning", t("relay.status.navigationUnknown")];
	}

	switch (snapshot.status) {
		case "starting": return ["dim", t("relay.status.starting")];
		case "idle": return ["dim", t("relay.status.idle")];
		case "running": {
			const tool = snapshot.activeTool ? sanitizeRelayText(snapshot.activeTool) : "";
			const elapsed = snapshot.runStartedAt === undefined
				? ""
				: formatCompactDuration((now - snapshot.runStartedAt) / 1000);
			return ["success", [t("relay.status.running"), tool, elapsed].filter(Boolean).join(" ")];
		}
		case "retrying": return ["warning", t("relay.status.retrying", { attempt: snapshot.retryAttempt ?? 1 })];
		case "compacting": return ["accent", t("relay.status.compacting")];
		case "waiting_approval": return ["warning", t("relay.status.waitingApproval")];
		case "stalled": return ["error", t("relay.roster.stalled")];
		case "error": return ["error", t("relay.roster.error")];
		case "crashed": return ["error", t("relay.roster.crashed")];
	}
}

/** Shared presentation of a roster row for both the hover and the modal. */
export function formatRelayRosterRow(row: RelayRosterRow, theme: RelayRosterTheme, now = Date.now()): string {
	const [color, status] = workerStatus(row, now);
	const id = sanitizeRelayText(row.workerId) || t("relay.roster.unknownWorker");
	const parts = [`${theme.fg("text", id)} ${theme.fg("dim", "—")} ${theme.fg(color, status)}`];
	const zh = getLocale() === "zh-CN";
	// A release may temporarily fence the archive. Until the roster settles the
	// transition, waiting is the only actionable status, not archive recovery.
	if (row.state !== "releasing" && row.snapshot?.archiveRecoveryBlocked) {
		parts.push(theme.fg("warning", zh ? "归档恢复受阻" : "Archive recovery blocked"));
	}
	if ((row.state === "live" || row.state === "crashed") && row.snapshot?.compaction?.pending) {
		parts.push(theme.fg("warning", zh ? "压缩结果待确认" : "Compaction pending confirmation"));
	}
	return parts.join(theme.fg("dim", " · "));
}
