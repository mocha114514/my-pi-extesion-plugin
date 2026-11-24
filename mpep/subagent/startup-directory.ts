import type { BigIntStats } from "node:fs";

type DirectoryStat = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;

/** JSON-safe evidence captured from the same physical directory verified at launch.
 * Missing evidence in a legacy record is not evidence that the path was replaced. */
export interface StartupDirectoryStamp {
	readonly dev: string;
	readonly ino: string;
	readonly birthtimeNs?: string;
}

// Linux statx and its traditional-stat fallback expose the same JS shape,
// even when libuv supplied ctime instead of birth time. Darwin and these BSDs
// have a dedicated native field; don't discard their existing identity evidence.
function hasNativeBirthtime(): boolean {
	return ["win32", "darwin", "freebsd", "netbsd"].includes(process.platform);
}

function directoryBirthtime(stat: DirectoryStat): bigint | undefined {
	return hasNativeBirthtime() && stat.birthtimeNs > 0n ? stat.birthtimeNs : undefined;
}

export function stampStartupDirectory(stat: DirectoryStat): StartupDirectoryStamp | undefined {
	if (stat.ino === 0n) return undefined;
	const birthtime = directoryBirthtime(stat);
	return {
		dev: String(stat.dev),
		ino: String(stat.ino),
		...(birthtime !== undefined ? { birthtimeNs: String(birthtime) } : {}),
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
	// Older stamps on fallback platforms may contain ctime. Accept their shape but
	// never compare that field, even if the new stat also supplies one.
	return stamp.dev === String(current.dev) && stamp.ino === String(current.ino) &&
		(!hasNativeBirthtime() || stamp.birthtimeNs === undefined || stamp.birthtimeNs === String(directoryBirthtime(current)));
}

/** Destructive or trust-bearing operations must not inherit the legacy Windows fallback. */
export function matchesBoundStartupDirectory(stamp: StartupDirectoryStamp, current: DirectoryStat): boolean {
	return (process.platform !== "win32" || (stamp.birthtimeNs !== undefined && directoryBirthtime(current) !== undefined)) &&
		matchesStartupDirectory(stamp, current);
}

/** Undefined means there isn't enough evidence to prove either sameness or separation. */
export function compareStartupDirectories(a: DirectoryStat, b: DirectoryStat): boolean | undefined {
	if (a.ino === 0n || b.ino === 0n) return undefined;
	const aBirthtime = directoryBirthtime(a);
	const bBirthtime = directoryBirthtime(b);
	if (process.platform === "win32" && (aBirthtime === undefined || bBirthtime === undefined)) return undefined;
	return a.dev === b.dev && a.ino === b.ino &&
		(aBirthtime === undefined || bBirthtime === undefined || aBirthtime === bBirthtime);
}
