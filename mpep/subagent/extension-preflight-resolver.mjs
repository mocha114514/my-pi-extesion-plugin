import { realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function readPreflightJob() {
	const raw = process.env.MPEP_SUBAGENT_PREFLIGHT_JOB;
	delete process.env.MPEP_SUBAGENT_PREFLIGHT_JOB;
	return JSON.parse(raw);
}

export async function resolveToFile({ DefaultPackageManager, SettingsManager }, job) {
	const { cwd, cwdIdentity, agentDir, source, projectTrusted, npmCommand, reply, checkout } = job;
	try {
		if (job.embedded) {
			// --offline applies to Pi's isolated bootstrap, not to this job's resolver.
			if (job.offline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = job.offline;
			process.env.PI_CODING_AGENT_DIR = agentDir;
		}
		// Some Pi versions launch Git/npm without a cwd override. Switch only
		// after the runtime and host SDK have loaded in the neutral directory.
		process.chdir(cwd);
		const current = statSync(".", { bigint: true });
		if (!cwdIdentity || realpathSync.native(cwd) !== cwd || !current.isDirectory() ||
			cwdIdentity.dev !== String(current.dev) || cwdIdentity.ino !== String(current.ino) ||
			(process.platform === "win32" && !cwdIdentity.birthtimeNs) ||
			(cwdIdentity.birthtimeNs && cwdIdentity.birthtimeNs !== String(current.birthtimeNs))) {
			throw new Error("The authorized package preflight directory changed before resolver startup.");
		}
		// npmCommand is the parent-authorized snapshot; never reopen Pi settings here.
		const createManager = (installDir) => new DefaultPackageManager({
			cwd, agentDir: installDir, settingsManager: SettingsManager.inMemory({ npmCommand }, { projectTrusted }),
			// The parent already bounds the diagnostic pipes and closes stdin. Pi's
			// capture mode can override Git's custom SSH executable/configuration.
			commandOutput: "inherit",
		});
		let manager = createManager(agentDir);
		const parsed = manager.parseSource(source);
		const privateGit = parsed.type === "git";
		const privateNpm = parsed.type === "npm";
		const fixedGit = privateGit && /^[0-9a-f]{7,64}$/i.test(parsed.ref ?? "");
		if (privateGit || privateNpm) {
			if (/^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) {
				throw new Error("Offline package preflight must use a completed private installation.");
			}
			if (!checkout) throw new Error("Preflight requires a private package directory for this source.");
			// Pi sees an existing clone as installed even if dependency setup was
			// interrupted. npm also reconciles every package in its temporary
			// project. Always give either resolver a fresh single-request root.
			manager = createManager(checkout);
			if (privateGit) {
				// Keep Pi's install/checkout/dependency logic but omit the default
				// shared path hierarchy. Windows Git/npm must be able to chdir here.
				const nativePath = manager.getGitInstallPath.bind(manager);
				manager.getGitInstallPath = (git, scope) => scope === "temporary" ? join(checkout, "checkout") : nativePath(git, scope);
			}
		}
		const resolved = await manager.resolveExtensionSources([source], { temporary: true });
		let startupSource;
		let fixedHead;
		if (!resolved.installFailures?.length) {
			if (privateNpm) startupSource = manager.getNpmInstallPath(parsed, "temporary");
			if (privateGit) startupSource = manager.getGitInstallPath(parsed, "temporary");
			if (fixedGit) {
				const git = async (...args) => (await manager.runCommandCapture("git", args, {
					cwd: startupSource, timeoutMs: 10_000,
				})).trim();
				const ref = parsed.ref;
				const namedRefs = [`refs/${ref}`, `refs/tags/${ref}`, `refs/heads/${ref}`, `refs/remotes/${ref}`, `refs/remotes/${ref}/HEAD`];
				const names = await git("for-each-ref", "--format=%(refname)", ...namedRefs);
				if (names.split(/\r?\n/).some(name => namedRefs.includes(name))) {
					throw new Error(`Git revision ${ref} is a named ref, not a fixed commit. Use a full ref name for a tag or branch.`);
				}
				const head = (await git("rev-parse", "--verify", "HEAD^{commit}")).toLowerCase();
				const object = (await git("rev-parse", `--disambiguate=${ref.toLowerCase()}`)).toLowerCase();
				if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || object !== head) {
					throw new Error(`Git revision ${ref} is not the unique commit of the completed checkout.`);
				}
				fixedHead = head;
			}
			if (startupSource && !statSync(startupSource, { throwIfNoEntry: false })?.isDirectory()) {
				throw new Error(`Pi did not complete installation of ${source}.`);
			}
		}
		writeFileSync(reply, JSON.stringify({ resolved, startupSource, fixedHead }), { flag: "wx", mode: 0o600 });
		return 0;
	} catch (error) {
		writeFileSync(reply, JSON.stringify({ error: String(error) }), { flag: "wx", mode: 0o600 });
		return 1;
	}
}
