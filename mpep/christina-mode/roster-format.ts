import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { formatCompactDuration } from "../shared/duration.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import type { ChristinaRosterRow } from "./roster-types.ts";
import { formatWorkerLabel } from "./worker-name.ts";

export function sanitizeChristinaText(text: string, preserveSpacing = false): string {
	const clean = stripTerminalSequences(text)
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu, " ");
	return (preserveSpacing ? clean : clean.replace(/\s+/g, " ")).trim();
}

export type ChristinaRosterTheme = Pick<Theme, "fg">;

function workerStatus(row: ChristinaRosterRow, now: number): [Parameters<Theme["fg"]>[0], string] {
	// The roster owns confirmed lifecycle outcomes and in-flight transitions.
	// Don't surface a previous process's tool, navigation, or shutdown state
	// while a slot is parked, starting, or releasing.
	switch (row.state) {
		case "released": return ["dim", t("christina.roster.released")];
		case "starting": return ["dim", t("christina.status.starting")];
		case "releasing": return ["warning", t("christina.roster.releasing")];
	}
	const snapshot = row.snapshot;
	// An unconfirmed shutdown still occupies capacity, even though the slot
	// is otherwise reported as crashed.
	if (snapshot?.shutdownUncertain) {
		return ["warning", getLocale() === "zh-CN" ? "关闭状态未确认" : "Shutdown unconfirmed"];
	}
	if (row.state === "crashed") return ["error", t("christina.roster.crashed")];
	if (!snapshot) return ["dim", t("christina.roster.unavailable")];

	// Idle and previous-turn errors can coexist with maintenance. Genuine
	// activity, approval waits, and process failures remain visible instead.
	if ((snapshot.status === "idle" || snapshot.status === "error") && snapshot.navigation) {
		return snapshot.navigation === "pending"
			? ["accent", t("christina.status.navigating")]
			: ["warning", t("christina.status.navigationUnknown")];
	}

	switch (snapshot.status) {
		case "starting": return ["dim", t("christina.status.starting")];
		case "idle": return ["dim", t("christina.status.idle")];
		case "running": {
			const tool = snapshot.activeTool ? sanitizeChristinaText(snapshot.activeTool) : "";
			const elapsed = snapshot.runStartedAt === undefined
				? ""
				: formatCompactDuration((now - snapshot.runStartedAt) / 1000);
			return ["success", [t("christina.status.running"), tool, elapsed].filter(Boolean).join(" ")];
		}
		case "retrying": return ["warning", t("christina.status.retrying", { attempt: snapshot.retryAttempt ?? 1 })];
		case "compacting": return ["accent", t("christina.status.compacting")];
		case "waiting_approval": return ["warning", t("christina.status.waitingApproval")];
		case "stalled": return ["error", t("christina.roster.stalled")];
		case "error": return ["error", t("christina.roster.error")];
		case "crashed": return ["error", t("christina.roster.crashed")];
	}
}

/** Shared presentation of a roster row for both the hover and the modal. */
export function formatChristinaRosterRow(row: ChristinaRosterRow, theme: ChristinaRosterTheme, now = Date.now()): string {
	const [color, status] = workerStatus(row, now);
	const id = sanitizeChristinaText(row.workerId) || t("christina.roster.unknownWorker");
	const name = row.name === undefined ? undefined : sanitizeChristinaText(row.name, true) || undefined;
	const label = formatWorkerLabel(id, name);
	const parts = [`${theme.fg("text", label)} ${theme.fg("dim", "—")} ${theme.fg(color, status)}`];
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
