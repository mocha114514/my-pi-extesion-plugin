import type { BigIntStats } from "node:fs";

type DirectoryStat = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;

/** JSON-safe evidence captured from the same physical directory verified at launch.
 * Missing evidence in a legacy record is not evidence that the path was replaced. */
export interface StartupDirectoryStamp {
	readonly dev: string;
	readonly ino: string;
	readonly birthtimeNs?: string;
}

export function stampStartupDirectory(stat: DirectoryStat): StartupDirectoryStamp | undefined {
	if (stat.ino === 0n) return undefined;
	return {
		dev: String(stat.dev),
		ino: String(stat.ino),
		...(stat.birthtimeNs > 0n ? { birthtimeNs: String(stat.birthtimeNs) } : {}),
	};
}

export function isStartupDirectoryStamp(value: unknown): value is StartupDirectoryStamp {
	if (!value || typeof value !== "object") return false;
	const stamp = value as Partial<StartupDirectoryStamp>;
	return typeof stamp.dev === "string" && /^-?\d+$/.test(stamp.dev) &&
		typeof stamp.ino === "string" && /^-?[1-9]\d*$/.test(stamp.ino) &&
		(stamp.birthtimeNs === undefined || (typeof stamp.birthtimeNs === "string" && /^[1-9]\d*$/.test(stamp.birthtimeNs)));
}

export function matchesStartupDirectory(stamp: StartupDirectoryStamp, current: DirectoryStat): boolean {
	return stamp.dev === String(current.dev) && stamp.ino === String(current.ino) &&
		(stamp.birthtimeNs === undefined || stamp.birthtimeNs === String(current.birthtimeNs));
}
