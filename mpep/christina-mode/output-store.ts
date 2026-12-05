import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { workerOrdinal } from "./paths.ts";
import { fsyncDirectoryBestEffort, linkPrivateArchive, sameFsIdentity } from "./storage-fs.ts";

export interface WorkerCompletionOutput {
	text: string;
	sessionId?: string;
	completedAt: number;
}

export interface WorkerOutput extends WorkerCompletionOutput {
	outputId: string;
}

export interface WorkerOutputSummary {
	outputId: string;
	completedAt: number;
	totalLength: number;
}

type OutputHeader = WorkerOutputSummary & { sessionId?: string };

const OUTPUT_DIR = "outputs";
const MAX_HEADER_BYTES = 4_096;
const OUTPUT_ID = /^[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const stat = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

function checkedDir(dir: string): fs.BigIntStats | undefined {
	const info = stat(dir);
	if (info && !info.isDirectory()) throw new Error("Invalid christina output directory.");
	return info;
}

function validateCompletion(value: WorkerCompletionOutput): void {
	if (typeof value?.text !== "string" || !value.text.trim() ||
		!Number.isSafeInteger(value.completedAt) || value.completedAt < 0 ||
		(value.sessionId !== undefined && (typeof value.sessionId !== "string" || !value.sessionId || value.sessionId.length > 512))) {
		throw new Error("Invalid christina worker completion output.");
	}
}

/** One write per completed task, in the roster slot that reset already clears. */
export class ChristinaOutputStore {
	private readonly archiveDirectory: string;

	constructor(archiveDirectory: string) {
		this.archiveDirectory = archiveDirectory;
	}

	private open(workerId: string, create = false) {
		if (workerOrdinal(workerId) === undefined) throw new Error("Invalid christina worker ID.");
		const workers = path.join(this.archiveDirectory, "workers");
		const slot = path.join(workers, workerId);
		const dir = path.join(slot, OUTPUT_DIR);
		const parents = [this.archiveDirectory, workers, slot].map(file => [file, checkedDir(file)] as const);
		if (parents.some(([, info]) => !info)) {
			if (create) throw new Error("Cannot save output without an existing christina worker slot.");
			return;
		}
		const checkParents = () => {
			for (const [file, info] of parents) {
				if (!sameFsIdentity(info!, checkedDir(file))) throw new Error("Christina worker slot changed during output access.");
			}
		};
		let info = checkedDir(dir);
		if (!info && create) {
			checkParents();
			fs.mkdirSync(dir, { mode: 0o700 });
			if (!fsyncDirectoryBestEffort(slot)) throw new Error("Could not sync the christina worker slot.");
			info = checkedDir(dir);
		}
		if (!info) return;
		const verify = () => {
			checkParents();
			if (!sameFsIdentity(info, checkedDir(dir))) throw new Error("Christina output directory changed during access.");
		};
		verify();
		return { dir, verify };
	}

	private latestId(dir: string): string | undefined {
		let latest: string | undefined;
		for (const name of fs.readdirSync(dir)) {
			const id = name.slice(0, -6);
			if (name.endsWith(".jsonl") && OUTPUT_ID.test(id) && (latest === undefined || id > latest)) latest = id;
		}
		return latest;
	}

	private readHeader(fd: number, outputId: string): { header: OutputHeader; bodyStart: number } {
		const bytes = Buffer.allocUnsafe(MAX_HEADER_BYTES);
		const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
		const newline = bytes.subarray(0, read).indexOf(0x0a);
		if (newline < 0) throw new Error("Invalid christina output header.");
		const header = JSON.parse(bytes.toString("utf8", 0, newline)) as OutputHeader;
		if (header?.outputId !== outputId || !Number.isSafeInteger(header.completedAt) || header.completedAt < 0 ||
			!Number.isSafeInteger(header.totalLength) || header.totalLength < 1 ||
			(header.sessionId !== undefined && (typeof header.sessionId !== "string" || !header.sessionId || header.sessionId.length > 512))) {
			throw new Error("Invalid christina output header.");
		}
		return { header, bodyStart: newline + 1 };
	}

	persist(workerId: string, completion: WorkerCompletionOutput): WorkerOutputSummary {
		validateCompletion(completion);
		const archive = this.open(workerId, true);
		if (!archive) throw new Error("Could not open christina output storage.");
		const { dir, verify } = archive;
		const latest = this.latestId(dir);
		// This order survives reopen, ties in completedAt, and system clock changes.
		const sequence = latest ? BigInt(`0x${latest.slice(0, 16)}`) + 1n : 1n;
		const outputId = `${sequence.toString(16).padStart(16, "0")}-${randomUUID()}`;
		if (!OUTPUT_ID.test(outputId)) throw new Error("Christina output sequence exhausted.");
		const { text, completedAt, sessionId } = completion;
		const summary = { outputId, completedAt, totalLength: text.length };
		const header = JSON.stringify({ ...summary, sessionId });
		if (Buffer.byteLength(header) >= MAX_HEADER_BYTES) throw new Error("Christina output header is too large.");
		const file = path.join(dir, `${outputId}.jsonl`);
		verify();
		// Publish the small metadata header and exact text together. Summary reads
		// only the header and does not parse or allocate the full report body.
		const rollback = linkPrivateArchive(file, `${header}\n${JSON.stringify(text)}`, ".output-");
		try {
			verify();
			const written = stat(file);
			if (!written?.isFile() || written.nlink !== 1n || !fsyncDirectoryBestEffort(dir)) {
				throw new Error("Could not confirm durability of the christina worker output.");
			}
		} catch (error) {
			// The helper removes only the path still proven to be our publication.
			rollback();
			throw error;
		}
		return summary;
	}

	private read<T>(archive: { dir: string; verify(): void }, outputId: string, load: (fd: number) => T): T | undefined {
		const file = path.join(archive.dir, `${outputId}.jsonl`);
		const before = stat(file);
		if (!before) return undefined;
		const matches = (info: fs.BigIntStats | undefined) => info?.isFile() && info.nlink === 1n &&
			sameFsIdentity(before, info) && info.size === before.size && info.mtimeNs === before.mtimeNs;
		if (!matches(before)) throw new Error("Invalid christina output file.");
		const fd = fs.openSync(file, "r");
		let output: T;
		try {
			if (!matches(fs.fstatSync(fd, { bigint: true }))) throw new Error("Christina output file changed before reading.");
			output = load(fd);
			if (!matches(fs.fstatSync(fd, { bigint: true })) || !matches(stat(file))) {
				throw new Error("Christina output file changed while reading.");
			}
		} finally {
			fs.closeSync(fd);
		}
		archive.verify();
		return output;
	}

	getOutput(workerId: string, outputId: string): WorkerOutput | undefined {
		if (!OUTPUT_ID.test(outputId)) return undefined;
		const archive = this.open(workerId);
		return archive && this.read(archive, outputId, fd => {
			const { header: { completedAt, sessionId, totalLength }, bodyStart } = this.readHeader(fd, outputId);
			const raw = fs.readFileSync(fd, "utf8");
			// The header's measured byte boundary need not equal its UTF-16 length.
			if (Buffer.byteLength(raw.slice(0, raw.indexOf("\n") + 1)) !== bodyStart) throw new Error("Invalid christina output record.");
			const text = JSON.parse(raw.slice(raw.indexOf("\n") + 1)) as unknown;
			if (typeof text !== "string" || text.length !== totalLength) throw new Error("Christina output body does not match its header.");
			return { outputId, completedAt, ...(sessionId !== undefined ? { sessionId } : {}), text };
		});
	}

	getLatestOutput(workerId: string): WorkerOutputSummary | undefined {
		const archive = this.open(workerId);
		if (!archive) return;
		const id = this.latestId(archive.dir);
		return id === undefined ? undefined : this.read(archive, id, fd => {
			const { header: { outputId, completedAt, totalLength } } = this.readHeader(fd, id);
			return { outputId, completedAt, totalLength };
		});
	}
}
