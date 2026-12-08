import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { buildCleanupBoundaryResult } from "./filter.ts";

/**
 * Omit unproductive thinking-only responses before subsequent compaction and
 * replay. The original messages stay in the transcript for inspection.
 */
export default function dropUselessReasoningBeforeCompact(pi: ExtensionAPI): void {
	if (!isPluginEnabled("drop-useless-reasoning-item-before-compact")) return;

	pi.on("turn_end", buildCleanupBoundaryResult);
	// Pre-settlement covers the final boundary without requesting another run.
	// turn_end is the primary hook before native compaction preparation.
	pi.on("agent_before_settle", buildCleanupBoundaryResult);
}
