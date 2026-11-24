// Loaded once by the supervised macOS RPC process, before Pi imports spawn.
// Pi asks for detached Bash so it can cancel the *group* with kill(-pid).
// On Darwin libuv also creates a new session for detached:true. Preserve the
// group, but create it inside the supervisor's session before executing Bash.
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { accessSync, constants, statSync } = require('node:fs');
const { delimiter, isAbsolute, resolve } = require('node:path');

function resolveShell(file, options) {
	if (isAbsolute(file)) return file;
	const cwd = options.cwd ?? process.cwd();
	if (file.includes('/')) return resolve(cwd, file);
	// Node searches the default POSIX PATH when an explicit env omits PATH.
	// An empty PATH is different: it searches the supplied cwd only.
	const searchPath = (options.env == null ? process.env.PATH : options.env.PATH) ?? '/usr/bin:/bin';
	for (const dir of searchPath.split(delimiter)) {
		const candidate = resolve(cwd, dir, file);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch { /* Continue searching the effective shell PATH. */ }
	}
	throw new Error(`Cannot resolve supervised shell: ${file}`);
}

function installForRpcRoot(helper) {
	if (!isAbsolute(helper)) throw new Error('Invalid macOS Bash process-group launcher');
	delete process.env.MPEP_POSIX_GROUP_EXECUTABLE;

	const spawn = childProcess.spawn;
	childProcess.spawn = function spawnWithManagedBashGroup(file, args, options) {
		// Match Pi's local POSIX shell invocation, including a custom shellPath.
		// Unrelated spawns (and nested RPC supervisors) retain Node's own behavior.
		const stdio = options?.stdio;
		if (options?.detached === true && !options.shell && Array.isArray(args) &&
			args.length === 2 && args[0] === '-c' && Array.isArray(stdio) &&
			stdio[0] === 'ignore' && stdio[1] === 'pipe' && stdio[2] === 'pipe') {
			return spawn(helper, ['--bash-process-group', resolveShell(file, options), ...args], {
				...options, detached: false,
			});
		}
		return Reflect.apply(spawn, this, arguments);
	};
	syncBuiltinESMExports();
}

// Only the native launcher supplies this one-shot marker to the RPC root.
// fork() inherits --require via execArgv, but not the consumed marker. Such a
// child must keep its native spawn implementation and run its own entry point.
const helper = process.env.MPEP_POSIX_GROUP_EXECUTABLE;
if (helper !== undefined && process.env.MPEP_POSIX_BASH_ADAPTER_TOKEN === undefined) installForRpcRoot(helper);

// The standalone Pi extension uses the same resolver without patching Bun's
// child_process module. Its marker distinguishes that path from the preload.
module.exports = { resolveShell };
