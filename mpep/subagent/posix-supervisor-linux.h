/* Freestanding Linux ABI for the bundled supervisor: no libc or loader dependency.
 * The supervisor is single-threaded; clone(SIGCHLD) creates a regular fork child.
 */
#if defined(__x86_64__)
#define ABI(x64, arm64) x64
static long syscall5(long n, long a, long b, long c, long d, long e) {
	register long r10 __asm__("r10") = d;
	register long r8 __asm__("r8") = e;
	__asm__ volatile("syscall" : "+a"(n) : "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8) : "rcx", "r11", "memory");
	return n;
}
#elif defined(__aarch64__)
#define ABI(x64, arm64) arm64
static long syscall5(long n, long a, long b, long c, long d, long e) {
	register long x8 __asm__("x8") = n;
	register long x0 __asm__("x0") = a;
	register long x1 __asm__("x1") = b;
	register long x2 __asm__("x2") = c;
	register long x3 __asm__("x3") = d;
	register long x4 __asm__("x4") = e;
	__asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4) : "memory");
	return x0;
}
#else
#error Unsupported Linux supervisor architecture
#endif

static int errno;
static long checked(long result) {
	if (result >= 0) return result;
	errno = (int)-result;
	return -1;
}

#define EINTR 4
#define ECHILD 10
#define WNOHANG 1
#define SIGKILL 9
#define SIGTERM 15
#define SIGCHLD 17
#define POLLIN 1
#define CLOCK_MONOTONIC 1
#define PR_SET_CHILD_SUBREAPER 36

struct pollfd { int fd; short events; short revents; };
struct timespec { long tv_sec; long tv_nsec; };

#define sys(n, a, b, c, d, e) checked(syscall5(n, (long)(a), (long)(b), (long)(c), (long)(d), (long)(e)))
#define read(fd, buf, len) sys(ABI(0, 63), fd, buf, len, 0, 0)
#define write(fd, buf, len) sys(ABI(1, 64), fd, buf, len, 0, 0)
#define close(fd) sys(ABI(3, 57), fd, 0, 0, 0, 0)
#define pread(fd, buf, len, off) sys(ABI(17, 67), fd, buf, len, off, 0)
#define pwrite(fd, buf, len, off) sys(ABI(18, 68), fd, buf, len, off, 0)
#define fsync(fd) sys(ABI(74, 82), fd, 0, 0, 0, 0)
#define open_children() sys(ABI(257, 56), -100, "/proc/thread-self/children", 0, 0, 0)
#define fork() sys(ABI(56, 220), SIGCHLD, 0, 0, 0, 0)
#define execve(file, argv, env) sys(ABI(59, 221), file, argv, env, 0, 0)
#define waitpid(pid, status, options) sys(ABI(61, 260), pid, status, options, 0, 0)
#define kill(pid, sig) sys(ABI(62, 129), pid, sig, 0, 0, 0)
#define getpid() sys(ABI(39, 172), 0, 0, 0, 0, 0)
#define getsid(pid) sys(ABI(124, 156), pid, 0, 0, 0, 0)
#define set_subreaper() sys(ABI(157, 167), PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
#define clock_gettime(clock, ts) sys(ABI(228, 113), clock, ts, 0, 0, 0)

static int retain_exited_children(void) {
	/* All zeroes are SIG_DFL with no flags or mask. Do not inherit a
	 * SIGCHLD ignore disposition that would allow automatic PID reuse.
	 */
	const unsigned long default_action[4] = { 0, 0, 0, 0 };
	return sys(ABI(13, 134), SIGCHLD, default_action, 0, 8, 0) == 0;
}

static int poll(struct pollfd *fds, int count, int ms) {
	struct timespec timeout = { ms / 1000, (ms % 1000) * 1000000L };
	return (int)sys(ABI(271, 73), fds, count, &timeout, 0, 0);
}

__attribute__((noreturn)) static void _exit(int code) {
	(void)sys(ABI(60, 93), code, 0, 0, 0, 0);
	__builtin_unreachable();
}
