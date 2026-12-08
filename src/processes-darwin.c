#include <inttypes.h>
#include <libproc.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/sysctl.h>
#include <unistd.h>

static char *next_string(char *cursor, const char *end) {
    char *zero = memchr(cursor, '\0', (size_t)(end - cursor));
    return zero ? zero + 1 : NULL;
}

static bool has_marker(int pid, char *buffer, size_t capacity, const char *marker) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t length = capacity;
    int argc;
    if (sysctl(mib, 3, buffer, &length, NULL, 0) != 0 || length <= sizeof(argc)) return false;
    memcpy(&argc, buffer, sizeof(argc));
    if (argc <= 0) return false;

    // Skip the executable path, padding, and exactly argc argument strings.
    const char *end = buffer + length;
    char *cursor = next_string(buffer + sizeof(argc), end);
    if (!cursor) return false;
    while (cursor < end && !*cursor) cursor++;
    for (int i = 0; i < argc; i++) {
        cursor = next_string(cursor, end);
        if (!cursor) return false;
    }

    size_t marker_length = strlen(marker);
    while (cursor < end && *cursor) {
        char *next = next_string(cursor, end);
        if (!next) break;
        if ((size_t)(next - cursor - 1) == marker_length && memcmp(cursor, marker, marker_length) == 0) return true;
        cursor = next;
    }
    return false;
}

int main(int argc, char **argv) {
    if (argc != 2) return EXIT_FAILURE;
    int argmax = 0;
    size_t length = sizeof(argmax);
    if (sysctlbyname("kern.argmax", &argmax, &length, NULL, 0) != 0 || argmax <= 0) return EXIT_FAILURE;

    uid_t uid = geteuid();
    int list_size = proc_listpids(PROC_UID_ONLY, uid, NULL, 0);
    if (list_size <= 0) return EXIT_FAILURE;
    list_size += 64 * (int)sizeof(int);
    int *pids = malloc((size_t)list_size);
    char *buffer = malloc((size_t)argmax);
    if (!pids || !buffer) return EXIT_FAILURE;

    int bytes = proc_listpids(PROC_UID_ONLY, uid, pids, list_size);
    if (bytes <= 0) return EXIT_FAILURE;
    for (size_t i = 0; i < (size_t)bytes / sizeof(*pids); i++) {
        struct proc_bsdinfo info;
        int pid = pids[i];
        if (pid <= 1 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) continue;
        if (info.pbi_uid != uid || info.pbi_status == SZOMB) continue;
        bool marked = has_marker(pid, buffer, (size_t)argmax, argv[1]);
        // Return only process metadata and whether the exact environment marker matched.
        printf("%d %u %u %" PRIu64 ".%06" PRIu64 " %d\n", pid, info.pbi_ppid, info.pbi_pgid,
               info.pbi_start_tvsec, info.pbi_start_tvusec, marked);
    }
    free(buffer);
    free(pids);
    return EXIT_SUCCESS;
}
