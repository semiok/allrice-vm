"""Stage and verify M1 tools. Run with the system Python (3.9 on M1)."""

import ctypes
import datetime
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from urllib.parse import urlsplit

REPOSITORY_ID = 1469490636
SCHEMA_VERSION = 1
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
INTERRUPTED = False
RECEIPT = ".verified-tests.json"
WORKERS = 2
SYSTEM_PYTHON = "/usr/bin/python3"
INPUTS = (
    "scripts/m1",
    "scripts/dev-release/verify-native-retention.mjs",
    "docs/runbooks/m1-database.md",
)
SMOKE_TEST = "test_smoke_test.py"
SMOKE_INPUTS = {
    f"scripts/m1/{name}"
    for name in ("smoke-test.mjs", "smoke-entry.mjs", "smoke-reply.mjs")
}
SCRIPTS = (
    "deploy-dev deploy-lock qa-instance smoke-test with-env backup-daily cloud-autostart "
    "schedule-recover m5-test"
).split()
PYTOOLS = "monitor wake-when m1-dog person-vm-drain".split()
NODE_CHECKS = "qa-bootstrap.mjs smoke-test.mjs smoke-reply.mjs smoke-entry.mjs".split()
FILES = NODE_CHECKS + (
    "lib.sh service_target.py m5-run m5_result.py qa-lease.py rice-standard.json "
    "schedule-recover.sql schedule-recover-processes.py wake-when.threads wake_runtime.py deploy-result.py"
).split()
INSTALL_MODES = dict.fromkeys(SCRIPTS + PYTOOLS, 0o755) | dict.fromkeys(FILES, 0o644)
SHA = re.compile(r"[0-9a-f]{40}")
RUN_ID = re.compile(r"[0-9a-f]{32}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args])


def verify_repository(root):
    common = Path(os.fsdecode(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").strip()))
    require(common.exists() and (Path.home() / "allrice40-repo/.git").exists()
            and common.samefile(Path.home() / "allrice40-repo/.git"), "install requires an allrice40-repo worktree")
    origin = git(root, "config", "--get", "remote.origin.url").decode().strip()
    require(origin in (
        "https://github.com/semiok/allrice-vm", "https://github.com/semiok/allrice-vm.git",
        "git@github.com:semiok/allrice-vm.git",
    ), f"repository origin must be semiok/allrice-vm (id {REPOSITORY_ID})")


def manifest(root, sha):
    result = {}
    for row in git(root, "ls-tree", "-rz", sha, "--", *INPUTS).split(b"\0"):
        if row:
            header, name = row.split(b"\t", 1)
            mode, kind, blob = header.decode().split()
            path = os.fsdecode(name)
            require(kind == "blob" and mode in ("100644", "100755"), f"unsupported input: {path}")
            result[path] = {"blob": blob, "mode": mode}
    require(all(path in result for path in INPUTS[1:]), "missing cross-directory test input")
    return result


def blob_id(data):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


def file_stamp(metadata):
    return [metadata.st_dev, metadata.st_ino, metadata.st_mode,
            metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns]


def commit_identity(root, sha):
    require(SHA.fullmatch(sha), "invalid test source SHA")
    require(git(root, "cat-file", "-t", sha).strip() == b"commit", "test source is not a commit")
    tree = git(root, "rev-parse", "--verify", f"{sha}^{{tree}}").decode().strip()
    return {"sourceSha": sha, "sourceTree": tree, "inputs": manifest(root, sha)}


def source_identity(root, snapshot=None):
    sha = git(root, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    identity = commit_identity(root, sha)
    dirty = git(root, "status", "--porcelain=v1", "--untracked-files=all", "-z", "--", *INPUTS)
    require(not dirty, "M1 test inputs have uncommitted changes; commit first")
    stamps = {}
    for path, entry in identity["inputs"].items():
        source = root / path
        info = source.lstat()
        require(stat.S_ISREG(info.st_mode), f"not a regular source file: {path}")
        mode = "100755" if info.st_mode & stat.S_IXUSR else "100644"
        data = source.read_bytes()
        stamps[path] = file_stamp(info)
        require(stamps[path] == file_stamp(source.lstat()) and mode == entry["mode"]
                and blob_id(data) == entry["blob"], f"source input changed or is dirty: {path}")
        if snapshot is not None:
            copy = snapshot / path
            copy.parent.mkdir(parents=True, exist_ok=True)
            copy.write_bytes(data)
            copy.chmod(int(mode[-3:], 8))
    return identity, stamps


def snapshot_stamps(snapshot, inputs):
    files = {path.relative_to(snapshot).as_posix(): path for path in snapshot.rglob("*")
             if path.is_symlink() or not path.is_dir()}
    require(files.keys() == inputs.keys(), "staged test source inventory changed")
    stamps = {}
    for name, path in files.items():
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == int(inputs[name]["mode"][-3:], 8)
                and blob_id(path.read_bytes()) == inputs[name]["blob"], f"staged test source changed: {name}")
        stamps[name] = file_stamp(info)
        require(stamps[name] == file_stamp(path.lstat()), f"staged test source changed: {name}")
    return stamps


def environment():
    home = Path.home()
    node = home / ".local/opt/node-24.22.3/bin/node"
    legacy = home / ".local/opt/node-22.23.2/bin/node"

    def version(executable):
        return subprocess.check_output([str(executable), "--version"], text=True).strip()

    target = urlsplit(os.environ.get("ALLRICE_TEST_DATABASE_URL", ""))
    psql = shutil.which("psql")
    return {
        "python": [SYSTEM_PYTHON, sys.executable, platform.python_version()],
        "system": [platform.system(), platform.version(), platform.machine()],
        "node": version(node),
        "legacyNode": version(legacy) if legacy.is_file() else None,
        "path": os.environ["PATH"],
        "psql": [os.path.realpath(psql), version(psql)] if psql else None,
        "monitorFixture": [target.hostname, target.port, target.path],
    }


def inventory(source):
    loader = unittest.TestLoader()
    suite = loader.discover(str(source), pattern="test_*.py")
    require(not loader.errors, "\n".join(loader.errors))
    tests = {}

    def collect(group):
        for test in group:
            if isinstance(test, unittest.TestSuite):
                collect(test)
                continue
            name = type(test).__module__ + ".py"
            methods = tests.setdefault(name, set())
            require((source / name).is_file() and test.id() not in methods,
                    f"unexpected or duplicate test: {test.id()}")
            methods.add(test.id())

    collect(suite)
    require(set(tests) == {path.name for path in source.glob("test_*.py")} and SMOKE_TEST in tests,
            "incomplete unittest discovery")
    return tests


def counts(results):
    statuses = [method["status"] for result in results.values() for method in result["methods"].values()]
    return {"discovered": len(statuses), "passed": statuses.count("passed"), "skipped": statuses.count("skipped")}


def select_mode(previous, current):
    if previous and previous.keys() == current.keys():
        changed = {path for path in current if previous[path] != current[path]}
        if not changed:
            return "reused"
        if changed <= SMOKE_INPUTS and all(previous[path]["mode"] == current[path]["mode"] for path in changed):
            return "smoke"
    return "full"


def read_private_json(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_uid == os.getuid(), "test evidence must be a private regular file")
    return json.loads(path.read_text())


def run_path(base, run_id):
    require(RUN_ID.fullmatch(run_id), "invalid test run ID")
    return base / "tools/.test-runs" / (run_id + ".json")


def validate_receipt(root, base, receipt, identity, runtime, tests, staged_run=None):
    require(receipt["repositoryId"] == REPOSITORY_ID
            and type(receipt["schemaVersion"]) is int and receipt["schemaVersion"] == SCHEMA_VERSION
            and receipt["environment"] == runtime
            and all(receipt[key] == value for key, value in identity.items()), "receipt identity mismatch")
    results, sha = receipt["results"], identity["sourceSha"]
    require(set(results) == set(tests), "receipt has missing or extra shards")
    totals = receipt["counts"]
    require(totals == counts(results) and all(type(n) is int for n in totals.values()),
            "receipt counts do not reconcile")

    selection, reused = receipt["selection"], receipt["reusedFrom"]
    require(selection in ("full", "smoke", "reused"), "unknown receipt selection")
    if selection == "full":
        require(reused is None, "unexpected full-run provenance")
    else:
        require(select_mode(commit_identity(root, reused)["inputs"], identity["inputs"]) == selection,
                "receipt does not match the reuse source")
    runs = {}
    for name, methods in tests.items():
        result = results[name]
        require(set(result["methods"]) == methods and all(
            method["status"] in ("passed", "skipped") for method in result["methods"].values()
        ) and type(result["seconds"]) is float and math.isfinite(result["seconds"]) and result["seconds"] >= 0,
                f"invalid test receipt for {name}")
        tested_sha, run_id = result["testedAtSha"], result["runId"]
        if selection == "full" or (selection == "smoke" and name == SMOKE_TEST):
            require(tested_sha == sha, f"stale direct test result for {name}")
        if run_id not in runs:
            record = staged_run if staged_run and staged_run["runId"] == run_id else read_private_json(run_path(base, run_id))
            original = commit_identity(root, tested_sha)
            require(record["runId"] == run_id and record["repositoryId"] == REPOSITORY_ID
                    and record["schemaVersion"] == SCHEMA_VERSION and record["environment"] == runtime
                    and record["sourceSha"] == tested_sha and record["sourceTree"] == original["sourceTree"],
                    f"original test run mismatch for {name}")
            runs[run_id] = (record, select_mode(original["inputs"], identity["inputs"]))
        record, changes = runs[run_id]
        require(record["sourceSha"] == tested_sha and record["results"][name] == result
                and (changes == "reused" or (changes == "smoke" and name != SMOKE_TEST)),
                f"original result or dependencies do not match for {name}")


def installed_matches(version, identity, staged=False):
    sha, inputs = identity["sourceSha"], identity["inputs"]
    require(stat.S_ISDIR(version.lstat().st_mode), "tool version must be a directory")
    required = set(INSTALL_MODES) | {"TOOLS_VERSION"}
    actual = {path.name for path in version.iterdir()}
    optional = {RECEIPT} if staged else {RECEIPT, "__pycache__"}
    require(required <= actual <= required | optional, "installed file inventory mismatch")
    stamp = version / "TOOLS_VERSION"
    require(stat.S_ISREG(stamp.lstat().st_mode) and stamp.read_text().startswith(sha + " "),
            "tool version stamp mismatch")
    for name, mode in INSTALL_MODES.items():
        path = version / name
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == mode
                and blob_id(path.read_bytes()) == inputs[f"scripts/m1/{name}"]["blob"],
                f"installed file or mode mismatch: {name}")


def read_active(root, base, runtime, tests):
    link = base / "bin"
    if not link.is_symlink():
        return None
    try:
        version = link.resolve(strict=True)
        require(version.parent == base / "tools" and SHA.fullmatch(version.name),
                "bin is outside the versioned tools")
        identity = commit_identity(root, version.name)
        receipt = read_private_json(version / RECEIPT)
        installed_matches(version, identity)
        validate_receipt(root, base, receipt, identity, runtime, tests)
        return receipt
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError, IndexError) as error:
        print(f"install: active test receipt unavailable ({error}); running full discovery", flush=True)
        return None


def atomic_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        json.dump(value, stream, sort_keys=True)
        stream.write("\n")
    os.replace(stream.name, path)


class RecordingResult(unittest.TextTestResult):
    """Use unittest's actual method callbacks while keeping its original verbose log."""

    def __init__(self, *args):
        super().__init__(*args)
        self.started = []
        self.finished = []

    def startTest(self, test):
        self.started.append(test.id())
        super().startTest(test)

    def addSuccess(self, test):
        self.finished.append([test.id(), {"status": "passed"}])
        super().addSuccess(test)

    def addSkip(self, test, reason):
        self.finished.append([test.id(), {"status": "skipped", "reason": reason}])
        super().addSkip(test, reason)

    def stopTestRun(self):
        super().stopTestRun()
        atomic_json(SHARD_REPORT, {"started": self.started, "finished": self.finished, "count": self.testsRun,
                                   "success": self.wasSuccessful(), "stopped": self.shouldStop})


def check_interrupted():
    if INTERRUPTED:
        raise KeyboardInterrupt


def run_shards(source, stage, base, selected, tests, sha, run_id):
    logs, hooks = stage / "test-logs", stage / "unittest-hooks"
    logs.mkdir(mode=0o700)
    hooks.mkdir()
    shutil.copyfile(source / "install-checks.py", hooks / "sitecustomize.py")
    results, running, failures = {}, {}, []
    pending = iter(selected)
    started_at = time.monotonic()
    stopping = False
    env = {key: value for key, value in os.environ.items() if not key.startswith("PYTHON")}
    env.update(PYTHONPATH=str(hooks), PYTHONDONTWRITEBYTECODE="1", PYTHON_COLORS="0", NO_COLOR="1")

    def start(name):
        tmp = stage / (name + ".tmp")
        tmp.mkdir(mode=0o700)
        log, report = logs / (name + ".log"), tmp / "unittest.json"
        with log.open("wb") as output:
            process = subprocess.Popen(
                [SYSTEM_PYTHON, "-s", "-B", "-m", "unittest", "discover", "-s", str(source), "-p", name, "-v", "-b", "-c"],
                cwd=source.parents[1], env=dict(env, TMPDIR=str(tmp.resolve()), ALLRICE_INSTALL_SHARD_REPORT=str(report)),
                stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
            )
        running[name] = (process, report, time.monotonic())

    def stop_after_current_case():
        # unittest -c runs the current case and its registered cleanups before stopping.
        # A hard signal could strand its detached process or isolated database.
        for process, _, _ in running.values():
            if process.poll() is None:
                process.send_signal(signal.SIGINT)

    try:
        for name in selected[:WORKERS]:
            check_interrupted()
            start(next(pending))
        while running:
            if (INTERRUPTED or failures) and not stopping:
                stopping = True
                stop_after_current_case()
                print("install: waiting for current unittest cases to clean up", flush=True)
            for name, (process, report, start_time) in list(running.items()):
                status = process.poll()
                if status is None:
                    continue
                del running[name]
                if INTERRUPTED:
                    continue
                try:
                    require(status == 0, f"{name} exited {status}")
                    raw = read_private_json(report)
                    finished = dict(raw["finished"])
                    expected = tests[name]
                    require(raw["success"] and not raw["stopped"] and raw["count"] == len(expected)
                            and sorted(raw["started"]) == sorted(expected)
                            and len(raw["finished"]) == len(expected) and set(finished) == expected,
                            f"{name}: unittest method results do not reconcile")
                    result = {"methods": finished, "seconds": round(time.monotonic() - start_time, 3),
                              "testedAtSha": sha, "runId": run_id}
                    results[name] = result
                    print(f"install: {name} {result['seconds']:.3f}s {counts({name: result})}", flush=True)
                except (OSError, ValueError) as error:
                    failures.append(str(error))
                if not failures and not INTERRUPTED:
                    next_name = next(pending, None)
                    if next_name:
                        start(next_name)
            if running:
                time.sleep(0.1)
        check_interrupted()
        require(not failures and set(results) == set(selected),
                "; ".join(failures) or "test run did not finish all selected shards")
    except (Exception, KeyboardInterrupt):
        if not stopping:
            stop_after_current_case()
        for process, _, _ in running.values():
            process.wait()
        failure = base / "qa/install-test-logs" / f"{sha[:8]}{stage.name}"
        failure.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(logs), str(failure))
        print(f"install: original unittest logs: {failure}", file=sys.stderr)
        raise
    print(f"install: {len(results)} shards with up to {WORKERS} processes in {time.monotonic() - started_at:.3f}s",
          flush=True)
    return results


