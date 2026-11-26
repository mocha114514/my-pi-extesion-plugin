import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainSessionDir, workerOrdinal } from "./paths.ts";
import { ChristinaRosterStore } from "./roster-store.ts";
import { fsyncDirectoryBestEffort } from "./storage-fs.ts";

export interface ChristinaUnreadEvent {
	id: string;
	workerId: string;
	message: string;
	createdAt: number;
}

export interface ChristinaUnreadPageOptions {
	/** A cursor from the previous page, or a complete event ID. */
	cursor?: string;
	/** UTF-16 offset within the event selected by the cursor (or the first event). */
	offset?: number;
	limit?: number;
}

export interface ChristinaUnreadPageEvent extends ChristinaUnreadEvent {
	offset: number;
	totalLength: number;
	truncated: boolean;
}

export interface ChristinaUnreadPage {
	events: ChristinaUnreadPageEvent[];
	hasMore: boolean;
	nextCursor?: string;
	/** Provided when the next page continues a partially returned event. */
	nextOffset?: number;
}

const UNREAD_FILE = "christina-unread-events.json";
const PENDING_FILE = "christina-unread-pending.json";
const RECEIPT_FILE = "christina-unread-receipts.json";
const PUBLICATION_FILE = /^christina-unread-events\.json\.[a-f0-9-]{36}\.publish$/;

type Journal = { events: ChristinaUnreadEvent[]; publication?: string };
const PAGE_CHARS = 12_000;
const CURSOR_PREFIX = "christina-unread:";

type Cursor = [workerId: string, createdAt: number, id: string, offset: number | null];
type EventKey = Pick<ChristinaUnreadEvent, "createdAt" | "id">;

function compareEvents(left: EventKey, right: EventKey): number {
	return left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id === right.id ? 0 : 1);
}

function pageCursor(workerId: string, event: EventKey, offset: number | null): string {
	const key: Cursor = [workerId, event.createdAt, event.id, offset];
	return CURSOR_PREFIX + Buffer.from(JSON.stringify(key)).toString("base64url");
}

function readCursor(workerId: string, cursor: string): Cursor {
	try {
		if (!cursor.startsWith(CURSOR_PREFIX)) throw new Error();
		const key = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
		if (!Array.isArray(key) || key.length !== 4 || key[0] !== workerId || !nonnegativeInteger(key[1]) ||
			typeof key[2] !== "string" || !key[2] || (key[3] !== null && !nonnegativeInteger(key[3]))) throw new Error();
		return key as Cursor;
	} catch {
		throw new Error("Invalid christina unread cursor or unknown event ID.");
	}
}

function nonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function splitsSurrogate(text: string, offset: number): boolean {
	const before = text.charCodeAt(offset - 1);
	const after = text.charCodeAt(offset);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function paginate(events: ChristinaUnreadEvent[], workerId: string, options: ChristinaUnreadPageOptions): ChristinaUnreadPage {
	const { cursor, offset, limit = 20 } = options;
	if (!nonnegativeInteger(limit) || limit === 0) throw new Error("Christina unread page limit must be a positive integer.");
	if (offset !== undefined && !nonnegativeInteger(offset)) throw new Error("Invalid christina unread message offset.");
	const size = Math.min(limit, 50);
	// A value cursor, not an array index, keeps the boundary if a prior page is consumed.
	// The unpaged compatibility API keeps the original snapshot order.
	events.sort(compareEvents);
	let index = 0;
	let startOffset = offset ?? 0;
	if (cursor !== undefined) {
		if (typeof cursor !== "string" || !cursor) throw new Error("Invalid christina unread cursor.");
		index = events.findIndex(({ id }) => id === cursor);
		if (index === -1) {
			const [, createdAt, id, continuation] = readCursor(workerId, cursor);
			index = events.findIndex(event => {
				const order = compareEvents(event, { createdAt, id });
				return continuation === null ? order > 0 : order >= 0;
			});
			if (index === -1) return { events: [], hasMore: false };
			// A continuation might have been consumed; don't apply its offset to another event.
			if (continuation !== null) startOffset = events[index].id === id ? offset ?? continuation : 0;
		}
	}
	const page: ChristinaUnreadPageEvent[] = [];
	let remaining = PAGE_CHARS;
	for (; index < events.length && page.length < size; index++) {
		const event = events[index];
		if (startOffset > event.message.length || splitsSurrogate(event.message, startOffset)) {
			throw new Error("Invalid christina unread message offset for this event.");
		}
		let end = Math.min(startOffset + remaining, event.message.length);
		if (splitsSurrogate(event.message, end)) end--;
		if (end === startOffset && end < event.message.length) {
			return { events: page, hasMore: true, nextCursor: pageCursor(workerId, event, startOffset) };
		}
		const truncated = end < event.message.length;
		page.push({ ...event, message: event.message.slice(startOffset, end), offset: startOffset,
			totalLength: event.message.length, truncated });
		if (truncated) {
			return { events: page, hasMore: true, nextCursor: pageCursor(workerId, event, end), nextOffset: end };
		}
		remaining -= end - startOffset;
		startOffset = 0;
	}
	return index < events.length
		? { events: page, hasMore: true, nextCursor: pageCursor(workerId, events[index - 1], null) }
		: { events: page, hasMore: false };
}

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

function isUnreadEvent(value: unknown): value is ChristinaUnreadEvent {
	if (!value || typeof value !== "object") return false;
	const event = value as Partial<ChristinaUnreadEvent>;
	return typeof event.id === "string" && event.id.length > 0 &&
		typeof event.workerId === "string" && workerOrdinal(event.workerId) !== undefined &&
		typeof event.message === "string" && nonnegativeInteger(event.createdAt);
}

function isImportedEventId(id: string): boolean {
	return id.startsWith("handoff-") || id.startsWith("legacy-");
}

function assertWorkerId(workerId: string): void {
	if (workerOrdinal(workerId) === undefined) throw new Error("Invalid christina worker ID for unread events.");
}

function warn(message: string): void {
	try { process.emitWarning(message); } catch { /* A post-commit warning cannot undo a published file. */ }
}

/** Unread events belong to the roster archive, not the resettable worker transcript. */
export class ChristinaUnreadEvents {
	private readonly archivePath: string;
	private readonly roster?: ChristinaRosterStore;
	private readonly directories: readonly string[];
	private readonly ownedArchive: fs.BigIntStats | undefined;

	private constructor(archivePath: string, roster?: ChristinaRosterStore) {
		this.archivePath = archivePath;
		this.roster = roster;
		const sessions = path.dirname(archivePath);
		const christina = path.dirname(sessions);
		this.directories = [path.dirname(christina), christina, sessions, archivePath];
		if (roster) {
			roster.assertOpen();
			this.ownedArchive = this.archive();
			if (!this.ownedArchive) throw new Error("Christina unread event archive is missing.");
		}
	}

	/** Production always opens from the held store, even if the Pi directory changed. */
	static open(store: ChristinaRosterStore): ChristinaUnreadEvents;
	static open(key: string, launchCwd: string): ChristinaUnreadEvents;
	static open(storeOrKey: ChristinaRosterStore | string, launchCwd?: string): ChristinaUnreadEvents {
		const roster = typeof storeOrKey === "string" ? ChristinaRosterStore.current(storeOrKey, launchCwd!) : storeOrKey;
		if (roster) {
			// Retained pre-upgrade stores must keep their original lease/prototype.
			// Their physical workers path was already captured when they opened.
			const physical = roster.archiveDirectory ?? path.dirname((roster as unknown as { dir: string }).dir);
			return new ChristinaUnreadEvents(physical, roster);
		}
		return new ChristinaUnreadEvents(mainSessionDir(storeOrKey as string, launchCwd));
	}

	/** Compatibility API for callers that accept an immediate write or exception. */
	record(workerId: string, message: string): void {
		const event = { id: randomUUID(), workerId, message, createdAt: Date.now() };
		if (!isUnreadEvent(event)) throw new Error("Invalid christina worker ID or message for unread events.");
		const archive = this.writableArchive();
		const events = this.readEvents(UNREAD_FILE, archive);
		this.commit(UNREAD_FILE, archive, [...events, event]);
	}

	/** Journal stable IDs before publishing; retries (including cold open) merge by identity. */
	persist(incoming: readonly ChristinaUnreadEvent[] = []): void {
		const archive = this.writableArchive();
		if (!incoming.every(isUnreadEvent)) throw new Error("Invalid pending christina unread event.");
		let { events: previous, publication } = this.readJournal(archive);
		if (publication) {
			const stage = path.join(this.archivePath, publication);
			const stat = statIfPresent(stage);
			if (!stat) {
				// Only the publication rename removes the named stage while the journal
				// still references it. A predecessor may already have consumed the event.
				this.finishPublished(archive, previous);
				previous = [];
			} else {
				if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Invalid christina unread publication stage.");
				// Retire the reference first: deleting a still-referenced stage would
				// be indistinguishable from committing its contents after a crash.
				this.commit(PENDING_FILE, archive, { events: previous });
				try {
					this.assertSameArchive(archive, this.writableArchive());
					fs.unlinkSync(stage);
				} catch { /* No journal references this private stage now. */ }
			}
		}
		if (!previous.length && !incoming.length) return;
		const receipts = this.readReceipts(archive);
		const pending = new Map(previous.filter(event => !receipts.has(event.id)).map(event => [event.id, event]));
		let changed = pending.size !== previous.length;
		for (const event of incoming) {
			if (receipts.has(event.id) || pending.has(event.id)) continue;
			pending.set(event.id, event);
			changed = true;
		}
		const events = [...pending.values()];
		if (changed) this.commit(PENDING_FILE, archive, { events });
		if (events.length) {
			const snapshot = this.readEvents(UNREAD_FILE, archive);
			for (const event of snapshot) pending.delete(event.id);
			if (pending.size) this.commit(UNREAD_FILE, archive, [...snapshot, ...pending.values()], events);
		}
		// The compatible snapshot is already committed. Retain the journal on
		// cleanup failure so a recovery can safely finish writing receipts later.
		try { this.finishPublished(archive, events); }
		catch { warn("Could not prune the committed christina unread event journal; it can be retried."); }
	}

	list(workerId: string): ChristinaUnreadEvent[] {
		assertWorkerId(workerId);
		this.roster?.assertOpen();
		return this.readEvents(UNREAD_FILE, this.archive()).filter((event) => event.workerId === workerId);
	}

	listUnreadPage(workerId: string, options: ChristinaUnreadPageOptions = {}): ChristinaUnreadPage {
		return paginate(this.list(workerId), workerId, options);
	}

	consume(workerId: string, ids: readonly string[]): void {
		assertWorkerId(workerId);
		if (ids.length === 0) return;
		const archive = this.writableArchive();
		const events = this.readEvents(UNREAD_FILE, archive);
		const selected = new Set(ids);
		const acknowledged = events.filter(event => event.workerId === workerId && selected.has(event.id));
		if (!acknowledged.length) return;
		const pending = new Set(this.readJournal(archive).events.map(event => event.id));
		const receipts = this.readReceipts(archive);
		const size = receipts.size;
		for (const { id } of acknowledged) {
			// Imported handoff events can be presented again after the snapshot no longer
			// contains them. Journal leftovers also need an acknowledgment fence.
			if (isImportedEventId(id) || pending.has(id)) receipts.add(id);
		}
		if (receipts.size !== size) this.commit(RECEIPT_FILE, archive, [...receipts]);
		// Receipts only fence re-enqueue; a failed consume still leaves its event visible.
		this.commit(UNREAD_FILE, archive, events.filter(event => event.workerId !== workerId || !selected.has(event.id)));
	}

	private archive(): fs.BigIntStats | undefined {
		// From the configured Pi cache down, never follow a symlink or junction.
		let stat: fs.BigIntStats | undefined;
		for (const dir of this.directories) {
			stat = statIfPresent(dir);
			if (!stat) break;
			if (!stat.isDirectory()) throw new Error(`Invalid christina unread event archive directory: ${dir}`);
		}
		if (this.ownedArchive && (!stat || !sameEntry(this.ownedArchive, stat))) {
			throw new Error("Christina unread event archive changed.");
		}
		return stat;
	}

	private writableArchive(): fs.BigIntStats {
		if (!this.roster) throw new Error("An active christina roster lease is required to write unread events.");
		this.roster.assertOpen();
		const archive = this.archive();
		if (!archive) throw new Error("Christina unread event archive is missing.");
		return archive;
	}

	private assertSameArchive(expected: fs.BigIntStats, current = this.archive()): void {
		if (!current || !sameEntry(expected, current)) throw new Error("Christina unread event archive changed.");
	}

	private readEvents(name: string, archive: fs.BigIntStats | undefined): ChristinaUnreadEvent[] {
		const events = this.readJson(name, archive);
		// Fail closed: partially reading a corrupt snapshot would discard events on the next write.
		if (!Array.isArray(events) || !events.every(isUnreadEvent) || new Set(events.map(({ id }) => id)).size !== events.length) {
			throw new Error("Invalid christina unread event data.");
		}
		return events;
	}

	private readJournal(archive: fs.BigIntStats): Journal {
		const journal = this.readJson(PENDING_FILE, archive);
		if (Array.isArray(journal) && !journal.length) return { events: [] }; // No journal.
		if (!journal || typeof journal !== "object") throw new Error("Invalid christina unread event journal.");
		const { events, publication } = journal as Partial<Journal>;
		if (!Array.isArray(events) || !events.every(isUnreadEvent) || new Set(events.map(({ id }) => id)).size !== events.length ||
			(publication !== undefined && (typeof publication !== "string" || !PUBLICATION_FILE.test(publication)))) {
			throw new Error("Invalid christina unread event journal.");
		}
		return { events, publication };
	}

	private readReceipts(archive: fs.BigIntStats): Set<string> {
		const ids = this.readJson(RECEIPT_FILE, archive);
		if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && id.length > 0)) {
			throw new Error("Invalid christina unread receipt data.");
		}
		return new Set(ids);
	}

	private readJson(name: string, archive: fs.BigIntStats | undefined): unknown {
		if (!archive) return [];
		const file = path.join(this.archivePath, name);
		const expected = statIfPresent(file);
		if (!expected) return [];
		if (!expected.isFile() || expected.nlink !== 1n) throw new Error("Invalid christina unread event file.");
		const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		try {
			const current = fs.fstatSync(fd, { bigint: true });
			if (!current.isFile() || current.nlink !== 1n || !sameEntry(expected, current)) {
				throw new Error("Christina unread event file changed while opening it.");
			}
			this.assertSameArchive(archive);
			const text = fs.readFileSync(fd, "utf8");
			try { return JSON.parse(text); } catch { throw new Error("Invalid christina unread event data."); }
		} finally {
			fs.closeSync(fd);
		}
	}

	private finishPublished(archive: fs.BigIntStats, events: readonly ChristinaUnreadEvent[]): void {
		const imports = events.filter(({ id }) => isImportedEventId(id));
		if (imports.length) {
			const receipts = this.readReceipts(archive);
			const size = receipts.size;
			for (const { id } of imports) receipts.add(id);
			if (receipts.size !== size) this.commit(RECEIPT_FILE, archive, [...receipts]);
		}
		this.assertSameArchive(archive, this.writableArchive());
		const file = path.join(this.archivePath, PENDING_FILE);
		if (!statIfPresent(file)) return;
		fs.unlinkSync(file);
		fsyncDirectoryBestEffort(this.archivePath);
	}

	private commit(name: string, archive: fs.BigIntStats, value: unknown, journaled?: ChristinaUnreadEvent[]): void {
		this.assertSameArchive(archive);
		const file = path.join(this.archivePath, name);
		const staged = `${file}.${randomUUID()}.${journaled ? "publish" : "tmp"}`;
		const fd = fs.openSync(staged, "wx", 0o600);
		let committed = false;
		let referenced = false;
		try {
			try {
				fs.writeFileSync(fd, JSON.stringify(value));
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			if (journaled) {
				this.commit(PENDING_FILE, archive, { events: journaled, publication: path.basename(staged) });
				referenced = true;
			}
			this.assertSameArchive(archive, this.writableArchive());
			fs.renameSync(staged, file);
			committed = true;
			// The rename is the commit point. Never report failure after publication.
			if (!fsyncDirectoryBestEffort(this.archivePath)) {
				warn("Could not sync the christina unread event archive directory after committing its snapshot.");
			}
		} finally {
			if (!committed && !referenced) {
				try {
					this.assertSameArchive(archive);
					fs.unlinkSync(staged);
				} catch { /* Unpublished staging files are never read as unread events. */ }
			}
		}
	}
}
