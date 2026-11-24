import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainSessionDir, relayModeRoot, sessionsDir, workerOrdinal } from "./paths.ts";
import { RelayRosterStore } from "./roster-store.ts";
import { fsyncDirectoryBestEffort } from "./storage-fs.ts";

export interface RelayUnreadEvent {
	id: string;
	workerId: string;
	message: string;
	createdAt: number;
}

const UNREAD_FILE = "relay-unread-events.json";

function statIfPresent(file: string): fs.BigIntStats | undefined {
	try {
		return fs.lstatSync(file, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function sameEntry(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function isUnreadEvent(value: unknown): value is RelayUnreadEvent {
	if (!value || typeof value !== "object") return false;
	const event = value as Partial<RelayUnreadEvent>;
	return typeof event.id === "string" && event.id.length > 0 &&
		typeof event.workerId === "string" && workerOrdinal(event.workerId) !== undefined &&
		typeof event.message === "string" && typeof event.createdAt === "number" &&
		Number.isSafeInteger(event.createdAt) && event.createdAt >= 0;
}

function assertWorkerId(workerId: string): void {
	if (workerOrdinal(workerId) === undefined) throw new Error("Invalid relay worker ID for unread events.");
}

/** Unread events belong to the roster archive, not the resettable worker transcript. */
export class RelayUnreadEvents {
	private readonly file: string;
	private readonly archivePath: string;
	private readonly directories: readonly string[];
	private readonly roster: RelayRosterStore | undefined;

	private constructor(key: string, launchCwd: string) {
		const root = relayModeRoot(launchCwd);
		this.archivePath = mainSessionDir(key, launchCwd);
		this.file = path.join(this.archivePath, UNREAD_FILE);
		this.directories = [path.dirname(root), root, sessionsDir(launchCwd), this.archivePath];
		this.roster = RelayRosterStore.current(key, launchCwd);
	}

	/** A writer must be opened under the active roster and cannot outlive its lease. */
	static open(key: string, launchCwd: string): RelayUnreadEvents {
		return new RelayUnreadEvents(key, launchCwd);
	}

	record(workerId: string, message: string): void {
		assertWorkerId(workerId);
		if (typeof message !== "string") throw new Error("Invalid relay unread event message.");
		const archive = this.writableArchive();
		const events = this.readSnapshot(archive);
		let id: string;
		do { id = randomUUID(); } while (events.some((event) => event.id === id));
		events.push({ id, workerId, message, createdAt: Date.now() });
		this.commit(archive, events);
	}

	list(workerId: string): RelayUnreadEvent[] {
		assertWorkerId(workerId);
		return this.readSnapshot(this.archive()).filter((event) => event.workerId === workerId);
	}

	consume(workerId: string, ids: readonly string[]): void {
		assertWorkerId(workerId);
		if (ids.length === 0) return;
		const archive = this.writableArchive();
		const events = this.readSnapshot(archive);
		const selected = new Set(ids);
		const remaining = events.filter((event) => event.workerId !== workerId || !selected.has(event.id));
		// Acknowledgment is idempotent and cannot erase events recorded after list().
		if (remaining.length !== events.length) this.commit(archive, remaining);
	}

	private archive(): fs.BigIntStats | undefined {
		// The configured Pi agent directory is the trust anchor. From the cache
		// directory down, never follow a symlink or junction into another tree.
		let stat: fs.BigIntStats | undefined;
		for (const dir of this.directories) {
			stat = statIfPresent(dir);
			if (!stat) return undefined;
			if (!stat.isDirectory()) throw new Error(`Invalid relay unread event archive directory: ${dir}`);
		}
		return stat;
	}

	private writableArchive(): fs.BigIntStats {
		const archive = this.archive();
		if (!this.roster) throw new Error("An active relay roster lease is required to write unread events.");
		this.roster.assertOpen();
		if (!archive) throw new Error("Relay unread event archive is missing.");
		return archive;
	}

	private assertSameArchive(expected: fs.BigIntStats, current = this.archive()): void {
		if (!current || !sameEntry(expected, current)) throw new Error("Relay unread event archive changed.");
	}

	private readSnapshot(archive: fs.BigIntStats | undefined): RelayUnreadEvent[] {
		if (!archive) return [];
		const expected = statIfPresent(this.file);
		if (!expected) return [];
		if (!expected.isFile() || expected.nlink !== 1n) throw new Error("Invalid relay unread event file.");

		const fd = fs.openSync(this.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		try {
			const current = fs.fstatSync(fd, { bigint: true });
			if (!current.isFile() || current.nlink !== 1n || !sameEntry(expected, current)) {
				throw new Error("Relay unread event file changed while opening it.");
			}
			this.assertSameArchive(archive);
			const text = fs.readFileSync(fd, "utf8");
			let events: unknown;
			try { events = JSON.parse(text); } catch { throw new Error("Invalid relay unread event data."); }
			// Fail closed: partially reading a corrupt snapshot could erase unread events on the next write.
			if (!Array.isArray(events) || !events.every(isUnreadEvent) ||
				new Set(events.map(({ id }) => id)).size !== events.length) {
				throw new Error("Invalid relay unread event data.");
			}
			return events;
		} finally {
			fs.closeSync(fd);
		}
	}

	private commit(archive: fs.BigIntStats, events: RelayUnreadEvent[]): void {
		this.assertSameArchive(archive);
		const staged = `${this.file}.${randomUUID()}.tmp`;
		const fd = fs.openSync(staged, "wx", 0o600);
		let committed = false;
		try {
			try {
				fs.writeFileSync(fd, JSON.stringify(events));
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			this.assertSameArchive(archive, this.writableArchive());
			fs.renameSync(staged, this.file);
			committed = true;
			// The rename is the commit point. Don't report a failed consume after
			// an acknowledged event is already gone from the published snapshot.
			if (!fsyncDirectoryBestEffort(this.archivePath)) {
				process.emitWarning("Could not sync the relay unread event archive directory after committing its snapshot.");
			}
		} finally {
			if (!committed) {
				try {
					this.assertSameArchive(archive);
					fs.unlinkSync(staged);
				} catch { /* Unpublished staging files are not read as unread events. */ }
			}
		}
	}
}