def prepare(root, base, stage):
    snapshot, version = stage / "source", stage / "version"
    identity, stamps = source_identity(root, snapshot)
    source, sha = snapshot / "scripts/m1", identity["sourceSha"]
    staged_stamps = snapshot_stamps(snapshot, identity["inputs"])
    runtime = environment()
    version.mkdir()
    for name, mode in INSTALL_MODES.items():
        shutil.copyfile(source / name, version / name)
        (version / name).chmod(mode)
    (version / "TOOLS_VERSION").write_text(f"{sha} {datetime.datetime.now().astimezone():%Y-%m-%dT%H:%M:%S%z}\n")
    installed_matches(version, identity, staged=True)
    for name in SCRIPTS + ["lib.sh", "m5-run"]:
        subprocess.run(["/bin/bash", "-n", str(version / name)], check=True)
    for name in NODE_CHECKS:
        subprocess.run([str(Path.home() / ".local/opt/node-24.22.3/bin/node"), "--check", str(version / name)], check=True)
    for name in PYTOOLS:
        subprocess.run([SYSTEM_PYTHON, "-E", "-B", str(version / name), "--help"], stdout=subprocess.DEVNULL, check=True)

    tests = inventory(source)
    previous = read_active(root, base, runtime, tests)
    mode = select_mode(previous["inputs"] if previous else None, identity["inputs"])
    print(f"install: python tests {mode}", flush=True)
    results = {} if mode == "full" else previous["results"].copy()
    run = None
    if mode != "reused":
        run_id = uuid.uuid4().hex
        selected = [SMOKE_TEST] if mode == "smoke" else sorted(tests, key=lambda name: -len(tests[name]))
        executed = run_shards(source, stage, base, selected, tests, sha, run_id)
        run = {"runId": run_id, "repositoryId": REPOSITORY_ID, "schemaVersion": SCHEMA_VERSION,
               "sourceSha": sha, "sourceTree": identity["sourceTree"], "environment": runtime, "results": executed}
        results.update(executed)
    check_interrupted()
    receipt = {
        **identity, "repositoryId": REPOSITORY_ID, "schemaVersion": SCHEMA_VERSION, "environment": runtime,
        "selection": mode, "reusedFrom": previous["sourceSha"] if mode != "full" else None,
        "results": results, "counts": counts(results),
    }
    atomic_json(version / RECEIPT, receipt)
    print(f"install: verified tests {receipt['counts']}", flush=True)
    return identity, stamps, staged_stamps, receipt, tests, run


