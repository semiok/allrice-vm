#!/usr/bin/env python3
"""Fault-injection runner. Every execution makes its own synthetic temporary volume."""

import argparse
import contextlib
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import stat
import tempfile
import time
import uuid

from engine import JOURNAL, Plan, drained, exclusive_storage, frozen, old_open, opened, run_cutover
from storage import Blocked, CONTAINERS, GUEST_LAYOUT, LocalStorage, PRIVATE_BACKING, PRIVATE_TARGET, canonical, digest, equal

FAULTS = (
    "after-freeze",
    "after-drain",
    "after-retire-rename",
    "after-clear-entry",
    "after-clear-final-removal",
    "after-clear-complete",
    "after-generation-marker",
    "after-generation-rename",
    "after-layout-directory",
    "after-verify",
    "before-open",
    "after-open",
)
CRASH = 73


class FixtureControl:
    """Synthetic release authority backed by the same isolated, durable fixture lock."""

    def __init__(self, store, plan):
        self.store = store
        self.plan = plan
        volume = Path(store.base).stat()
        self.volume_uid = volume.st_uid
        self.volume_gid = volume.st_gid
        self.key = secrets.token_bytes(32)
        self.old_writer_busy = False
        self.old_schedule_unknown = False
        self.extra_roots = {}
        self.catalog_override = {}
        self.guest_override = {}
        self.audit_unavailable = False
        self.storage_exclusive = True

    @contextlib.contextmanager
    def exclusive(self, plan):
        if plan != self.plan:
            raise Blocked("fixture is bound to a different release")
        yield

    def read(self):
        observed = self.store.read("fixture-gate.json")
        if observed is None:
            raise Blocked("durable fixture admission state is missing")
        return observed

    def storage_namespace(self, plan, locations):
        if self.storage_exclusive:
            return exclusive_storage(plan, self.store.locations())
        return None

    def freeze(self, plan):
        if not equal(self.read(), old_open(plan)):
            raise Blocked("cannot freeze this generation")
        self.store.write("fixture-gate.json", frozen(plan, uuid.uuid4().hex))

    def drain(self, plan, fence):
        receipt = drained(
            plan, fence,
            hashlib.sha256(f"{fence}:writer-retired".encode()).hexdigest(),
            hashlib.sha256(f"{fence}:schedule-retired".encode()).hexdigest(),
        )
        if self.old_writer_busy:
            receipt["writers"]["active"] = 1
            receipt["writers"]["retired"] = False
        if self.old_schedule_unknown:
            receipt["schedules"]["unknown"] = 1
        return receipt

    def sign(self, scope, *, expires=None):
        record = {
            "id": uuid.uuid4().hex, "scope": scope,
            "expiresAt": int(time.time()) + 3600 if expires is None else expires,
        }
        return record, hmac.digest(self.key, canonical(record), "sha256")

    def verify_approval(self, token):
        record, mac = token
        if not hmac.compare_digest(hmac.digest(self.key, canonical(record), "sha256"), mac):
            raise Blocked("fixture disposition signature is invalid")
        return record

    def audit_new(self, plan, fence, inventory):
        root = Path(self.store.base) / plan.new_path
        if not equal(self.store.locations(), inventory["locations"]):
            raise Blocked("a signed cutover location changed identity")
        if not equal(
            self.storage_namespace(plan, inventory["locations"]),
            exclusive_storage(plan, inventory["locations"]),
        ):
            raise Blocked("exclusive cutover storage namespace is not proven")
        marker = {"plan": plan.key, "generation": plan.new_generation, "fence": fence}
        layout = self.store.verify_empty_generation(plan, marker)
        disposition = self.store.verify_disposition(plan, inventory)

        def observation(relative):
            filename = f"{plan.new_path}/{relative}"
            actual = (Path(self.store.base) / filename).lstat()
            return {"path": filename, "device": actual.st_dev, "inode": actual.st_ino}

        def guest_directory(backing):
            # Map the isolated volume owner, including the inherited BSD
            # directory group, to the synthetic Guest root.
            info = (root / backing).lstat()
            return {
                "uid": 0 if info.st_uid == self.volume_uid else -1,
                "gid": 0 if info.st_gid == self.volume_gid else -1,
                "mode": stat.S_IMODE(info.st_mode),
            }

        metadata = json.loads((root / "generation.json").read_text())
        catalogs = {name: metadata["generation"] for name in ("tasks", "sessions", "plans")}
        verdict = {
            "catalogGenerations": {**catalogs, **self.catalog_override},
            "plan": plan.key, "fence": fence, "generation": plan.new_generation,
            "writerReady": not self.audit_unavailable,
            "legacyRetirement": self.drain(plan, fence),
            "newInventory": digest(layout),
            "disposition": disposition,
            "guestLayout": {
                **{guest: guest_directory(backing) for guest, backing in GUEST_LAYOUT.items()},
                **self.guest_override,
            },
            "mountRoots": [
                {**observation("work"), "guestTarget": "/work"},
                {**observation(PRIVATE_BACKING), "guestTarget": "/" + PRIVATE_TARGET},
            ],
            "discoveryRoots": [observation("runtime/tasks"), observation("runtime/sessions")],
            "schedulerRoots": [observation("runtime/plans")],
        }
        for lane, extra in self.extra_roots.items():
            verdict[lane].append(extra)
        return verdict

    def open_once(self, plan, fence, inventory, activation):
        if not equal(self.read(), frozen(plan, fence)):
            raise Blocked("activation fence rejected")
        observed = self.audit_new(plan, fence, inventory)
        if digest(observed) != activation:
            raise Blocked("activation proof no longer matches readiness")
        marker = {"plan": plan.key, "generation": plan.new_generation, "fence": fence}
        if digest(self.store.verify_empty_generation(plan, marker)) != observed["newInventory"]:
            raise Blocked("prepared generation changed at activation")
        self.store.write("fixture-gate.json", opened(plan, fence, activation))


