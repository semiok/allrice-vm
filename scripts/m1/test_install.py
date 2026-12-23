import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("install_checks", HERE / "install-checks.py")
CHECKS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECKS)

SHARD = """import json, os, subprocess, sys, time, unittest
from pathlib import Path

class Checks(unittest.TestCase):
    def test_method(self):
        mode = os.environ.get("INSTALL_PROBE")
        with open(os.environ["INSTALL_RUNS"], "a") as out:
            out.write(json.dumps([__name__, os.getpid(), os.environ["TMPDIR"]]) + "\\n")
        if mode == "hold" and __name__ == "test_other":
            gate = os.environ["INSTALL_GATE"]
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
            def clean():
                child.terminate()
                child.wait(timeout=5)
                Path(gate + ".cleaned").touch()
            self.addCleanup(clean)
            result = self._outcome.result
            stop = result.stop
            def observe_stop():
                stop()
                Path(gate + ".interrupt").touch()
            result.stop = observe_stop
            self.addCleanup(setattr, result, "stop", stop)
            Path(gate + ".child").write_text(str(child.pid))
            Path(gate + ".ready").touch()
            subprocess.run([sys.executable, "-c",
                "import pathlib,sys,time; gate=pathlib.Path(sys.argv[1]); "
                "exec('while not gate.exists(): time.sleep(0.05)')", gate],
                capture_output=True, timeout=12, check=True)
            if self._outcome.result.shouldStop:
                Path(gate + ".cooperative").touch()
        if mode == "abort" and __name__ == "test_other":
            os._exit(0)
        if mode == "fail" and __name__ == "test_other":
            self.fail("original shard failure")
        if __name__ == "test_smoke_test":
            self.skipTest("optional fixture is absent")
"""