def exchange_paths(first, second):
    # Keep both paths present when replacing a physical bin directory.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        status = libc.renamex_np(os.fsencode(first), os.fsencode(second), 2)  # RENAME_SWAP
    else:
        at_cwd = -100  # AT_FDCWD on Linux
        status = libc.renameat2(at_cwd, os.fsencode(first), at_cwd, os.fsencode(second), 2)  # RENAME_EXCHANGE
    if status != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def publish(root, base, stage, prepared):
    # The caller holds the same flock as deploy-dev. The link swap is the commit point.
    versions, link, version = base / "tools", base / "bin", stage / "version"
    identity, stamps, staged_stamps, expected, tests, run = prepared
    verify_repository(root)
    require(source_identity(root) == (identity, stamps), "source inputs changed during installation")
    require(snapshot_stamps(stage / "source", identity["inputs"]) == staged_stamps, "staged test source changed during installation")
    receipt = read_private_json(version / RECEIPT)
    require(receipt == expected, "staged receipt changed before activation")
    validate_receipt(root, base, receipt, identity, environment(), tests, run)
    installed_matches(version, identity, staged=True)
    check_interrupted()
    if run:
        path = run_path(base, run["runId"])
        path.parent.mkdir(mode=0o700, exist_ok=True)
        info = path.parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
                and info.st_uid == os.getuid(), "original test run directory must be private")
        atomic_json(path, run)

    threads = base / "wake-when.threads"
    if not threads.exists():
        seed = stage / threads.name
        shutil.copyfile(version / threads.name, seed)
        seed.chmod(0o600)
        os.replace(seed, threads)

    sha = identity["sourceSha"]
    dest = versions / sha
    already_active = link.is_symlink() and link.resolve() == dest
    check_interrupted()
    if os.path.lexists(dest):
        # Active and historical launchd plists may still refer to this exact directory.
        installed_matches(dest, identity)
        check_interrupted()
        old_receipt = dest / RECEIPT
        if old_receipt.is_dir() and not old_receipt.is_symlink():
            exchange_paths(version / RECEIPT, old_receipt)
        else:
            os.replace(version / RECEIPT, old_receipt)
    else:
        os.rename(version, dest)
    if not already_active:
        activate_link(link, versions, stage, dest)
    print(f"installed M1 tools {sha[:8]}: {link} -> {dest}")


