/* Native POSIX RPC supervisor. The Node owner provides an EOF-only socket at
 * fd 3 and a private, lease-bound receipt at fd 4. Neither reaches Bash or Pi.
 *
 * Build Linux assets with Clang targeting x86_64-linux-gnu or aarch64-linux-gnu:
 *   -fuse-ld=lld -nostdlib -static -ffreestanding -fno-stack-protector -Os -Wl,--strip-all
 * Build macOS assets with the SDK, Clang -arch x86_64 or arm64, -Os and
 *   -mmacosx-version-min=11.0 -Wl,-adhoc_codesign
 */
#if defined(__linux__)
#include "posix-supervisor-linux.h"
#elif defined(__APPLE__)
#include "posix-supervisor-darwin.h"
#else
#error Unsupported POSIX supervisor platform
#endif

#define OWNER_FD 3
#define STATE_FD 4
#define READY_OFFSET 0
#define COMMAND_OFFSET 1
#define DONE_OFFSET 2
#define ARMED_OFFSET 3
#define VERSION_OFFSET 4
#define POLL_MS 30
#define GRACE_MS 1500
#if defined(__linux__)
#define WAIT_OPTIONS (WNOHANG | 0x40000000) /* __WALL: also reap clone children. */
#else
#define WAIT_OPTIONS WNOHANG
#endif

static int set_state(int offset, char value) {
	long n;
	do n = pwrite(STATE_FD, &value, 1, offset); while (n < 0 && errno == EINTR);
	if (n != 1) return 0;
	do n = fsync(STATE_FD); while (n < 0 && errno == EINTR);
	return n == 0;
}

static int state_at(int offset) {
	char value;
	long n;
	do n = pread(STATE_FD, &value, 1, offset); while (n < 0 && errno == EINTR);
	return n == 1 ? (unsigned char)value : -1;
}

static char command(void) {
	int c = state_at(COMMAND_OFFSET);
	return c < 0 ? 'K' : (char)c;
}

static int owner_closed(int ms) {
	struct pollfd fd = { OWNER_FD, POLLIN, 0 };
	int n;
	/* The owner never writes: every event is EOF, protocol error, or failure.
	 * Use readiness rather than PPID/kill(0), which can confuse dead/reused PIDs.
	 */
	do n = poll(&fd, 1, ms); while (n < 0 && errno == EINTR);
	return n != 0;
}

static void idle(void) {
	(void)poll(0, 0, POLL_MS);
}

