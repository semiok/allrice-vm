"""Durable directory operations for a single, exclusively owned cutover volume."""

import contextlib
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import posixpath
import re
import stat
import sys
import uuid


class Blocked(RuntimeError):
    """Operator-visible refusal. The caller preserves the admission fence."""


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def equal(left, right):
    return canonical(left) == canonical(right)


DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
CONTAINERS = ("control", "legacy", "archive", "clearing", "generations")
PRIVATE_BACKING = "work/.allrice-host-private"
PRIVATE_TARGET = "var/lib/allrice/host-private"
LAYOUT = {
    "work": 0o755,
    "work/employees": 0o755,
    "work/shared": 0o755,
    "work/capabilities": 0o755,
    PRIVATE_BACKING: 0o700,
    **{
        f"{PRIVATE_BACKING}/{child}": 0o700
        for child in ("dsh", "agents", "personas", "credentials", "memory", "memory/raw")
    },
    "var": 0o755,
    "var/lib": 0o755,
    "var/lib/allrice": 0o700,
    PRIVATE_TARGET: 0o700,
    "run": 0o755,
    "run/allrice": 0o700,
    "runtime": 0o700,
    "runtime/tasks": 0o700,
    "runtime/sessions": 0o700,
    "runtime/plans": 0o700,
}
GUEST_LAYOUT = {
    f"/{path}": path
    for path in (
        "work", "work/employees", "work/shared", "work/capabilities",
        "var", "var/lib", "var/lib/allrice", "run", "run/allrice",
    )
}
GUEST_LAYOUT.update({
    f"/{PRIVATE_TARGET}{path[len(PRIVATE_BACKING):]}": path
    for path in LAYOUT if path == PRIVATE_BACKING or path.startswith(PRIVATE_BACKING + "/")
})


def identity(info):
    return {
        "device": info.st_dev,
        "inode": info.st_ino,
        "mode": stat.S_IMODE(info.st_mode),
        "uid": info.st_uid,
        "gid": info.st_gid,
    }


@contextlib.contextmanager
def directory(name, parent=None):
    fd = os.open(name, DIR_FLAGS, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def require_private(fd):
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise Blocked("cutover directories must be private and owned by the operator")


def maybe_stat(parent, name):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None


def rename_exclusive(source, name, destination, target):
    # Never replace an existing directory, even if it is empty.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "linux":
        rename, flags = getattr(libc, "renameat2", None), 1  # RENAME_NOREPLACE
    elif sys.platform == "darwin":
        rename, flags = getattr(libc, "renameatx_np", None), 4  # RENAME_EXCL
    else:
        rename = None
    if rename is None:
        raise Blocked("storage does not support exclusive directory rename")
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(source, os.fsencode(name), destination, os.fsencode(target), flags) != 0:
        error = ctypes.get_errno()
        if error == errno.EEXIST:
            raise Blocked("exclusive directory destination already exists")
        raise OSError(error, os.strerror(error))


def under(root, path):
    return path == root or path.startswith(root.rstrip("/") + "/")


def reject_linux_mount_aliases(base):
    if sys.platform != "linux":
        return
    mounts = []
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as facts:
        for line in facts:
            fields = line.split(" - ", 1)[0].split()
            decode = lambda value: re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)
            mounts.append((fields[0], fields[2], decode(fields[3]), decode(fields[4])))
    owners = [row for row in mounts if under(row[3], base)]
    if not owners:
        raise Blocked("cutover volume mount ownership is unknown")
    owner = max(owners, key=lambda row: len(row[3]))
    internal = posixpath.normpath(posixpath.join(owner[2], posixpath.relpath(base, owner[3])))
    for mount_id, device, source, target in mounts:
        if mount_id == owner[0]:
            continue
        if under(base, target) or (
            device == owner[1] and (under(source, internal) or under(internal, source))
        ):
            raise Blocked("mount alias overlaps the cutover volume")


