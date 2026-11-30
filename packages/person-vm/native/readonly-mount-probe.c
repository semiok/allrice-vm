/* Build in trusted Linux/arm64 with cc -O2 -static -Wall -Wextra -Werror.
 * Put only mount-proof in a read-only ext4 image before sealing the image. */
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

static FILE *open_kernel_file(const char *path, long magic) {
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) return NULL;
  struct statfs st;
  FILE *stream = NULL;
  if (fstatfs(fd, &st) == 0 && st.f_type == magic) stream = fdopen(fd, "r");
  if (!stream) close(fd);
  return stream;
}

static int read_attribute(const char *device, const char *attribute, char *out,
                          size_t size) {
  char path[128];
  int length = snprintf(path, sizeof(path), "/sys/block/%s/%s", device, attribute);
  if (length < 0 || (size_t)length >= sizeof(path)) return -1;
  FILE *stream = open_kernel_file(path, SYSFS_MAGIC);
  if (!stream) return -1;
  /* virtio-blk serial_show returns its value without a final newline. */
  int valid = fgets(out, size, stream) != NULL &&
              (strchr(out, '\n') != NULL || feof(stream)) && !ferror(stream);
  fclose(stream);
  if (!valid) return -1;
  out[strcspn(out, "\r\n")] = '\0';
  return 0;
}

static int device_record(const char *name) {
  if (strncmp(name, "vd", 2) != 0 || !name[2]) return 0;
  for (const char *p = name + 2; *p; ++p)
    if (*p < 'a' || *p > 'z') return 0;

  char number[64], mode[16], serial[64];
  if (read_attribute(name, "dev", number, sizeof(number)) ||
      read_attribute(name, "ro", mode, sizeof(mode)))
    return -1;
  if (read_attribute(name, "serial", serial, sizeof(serial))) serial[0] = 0;
  return printf("%s %s %s %s\n", name, number, mode, serial) < 0 ? -1 : 0;
}

static int visible_mount(const char *target) {
  struct statx info;
  if (statx(AT_FDCWD, target, AT_NO_AUTOMOUNT | AT_SYMLINK_NOFOLLOW,
            STATX_TYPE | STATX_MNT_ID, &info) ||
      (info.stx_mask & (STATX_TYPE | STATX_MNT_ID)) !=
          (STATX_TYPE | STATX_MNT_ID) || !S_ISDIR(info.stx_mode))
    return -1;
  return printf("%llu %s\n", (unsigned long long)info.stx_mnt_id, target) < 0
             ? -1 : 0;
}

int main(int argc, char **argv) {
  FILE *mounts = open_kernel_file("/proc/self/mountinfo", PROC_SUPER_MAGIC);
  if (!mounts) return 1;
  char chunk[4096];
  size_t count;
  while ((count = fread(chunk, 1, sizeof(chunk), mounts)) != 0)
    if (fwrite(chunk, 1, count, stdout) != count) return 1;
  if (ferror(mounts) || fclose(mounts) || puts("---allrice-block-devices---") < 0)
    return 1;

  DIR *block = opendir("/sys/block");
  if (!block) return 1;
  struct statfs st;
  if (fstatfs(dirfd(block), &st) || st.f_type != SYSFS_MAGIC) return 1;
  struct dirent *entry;
  while ((entry = readdir(block)) != NULL)
    if (device_record(entry->d_name)) return 1;
  if (closedir(block) || puts("---allrice-visible-mounts---") < 0) return 1;
  for (int i = 1; i < argc; ++i)
    if (visible_mount(argv[i])) return 1;
  return fflush(stdout) || ferror(stdout);
}