class InstallerFixture:
    """Runs the real installer in a fake HOME and Git repo with small, independent shards."""

    def __init__(self, home):
        self.home = home
        self.base = home / "allrice40-dev"
        self.root = home / "allrice40-repo"
        self.source = self.root / "scripts/m1"
        self.source.mkdir(parents=True)
        self.calls = home / "calls"
        self.gate = home / "gate"
        self.node_checks = home / "node-checks"
        self.env = dict(os.environ, HOME=str(home), INSTALL_RUNS=str(self.calls),
                        INSTALL_GATE=str(self.gate), INSTALL_NODE=shutil.which("node"),
                        INSTALL_NODE_CHECKS=str(self.node_checks))
        node = home / ".local/opt/node-24.22.3/bin/node"
        node.parent.mkdir(parents=True)
        node.write_text('''#!/bin/bash
if [ "$1" = --check ]; then echo "$2" >> "$INSTALL_NODE_CHECKS"; fi
if [ "$1" = --version ] && [ -n "${INSTALL_NODE_VERSION:-}" ]; then
  echo "$INSTALL_NODE_VERSION"
else
  exec "$INSTALL_NODE" "$@"
fi
''')
        node.chmod(0o755)
        for name, mode in CHECKS.INSTALL_MODES.items():
            if name in ("lib.sh", "wake-when.threads"):
                shutil.copyfile(HERE / name, self.source / name)
                (self.source / name).chmod(mode)
            else:
                self.write(name, "#!/bin/bash\n" if name in CHECKS.SCRIPTS else "", mode)
        for name in ("install", "install-checks.py"):
            shutil.copy2(HERE / name, self.source / name)
        for name in CHECKS.INPUTS[1:]:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("cross-directory dependency\n")
        self.write("test_other.py", SHARD)
        self.write(CHECKS.SMOKE_TEST, SHARD)
        self.git("init", "-q")
        self.git("remote", "add", "origin", "https://github.com/semiok/allrice-vm.git")
        self.git("config", "user.name", "Tool test")
        self.git("config", "user.email", "tool-test@example.invalid")
        self.commit()

    def write(self, name, data, mode=None):
        path = self.source / name
        path.write_text(data)
        if mode is not None:
            path.chmod(mode)

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args], env=self.env, text=True).strip()

    def commit(self):
        self.git("add", ".")
        self.git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "installer fixture")
        return self.git("rev-parse", "HEAD")

    def command(self):
        return ["/bin/bash", str(self.source / "install")]

    def run(self, **extra):
        return subprocess.run(self.command(), env=dict(self.env, **extra), capture_output=True, text=True, timeout=55)

    def active(self):
        return (self.base / "bin").resolve(strict=True)

    def receipt(self):
        return self.active() / CHECKS.RECEIPT


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class InstallerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.fixture = InstallerFixture(Path(temp.name).resolve())

    def install(self, selected, **env):
        result = self.fixture.run(**env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("install: python tests " + selected, result.stdout)
        receipt = json.loads(self.fixture.receipt().read_text())
        self.assertEqual(receipt["selection"], selected)
        self.assertEqual(self.fixture.receipt().stat().st_mode & 0o777, 0o600)
        return receipt

    def test_full_then_reuse_and_smoke_with_exact_receipt(self):
        fixture = self.fixture
        full = self.install("full")
        self.assertEqual(full["repositoryId"], CHECKS.REPOSITORY_ID)
        self.assertEqual(full["sourceTree"], fixture.git("rev-parse", "HEAD^{tree}"))
        self.assertEqual(full["counts"], {"discovered": 2, "passed": 1, "skipped": 1})
        runs = [json.loads(line) for line in fixture.calls.read_text().splitlines()]
        self.assertEqual(len({run[1] for run in runs}), 2)
        self.assertEqual(len({run[2] for run in runs}), 2)
        self.assertEqual({Path(run[2]).name for run in runs}, {"test_other.py.tmp", "test_smoke_test.py.tmp"})
        fixture.commit()
        reused = self.install("reused")
        self.assertEqual(reused["results"], full["results"])
        self.assertEqual(reused["reusedFrom"], full["sourceSha"])
        same_directory = fixture.active()
        self.install("reused")
        self.assertEqual(fixture.active(), same_directory)
        self.assertEqual(len(fixture.calls.read_text().splitlines()), 2)
        self.assertEqual(len(fixture.node_checks.read_text().splitlines()), 3 * 4)

        fixture.write("smoke-reply.mjs", "// only the smoke input changed\n")
        smoke_sha = fixture.commit()
        smoke = self.install("smoke")
        self.assertEqual(smoke["results"]["test_other.py"], full["results"]["test_other.py"])
        self.assertEqual(smoke["results"][CHECKS.SMOKE_TEST]["testedAtSha"], smoke_sha)
        self.assertEqual(len(fixture.calls.read_text().splitlines()), 3)

    def test_missing_and_bad_receipts_cannot_skip_full_validation(self):
        self.install("full")
        for damage in ("missing", "json", "wrongCount", "wrongTree", "wrongMode", "wrongRun", "alteredOutcome"):
            with self.subTest(damage=damage):
                fixture = self.fixture
                path, old = fixture.receipt(), fixture.active()
                if damage == "missing":
                    path.unlink()
                elif damage == "json":
                    path.write_text('{"counts":')
                elif damage == "wrongMode":
                    path.chmod(0o644)
                else:
                    receipt = json.loads(path.read_text())
                    if damage == "wrongCount":
                        receipt["counts"]["passed"] = 0
                    elif damage == "wrongRun":
                        receipt["results"]["test_other.py"]["runId"] = "a" * 32
                    elif damage == "alteredOutcome":
                        methods = receipt["results"]["test_other.py"]["methods"]
                        methods[next(iter(methods))] = {"status": "skipped"}
                        receipt["counts"].update(passed=0, skipped=2)
                    else:
                        receipt["sourceTree"] = "a" * 40
                    path.write_text(json.dumps(receipt))
                self.install("full")
                self.assertEqual(fixture.active(), old)
                self.assertEqual(old.name, fixture.git("rev-parse", "HEAD"))
                self.assertEqual((old / "smoke-reply.mjs").read_bytes(),
                                 (fixture.source / "smoke-reply.mjs").read_bytes())

        # Historical plist loaders use this path even if another version is active.
        historical = self.fixture.active()
        self.fixture.commit()
        self.install("reused")
        current = self.fixture.active()
        self.fixture.git("checkout", "--quiet", historical.name)
        entry = historical / "with-env"
        entry.write_text("# out-of-band damage\n")
        result = self.fixture.run()
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("install: python tests reused", result.stdout)
        self.assertIn("installed file or mode mismatch", result.stderr)
        self.assertEqual(self.fixture.active(), current)
        self.assertEqual(entry.read_text(), "# out-of-band damage\n")

    def test_shared_external_inventory_and_environment_changes_force_full(self):
        fixture = self.fixture
        self.install("full")
        for change in ("lib.sh", "service_target.py", "smoke-test", "install", "install-checks.py", *CHECKS.INPUTS[1:]):
            with self.subTest(change=change):
                path = fixture.root / change if "/" in change else fixture.source / change
                with path.open("a") as out:
                    out.write("\n")
                fixture.commit()
                self.install("full")
        (fixture.source / "smoke-entry.mjs").rename(fixture.source / "renamed-smoke-entry.mjs")
        fixture.write("smoke-entry.mjs", "")
        fixture.commit()
        self.install("full")
        (fixture.source / "renamed-smoke-entry.mjs").unlink()
        fixture.commit()
        self.install("full")
        self.install("full", INSTALL_NODE_VERSION="v24.22.4")

    def test_dirty_inputs_failed_shard_and_incomplete_success_never_activate(self):
        fixture = self.fixture
        self.install("full")
        before = fixture.active()
        for path in (fixture.source / "smoke-reply.mjs", fixture.root / CHECKS.INPUTS[1]):
            with self.subTest(path=path.name):
                path.write_text("// dirty\n")
                self.assertIn("uncommitted changes", fixture.run().stderr)
                self.assertEqual(fixture.active(), before)
                fixture.git("restore", str(path.relative_to(fixture.root)))
        fixture.write("test_added.py", SHARD)
        fixture.commit()
        for probe, evidence in (("fail", "original shard failure"), ("abort", "")):
            with self.subTest(probe=probe):
                result = fixture.run(INSTALL_PROBE=probe)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(fixture.active(), before)
                directory = Path(result.stderr.split("original unittest logs: ")[1].splitlines()[0])
                original = (directory / "test_other.py.log").read_text()
                if probe == "abort":
                    self.assertIn("test_method (test_other.Checks", original)
                    self.assertNotIn("Ran 1 test", original)
                else:
                    self.assertIn(evidence, original)

    def test_interruption_and_source_changes_during_staging_do_not_publish(self):
        fixture = self.fixture
        self.install("full")
        before = fixture.active()
        fixture.write("test_added.py", SHARD)
        fixture.commit()
        for stop in ("interrupt", "edit-and-restore", "staged-edit-and-restore"):
            with self.subTest(stop=stop):
                ready = Path(str(fixture.gate) + ".ready")
                cleaned = Path(str(fixture.gate) + ".cleaned")
                fixture.gate.unlink(missing_ok=True)
                cleaned.unlink(missing_ok=True)
                cooperative = Path(str(fixture.gate) + ".cooperative")
                interrupt_seen = Path(str(fixture.gate) + ".interrupt")
                cooperative.unlink(missing_ok=True)
                interrupt_seen.unlink(missing_ok=True)
                with subprocess.Popen(fixture.command(), env=dict(fixture.env, INSTALL_PROBE="hold"),
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as process:
                    try:
                        deadline = time.monotonic() + 18
                        while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                            time.sleep(0.05)
                        self.assertTrue(ready.exists(), "test shard did not reach the gate")
                        if stop == "interrupt":
                            process.send_signal(signal.SIGTERM)
                            deadline = time.monotonic() + 5
                            while not interrupt_seen.exists() and process.poll() is None and time.monotonic() < deadline:
                                time.sleep(0.05)
                            self.assertTrue(interrupt_seen.exists(), "unittest did not receive its stop signal")
                            self.assertIsNone(process.poll())
                            self.assertFalse(cleaned.exists())
                            fixture.gate.touch()
                        else:
                            source = fixture.source / "smoke-reply.mjs"
                            if stop.startswith("staged-"):
                                source, = (fixture.base / "tools").glob(".install.*/source/scripts/m1/smoke-reply.mjs")
                            original = source.read_bytes()
                            source.write_bytes(original + b"// brief edit\n")
                            source.write_bytes(original)
                            fixture.gate.touch()
                        stdout, stderr = process.communicate(timeout=15)
                        self.assertEqual(process.returncode, 130 if stop.startswith("interrupt") else 2, stdout + stderr)
                        self.assertEqual(fixture.active(), before)
                        self.assertIn("interrupted" if stop.startswith("interrupt") else "changed during installation", stderr)
                        self.assertTrue(cleaned.exists())
                        self.assertEqual(cooperative.exists(), stop == "interrupt")
                        child_pid = int(Path(str(fixture.gate) + ".child").read_text())
                        with self.assertRaises(ProcessLookupError):
                            os.kill(child_pid, 0)
                    finally:
                        fixture.gate.touch()
                        if process.poll() is None:
                            process.terminate()
                        ready.unlink(missing_ok=True)

    def test_foreign_checkout_and_wrong_origin_are_refused(self):
        fixture = self.fixture
        foreign = fixture.home / "foreign"
        fixture.git("clone", "--quiet", str(fixture.root), str(foreign))
        subprocess.run(["git", "-C", str(foreign), "remote", "set-url", "origin",
                        "https://github.com/semiok/allrice-vm.git"], check=True)
        result = subprocess.run(["/bin/bash", str(foreign / "scripts/m1/install")], env=fixture.env,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("requires an allrice40-repo worktree", result.stderr)
        fixture.git("remote", "set-url", "origin", "https://github.com/semiok/other.git")
        self.assertIn("repository origin must be", fixture.run().stderr)
        self.assertFalse((fixture.base / "bin").exists())

    def test_legacy_bin_is_retained_and_activation_rechecks_staged_evidence(self):
        fixture = self.fixture
        bin_path = fixture.base / "bin"
        bin_path.mkdir(parents=True)
        (bin_path / "legacy-marker").touch()
        self.install("full")
        before = fixture.active()
        self.assertEqual(len(list((fixture.base / "tools").glob("legacy-*/legacy-marker"))), 1)

        for action in ("interrupt", "tamper"):
            with self.subTest(action=action):
                fixture.commit()
                with (fixture.base / ".local/deploy.lock").open("ab") as lock, subprocess.Popen(
                    fixture.command(), env=fixture.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                ) as process:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    try:
                        receipts = []
                        deadline = time.monotonic() + 15
                        while not receipts and process.poll() is None and time.monotonic() < deadline:
                            receipts = list((fixture.base / "tools").glob(".install.*/version/" + CHECKS.RECEIPT))
                            time.sleep(0.05)
                        self.assertEqual(len(receipts), 1)
                        if action == "interrupt":
                            process.send_signal(signal.SIGTERM)
                        else:
                            receipt = json.loads(receipts[0].read_text())
                            receipt["results"].pop("test_other.py")
                            receipts[0].write_text(json.dumps(receipt))
                            fcntl.flock(lock, fcntl.LOCK_UN)
                        stdout, stderr = process.communicate(timeout=10)
                        self.assertEqual(process.returncode, 130 if action == "interrupt" else 2, stdout + stderr)
                        self.assertIn("interrupted" if action == "interrupt" else "staged receipt changed", stderr)
                        self.assertEqual(fixture.active(), before)
                    finally:
                        fcntl.flock(lock, fcntl.LOCK_UN)
                        if process.poll() is None:
                            process.terminate()
