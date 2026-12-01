#!/usr/bin/env python3
"""Archive-only A8 operator entry point. The normal services never invoke it."""

import argparse
import contextlib
import hashlib
from datetime import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import select
import shutil
import stat
import subprocess
import sys
import uuid

from engine import Plan, drained, exclusive_storage, frozen, old_open, opened, run_cutover, verified
from postgres_control import Postgres
from storage import (
    Blocked, GUEST_LAYOUT, LAYOUT, LocalStorage, digest, directory, equal,
    identity, inventory, read_json, rename_exclusive, under,
)


ROOT = Path(__file__).resolve().parent
ENV = {"PATH": "/usr/bin:/bin", "HOME": "/var/empty", "LC_ALL": "C"}


def require(condition, message):
    if not condition:
        raise Blocked(message)


def checked_uuid(value):
    require(str(uuid.UUID(value)) == value, "expected a canonical UUID")
    return value


def path(value, *, exists=True):
    result = Path(value)
    require(result.is_absolute() and str(result) != "/", "expected a dedicated absolute path")
    require(result.resolve(strict=exists) == result and str(result) == str(value), "cutover path has an alias")
    return result


def private_document(filename):
    filename = path(filename)
    with directory(filename.parent) as fd:
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
                "operator input requires a private parent")
        info = os.stat(filename.name, dir_fd=fd, follow_symlinks=False)
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600,
                "operator input requires a private mode-0600 file")
        return read_json(fd, filename.name)


