import dataclasses
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

from engine import JOURNAL, old_open, run_cutover
from rehearse import FAULTS, Fixture, exercise
from storage import Blocked, LAYOUT, LocalStorage, PRIVATE_BACKING, PRIVATE_TARGET


class Cutover(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="allrice-cutover-test-")
        self.addCleanup(temporary.cleanup)
        self.parent = Path(temporary.name)

    def fixture(self, mode="clear"):
        return Fixture(self.parent, mode)

    def approve(self, fixture):
        review = fixture.run()
        self.assertEqual(review["status"], "awaiting-approval")
        return fixture.control.sign(review["scope"])

    def closed(self, fixture):
        self.assertEqual(fixture.gate()["state"], "frozen")
        for generation in (40, 41):
            for lane in ("writes", "dispatch"):
                self.assertFalse(fixture.admitted(generation, lane))

    def test_fault_matrix_including_unacknowledged_freeze_and_open(self):
        for mode in ("archive", "clear"):
            for point in (None, *FAULTS):
                if point == "after-clear-entry" and mode == "archive":
                    continue
                with self.subTest(mode=mode, point=point):
                    with tempfile.TemporaryDirectory(dir=self.parent) as root:
                        result = exercise(root, mode, point)
                    self.assertEqual(result["result"]["receipt"]["generation"], 41)
                    if point:
                        state = "new-open" if point == "after-open" else "frozen"
                        self.assertEqual(result["observed"]["gate"]["state"], state)

    def test_frozen_writer_and_scheduler_drains_are_independent(self):
        f = self.fixture()
        f.control.old_writer_busy = True
        with self.assertRaisesRegex(Blocked, "not proven retired"):
            f.run()
        self.closed(f)
        self.assertEqual(f.read(JOURNAL)["next"], "drain")
        f.control.old_writer_busy = False
        f.control.old_schedule_unknown = True
        with self.assertRaisesRegex(Blocked, "not proven retired"):
            f.run()
        self.assertTrue(f.old.exists())
        f.control.old_schedule_unknown = False
        approval = self.approve(f)
        self.assertEqual(f.run(approval)["status"], "complete")

    def test_scope_and_claims_must_match_a_separate_valid_approval(self):
        f = self.fixture()
        review = f.run()
        self.closed(f)
        scope = review["scope"]
        for change in (
            {"mode": "archive"},
            {"inventory": "a" * 64},
            {"plan": "b" * 64},
            {"root": {**scope["root"], "inode": 0}},
            {"fence": "different-fence"},
            {"destination": "clearing/other"},
            {"retainUntil": int(time.time()) + 3600},
        ):
            with self.subTest(change=change):
                with self.assertRaisesRegex(Blocked, "approval does not match"):
                    f.run(f.control.sign({**scope, **change}))
        grant, mac = f.control.sign(scope)
        with self.assertRaisesRegex(Blocked, "signature is invalid"):
            f.run(({**grant, "id": "other"}, mac))
        with self.assertRaisesRegex(Blocked, "approval does not match"):
            f.run(f.control.sign(scope, expires=int(time.time()) - 1))
        self.assertTrue(f.old.exists())
        self.assertEqual(f.read(JOURNAL)["next"], "approval")
        self.assertEqual(f.run(f.control.sign(scope))["status"], "complete")

    def test_checksum_detects_changed_bytes_even_at_original_size_and_mtime(self):
        f = self.fixture()
        approval = self.approve(f)
        scheduled = f.old / "schedules/old-plan"
        times = scheduled.stat()
        original = scheduled.read_bytes()
        scheduled.write_bytes(b"!" * len(original))
        os.utime(scheduled, ns=(times.st_atime_ns, times.st_mtime_ns))
        with self.assertRaisesRegex(Blocked, "differs from approved scope"):
            f.run(approval)
        self.closed(f)
        self.assertEqual(scheduled.read_bytes(), b"!" * len(original))

    def test_different_generation_cannot_resume_an_existing_cutover(self):
        f = self.fixture()
        self.approve(f)
        with self.assertRaisesRegex(Blocked, "different release"):
            run_cutover(dataclasses.replace(f.plan, new_generation=42), f.store, f.control)
        self.assertEqual(f.read(JOURNAL)["plan"], f.plan.spec)
        self.assertTrue(f.old.exists())

    def test_partial_clear_refuses_an_unapproved_leftover_without_deleting_more(self):
        f = self.fixture()
        token = self.approve(f)
        f.crash("after-clear-entry", token)
        self.closed(f)
        retirement = f.root / f.plan.disposition_path
        self.assertTrue(retirement.is_dir())
        unapproved = retirement / "unapproved"
        unapproved.write_bytes(b"must survive")
        before = set(retirement.rglob("*"))
        with self.assertRaisesRegex(Blocked, "differs from approved scope"):
            f.run(token)
        self.assertEqual(unapproved.read_bytes(), b"must survive")
        self.assertEqual(set(retirement.rglob("*")), before)
        self.assertEqual(f.read(JOURNAL)["next"], "dispose")
        unapproved.unlink()  # Remove only the synthetic negative fixture.
        self.assertEqual(f.run(token)["status"], "complete")

    def test_partial_clear_requires_a_new_ticket_when_old_ticket_expires(self):
        f = self.fixture()
        scope = f.run()["scope"]
        old_token = f.control.sign(scope, expires=110)
        ticks = [100]
        def failure(point):
            if point == "after-clear-entry":
                ticks[0] = 120

        with self.assertRaisesRegex(Blocked, "approval does not match"):
            run_cutover(f.plan, f.store, f.control, old_token, inject=failure, clock=lambda: ticks[0])
        self.closed(f)
        self.assertEqual(f.read(JOURNAL)["next"], "dispose")
        fresh = f.control.sign(scope, expires=200)
        self.assertEqual(
            run_cutover(f.plan, f.store, f.control, fresh, clock=lambda: ticks[0])["status"],
            "complete",
        )

    def test_symlink_and_hardlink_in_legacy_tree_block_survey(self):
        for kind in ("symlink", "hardlink"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(dir=self.parent) as root:
                f = Fixture(root, "clear")
                sentinel = Path(root) / "outside"
                sentinel.write_bytes(b"outside")
                path = f.old / "bad"
                if kind == "symlink":
                    path.symlink_to(sentinel)
                else:
                    os.link(sentinel, path)
                with self.assertRaisesRegex(Blocked, "link or unsupported inode"):
                    f.run()
                self.closed(f)
                self.assertEqual(sentinel.read_bytes(), b"outside")
                self.assertEqual(f.read(JOURNAL)["next"], "survey")

    def test_replace_retired_directory_refuses_different_inode_even_with_equal_bytes(self):
        f = self.fixture("archive")
        token = self.approve(f)
        f.crash("after-retire-rename", token)
        archive = f.root / f.plan.disposition_path
        original = archive.with_name("original")
        archive.rename(original)
        archive.mkdir()
        with self.assertRaisesRegex(Blocked, "root identity differs"):
            f.run(token)
        self.assertTrue((original / "schedules/old-plan").is_file())
        self.closed(f)

    def test_storage_root_symlink_refused_before_freeze(self):
        f = self.fixture()
        archive = f.root / "archive"
        archive.rmdir()
        archive.symlink_to(f.old, target_is_directory=True)
        with self.assertRaises(OSError):
            f.run()
        self.assertTrue(f.old.exists())
        gate = json.loads((f.root / "control/fixture-gate.json").read_text())
        self.assertEqual(gate, old_open(f.plan))
        self.assertFalse((f.root / "control" / JOURNAL).exists())

    def test_new_storage_requires_ownership_marker(self):
        f = self.fixture("archive")
        token = self.approve(f)
        new = f.root / f.plan.new_path
        new.mkdir(mode=0o700)
        sentinel = new / "foreign"
        sentinel.write_bytes(b"untouched")
        with self.assertRaisesRegex(Blocked, "belongs to another cutover"):
            f.run(token)
        self.closed(f)
        self.assertEqual(sentinel.read_bytes(), b"untouched")

    def test_archive_is_excluded_from_every_observed_root_set(self):
        for lane in ("mountRoots", "discoveryRoots", "schedulerRoots"):
            with self.subTest(lane=lane), tempfile.TemporaryDirectory(dir=self.parent) as root:
                f = Fixture(root, "archive")
                token = self.approve(f)
                f.control.extra_roots = {lane: {"path": f.plan.disposition_path, "inode": 1, "device": 1}}
                with self.assertRaisesRegex(Blocked, "roots could not be sealed"):
                    f.run(token)
                self.closed(f)
                f.control.extra_roots = {}
                self.assertEqual(f.run(token)["status"], "complete")
                check = f.read(JOURNAL)["receipts"]["verify"]
                self.assertEqual(check["mountRoots"][1]["guestTarget"], "/" + PRIVATE_TARGET)
                self.assertEqual(check["mountRoots"][1]["path"], f"{f.plan.new_path}/{PRIVATE_BACKING}")
                mode = (f.root / f.plan.new_path / "work/employees").stat().st_mode & 0o777
                self.assertEqual(mode, LAYOUT["work/employees"])

    def test_copied_generation_marker_cannot_adopt_another_inode(self):
        f = self.fixture()
        token = self.approve(f)
        f.crash("after-generation-rename", token)
        new = f.root / f.plan.new_path
        original = new.with_name("original")
        new.rename(original)
        new.mkdir(mode=0o700)
        (new / "generation.json").write_bytes((original / "generation.json").read_bytes())
        with self.assertRaisesRegex(Blocked, "belongs to another cutover"):
            f.run(token)
        self.closed(f)
        self.assertFalse((new / "work").exists())

    def test_stale_catalog_or_old_retirement_blocks_activation(self):
        f = self.fixture()
        token = self.approve(f)
        f.control.old_writer_busy = True
        with self.assertRaisesRegex(Blocked, "retirement evidence changed"):
            f.run(token)
        self.assertTrue(f.old.exists())
        f.control.old_writer_busy = False
        f.control.catalog_override = {"tasks": 40}
        with self.assertRaisesRegex(Blocked, "roots could not be sealed"):
            f.run(token)
        self.closed(f)
        f.control.catalog_override = {}
        self.assertEqual(f.run(token)["status"], "complete")

    def test_unconfirmed_writer_reopen_does_not_publish_generation(self):
        f = self.fixture()
        token = self.approve(f)
        f.control.audit_unavailable = True
        with self.assertRaisesRegex(Blocked, "writer or storage"):
            f.run(token)
        self.closed(f)
        f.control.audit_unavailable = False
        self.assertEqual(f.run(token)["status"], "complete")

    def test_committed_activation_recovery_preserves_new_writes(self):
        f = self.fixture("archive")
        token = self.approve(f)
        f.crash("after-open", token)
        self.assertTrue(f.admitted(41, "writes"))
        owner_file = f.root / f.plan.new_path / "runtime/tasks/new-job"
        owner_file.write_bytes(b"new-generation")
        self.assertEqual(f.run()["status"], "complete")
        self.assertEqual(owner_file.read_bytes(), b"new-generation")

    def test_fence_drift_at_resume_is_refused_without_retiring_legacy(self):
        f = self.fixture()
        token = self.approve(f)
        with f.store.locked():
            f.store.write("fixture-gate.json", {**old_open(f.plan), "generation": 39})
        with self.assertRaisesRegex(Blocked, "exact cutover admission fence"):
            f.run(token)
        self.assertTrue(f.old.exists())
        self.assertFalse(f.admitted(40, "writes"))

    def test_environment_lock_rejects_second_coordinator(self):
        f = self.fixture()
        with f.store.locked():
            with self.assertRaisesRegex(Blocked, "already holds"):
                with LocalStorage(f.root).locked():
                    self.fail("second coordinator acquired the same lock")
        self.assertEqual(self.approve(f)[0]["scope"]["mode"], "clear")


if __name__ == "__main__":
    unittest.main()
