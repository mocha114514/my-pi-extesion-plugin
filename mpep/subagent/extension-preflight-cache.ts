import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { identifyPreflightDirectory, type OwnedPreflightDirectory } from "./extension-preflight-assets.ts";
import { isStartupDirectoryStamp, matchesStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

const attemptName = /^attempt-[0-9a-f-]{36}$/;
const completedHead = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface FixedCompletion {
	key: string;
	attempt: string;
	attemptId: StartupDirectoryStamp;
	packagePath: string;
	packageId: StartupDirectoryStamp;
	head: string;
	layout: string;
	empty: boolean;
}

interface CompletedPackage {
	startupSource: string;
	empty: boolean;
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

/** One published pointer per scope. The working checkout never moves after its
 * install: package scripts may have embedded absolute paths inside it. */
export class FixedPreflightCache {
	readonly attempt: string;
	private readonly key: string;
	private readonly parents: string[];
	private readonly slot: string;
	private readonly seal: string;
	private readonly ref: string;

	constructor(agentDir: string, scope: { source: string; ref: string; role: string; cwd: string; projectTrusted: boolean; host: string }) {
		this.ref = scope.ref.toLowerCase();
		const cwd = fs.realpathSync.native(scope.cwd);
		const cwdId = identifyPreflightDirectory(cwd).identity;
		const agent = fs.realpathSync.native(agentDir);
		const agentId = identifyPreflightDirectory(agent).identity;
		this.key = digest({ ...scope, cwd, cwdId, agent, agentId });
		const root = join(agent, "mpep-cache");
		const subagent = join(root, "subagent");
		const cache = join(subagent, "extension-packages-v1");
		this.slot = join(cache, this.key.slice(0, 32));
		this.parents = [root, subagent, cache, this.slot];
		this.seal = join(this.slot, "completion.json");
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

	private authenticate(proof: FixedCompletion): CompletedPackage | undefined {
		if (!proof || proof.key !== this.key || typeof proof.attempt !== "string" || !attemptName.test(proof.attempt) ||
			typeof proof.packagePath !== "string" || !isStartupDirectoryStamp(proof.attemptId) || !isStartupDirectoryStamp(proof.packageId) ||
			typeof proof.empty !== "boolean" || typeof proof.head !== "string" || !completedHead.test(proof.head) ||
			!proof.head.startsWith(this.ref)) return;
		const attempt = join(this.slot, proof.attempt);
		const path = resolve(attempt, proof.packagePath);
		const attemptStat = directory(attempt);
		if (!attemptStat || !matchesStartupDirectory(proof.attemptId, attemptStat) || !isInside(attempt, path)) return;
		const stat = directory(path);
		if (!stat || !matchesStartupDirectory(proof.packageId, stat) || fs.realpathSync.native(path) !== path ||
			detachedHead(path) !== proof.head || packageLayout(path) !== proof.layout) return;
		return { startupSource: path, empty: proof.empty };
	}

	assertComplete(startupSource: string): void {
		if (this.find()?.startupSource !== startupSource) {
			throw new Error(`The completed private Git checkout changed before startup: ${startupSource}`);
		}
	}

	find(): CompletedPackage | undefined {
		if (!this.accessible(false)) return;
		try {
			const stat = fs.lstatSync(this.seal, { throwIfNoEntry: false });
			if (!stat?.isFile() || stat.size > 8192) return;
			return this.authenticate(JSON.parse(fs.readFileSync(this.seal, "utf8")));
		} catch (error) {
			if (!(error instanceof SyntaxError) && code(error) !== "ENOENT" && code(error) !== "ENOTDIR") throw error;
		}
	}

	/** Publish only after the parent confirms drain and removes its scratch. */
	publish(owned: OwnedPreflightDirectory, startupSource: string, head: string, empty: boolean): CompletedPackage {
		const winner = this.find();
		if (winner) return winner;
		if (owned.path !== this.attempt || !isInside(this.attempt, startupSource) || !this.accessible(false)) {
			throw new Error("Cannot seal a package outside the private installation attempt.");
		}
		const proof: FixedCompletion = {
			key: this.key, attempt: relative(this.slot, this.attempt), attemptId: owned.identity,
			packagePath: relative(this.attempt, startupSource), packageId: identifyPreflightDirectory(startupSource).identity,
			head, layout: packageLayout(startupSource), empty,
		};
		const result = this.authenticate(proof);
		if (!result) throw new Error("The completed fixed Git checkout no longer matches its verified installation.");
		const pending = join(this.attempt, "completion.json");
		const fd = fs.openSync(pending, "wx", 0o600);
		try {
			fs.writeFileSync(fd, JSON.stringify(proof));
			fs.fsyncSync(fd);
		} finally { fs.closeSync(fd); }
		try { fs.linkSync(pending, this.seal); }
		catch (error) {
			if (code(error) !== "EEXIST") throw error;
			const concurrent = this.find();
			if (concurrent) return concurrent;
			// An invalid pointer never authorizes deletion of the old checkout.
			// Repair the pointer atomically; a live reader retains its own path.
			fs.renameSync(pending, this.seal);
		}
		return result;
	}
}