def checksum(filename):
    sha = hashlib.sha256()
    with filename.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def command(argv, *, env=ENV, timeout=30, data=None):
    try:
        return subprocess.run(
            argv, env=env, timeout=timeout, check=True, capture_output=True, input=data,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        raise Blocked("host inspection failed: " + Path(argv[0]).name) from None


def disjoint(paths):
    for index, left in enumerate(paths):
        require(not any(under(str(left), str(right)) or under(str(right), str(left))
                        for right in paths[index + 1:]), "old and new storage paths overlap")


def checked_config(config):
    require(set(config) == {
        "plan", "base", "node", "postgres", "pilot", "legacySources", "legacyRelease",
        "handover", "candidate", "probe",
    }, "invalid cutover manifest")
    require(set(config["plan"]) == {"environment", "cutover_id", "old_generation",
                                    "new_generation", "retain_until"},
            "production cutover accepts archive only")
    require(set(config["postgres"]) - {"publishLegacyName"} == {"bin", "socket", "port", "operator", "runtime",
                                        "legacy", "candidate", "cluster", "legacyOid", "candidateOid"},
            "invalid PostgreSQL manifest fields")
    require(set(config["pilot"]) == {"username", "personId", "organizationId"},
            "invalid pilot identity")
    for value in ("personId", "organizationId"):
        checked_uuid(config["pilot"][value])
    require(re.fullmatch(r"[a-z][a-z0-9_.-]{0,127}", config["pilot"]["username"]),
            "invalid pilot username")
    require(set(config["legacySources"]) >= {"disks", "keys"} and all(
        re.fullmatch(r"[a-z][a-z0-9-]{0,63}", name) for name in config["legacySources"]
    ), "legacy disk and key roots are required")
    require(set(config["legacyRelease"]) == {"releaseRoot", "sourceSha", "config", "sha256"},
            "invalid legacy release manifest")
    require(set(config["candidate"]) == {"diskRoot", "keyRoot", "releaseRoot", "sourceSha", "config", "sha256"},
            "invalid candidate manifest")
    require(set(config["probe"]) == {"binary", "home", "config", "name", "mounts"},
            "invalid probe manifest")
    for release in (config["legacyRelease"], config["candidate"]):
        root = path(release["releaseRoot"])
        require(re.fullmatch(r"[a-f0-9]{40}", release["sourceSha"])
                and path(release["config"]) == root / ".local/person-vm-host.json",
                "Host configuration does not belong to the fixed Worker release")
    for name in ("node", "base", "handover"):
        path(config[name])
    return config


class ArchiveStorage(LocalStorage):
    def __init__(self, config, postgres):
        super().__init__(config["base"])
        self.sources = {name: path(value) for name, value in config["legacySources"].items()}
        self.postgres = postgres

    def survey(self, plan):
        # This is a copy into operator custody after the source generation
        # has joined. The engine separately authorizes and renames the exact
        # sealed intake tree. No original source or archived bytes are deleted.
        prior = self.read("intake.json")
        if prior is None:
            prior = {"plan": plan.key, "staging": "intake-" + uuid.uuid4().hex}
            require(not os.listdir(self.fds["legacy"]), "legacy intake already occupied")
            self.write("intake.json", prior)
        require(prior["plan"] == plan.key, "legacy intake belongs to another plan")
        staged = Path(self.base) / "control" / prior["staging"]
        target = Path(self.base) / "legacy" / plan.old_name
        if target.exists():
            with directory(target) as fd:
                require(equal(self.read("intake-seal.json"), inventory(fd)),
                        "retired source intake differs from its durable seal")
            return super().survey(plan)

        sealed = self.read("intake-seal.json")
        if sealed is None:
            if staged.exists():
                # Preserve interrupted copies for audit. They never enter the
                # inventory or get mounted, and are not reused on retry.
                prior = {**prior, "staging": "intake-" + uuid.uuid4().hex}
                self.write("intake.json", prior)
                staged = staged.with_name(prior["staging"])
            staged.mkdir(mode=0o700)
            for name, source in self.sources.items():
                with directory(source) as fd:
                    before = inventory(fd)
                command(
                    ["/bin/cp", "-cRp" if sys.platform == "darwin" else "-Rp",
                     source, staged / name],
                    timeout=1800,
                )
                with directory(source) as fd:
                    require(equal(before, inventory(fd)), "old source changed during archive intake")
                with directory(staged / name) as fd:
                    copied = inventory(fd)
                copied_bytes = {
                    key: {k: v for k, v in item.items() if k not in ("device", "inode")}
                    for key, item in copied["entries"].items()
                }
                source_bytes = {
                    key: {k: v for k, v in item.items() if k not in ("device", "inode")}
                    for key, item in before["entries"].items()
                }
                require(equal(copied_bytes, source_bytes), "archived source bytes or permissions changed")
            self.postgres.dump(staged / "legacy.pg.dump")
            with directory(staged) as fd:
                sealed = inventory(fd, durable=True)
            self.write("intake-seal.json", sealed)
        with directory(staged) as fd:
            require(equal(sealed, inventory(fd)), "prepared legacy intake changed before rename")
        rename_exclusive(self.fds["control"], staged.name, self.fds["legacy"], plan.old_name)
        os.fsync(self.fds["control"])
        os.fsync(self.fds["legacy"])
        return super().survey(plan)


class OperatorControl:
    def __init__(self, config, plan, store, postgres):
        self.config, self.plan, self.store, self.postgres = config, plan, store, postgres
        self.fence = "a8-" + plan.cutover_id
        self.pilot = config["pilot"]
        self.artifacts = {}
        self.scope = {
            "cutoverId": plan.cutover_id, "fence": self.fence, "plan": plan.key,
            "generation": str(plan.new_generation),
            "account": {name: self.pilot[name] for name in ("personId", "organizationId")},
        }

    def gate(self, operation, *, activation=None, audit=None):
        request = {
            "operation": operation,
            "connection": self.postgres.connection(),
            "scope": self.scope,
            "identity": {"username": self.pilot["username"]},
            "activation": activation,
        }
        with subprocess.Popen(
            [self.config["node"], ROOT / "gate.mjs"], env=ENV, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as process:
            def send(value):
                process.stdin.write(json.dumps(value).encode() + b"\n")
                process.stdin.flush()

            def receive():
                require(select.select([process.stdout], [], [], 45)[0], "cutover gate timed out")
                payload = process.stdout.readline(65537)
                require(0 < len(payload) <= 65536, "cutover gate result is unavailable")
                return json.loads(payload)

            try:
                send(request)
                result = receive()
                if result == {"audit": True}:
                    require(audit is not None, "unexpected cutover audit challenge")
                    send({"activation": audit()})
                    result = receive()
                process.stdin.close()
                code = process.wait(timeout=5)
                require(code == 0 and set(result) == {"gate"},
                        "candidate gate refused: " + str(result.get("error", "UNCONFIRMED")))
                return result["gate"]
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    @contextlib.contextmanager
    def exclusive(self, plan):
        # LocalStorage's lock covers this entire invocation. The same release
        # operator must hold the platform deployment/legacy owner exclusion
        # while these paths are assigned to the cutover.
        require(plan == self.plan, "operator is bound to another cutover")
        self.postgres.require_identity()
        # Close a split freeze even if its original archive window has since
        # expired. Only the exact existing plan may complete its fence.
        pending = self.gate("read")
        if (pending and pending["state"] == "frozen"
                and all(pending.get(name) == value for name, value in self.scope.items())
                and self.postgres.require_identity()["legacyAcceptsConnections"]):
            self.require_handover(plan)
            self.postgres.freeze_legacy()
        yield

    def storage_namespace(self, plan, locations):
        require(sys.platform == "darwin", "production cutover requires the APFS Host")
        legacy = self.config["legacyRelease"]
        old_host = path(legacy["config"])
        require(checksum(old_host) == legacy["sha256"], "legacy Host configuration seal changed")
        old_disk = private_document(str(old_host))["disk"]
        require(all(old_disk[field] == str(self.store.sources[name])
                    for name, field in (("disks", "root"), ("keys", "keyRoot"))),
                "archive sources are not the old Worker's disk and key roots")
        config = self.config["candidate"]
        roots = [path(config[name]) for name in ("diskRoot", "keyRoot")]
        disjoint([Path(self.store.base), *self.store.sources.values(), *roots])
        sealed = path(config["config"])
        require(checksum(sealed) == config["sha256"], "candidate Host configuration seal changed")
        parsed = private_document(str(sealed))
        require(all(parsed["disk"][name] == config[field]
                    for name, field in (("root", "diskRoot"), ("keyRoot", "keyRoot")))
                and isinstance(parsed["native"].get("accountLaunch"), dict),
                "candidate Host is not configured for new disks and account launch")
        socket_root = path(parsed["native"]["socketRoot"])
        disjoint([Path(self.store.base), *self.store.sources.values(), *roots, socket_root])
        launch = parsed["native"]["accountLaunch"]
        artifact_root = path(launch["artifactRoot"])
        disjoint([Path(self.store.base), *self.store.sources.values(), *roots, artifact_root])
        template = path(launch["workTemplate"]["path"])
        probe_hash = launch["probeSha256"]
        require(re.fullmatch(r"[a-f0-9]{64}", probe_hash)
                and template == artifact_root / "empty-work.ext4", "wrong account launch artifact paths")
        probe_disk = path(artifact_root / ".mount-probe" / probe_hash / "volume.ext4")
        for file, expected in ((template, launch["workTemplate"]["sha256"]), (probe_disk, probe_hash)):
            info = file.stat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o444, "unsealed account launch artifact")
            stamp = (info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, expected)
            if self.artifacts.get(file) != stamp:
                require(checksum(file) == expected and file.stat().st_ctime_ns == info.st_ctime_ns,
                        "account launch artifact digest changed")
                self.artifacts[file] = stamp
        require(any(row["host"] == str(probe_disk)
                    and row["guest"] == "/opt/allrice/readonly-volume-probe"
                    and row["options"]["readonly"] for row in self.config["probe"]["mounts"]),
                "disposable Guest is not using the published mount probe")
        # APFS attachments may have outlived the Worker. Read the authoritative
        # image inventory before admitting copies of either original tree.
        images = plistlib.loads(command(["/usr/bin/hdiutil", "info", "-plist"]))["images"]
        for image in images:
            attached = [image.get("image-path"), image.get("shadow-path")]
            attached.extend(entity.get("mount-point") for entity in image.get("system-entities", []))
            for source in (str(Path(item).resolve()) for item in attached if item):
                require(not any(under(str(root), source) for root in self.store.sources.values()),
                        "old personal image is still attached")
        return exclusive_storage(plan, locations)

    def read(self):
        gate = self.gate("read")
        facts = self.postgres.require_identity()
        if gate is None:
            require(facts["legacyAcceptsConnections"], "legacy database was closed without this cutover")
            return old_open(self.plan)
        require(all(gate.get(name) == value for name, value in self.scope.items()),
                "authoritative admission belongs to another cutover")
        if gate["state"] == "frozen":
            # The process may have died after the first durable commit.
            return old_open(self.plan) if facts["legacyAcceptsConnections"] else frozen(self.plan, self.fence)
        require(not facts["legacyAcceptsConnections"], "old database was reopened after cutover")
        return opened(self.plan, self.fence, gate["activation"])

    def freeze(self, plan):
        self.require_handover(plan)
        self.gate("freeze")
        self.postgres.freeze_legacy()

    def require_handover(self, plan):
        handover = private_document(self.config["handover"])
        require(set(handover) == {"plan", "workerDrain", "consumedAt", "parkedPids", "launchLabels", "retainedVmIds"}
                and handover["plan"] == plan.key,
                "missing operator handover for the exact release")
        worker = handover["workerDrain"]
        require(set(worker) == {"bootId", "stopped", "expiresAt"}
                and type(worker["stopped"]) is int and worker["stopped"] >= 0
                and isinstance(worker["expiresAt"], str), "invalid #59 receipt")
        checked_uuid(worker["bootId"])
        consumed = datetime.fromisoformat(handover["consumedAt"].replace("Z", "+00:00"))
        expiry = datetime.fromisoformat(worker["expiresAt"].replace("Z", "+00:00"))
        require(consumed.tzinfo is not None and expiry.tzinfo is not None
                and consumed <= datetime.now(consumed.tzinfo) and consumed < expiry,
                "the #59 receipt was not consumed during its original handoff")
        pids = handover["parkedPids"]
        require(pids and all(type(pid) is int and pid > 1 for pid in pids),
                "exact old process identities are required")
        for pid in pids:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            except PermissionError:
                pass
            raise Blocked("an old Web/Worker process has not exited")
        if sys.platform == "darwin":
            labels = handover["launchLabels"]
            require(labels and all(re.fullmatch(r"[a-zA-Z0-9_.-]+", label) for label in labels),
                    "exact old launchd services are required")
            live = command(["/bin/launchctl", "list"]).decode().splitlines()
            require(all(row.split()[-1] not in labels for row in live if row.split()),
                    "an old launchd service is still loaded")
        return handover

    def drain(self, plan, fence):
        handover = self.require_handover(plan)
        self.postgres.require_legacy_closed()
        archive = self.postgres.archive_database(self.store, plan)
        vms = self.postgres.require_execution_join()
        require([row["id"] for row in vms] == sorted(handover["retainedVmIds"]),
                "old personal disk census changed")
        disks, keys = (self.store.sources[name] for name in ("disks", "keys"))
        for vm in vms:
            identifier = checked_uuid(vm["id"])
            tier = vm["tier"]
            require(tier in ("warm", "cold"), "unknown old personal disk tier")
            image = path(disks / tier / (identifier + ".sparseimage"))
            other_tier = "cold" if tier == "warm" else "warm"
            require(not os.path.lexists(disks / other_tier / image.name),
                    "old personal disk identity is ambiguous")
            key = path(keys / (identifier + ".key"))
            metadata = path(disks / "manifests" / (identifier + ".json"))
            for file in (image, key, metadata):
                info = file.stat()
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                        and stat.S_IMODE(info.st_mode) == 0o600,
                        "legacy personal disk, key or receipt is not sealed")
            require(key.stat().st_size == 96, "old personal key file is incomplete")
            disk = image.stat()
            receipt = private_document(str(metadata))
            require(receipt == {"version": 1, "vmId": identifier,
                                "device": str(disk.st_dev), "inode": str(disk.st_ino)},
                    "old personal disk identity differs from its provider receipt")
        writers = digest({
            "handover": handover, "archive": archive["oid"], "legacy": self.config["postgres"]["legacyOid"],
        })
        schedules = digest({"snapshot": archive["oid"], "active": 0, "unknown": 0})
        return drained(plan, fence, writers, schedules)

    def verify_approval(self, filename):
        # Approval is independently placed by the release operator in the
        # private control directory. A browser, Worker or DB runtime role has
        # no authority to provide it. The engine validates expiry and scope.
        file = path(filename)
        require(file.parent == Path(self.store.base) / "control",
                "approval must reside in the private cutover control directory")
        return private_document(str(file))

    def proof(self, value, timeout=60):
        return json.loads(command(
            [self.config["node"], ROOT / "proof.mjs"],
            data=json.dumps(value).encode(), timeout=timeout,
        ))

    def prove_guest(self):
        probe = self.config["probe"]
        env = {**ENV, "MSB_HOME": probe["home"], "MSB_CONFIG_PATH": probe["config"]}
        binary, name = path(probe["binary"]), probe["name"]
        require(re.fullmatch(r"a8-probe-[a-z0-9-]{1,48}", name),
                "readiness must use a disposable cutover Guest")
        observations = json.loads(command([binary, "inspect", name, "--format", "json"], env=env))
        require(observations["name"] == name and observations["status"] == "Running"
                and not observations["pending_changes"], "cutover Guest is not running at its sealed configuration")
        expected = probe["mounts"]
        for row in expected:
            host = path(row["host"])
            disjoint([host, Path(self.store.base), *self.store.sources.values(),
                      path(self.config["candidate"]["diskRoot"]), path(self.config["candidate"]["keyRoot"])])
        require(all(equal(observations[key]["mounts"], expected) for key in ("config", "active_config")),
                "cutover Guest has different or extra attached roots")
        work = [row for row in expected if row["guest"] == "/work"]
        require(len(work) == 1 and work[0]["type"] == "DiskImage"
                and work[0]["fstype"] == "ext4"
                and work[0]["options"] == {"readonly": False, "nodev": True, "nosuid": True, "noexec": False}
                and all(row["options"]["readonly"] for row in expected if row["guest"] != "/work"),
                "cutover Guest lacks the single exact A2 work disk")
        mount_report = command([
            binary, "exec", name, "--no-stdin", "--no-tty", "--workdir", "/", "--",
            "/opt/allrice/readonly-volume-probe/mount-proof", *[row["guest"] for row in expected], "/",
        ], env=env).decode()
        require(self.proof({
            "report": mount_report,
            "mounts": [
                {**{key: row[key] for key in ("host", "guest", "type")},
                 "dataOnly": row["options"]["noexec"],
                 **({"writableWork": True} if row["guest"] == "/work" else {})}
                for row in expected
            ],
        }) == {"verified": True}, "native Guest mount proof rejected")
        targets = list(GUEST_LAYOUT)
        payload = command([
            binary, "exec", name, "--no-stdin", "--no-tty", "--workdir", "/", "--", "/bin/sh", "-ec",
            'test "$(uname -m)" = aarch64; stat -c "%u %g %a" -- "$@"; cat /proc/self/mountinfo',
            "a8-readiness", *targets,
        ], env=env).decode().splitlines()
        guest, mounts = payload[:len(targets)], payload[len(targets):]
        expected_modes = [f"0 0 {LAYOUT[backing]:o}" for backing in GUEST_LAYOUT.values()]
        require(guest == expected_modes, "Guest A2 directory identity is not ready")
        entries = [line.split() for line in mounts]
        work_mount = [row for row in entries if row[4] == "/work"]
        private = [row for row in entries if row[4] == "/var/lib/allrice/host-private"]
        require(len(work_mount) == len(private) == 1
                and work_mount[0][2] == private[0][2]
                and private[0][3] == "/.allrice-host-private"
                and not any(row[4].startswith("/work/") for row in entries),
                "Guest mount table does not prove the isolated A2 work view")
        return digest({"mounted": expected, "report": mount_report, "layout": guest})

    def audit_new(self, plan, fence, survey):
        self.storage_namespace(plan, survey["locations"])
        candidate = self.config["candidate"]
        sockets = private_document(candidate["config"])["native"]["socketRoot"]
        require(not any(any(path(root).iterdir())
                        for root in (candidate["diskRoot"], candidate["keyRoot"], sockets)),
                "candidate personal disks, keys or native owners were allocated before admission")
        retired = self.drain(plan, fence)
        guest = self.prove_guest()
        releases = [self.proof(self.config[name], timeout=180) for name in ("legacyRelease", "candidate")]
        roots = {}
        for role, filename in (("disks", candidate["diskRoot"]),
                               ("keys", candidate["keyRoot"]), ("sockets", sockets)):
            with directory(path(filename)) as fd:
                roots[role] = {"path": filename, **identity(os.fstat(fd))}
        marker = {"plan": plan.key, "generation": plan.new_generation, "fence": fence}
        layout = self.store.verify_empty_generation(plan, marker)
        return {
            **verified(plan, fence, layout, retired, self.store.verify_disposition(plan, survey)),
            "controlEvidence": digest({"guest": guest, "releases": releases, "candidateRoots": roots}),
        }

    def open_once(self, plan, fence, survey, activation):
        def final_proof():
            return digest(self.audit_new(plan, fence, survey))

        self.gate("open", activation=activation, audit=final_proof)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--approval")
    parser.add_argument("--plan", action="store_true", help="print the exact manifest-bound plan")
    args = parser.parse_args()
    try:
        config = checked_config(private_document(args.manifest))
        plan = Plan(**config["plan"], mode="archive", control_digest=digest(config))
        if args.plan:
            print(json.dumps({"plan": plan.key, "release": plan.spec, "pilot": config["pilot"]}))
            return 0
        pg = Postgres(config["postgres"], plan.cutover_id)
        store = ArchiveStorage(config, pg)
        control = OperatorControl(config, plan, store, pg)
        result = run_cutover(plan, store, control, args.approval)
        if result["status"] == "complete":
            with store.locked(), control.exclusive(plan):
                require(equal(control.read(), result["receipt"]), "activation changed before name publication")
                pg.publish_names()
            result["database"] = {"candidate": pg.candidate, "archivedSource": pg.legacy}
        print(json.dumps({**result, "pilot": config["pilot"]}))
        return 0 if result["status"] == "complete" else 3
    except Blocked as error:
        print("cutover blocked: " + str(error), file=sys.stderr)
        return 2
    except (OSError, ValueError, TypeError, KeyError, IndexError, subprocess.SubprocessError) as error:
        print("cutover blocked: " + type(error).__name__, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