def activate_link(link, versions, stage, dest):
    if link.is_dir() and not link.is_symlink():
        legacy = versions / datetime.datetime.now().strftime("legacy-%Y%m%d-%H%M%S")
        legacy.symlink_to(dest)
        try:
            check_interrupted()
            exchange_paths(legacy, link)
        except (OSError, KeyboardInterrupt):
            legacy.unlink()
            raise
    else:
        next_link = stage / "bin"
        next_link.symlink_to(dest)
        check_interrupted()
        os.replace(next_link, link)


def install(root):
    verify_repository(root)
    base = (Path.home() / "allrice40-dev").resolve()
    versions = base / "tools"
    versions.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".install.", dir=versions) as directory:
        stage = Path(directory)
        prepared = prepare(root, base, stage)
        lock = base / ".local/deploy.lock"
        lock.parent.mkdir(exist_ok=True)
        with lock.open("ab") as handle:
            # Same lock file, flock semantics and 30-second deadline as lib.sh's flock_fd.
            deadline = time.monotonic() + 30
            while True:
                check_interrupted()
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        print("install: a deploy is running; try later", file=sys.stderr)
                        return 3
                    time.sleep(0.5)
            publish(root, base, stage, prepared)
    return 0


def interrupt(_sig, _frame):
    global INTERRUPTED
    INTERRUPTED = True


if __name__ == "sitecustomize":
    SHARD_REPORT = Path(os.environ.pop("ALLRICE_INSTALL_SHARD_REPORT"))
    os.environ.pop("PYTHONPATH", None)
    unittest.TextTestRunner.resultclass = RecordingResult
elif __name__ == "__main__":
    for stop_signal in STOP_SIGNALS:
        signal.signal(stop_signal, interrupt)
    try:
        sys.exit(install(Path(sys.argv[1]).resolve()))
    except KeyboardInterrupt:
        print("install: interrupted", file=sys.stderr)
        sys.exit(130)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"install: {error}", file=sys.stderr)
        sys.exit(2)
