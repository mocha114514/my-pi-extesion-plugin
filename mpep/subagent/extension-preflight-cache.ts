import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { identifyPreflightDirectory, type OwnedPreflightDirectory } from "./extension-preflight-assets.ts";
import { isStartupDirectoryStamp, matchesBoundStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const attemptName = new RegExp(`^attempt-${uuid}$`);
const privateAttemptName = new RegExp(`^\\.preflight-${uuid}$`);
const completedHead = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Completion {
	key: string;
	attemptId: StartupDirectoryStamp;
	packagePath: string;
	packageId: StartupDirectoryStamp;
	layout: string;
	empty: boolean;
}

interface FixedCompletion extends Completion {
	attempt: string;
	head: string;
	verifiedCommit: true;
}

export interface CompletedPackage {
	startupSource: string;
	empty: boolean;
	assertComplete(): void;
}

export interface PreflightCacheScope {
	source: string;
	role: string;
	cwd: string;
	projectTrusted: boolean;
	host: string;
}

function scopeKey(agentDir: string, scope: PreflightCacheScope): string {
	const cwd = fs.realpathSync.native(scope.cwd);
	const cwdId = identifyPreflightDirectory(cwd).identity;
	const agent = fs.realpathSync.native(agentDir);
	const agentId = identifyPreflightDirectory(agent).identity;
	return digest({ ...scope, cwd, cwdId, agent, agentId });
}

function directory(path: string) {
	const stat = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return stat?.isDirectory() ? stat : undefined;
}

function isInside(parent: string, path: string): boolean {
	const child = relative(parent, path);
	return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function detachedHead(path: string): string | undefined {
	if (!directory(join(path, ".git"))) return;
	const file = join(path, ".git", "HEAD");
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (stat?.isFile() && stat.size <= 128) return fs.readFileSync(file, "utf8").trim().toLowerCase();
}

/** Basic evidence of the installed layout, not an integrity hash of all dependency files. */
function packageLayout(path: string): string {
	return digest(["package.json", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "node_modules"].map((name) => {
		const stat = fs.lstatSync(join(path, name), { bigint: true, throwIfNoEntry: false });
		return stat && [stampStartupDirectory(stat), stat.isDirectory() ? "dir" : `${stat.size}:${stat.mtimeNs}`];
	}));
}

function installationLayout(attempt: string, path: string): string {
	const layouts = [packageLayout(path)];
	// npm dependencies and the lockfile may live at the prefix, above the
	// installed package. Record that layout as well as the package itself.
	for (let parent = resolve(path, ".."); isInside(attempt, parent); parent = resolve(parent, "..")) {
		layouts.push(packageLayout(parent));
	}
	return digest(layouts);
}

function completion(key: string, owned: OwnedPreflightDirectory, path: string, empty: boolean): Completion {
	if (!isInside(owned.path, path)) throw new Error("Cannot seal a package outside its private installation attempt.");
	return {
		key, attemptId: owned.identity, packagePath: relative(owned.path, path),
		packageId: identifyPreflightDirectory(path).identity, layout: installationLayout(owned.path, path), empty,
	};
}

function authenticate(attempt: string, key: string, proof: Completion): string | undefined {
	if (!proof || proof.key !== key || typeof proof.packagePath !== "string" ||
		!isStartupDirectoryStamp(proof.attemptId) || !isStartupDirectoryStamp(proof.packageId) ||
		typeof proof.empty !== "boolean") return;
	const path = resolve(attempt, proof.packagePath);
	const attemptStat = directory(attempt);
	if (!attemptStat || !matchesBoundStartupDirectory(proof.attemptId, attemptStat) || !isInside(attempt, path)) return;
	const stat = directory(path);
	if (!stat || !matchesBoundStartupDirectory(proof.packageId, stat) || fs.realpathSync.native(path) !== path ||
		installationLayout(attempt, path) !== proof.layout) return;
	return path;
}

function readSeal<T>(file: string, authenticate: (proof: T) => string | undefined): { startupSource: string; proof: T } | undefined {
	try {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size > 8192) return;
		const proof = JSON.parse(fs.readFileSync(file, "utf8"));
		const startupSource = authenticate(proof);
		if (startupSource) return { startupSource, proof };
	} catch (error) {
		if (!(error instanceof SyntaxError) && code(error) !== "ENOENT" && code(error) !== "ENOTDIR") throw error;
	}
}

function writeSeal(file: string, proof: Completion): void {
	const fd = fs.openSync(file, "wx", 0o600);
	try {
		fs.writeFileSync(fd, JSON.stringify(proof));
		fs.fsyncSync(fd);
	} finally { fs.closeSync(fd); }
}

/** The installed checkout never moves: scripts may embed absolute paths in it. */
export class FixedPreflightCache {
	readonly attempt: string;
	private readonly key: string;
	private readonly parents: string[];
	private readonly slot: string;
	private readonly ref: string;

	constructor(agentDir: string, scope: PreflightCacheScope & { ref: string }) {
		this.ref = scope.ref.toLowerCase();
		const agent = fs.realpathSync.native(agentDir);
		this.key = scopeKey(agent, scope);
		const root = join(agent, "mpep-cache");
		const subagent = join(root, "subagent");
		const cache = join(subagent, "extension-packages-v1");
		this.slot = join(cache, this.key.slice(0, 32));
		this.parents = [root, subagent, cache, this.slot];
		this.attempt = join(this.slot, `attempt-${randomUUID()}`);
	}

	private accessible(create: boolean): boolean {
		for (const parent of this.parents) {
			if (create) {
				try { fs.mkdirSync(parent, { mode: 0o700 }); }
				catch (error) { if (code(error) !== "EEXIST") throw error; }
			}
			if (!directory(parent)) return false;
		}
		return true;
	}

	start(): OwnedPreflightDirectory {
		if (!this.accessible(true)) throw new Error("The private fixed-package cache is not a directory.");
		fs.mkdirSync(this.attempt, { mode: 0o700 });
		return identifyPreflightDirectory(this.attempt);
	}

	private authenticate = (proof: FixedCompletion): string | undefined => {
		if (!proof || proof.verifiedCommit !== true || typeof proof.attempt !== "string" || !attemptName.test(proof.attempt) ||
			typeof proof.head !== "string" || !completedHead.test(proof.head) || !proof.head.startsWith(this.ref)) return;
		const path = authenticate(join(this.slot, proof.attempt), this.key, proof);
		if (path && detachedHead(path) === proof.head) return path;
	};

	private result(startupSource: string, empty: boolean): CompletedPackage {
		return { startupSource, empty, assertComplete: () => this.assertComplete(startupSource) };
	}

	assertComplete(startupSource: string): void {
		if (this.find()?.startupSource !== startupSource) {
			throw new Error(`The completed private Git checkout changed before startup: ${startupSource}`);
		}
	}

	private selection(): { next: string; winner?: CompletedPackage } {
		// Never replace an invalid pointer in place: two independent repairers
		// could each read it and then overwrite a different valid winner. Append
		// to the next generation via an exclusive hard link instead. There is no
		// lock to strand if a publisher stops, and old checkouts stay untouched.
		let previous: string | undefined;
		for (let generation = 0; ; generation++) {
			const next = join(this.slot, generation === 0 ? "completion.json" : `completion.${generation}.json`);
			if (!fs.lstatSync(next, { throwIfNoEntry: false })) {
				const verified = previous && readSeal(previous, this.authenticate);
				return { next, winner: verified ? this.result(verified.startupSource, verified.proof.empty) : undefined };
			}
			previous = next;
		}
	}

	find(): CompletedPackage | undefined {
		if (this.accessible(false)) return this.selection().winner;
	}

	/** Publish only after the parent confirms drain and removes its scratch. */
	publish(owned: OwnedPreflightDirectory, startupSource: string, head: string, empty: boolean): CompletedPackage {
		const winner = this.find();
		if (winner) return winner;
		if (owned.path !== this.attempt || !isInside(this.attempt, startupSource) || !this.accessible(false)) {
			throw new Error("Cannot seal a package outside the private installation attempt.");
		}
		const proof: FixedCompletion = {
			...completion(this.key, owned, startupSource, empty),
			attempt: relative(this.slot, this.attempt), head, verifiedCommit: true,
		};
		if (!this.authenticate(proof)) throw new Error("The completed fixed Git checkout no longer matches its verified installation.");
		const pending = join(this.attempt, "completion.json");
		writeSeal(pending, proof);
		for (;;) {
			const { next, winner } = this.selection();
			if (winner) return winner;
			try {
				fs.linkSync(pending, next);
				return this.result(startupSource, empty);
			} catch (error) {
				if (code(error) !== "EEXIST") throw error;
			}
		}
	}
}

/** Mutable sources install afresh online; offline reuse stays inside the same
 * mailbox and never mistakes an unhanded-off attempt for a completed install. */
export class MailboxPreflightCache {
	readonly root: string;
	private readonly key: string;

	constructor(root: string, agentDir: string, scope: PreflightCacheScope) {
		this.root = fs.realpathSync.native(root);
		this.key = scopeKey(agentDir, scope);
	}

	private result(attempt: string, startupSource: string, proof: Completion, published: () => boolean): CompletedPackage {
		const seal = join(attempt, "completion.json");
		const expected = digest(proof);
		const check = (candidate: Completion) => authenticate(attempt, this.key, candidate);
		return {
			startupSource, empty: proof.empty,
			assertComplete: () => {
				if (published()) {
					const current = readSeal(seal, check);
					if (current?.startupSource === startupSource && digest(current.proof) === expected) return;
				} else if (check(proof) === startupSource) return;
				throw new Error(`The completed private package changed before startup: ${startupSource}`);
			},
		};
	}

	find(): CompletedPackage | undefined {
		let latest: { time: bigint; result: CompletedPackage } | undefined;
		for (const name of fs.readdirSync(this.root)) {
			if (!privateAttemptName.test(name)) continue;
			const attempt = join(this.root, name);
			if (!directory(attempt)) continue;
			const seal = join(attempt, "completion.json");
			const time = fs.lstatSync(seal, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
			if (time === undefined || (latest && latest.time > time)) continue;
			const verified = readSeal<Completion>(seal, proof => authenticate(attempt, this.key, proof));
			if (verified) latest = { time, result: this.result(attempt, verified.startupSource, verified.proof, () => true) };
		}
		return latest?.result;
	}

	prepare(owned: OwnedPreflightDirectory, startupSource: string, empty: boolean): CompletedPackage & { publish(): void } {
		const attempt = owned.path;
		const proof = completion(this.key, owned, startupSource, empty);
		let published = false;
		const result = this.result(attempt, startupSource, proof, () => published);
		result.assertComplete();
		return {
			...result,
			publish: () => {
				result.assertComplete();
				const seal = join(attempt, "completion.json");
				const pending = join(attempt, `.completion-${randomUUID()}.tmp`);
				try {
					writeSeal(pending, proof);
					fs.linkSync(pending, seal);
					published = true;
				} finally { fs.rmSync(pending, { force: true }); }
			},
		};
	}
}
