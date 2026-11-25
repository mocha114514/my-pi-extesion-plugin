import { existsSync } from "node:fs";
import { registerWorkerNavigation } from "../../../mpep/christina-mode/worker/navigation.ts";

export default function (pi) {
	if (existsSync(process.env.MPEP_CHRISTINA_TREE_TEST_ENABLED)) registerWorkerNavigation(pi);
	pi.registerCommand("fixture-reload", { handler: async (_args, ctx) => { await ctx.reload(); } });
}