static long now_ms(void) {
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return -1;
	return ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int fail(const char *message, unsigned length) {
	(void)write(2, message, length);
	return 125;
}

#define FAIL(message) fail(message "\n", sizeof(message))

#if defined(__linux__)
/* Signal only direct children: an unreaped child retains its PID and orphans
 * are repeatedly adopted here, even when they fork, setsid(), or change PGID.
 * /proc can omit entries during concurrent exits. Only waitpid(ECHILD), not
 * an empty or incomplete procfs snapshot, can finish teardown.
 */
static void kill_adopted_children(void) {
	int fd = (int)open_children();
	if (fd < 0) return;
	char buffer[1024];
	unsigned pid = 0;
	long length;
	while ((length = read(fd, buffer, sizeof(buffer))) > 0) {
		for (long i = 0; i < length; ++i) {
			char next = buffer[i];
			if (next >= '0' && next <= '9') pid = pid * 10 + (unsigned)(next - '0');
			else if (pid) {
				(void)kill(pid, SIGKILL);
				pid = 0;
			}
		}
	}
	if (length == 0 && pid) (void)kill(pid, SIGKILL);
	(void)close(fd);
}
#else
static int *processes;
static int capacity;

/* Validate both acceptance of the actual version and rejection of a stale
 * version, before opening the launch gate. Negative tests only target self.
 */
static int supports_bound_signals(int sid) {
	struct mpep_proc_identity self;
	if (!read_identity(sid, &self)) return 0;
	if (signal_identity(sid, self.version ^ 1u, SIGCONT) != -1 || errno != ESRCH) return 0;
	return signal_identity(sid, self.version, SIGCONT) == 0;
}

/* The supervisor pins the SID through teardown. A candidate is eligible at
 * the membership check, not merely because its PID appeared in the snapshot.
 * Fetch the version BEFORE getsid(): delivery succeeds only for that same
 * generation. A prior setsid() stays outside; group changes without setsid()
 * (including Bash job control and the group launcher) remain in scope.
 */
static int scan_session(int sid, int terminate) {
	int estimate = proc_listallpids(0, 0);
	if (estimate <= 0 || estimate > INT_MAX / (int)sizeof(int) - 32) return -1;
	if (capacity < estimate + 32) {
		int next = estimate + 32;
		int *larger = realloc(processes, (unsigned)next * sizeof(int));
		if (!larger) return -1;
		processes = larger;
		capacity = next;
	}
	int count = proc_listallpids(processes, capacity * (int)sizeof(int));
	if (count <= 0 || count >= capacity) return -1;

	int found_self = 0;
	int observed_member = 0;
	for (int i = 0; i < count; ++i) {
		int pid = processes[i];
		if (pid == sid) {
			found_self = 1;
			continue;
		}
		if (!terminate || pid <= 0) continue;
		int member = getsid(pid);
		if (member != sid) {
			// If a row vanished, it may have forked since the snapshot.
			// Defer a clean pass unless it is known to be a zombie.
			if (member < 0 && !is_zombie(pid)) observed_member = 1;
			continue;
		}
		observed_member = 1;
		struct mpep_proc_identity candidate;
		if (read_identity(pid, &candidate) && getsid(pid) == sid) {
			(void)signal_identity(pid, candidate.version, SIGKILL);
		}
	}
	return found_self ? observed_member : -1;
}
#endif

static int supervise(int argc, char **argv, char **env) {
	if (argc < 3) return FAIL("MPEP POSIX supervisor: missing command");
	int sid = (int)getpid();
	if (getsid(0) != sid) return FAIL("MPEP POSIX supervisor: expected a new session");
	if (state_at(VERSION_OFFSET) != 1) return FAIL("MPEP POSIX supervisor: invalid receipt format");
	if (!retain_exited_children()) return FAIL("MPEP POSIX supervisor: cannot retain child identities");
#if defined(__linux__)
	if (set_subreaper() != 0) return FAIL("MPEP POSIX supervisor: cannot register Linux subreaper");
	int children = (int)open_children();
	if (children < 0) return FAIL("MPEP POSIX supervisor: cannot inspect Linux children via procfs");
	(void)close(children);
#else
	if (!supports_bound_signals(sid)) return FAIL("MPEP POSIX supervisor: macOS kernel lacks PID-version-bound signals");
	if (scan_session(sid, 0) != 0) return FAIL("MPEP POSIX supervisor: cannot register managed Bash session");
#endif
	if (!set_state(READY_OFFSET, 'R')) return FAIL("MPEP POSIX supervisor: cannot publish readiness");
	for (;;) {
		char request = command();
		if (request == 'T' || request == 'K' || owner_closed(0)) {
			return set_state(DONE_OFFSET, 'D') ? 0 : 125;
		}
		if (request == 'G') {
			if (state_at(ARMED_OFFSET) != 'A') return FAIL("MPEP POSIX supervisor: go without prepare");
			break;
		}
		(void)owner_closed(POLL_MS);
	}

	int root = (int)fork();
	if (root == 0) {
		(void)close(OWNER_FD);
		(void)close(STATE_FD);
		/* The loader never sees original environment names (e.g. DYLD_*).
		 * Restore those names only in the registered command child.
		 */
		char **original = env;
		for (char **entry = env; *entry; ++entry) {
			const char *prefix = "MPEP_POSIX_ENV_";
			char *key = *entry;
			while (*prefix && *prefix == *key) ++prefix, ++key;
			if (!*prefix) *original++ = key;
		}
		*original = 0;
#if defined(__APPLE__)
		/* The session is already managed, before Bash or any user code can
		 * run. -p also disables BASH_ENV and imported shell functions.
		 * The caller supplied the wrapper and positional argv; no interpolation.
		 */
		execve("/bin/bash", argv + 1, env);
#else
		execve(argv[1], argv + 2, env);
#endif
		_exit(FAIL("MPEP POSIX supervisor: cannot execute RPC command"));
	}
	if (root < 0) {
		(void)set_state(DONE_OFFSET, 'D');
		return FAIL("MPEP POSIX supervisor: cannot fork RPC command");
	}
	/* RPC stdio belongs to the command, not to this independent supervisor. */
	(void)close(0);
	(void)close(1);
	(void)close(2);

	long grace = 0;
	int root_status = 0, root_alive = 1, force = 0;
#if defined(__APPLE__)
	int empty_scans = 0;
#endif
	for (;;) {
		int status;
		int no_children = 0;
		for (;;) {
			int ended = (int)waitpid(-1, &status, WAIT_OPTIONS);
			if (ended == root) {
				root_status = status;
				root_alive = 0;
			}
			if (ended > 0 || (ended < 0 && errno == EINTR)) continue;
			no_children = ended < 0 && errno == ECHILD;
			break;
		}

		if (!force) {
			char request = command();
			if (no_children || !root_alive || request == 'K' || owner_closed(0)) force = 1;
			else if (request == 'T' && grace == 0) {
				(void)kill(root, SIGTERM);
				long now = now_ms();
				if (now < 0) force = 1;
				else grace = now + GRACE_MS;
			} else if (grace != 0) {
				long now = now_ms();
				if (now < 0 || now >= grace) force = 1;
			}
		}
		if (force) {
#if defined(__linux__)
			if (no_children) break;
			kill_adopted_children();
#else
			// Only the direct RPC child has a PID retained by our own waitpid.
			if (root_alive && !no_children) (void)kill(root, SIGKILL);
			/* A departing parent can fork immediately after a PID snapshot.
			 * Rescan the pinned session before declaring it empty.
			 */
			if (scan_session(sid, 1) == 0 && no_children) ++empty_scans;
			else empty_scans = 0;
			if (empty_scans >= 3) break;
#endif
			idle();
		} else {
			(void)owner_closed(POLL_MS);
		}
	}

	/* No successful supervisor exit until the containment boundary is empty. */
	if (!set_state(DONE_OFFSET, 'D')) return 125;
	return (root_status & 0x7f) ? 128 + (root_status & 0x7f) : (root_status >> 8) & 0xff;
}

#if defined(__linux__)
__attribute__((used, noreturn)) void start_from_stack(long *stack) {
	int argc = (int)stack[0];
	char **argv = (char **)(stack + 1);
	_exit(supervise(argc, argv, argv + argc + 1));
}
#if defined(__x86_64__)
__asm__(".global _start\n_start:\n mov %rsp, %rdi\n and $-16, %rsp\n call start_from_stack\n");
#else
__asm__(".global _start\n_start:\n mov x0, sp\n bl start_from_stack\n");
#endif
#else
int main(int argc, char **argv, char **env) {
	/* The caller passes the published record as fd 3 after syncing its
	 * directory entries. Refuse to acknowledge if the drive cannot flush.
	 */
	if (argc == 2 && strcmp(argv[1], "--full-sync-fd") == 0) {
		int result;
		do result = fcntl(3, F_FULLFSYNC); while (result == -1 && errno == EINTR);
		return result == 0 ? 0 : FAIL("MPEP storage: F_FULLFSYNC failed");
	}
	if (argc >= 2 && strcmp(argv[1], "--bash-process-group") == 0) {
		if (argc < 3 || argv[2][0] != '/') return FAIL("MPEP Bash group launcher: an absolute shell path is required");
		if (setpgid(0, 0) != 0) return FAIL("MPEP Bash group launcher: cannot create process group");
		execve(argv[2], argv + 2, env);
		return FAIL("MPEP Bash group launcher: cannot execute shell");
	}
	if (argc < 2) return FAIL("MPEP POSIX supervisor: missing launch information");
	int status = supervise(argc - 1, argv + 1, env);
	/* The temporary executable must stay available to the Pi Bash adapter
	 * until the entire managed session is gone, even if Node has crashed.
	 */
	if (argv[1][0]) {
		(void)unlink(argv[0]);
		(void)rmdir(argv[1]);
	}
	return status;
}
#endif
