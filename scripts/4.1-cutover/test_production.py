"""Operator-port storage invariants without services."""

from pathlib import Path
import tempfile
import time
import unittest
import uuid

from engine import Plan
from production import ArchiveStorage, disjoint, path
from storage import Blocked, CONTAINERS


class ArchiveIntakeTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        root = Path(home.name).resolve()
        self.base = root / "cut"
        self.base.mkdir(mode=0o700)
        for name in CONTAINERS:
            (self.base / name).mkdir(mode=0o700)
        self.disks = root / "disks"
        self.keys = root / "keys"
        for source in (self.disks, self.keys):
            source.mkdir(mode=0o700)
        (self.disks / "personal.disk").write_text("legacy personal disk fixture")
        (self.keys / "personal.key").write_text("legacy key fixture")

        class Archive:
            def dump(self, target):
                target.write_text("database archive fixture")
                target.chmod(0o600)

        self.plan = Plan("rehearsal", str(uuid.uuid4()), 40, 41, "archive",
                         int(time.time()) + 3600, control_digest="a" * 64)
        self.store = ArchiveStorage({
            "base": str(self.base),
            "legacySources": {"disks": str(self.disks), "keys": str(self.keys)},
        }, Archive())

    def test_stage_retains_originals_and_resumes_exact_intake(self):
        with self.store.locked():
            first = self.store.survey(self.plan)
            self.assertEqual(first, self.store.survey(self.plan))
            self.assertEqual(
                set(first["entries"]),
                {"disks", "disks/personal.disk", "keys", "keys/personal.key", "legacy.pg.dump"},
            )
            self.assertTrue((self.disks / "personal.disk").exists())
            self.assertTrue((self.keys / "personal.key").exists())
            self.assertFalse((self.base / self.plan.disposition_path).exists())

    def test_intake_mismatch_is_not_accepted_on_retry(self):
        with self.store.locked():
            self.store.survey(self.plan)
            (self.base / "legacy/g40/keys/personal.key").write_text("replacement")
            with self.assertRaisesRegex(Blocked, "differs from its durable seal"):
                self.store.survey(self.plan)

    def test_rejects_alias_and_overlap(self):
        alias = self.base / "alias"
        alias.symlink_to(self.disks, target_is_directory=True)
        with self.assertRaisesRegex(Blocked, "alias"):
            path(str(alias))
        with self.assertRaisesRegex(Blocked, "overlap"):
            disjoint([self.base, self.base / "archive"])
