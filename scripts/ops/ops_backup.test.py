import os
from importlib.machinery import SourceFileLoader
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

from ops_backup import copy_component, pg_environment, restore_database
from ops_host import OpsError

ops = SourceFileLoader('allrice_ops_test', str(Path(__file__).with_name('allrice-ops'))).load_module()


class RestoreCommands:
    def __init__(self, root):
        self.site = {'tar': shutil.which('tar'), 'databaseAdminUrlFile': str(root / 'admin')}
        self.interrupt_rename = False
        self.imports = 0

    def run(self, arguments, *, env=None, stdin=None, capture=True, limit=120):
        if self.interrupt_rename and stdin and stdin.startswith(b'alter database'):
            self.interrupt_rename = False
            raise InterruptedError('after PostgreSQL commit, before database publication')
        if arguments[0] == 'pg_restore':
            self.imports += 1
        return subprocess.run(
            arguments, env={**os.environ, **(env or {})}, input=stdin, check=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=min(120, limit),
        ).stdout


class RestoreTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.install = RestoreCommands(self.root)

    def test_published_archives_reuse_the_exact_entry_identities(self):
        source = self.root / 'source'
        source.mkdir(mode=0o700)
        (source / 'warm').mkdir()
        (source / 'warm/disk').write_bytes(b'archive data')
        (source / 'cold').mkdir()
        (source / 'cold/disk').write_bytes(b'other data')
        archive = self.root / 'disks.tar'
        with tarfile.open(archive, 'w') as tar:
            tar.add(source, arcname='.')
        destination = self.root / 'target'
        journal = self.root / 'journal'
        journal.mkdir(mode=0o700)
        operation = str(uuid4())
        original_rename = os.rename

        def stop_after_first_entry(before, after):
            original_rename(before, after)
            raise InterruptedError('after a filesystem entry was published')

        with patch('ops_backup.os.rename', stop_after_first_entry):
            with self.assertRaises(InterruptedError):
                copy_component(self.install, archive, destination, journal, operation, 'disks')
        one = next(path for path in destination.iterdir() if not path.name.startswith('.'))
        inode = one.stat().st_ino
        copy_component(self.install, archive, destination, journal, operation, 'disks')
        self.assertEqual(one.stat().st_ino, inode)
        self.assertEqual((destination / 'warm/disk').read_bytes(), b'archive data')
        self.assertEqual((destination / 'cold/disk').read_bytes(), b'other data')
        (destination / 'displaced').mkdir()
        with self.assertRaisesRegex(OpsError, 'OPS_RESTORE_UNACCOUNTED_FILE'):
            copy_component(self.install, None, destination, journal, operation, 'disks')

    def test_gate_rechecks_the_worker_after_database_handoff_verification(self):
        install, host = Mock(), Mock()
        release, env, wake = {'manifestDigest': 'current'}, {}, {'count': 1}
        owners = {'web': ('web-process', 'web-boot'), 'worker': ('worker-process', 'worker-boot')}
        host.proof.side_effect = lambda role: owners[role][0]
        host.health.side_effect = lambda role, _env, _release: (owners[role][0], {
            'bootId': owners[role][1], 'personVmRecovery': 'host-ready',
        })
        with patch.object(ops, 'db_command', return_value=wake) as verified:
            with self.assertRaisesRegex(OpsError, 'OPS_SUCCESSOR_SCHEDULER_UNCONFIRMED'):
                ops.verify_and_open(install, host, release, env, wake, owners, release_window=True)
            verified.assert_called_once_with(install, release, env, 'wake-window')
        install.gate.assert_not_called()
        host.health.side_effect = lambda role, _env, _release: (owners[role][0], {
            'bootId': owners[role][1], 'personVmRecovery': 'wake-ready',
        })
        with patch.object(ops, 'db_command', return_value=wake) as verified:
            ops.verify_and_open(install, host, release, env, wake, owners)
            verified.assert_called_once_with(install, release, env, 'wake')
        install.gate.assert_called_once_with('open', release)

    @unittest.skipUnless(os.environ.get('ALLRICE_OPS_RESTORE_TEST_DATABASE_URL'), 'isolated PostgreSQL required')
    def test_committed_pg_import_is_published_once_after_interruption(self):
        admin_url = os.environ['ALLRICE_OPS_RESTORE_TEST_DATABASE_URL']
        endpoint = urlsplit(admin_url)
        self.assertIn(endpoint.hostname, ('127.0.0.1', '::1'))
        self.assertTrue(endpoint.path.startswith('/allrice_test_ops_pr1'))
        admin_file = Path(self.install.site['databaseAdminUrlFile'])
        admin_file.write_text(urlunsplit(endpoint._replace(path='/postgres')))
        admin_file.chmod(0o600)
        admin = pg_environment(admin_file.read_text(), maintenance=True)
        suffix = uuid4().hex
        source = 'allrice_test_ops_pr1_src_' + suffix[:12]
        target = 'allrice_test_ops_pr1_dst_' + suffix[:12]
        operation = str(uuid4())
        stage = 'allrice_restore_' + operation.replace('-', '')
        self.addCleanup(lambda: self.install.run(
            ['dropdb', '--if-exists', '--maintenance-db=postgres', stage], env=admin))
        self.addCleanup(lambda: self.install.run(
            ['dropdb', '--if-exists', '--maintenance-db=postgres', target], env=admin))
        self.addCleanup(lambda: self.install.run(
            ['dropdb', '--if-exists', '--maintenance-db=postgres', source], env=admin))
        self.install.run(['createdb', '--maintenance-db=postgres', source], env=admin)
        source_env = {**admin, 'PGDATABASE': source}
        self.install.run(['psql', '-X', '-c', "create table manifest (value int); insert into manifest values(27)"], env=source_env)
        dump = self.root / 'postgres.dump'
        self.install.run(['pg_dump', '--format=custom', '--file', dump], env=source_env)
        env = {'DATABASE_URL': urlunsplit(endpoint._replace(path='/' + target))}
        self.install.interrupt_rename = True
        with self.assertRaises(InterruptedError):
            restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'a' * 64)
        restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'a' * 64)
        restore_database(self.install, env, None, self.root, operation, 'sha256:' + 'a' * 64)
        self.assertEqual(self.install.imports, 1)
        found = self.install.run(['psql', '-X', '-Atc', 'select value from manifest'],
                                 env={**admin, 'PGDATABASE': target})
        self.assertEqual(found.strip(), b'27')
        with self.assertRaisesRegex(OpsError, 'OPS_RESTORE_DATABASE_EXISTS'):
            restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'b' * 64)


if __name__ == "__main__":
    unittest.main()
