import dataclasses
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock
import uuid

import storage
from engine import JOURNAL, old_open, run_cutover
from rehearse import FAULTS, Fixture, exercise
from storage import Blocked, LAYOUT, LocalStorage, PRIVATE_BACKING, PRIVATE_TARGET, digest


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
                if (point or "").startswith("after-clear-") and mode == "archive":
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
            {"release": {**scope["release"], "environment": "other-environment"}},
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

    def test_clear_rechecks_authorization_after_reading_bytes(self):
        f = self.fixture()
        scope = f.run()["scope"]
        token = f.control.sign(scope, expires=110)
        now = 100
        scanning = False
        original_inventory = storage.inventory
        original_fingerprint = storage.fingerprint

        def inventory(*args, **kwargs):
            nonlocal scanning
            scanning = True
            try:
                return original_inventory(*args, **kwargs)
            finally:
                scanning = False

        def fingerprint(*args, **kwargs):
            nonlocal now
            result = original_fingerprint(*args, **kwargs)
            if not scanning and result["kind"] == "file":
                now = 120
            return result

        with mock.patch.object(storage, "inventory", inventory), mock.patch.object(
            storage, "fingerprint", fingerprint,
        ):
            with self.assertRaisesRegex(Blocked, "approval does not match"):
                run_cutover(f.plan, f.store, f.control, token, clock=lambda: now)
        self.closed(f)
        self.assertEqual(f.read(JOURNAL)["next"], "dispose")
        retained = f.root / f.plan.disposition_path
        self.assertEqual(len([entry for entry in retained.rglob("*") if entry.is_file()]), 3)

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

    def test_occupied_new_storage_blocks_clear_before_retiring_legacy(self):
        f = self.fixture()
        token = self.approve(f)
        new = f.root / f.plan.new_path
        new.mkdir(mode=0o700)
        sentinel = new / "foreign"
        sentinel.write_bytes(b"untouched")
        with self.assertRaisesRegex(Blocked, "destination is already occupied"):
            f.run(token)
        self.closed(f)
        self.assertEqual(sentinel.read_bytes(), b"untouched")
        self.assertTrue((f.old / "schedules/old-plan").is_file())

    def test_approve_does_not_follow_replaced_disposition_parent(self):
        f = self.fixture()
        token = self.approve(f)
        clearing = f.root / "clearing"
        clearing.rename(f.root / "previous")
        clearing.mkdir(mode=0o700)
        with self.assertRaisesRegex(Blocked, "signed cutover location changed"):
            f.run(token)
        self.closed(f)
        self.assertTrue((f.old / "schedules/old-plan").is_file())

    def test_unapproved_legacy_sibling_blocks_before_retiring_old_root(self):
        f = self.fixture()
        token = self.approve(f)
        f.old.with_name("other-release").mkdir()
        with self.assertRaisesRegex(Blocked, "legacy root catalog changed"):
            f.run(token)
        self.closed(f)
        self.assertTrue((f.old / "schedules/old-plan").is_file())
        self.assertFalse((f.root / f.plan.disposition_path).exists())

    def test_destination_created_after_authorization_is_not_overwritten(self):
        f = self.fixture()
        token = self.approve(f)
        original = f.control.verify_approval
        destination = f.root / f.plan.disposition_path
        checks = 0

        def verify(token):
            nonlocal checks
            if checks == 2:
                destination.mkdir()
            checks += 1
            return original(token)

        with mock.patch.object(f.control, "verify_approval", verify):
            with self.assertRaisesRegex(Blocked, "exclusive directory destination"):
                f.run(token)
        self.closed(f)
        self.assertTrue(destination.is_dir())
        self.assertTrue((f.old / "schedules/old-plan").is_file())

    def test_completed_archive_move_can_be_reconciled_after_ticket_and_retention_expire(self):
        f = self.fixture("archive")
        token = self.approve(f)
        f.crash("after-retire-rename", token)
        self.closed(f)
        self.assertEqual(f.read(JOURNAL)["next"], "retire-source")
        self.assertEqual(
            run_cutover(f.plan, f.store, f.control, clock=lambda: f.plan.retain_until + 1)["status"],
            "complete",
        )
        archived = f.root / f.plan.disposition_path / "schedules/old-plan"
        self.assertEqual(archived.read_bytes(), b"synthetic-schedule")
        self.assertEqual(f.read(JOURNAL)["receipts"]["retire-source"]["approval"], token[0]["id"])

    def test_archive_with_elapsed_retention_does_not_freeze(self):
        f = self.fixture("archive")
        with self.assertRaisesRegex(Blocked, "retention must end after the new freeze"):
            run_cutover(f.plan, f.store, f.control, clock=lambda: f.plan.retain_until)
        self.assertEqual(f.gate(), old_open(f.plan))
        self.assertIsNone(f.read(JOURNAL))

    def test_expired_plan_can_be_replaced_only_before_freeze(self):
        f = self.fixture("archive")
        earlier = f.plan
        times = iter((earlier.retain_until - 1, earlier.retain_until))
        with self.assertRaisesRegex(Blocked, "retention must end after the new freeze"):
            run_cutover(earlier, f.store, f.control, clock=lambda: next(times))
        self.assertEqual(f.gate(), old_open(earlier))
        journal = f.read(JOURNAL)
        def audit_path(receipt):
            return f"expired-unstarted-{earlier.cutover_id}-{digest(receipt)}.json"

        # Simulate a crash after saving the audit copy, then an old-plan retry.
        with f.store.locked():
            f.store.write(audit_path(journal), journal)
        with self.assertRaisesRegex(Blocked, "retention must end after the new freeze"):
            run_cutover(earlier, f.store, f.control, clock=lambda: earlier.retain_until)
        retried = f.read(JOURNAL)
        replacement = dataclasses.replace(
            earlier, cutover_id=str(uuid.uuid4()), retain_until=earlier.retain_until + 86400,
        )
        f.plan = f.control.plan = replacement
        self.assertEqual(
            run_cutover(replacement, f.store, f.control, clock=lambda: earlier.retain_until)["status"],
            "awaiting-approval",
        )
        self.closed(f)
        self.assertEqual(f.read(audit_path(journal)), journal)
        self.assertEqual(f.read(audit_path(retried)), retried)

    def test_completed_clear_can_be_reconciled_without_resigning(self):
        for point in ("after-clear-final-removal", "after-clear-complete"):
            with self.subTest(point=point), tempfile.TemporaryDirectory(dir=self.parent) as root:
                f = Fixture(root, "clear")
                token = self.approve(f)
                f.crash(point, token)
                self.closed(f)
                self.assertEqual(f.read(JOURNAL)["next"], "dispose")
                self.assertEqual(f.run()["status"], "complete")
                self.assertEqual(f.read(JOURNAL)["receipts"]["dispose"]["approval"], token[0]["id"])

    def test_exclusive_storage_namespace_requires_independent_proof(self):
        f = self.fixture()
        f.control.storage_exclusive = False
        with self.assertRaisesRegex(Blocked, "namespace is not proven"):
            f.run()
        self.assertEqual(f.gate(), old_open(f.plan))
        self.assertIsNone(f.read(JOURNAL))

    def test_clear_rechecks_storage_namespace_before_each_removal(self):
        f = self.fixture()
        token = self.approve(f)

        def drift(point):
            if point == "after-clear-entry":
                f.control.storage_exclusive = False

        with self.assertRaisesRegex(Blocked, "namespace is not proven"):
            f.run(token, drift)
        retained = f.root / f.plan.disposition_path
        self.assertEqual(len([entry for entry in retained.rglob("*") if entry.is_file()]), 2)
        self.closed(f)
        f.control.storage_exclusive = True
        self.assertEqual(f.run(token)["status"], "complete")

    def test_linux_mountinfo_rejects_same_device_aliases(self):
        normal = "33 1 8:1 / / rw - ext4 /dev/sda rw\n"
        for extra in (
            "34 33 8:1 /test/archive /alias rw - ext4 /dev/sda rw\n",
            "34 33 8:2 / /test/archive rw - ext4 /dev/sdb rw\n",
        ):
            with self.subTest(extra=extra), mock.patch.object(storage.sys, "platform", "linux"):
                with mock.patch("builtins.open", mock.mock_open(read_data=normal + extra)):
                    with self.assertRaisesRegex(Blocked, "mount alias overlaps"):
                        storage.reject_linux_mount_aliases("/test")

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

    def test_guest_ownership_is_authoritative(self):
        f = self.fixture()
        token = self.approve(f)
        for path in ("/work/employees", "/var", "/var/lib", "/run"):
            with self.subTest(path=path):
                f.control.guest_override = {path: {"gid": 500, "uid": 0, "mode": 0o755}}
                with self.assertRaisesRegex(Blocked, "roots could not be sealed"):
                    f.run(token)
                self.closed(f)
        f.control.guest_override = {}
        self.assertEqual(f.run(token)["status"], "complete")

    def test_activation_rechecks_the_retirement_receipt_within_the_commit(self):
        for lane in ("old_writer_busy", "old_schedule_unknown"):
            with self.subTest(lane=lane), tempfile.TemporaryDirectory(dir=self.parent) as root:
                f = Fixture(root, "archive")
                token = self.approve(f)

                def drift(point):
                    if point == "before-open":
                        setattr(f.control, lane, True)

                with self.assertRaisesRegex(Blocked, "activation proof no longer matches"):
                    f.run(token, drift)
                self.closed(f)
                self.assertEqual(f.read(JOURNAL)["next"], "activate")
                setattr(f.control, lane, False)
                self.assertEqual(f.run(token)["status"], "complete")

    def test_activation_does_not_open_if_the_prepared_generation_changes(self):
        f = self.fixture("archive")
        token = self.approve(f)
        intruder = f.root / f.plan.new_path / "runtime/tasks/unexpected-task"

        def drift(point):
            if point == "before-open":
                intruder.write_bytes(b"unexpected pre-open write")

        with self.assertRaisesRegex(Blocked, "generation contains unexpected storage"):
            f.run(token, drift)
        self.closed(f)
        self.assertEqual(intruder.read_bytes(), b"unexpected pre-open write")
        self.assertEqual(f.read(JOURNAL)["next"], "activate")
        intruder.unlink()
        self.assertEqual(f.run(token)["status"], "complete")

    def test_preopen_readiness_cannot_create_employee_roots_or_import_legacy_state(self):
        for relative in (
            "work/employees/a",
            "runtime/tasks/from-4.0",
            "runtime/sessions/from-4.0",
            "runtime/plans/from-4.0",
            "unexpected-root",
        ):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory(dir=self.parent) as root:
                f = Fixture(root, "archive")
                token = self.approve(f)
                entry = f.root / f.plan.new_path / relative
                audit = f.control.audit_new

                def mutating_audit(*args):
                    proof = audit(*args)
                    entry.mkdir()
                    return proof

                with mock.patch.object(f.control, "audit_new", mutating_audit):
                    with self.assertRaisesRegex(Blocked, "new generation contains unexpected storage"):
                        f.run(token)
                self.closed(f)
                self.assertEqual(f.read(JOURNAL)["next"], "verify")
                entry.rmdir()
                self.assertEqual(f.run(token)["status"], "complete")
                entry.mkdir()
                self.assertEqual(f.run()["status"], "complete")

    def test_authoritative_open_rechecks_empty_root_after_its_own_audit(self):
        f = self.fixture("archive")
        ticket = self.approve(f)
        f.crash("before-open", ticket)
        entry = f.root / f.plan.new_path / "runtime/plans/from-4.0"
        audits = 0
        original = f.control.audit_new

        def change_on_commit(*args):
            nonlocal audits
            proof = original(*args)
            audits += 1
            if audits == 2:
                entry.mkdir()
            return proof

        with mock.patch.object(f.control, "audit_new", change_on_commit):
            with self.assertRaisesRegex(Blocked, "new generation contains unexpected storage"):
                f.run(ticket)
        self.closed(f)
        self.assertEqual(f.read(JOURNAL)["next"], "activate")
        entry.rmdir()
        self.assertEqual(f.run(ticket)["status"], "complete")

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

    def test_committed_activation_cannot_be_read_back_through_replaced_storage(self):
        f = self.fixture("archive")
        token = self.approve(f)
        f.crash("after-open", token)
        (f.root / "archive").rename(f.root / "original-archive")
        (f.root / "archive").mkdir(mode=0o700)
        with self.assertRaisesRegex(Blocked, "signed cutover location changed"):
            f.run()
        self.assertEqual(f.read(JOURNAL)["next"], "activate")

    def test_committed_activation_requires_the_prepared_generation_inode(self):
        f = self.fixture("archive")
        token = self.approve(f)
        f.crash("after-open", token)
        generation = f.root / f.plan.new_path
        original = generation.with_name("original-generation")
        generation.rename(original)
        generation.mkdir(mode=0o700)
        (generation / "generation.json").write_bytes((original / "generation.json").read_bytes())
        with self.assertRaisesRegex(Blocked, "opened generation root disagrees"):
            f.run()
        self.assertEqual(f.read(JOURNAL)["next"], "activate")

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
