/* Public, 64-bit Darwin libSystem ABI used only for SDK-less cross builds.
 * Native builds normally use the SDK headers instead. No library is bundled.
 */
#include <limits.h>
#include <stddef.h>

#define EINTR 4
#define ECHILD 10
#define SIGKILL 9
#define SIGTERM 15
#define WNOHANG 1
#define POLLIN 1
#define CLOCK_MONOTONIC 6

struct pollfd { int fd; short events; short revents; };
struct timespec { long tv_sec; long tv_nsec; };

int *__error(void);
#define errno (*__error())

int poll(struct pollfd *, unsigned int, int);
int clock_gettime(int, struct timespec *);
int proc_listallpids(void *, int);
void *realloc(void *, size_t);
int strcmp(const char *, const char *);
long write(int, const void *, size_t);
long pread(int, void *, size_t, long long);
long pwrite(int, const void *, size_t, long long);
int close(int);
int unlink(const char *);
int rmdir(const char *);
int getpid(void);
int getsid(int);
int setpgid(int, int);
int fork(void);
int execve(const char *, char *const[], char *const[]);
int waitpid(int, int *, int);
int kill(int, int);
__attribute__((noreturn)) void _exit(int);
