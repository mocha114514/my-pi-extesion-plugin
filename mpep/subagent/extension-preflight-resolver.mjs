import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function readPreflightJob() {
	const raw = process.env.MPEP_SUBAGENT_PREFLIGHT_JOB;
	delete process.env.MPEP_SUBAGENT_PREFLIGHT_JOB;
	return JSON.parse(raw);
}

export async function resolveToFile({ DefaultPackageManager, SettingsManager }, job) {
	const { cwd = process.cwd(), agentDir, source, projectTrusted, reply, checkout } = job;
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
		const npmCommand = SettingsManager.create(cwd, agentDir, { projectTrusted }).getNpmCommand();
		const createManager = (installDir) => new DefaultPackageManager({
			cwd, agentDir: installDir, settingsManager: SettingsManager.inMemory({ npmCommand }, { projectTrusted }),
			// The parent already bounds the diagnostic pipes and closes stdin. Pi's
			// capture mode can override Git's custom SSH executable/configuration.
			commandOutput: "inherit",
		});
		let manager = createManager(agentDir);
		const parsed = manager.parseSource(source);
		const fixedGit = parsed.type === "git" && /^[0-9a-f]{7,64}$/i.test(parsed.ref ?? "");
		const offline = /^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "");
		if (fixedGit && offline) throw new Error("Cannot verify a completed private Git checkout in offline preflight.");
		const privateNpm = parsed.type === "npm" && !offline;
		if (fixedGit || privateNpm) {
			if (!checkout) throw new Error("Preflight requires a private package directory for this source.");
			// A killed clone can look installed to Pi, even if dependency setup
			// never completed. npm would reconcile every package in a shared
			// temporary project. Use a fresh, single-request install for either.
			manager = createManager(checkout);
			if (fixedGit) {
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
			if (fixedGit) {
				startupSource = manager.getGitInstallPath(parsed, "temporary");
				const head = (await manager.runCommandCapture("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
					cwd: startupSource, timeoutMs: 10_000,
				})).trim().toLowerCase();
				if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || !head.startsWith(parsed.ref.toLowerCase())) {
					throw new Error(`The completed Git checkout does not match ${parsed.ref}.`);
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