class Fixture:
    def __init__(self, parent, mode):
        self.root = Path(parent).resolve() / "isolated-cutover"
        self.root.mkdir(mode=0o700)
        for container in CONTAINERS:
            (self.root / container).mkdir(mode=0o700)
        self.plan = Plan(
            "synthetic-rehearsal", str(uuid.uuid4()), 40, 41, mode,
            int(time.time()) + 14 * 86400 if mode == "archive" else None,
        )
        self.store = LocalStorage(self.root)
        self.control = FixtureControl(self.store, self.plan)
        with self.store.locked():
            self.store.write("fixture-gate.json", old_open(self.plan))
        self.old = self.root / "legacy" / self.plan.old_name
        for path, contents in {
            "writers/state": b"synthetic-writer",
            "sessions/dialogue": b"synthetic-session",
            "schedules/old-plan": b"synthetic-schedule",
        }.items():
            target = self.old / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(contents)

    def run(self, token=None, inject=lambda _: None):
        return run_cutover(self.plan, self.store, self.control, token, inject=inject)

    def read(self, name):
        with self.store.locked():
            return self.store.read(name)

    def gate(self):
        with self.store.locked():
            return self.control.read()

    def admitted(self, generation, lane):
        state = self.gate()
        return state["generation"] == generation and state[lane] is True

    def crash(self, point, token):
        pid = os.fork()
        if pid == 0:
            def fail(event):
                if event == point:
                    os._exit(CRASH)

            try:
                self.run(token, fail)
            except BaseException as error:
                print(f"fixture crashed unexpectedly: {type(error).__name__}: {error}", flush=True)
                os._exit(2)
            os._exit(3)
        _, status = os.waitpid(pid, 0)
        if os.waitstatus_to_exitcode(status) != CRASH:
            raise AssertionError(f"fault point {point} was not reached")


def exercise(root, mode, point=None):
    fixture = Fixture(root, mode)
    observation = None
    if point in ("after-freeze", "after-drain"):
        fixture.crash(point, None)
        observation = {"gate": fixture.gate(), "checkpoint": fixture.read(JOURNAL)["next"]}
        assert observation["gate"]["state"] == "frozen"
    prepared = fixture.run()
    assert prepared["status"] == "awaiting-approval"
    token = fixture.control.sign(prepared["scope"])
    assert not fixture.admitted(40, "writes")
    assert not fixture.admitted(41, "dispatch")
    if point and point not in ("after-freeze", "after-drain"):
        fixture.crash(point, token)
        observed = fixture.gate()
        observation = {"gate": observed, "checkpoint": fixture.read(JOURNAL)["next"]}
        if point != "after-open":
            assert observed["state"] == "frozen"
            assert not fixture.admitted(40, "writes")
            assert not fixture.admitted(41, "dispatch")
        else:
            assert observed["state"] == "new-open"
    result = fixture.run(token)
    assert result["status"] == "complete"
    assert not fixture.admitted(40, "writes")
    assert not fixture.admitted(40, "dispatch")
    assert fixture.admitted(41, "writes")
    assert fixture.admitted(41, "dispatch")
    assert fixture.run() == result
    assert not fixture.old.exists()
    disposition = fixture.root / fixture.plan.disposition_path
    if mode == "archive":
        assert (disposition / "schedules" / "old-plan").read_bytes() == b"synthetic-schedule"
    else:
        assert list(disposition.iterdir()) == []
    journal = fixture.read(JOURNAL)
    assert sum(event["step"] == "activate" and event["event"] == "confirmed" for event in journal["events"]) == 1
    return {"mode": mode, "fault": point, "observed": observation, "result": result, "journal": journal}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--mode", choices=("archive", "clear"))
    selection.add_argument("--matrix", action="store_true")
    parser.add_argument("--crash", choices=FAULTS)
    args = parser.parse_args()
    if args.matrix and args.crash:
        parser.error("the matrix runs every applicable fault")
    if args.mode == "archive" and (args.crash or "").startswith("after-clear-"):
        parser.error("the selected fault requires clear mode")
    cases = (
        [(mode, fault) for mode in ("archive", "clear") for fault in (None, *FAULTS)
         if mode != "archive" or not (fault or "").startswith("after-clear-")]
        if args.matrix else [(args.mode, args.crash)]
    )
    for mode, fault in cases:
        with tempfile.TemporaryDirectory(prefix="allrice-41-cutover-") as root:
            result = exercise(root, mode, fault)
        result["released"] = not Path(root).exists()
        print(json.dumps(result, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