def atomic_json(parent, name, value, *, staging=None):
    staging = parent if staging is None else staging
    temporary = f".{name}.{uuid.uuid4().hex}"
    fd = os.open(
        temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600, dir_fd=staging,
    )
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(canonical(value) + b"\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, name, src_dir_fd=staging, dst_dir_fd=parent)
        os.fsync(parent)
        if staging != parent:
            os.fsync(staging)
    finally:
        if maybe_stat(staging, temporary) is not None:
            os.unlink(temporary, dir_fd=staging)


def read_json(parent, name):
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=parent)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise Blocked("untrusted cutover journal or ownership marker")
        return json.load(source)


def fingerprint(parent, name, expected_device, *, durable=False):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if info.st_dev != expected_device:
        raise Blocked("a nested volume crosses the cutover boundary")
    if stat.S_ISDIR(info.st_mode):
        return {"kind": "directory", **identity(info)}
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Blocked("old storage contains a link or unsupported inode")
    fd = os.open(name, FILE_FLAGS, dir_fd=parent)
    with os.fdopen(fd, "rb") as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or identity(before) != identity(info):
            raise Blocked("old storage moved while being inspected")
        checksum = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            checksum.update(chunk)
        if durable:
            os.fsync(source.fileno())
        after = os.fstat(source.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_size, after.st_mtime_ns, after.st_ctime_ns
        ):
            raise Blocked("old storage bytes changed while being inspected")
    return {
        "kind": "file", **identity(info),
        "bytes": after.st_size, "mtimeNs": after.st_mtime_ns,
        "sha256": checksum.hexdigest(),
    }


def inventory(root, *, durable=False):
    expected_device = os.fstat(root).st_dev
    entries = {}

    def visit(parent, prefix):
        for name in sorted(os.listdir(parent)):
            relative = prefix + name
            item = fingerprint(parent, name, expected_device, durable=durable)
            entries[relative] = item
            if item["kind"] == "directory":
                with directory(name, parent) as child:
                    held = identity(os.fstat(child))
                    if held != {key: item[key] for key in held}:
                        raise Blocked("old directory moved while being inspected")
                    visit(child, relative + "/")
        if durable:
            os.fsync(parent)

    visit(root, "")
    return {"root": identity(os.fstat(root)), "entries": entries}


