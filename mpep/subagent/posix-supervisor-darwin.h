/* 64-bit Darwin ABI. SDK-less cross builds declare the public libSystem
 * functions here; the version-bound proc_info calls below are XNU SPI.
 */
#include <stddef.h>
#include <stdint.h>

#if defined(MPEP_CROSS_DARWIN)
#include <limits.h>

#define ESRCH 3
#define EINTR 4
#define ECHILD 10
#define SIGKILL 9
#define SIGTERM 15
#define SIGCONT 19
#define SIGCHLD 20
#define SIG_DFL ((void (*)(int))0)
#define SIG_ERR ((void (*)(int))-1)
#define WNOHANG 1
#define POLLIN 1
#define CLOCK_MONOTONIC 6
#define F_FULLFSYNC 51
int fcntl(int, int, ...);

struct pollfd { int fd; short events; short revents; };
struct timespec { long tv_sec; long tv_nsec; };

int *__error(void);
#define errno (*__error())

int poll(struct pollfd *, unsigned int, int);
int clock_gettime(int, struct timespec *);
int proc_listallpids(void *, int);
int proc_pidinfo(int, int, uint64_t, void *, int);
void (*signal(int, void (*)(int)))(int);
void *realloc(void *, size_t);
int strcmp(const char *, const char *);
long write(int, const void *, size_t);
long pread(int, void *, size_t, long long);
long pwrite(int, const void *, size_t, long long);
int fsync(int);
int close(int);
int unlink(const char *);
int rmdir(const char *);
int getpid(void);
int getsid(int);
int setsid(void);
int setpgid(int, int);
int fork(void);
int execve(const char *, char *const[], char *const[]);
int waitpid(int, int *, int);
int kill(int, int);
__attribute__((noreturn)) void _exit(int);
#else
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#endif

/* bsd/sys/proc_info_private.h: PROC_PIDUNIQIDENTIFIERINFO (17).
 * __proc_info is older than the signal operation, so old kernels still load
 * the image and fail the operation probe instead of failing in the loader.
 */
struct mpep_proc_identity {
	uint8_t executable_uuid[16];
	uint64_t unique_id;
	uint64_t parent_unique_id;
	uint32_t version;
	uint32_t reserved2;
	uint64_t reserved3;
	uint64_t reserved4;
};
_Static_assert(sizeof(struct mpep_proc_identity) == 56, "Unexpected Darwin identity layout");

extern int __proc_info(int, int, uint32_t, uint64_t, void *, int);

static int read_identity(int pid, struct mpep_proc_identity *identity) {
	return proc_pidinfo(pid, 17, 0, identity, sizeof(*identity)) == sizeof(*identity);
}

static int is_zombie(int pid) {
	/* PROC_PIDT_SHORTBSDINFO (13), with zombie lookup enabled by arg=1.
	 * proc_listallpids includes zombies; getsid cannot inspect them.
	 */
	struct {
		uint32_t pid, ppid, pgid, status;
		char command[16];
		uint32_t flags_and_ids[8];
	} row;
	return proc_pidinfo(pid, 13, 1, &row, sizeof(row)) == sizeof(row) && row.status == 5; /* SZOMB */
}

static int signal_identity(int pid, uint32_t version, int sig) {
	/* PROC_INFO_CALL_SIGNAL_AUDITTOKEN (0x11) uses the PID and version
	 * words of audit_token_t; the kernel still checks signal permission.
	 */
	uint32_t target[8] = { 0, 0, 0, 0, 0, (uint32_t)pid, 0, version };
	return __proc_info(0x11, 0, (uint32_t)sig, 0, target, sizeof(target));
}

static int retain_exited_children(void) {
	return signal(SIGCHLD, SIG_DFL) != SIG_ERR;
}