class LocalStorage:
    """Controlled same-filesystem storage. Real use requires an exclusive storage fence."""

    def __init__(self, base):
        self.base = os.path.abspath(base)
        if self.base == "/" or os.path.realpath(self.base) != self.base:
            raise Blocked("cutover base must be a canonical private directory")
        self.fds = {}

    @contextlib.contextmanager
    def locked(self):
        self.assert_topology(check_identity=False)
        with contextlib.ExitStack() as stack:
            root = stack.enter_context(directory(self.base))
            require_private(root)
            containers = {
                name: stack.enter_context(directory(name, root)) for name in CONTAINERS
            }
            for fd in containers.values():
                require_private(fd)
            containers["base"] = root
            peers = [identity(os.fstat(fd)) for fd in containers.values()]
            if len({info["device"] for info in peers}) != 1 or len({
                info["inode"] for info in peers
            }) != len(peers):
                raise Blocked("cutover containers must be disjoint on one filesystem")
            lock = os.open(
                "environment.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                0o600, dir_fd=containers["control"],
            )
            stack.callback(os.close, lock)
            info = os.fstat(lock)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
                raise Blocked("untrusted cutover lock")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Blocked("a cutover already holds this volume") from error
            self.fds = containers
            try:
                yield self
            finally:
                self.fds = {}

    def assert_topology(self, check_identity=True):
        reject_linux_mount_aliases(self.base)
        if check_identity:
            for name, fd in self.fds.items():
                path = self.base if name == "base" else os.path.join(self.base, name)
                if identity(os.stat(path, follow_symlinks=False)) != identity(os.fstat(fd)):
                    raise Blocked("a cutover container changed identity")

    def read(self, file):
        return read_json(self.fds["control"], file)

    def write(self, file, value):
        atomic_json(self.fds["control"], file, value)

    def survey(self, plan):
        self.assert_topology()
        legacy = self.fds["legacy"]
        if os.listdir(legacy) != [plan.old_name]:
            raise Blocked("legacy inventory does not identify exactly one original release root")
        with directory(plan.old_name, legacy) as source:
            return {**inventory(source, durable=True), "locations": self.locations()}

    def locations(self):
        self.assert_topology()
        return {name: identity(os.fstat(fd)) for name, fd in self.fds.items()}

    def require_unallocated_generation(self, plan):
        if (
            maybe_stat(self.fds["generations"], plan.new_name) is not None
            or maybe_stat(self.fds["control"], "pending-" + plan.new_name) is not None
        ):
            raise Blocked("new generation destination is already occupied")

    def _locations(self, plan):
        return self.fds["legacy"], self.fds["archive" if plan.mode == "archive" else "clearing"]

    def is_retired(self, plan):
        source, destination = self._locations(plan)
        return (
            maybe_stat(source, plan.old_name) is None
            and maybe_stat(destination, plan.new_name) is not None
        )

    def is_cleared(self, plan):
        with directory(plan.new_name, self.fds["clearing"]) as target:
            return not os.listdir(target)

    def _check_remaining(self, target, approved, subset):
        actual = inventory(target)
        if actual["root"] != approved["root"]:
            raise Blocked("legacy root identity differs from approved scope")
        entries = actual["entries"]
        expected = approved["entries"]
        if any(expected.get(path) != item for path, item in entries.items()) or (
            not subset and entries != expected
        ):
            raise Blocked("legacy inventory differs from approved scope")
        return entries

    def stage(self, plan, approved, check, inject):
        self.assert_topology()
        source, destination = self._locations(plan)
        old = maybe_stat(source, plan.old_name)
        retired = maybe_stat(destination, plan.new_name)
        if (old is None) == (retired is None):
            raise Blocked("legacy source and disposition destination are ambiguous")
        if os.listdir(source) != ([] if old is None else [plan.old_name]):
            raise Blocked("legacy root catalog changed after inventory")
        if old is not None:
            if check is None:
                raise Blocked("recorded retirement is no longer present")
            with directory(plan.old_name, source) as owned:
                self._check_remaining(owned, approved, subset=False)
                check()
                rename_exclusive(source, plan.old_name, destination, plan.new_name)
                inject("after-retire-rename")
        os.fsync(source)
        os.fsync(destination)
        with directory(plan.new_name, destination) as target:
            self._check_remaining(target, approved, subset=False)
            return {"root": identity(os.fstat(target)), "location": plan.disposition_path}

    def dispose(self, plan, approved, check, inject):
        self.assert_topology()
        source, destination = self._locations(plan)
        if os.listdir(source):
            raise Blocked("legacy storage still exists in the active root catalog")
        with directory(plan.new_name, destination) as target:
            remaining = self._check_remaining(target, approved, subset=plan.mode == "clear")
            if plan.mode == "clear":
                removal_order = sorted(remaining, key=lambda name: (-name.count("/"), name))
                for relative in removal_order:
                    directory_names = relative.split("/")
                    with contextlib.ExitStack() as stack:
                        parent = target
                        ancestors = []
                        for segment in directory_names[:-1]:
                            ancestors.append(segment)
                            parent = stack.enter_context(directory(segment, parent))
                            expected = approved["entries"]["/".join(ancestors)]
                            actual = identity(os.fstat(parent))
                            if actual != {key: expected[key] for key in actual}:
                                raise Blocked("clear parent moved outside the approved inventory")
                        name = directory_names[-1]
                        if fingerprint(parent, name, approved["root"]["device"]) != remaining[relative]:
                            raise Blocked("clear target changed before removal")
                        check()
                        if remaining[relative]["kind"] == "directory":
                            os.rmdir(name, dir_fd=parent)
                        else:
                            os.unlink(name, dir_fd=parent)
                        if relative == removal_order[-1]:
                            inject("after-clear-final-removal")
                        os.fsync(parent)
                        inject("after-clear-entry")
            os.fsync(target)
            result = self.verify_disposition(plan, approved)
            inject("after-clear-complete")
            return result

    def verify_disposition(self, plan, approved):
        self.assert_topology()
        source, destination = self._locations(plan)
        if os.listdir(source):
            raise Blocked("legacy storage still exists in the active root catalog")
        with directory(plan.new_name, destination) as target:
            entries = self._check_remaining(target, approved, subset=plan.mode == "clear")
            if plan.mode == "clear" and entries:
                raise Blocked("clear receipt still has legacy files")
            if plan.mode == "clear":
                os.fsync(target)
            return {
                "location": plan.disposition_path,
                "mode": plan.mode,
                "retired": digest({"root": identity(os.fstat(target)), "entries": entries}),
            }

    def initialize(self, plan, marker, check, inject):
        self.assert_topology()
        generations = self.fds["generations"]
        control = self.fds["control"]
        pending = "pending-" + plan.new_name
        check()
        if maybe_stat(generations, plan.new_name) is None:
            try:
                os.mkdir(pending, 0o700, dir_fd=control)
            except FileExistsError:
                pass
            with directory(pending, control) as staging:
                require_private(staging)
                expected_marker = {**marker, "root": identity(os.fstat(staging))}
                current = read_json(staging, "generation.json")
                if current is None and not os.listdir(staging):
                    atomic_json(staging, "generation.json", expected_marker, staging=control)
                    inject("after-generation-marker")
                elif not equal(current, expected_marker) or os.listdir(staging) != ["generation.json"]:
                    raise Blocked("staged generation is not owned by this cutover")
            check()
            rename_exclusive(control, pending, generations, plan.new_name)
            inject("after-generation-rename")
        elif maybe_stat(control, pending) is not None:
            raise Blocked("new generation and its preparation directory both exist")
        os.fsync(control)
        os.fsync(generations)
        with directory(plan.new_name, generations) as root:
            require_private(root)
            expected_marker = {**marker, "root": identity(os.fstat(root))}
            if not equal(read_json(root, "generation.json"), expected_marker):
                raise Blocked("new generation directory belongs to another cutover")
            partial = inventory(root)
            for name, item in partial["entries"].items():
                if name == "generation.json":
                    continue
                if name not in LAYOUT or item["kind"] != "directory" or item["uid"] != os.geteuid():
                    raise Blocked("new generation contains unexpected storage")
            for relative, mode in LAYOUT.items():
                check()
                with contextlib.ExitStack() as stack:
                    owner = root
                    segments = relative.split("/")
                    for segment in segments[:-1]:
                        owner = stack.enter_context(directory(segment, owner))
                    name = segments[-1]
                    try:
                        os.mkdir(name, mode, dir_fd=owner)
                    except FileExistsError:
                        pass
                    with directory(name, owner) as child:
                        held = os.fstat(child)
                        if held.st_uid != os.geteuid() or held.st_dev != os.fstat(root).st_dev:
                            raise Blocked("new generation contains an unmanaged directory")
                        if stat.S_IMODE(held.st_mode) != mode:
                            os.fchmod(child, mode)
                        os.fsync(child)
                    os.fsync(owner)
                    inject("after-layout-directory")
            return self.verify_empty_generation(plan, marker)

    def verify_empty_generation(self, plan, marker):
        """Allow the reserved directory layout only, until admission commits."""
        self.assert_topology()
        with directory(plan.new_name, self.fds["generations"]) as root:
            require_private(root)
            if not equal(read_json(root, "generation.json"), {**marker, "root": identity(os.fstat(root))}):
                raise Blocked("new generation marker is invalid")
            actual = inventory(root)
            if set(actual["entries"]) != {*LAYOUT, "generation.json"} or any(
                actual["entries"][name]["kind"] != "directory"
                or actual["entries"][name]["mode"] != mode
                or actual["entries"][name]["uid"] != os.geteuid()
                for name, mode in LAYOUT.items()
            ):
                raise Blocked("new generation contains unexpected storage")
            return actual

    def verify_opened_generation(self, plan, marker, prepared_root):
        with directory(plan.new_name, self.fds["generations"]) as root:
            actual = identity(os.fstat(root))
            if not equal(actual, prepared_root) or not equal(
                read_json(root, "generation.json"), {**marker, "root": actual},
            ):
                raise Blocked("opened generation root disagrees with the preparation receipt")
