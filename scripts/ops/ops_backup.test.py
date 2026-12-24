import os
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace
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
        if arguments[0] == 'pg_restore' and any(str(arg).endswith('/postgres.sql') for arg in arguments):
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
            verified.assert_called_once_with(install, release, env, 'wake-window', '5000')
        install.gate.assert_not_called()
        host.health.side_effect = lambda role, _env, _release: (owners[role][0], {
            'bootId': owners[role][1], 'personVmRecovery': 'wake-ready', 'wakeReadyForMs': 15000,
        })
        host.await_healthy.return_value = (owners['worker'][0], {
            'bootId': owners['worker'][1], 'admissionReady': True,
        })
        with patch.object(ops, 'db_command', return_value=wake) as verified:
            ops.verify_and_open(install, host, release, env, wake, owners)
            verified.assert_called_once_with(install, release, env, 'wake')
        self.assertEqual(install.gate.call_args.args, ('open', release))
        install.gate.call_args.kwargs['before_publish']()
        host.await_healthy.assert_called_once_with('worker', env, release, admission_ready=True)

    def test_retries_confirmation_after_open_without_replaying_a_deploy(self):
        install, host = Mock(), Mock()
        install.state = self.root
        install.retired = self.root / 'retired.json'
        install.admission = self.root / 'admission.json'
        install.transaction_path = self.root / 'operation.json'
        release = {'manifestDigest': 'candidate', 'manifest': {'sourceSha': 'locked'}}
        env = {}
        install.stage.return_value = release, env
        install.gate.side_effect = lambda *args, **kwargs: ops.Installation.gate(install, *args, **kwargs)
        install.active.return_value = {'current': 'candidate', 'previous': 'prior'}
        pending = {'action': 'deploy', 'operationId': str(uuid4()), 'prior': 'prior',
                   'candidate': 'candidate'}
        ops.record_successor(install, pending, 'starting-candidate', 'candidate', 'prior')
        owners = {role: (role + '-process', role + '-boot') for role in ops.SERVICE_ROLES}
        host.proof.side_effect = lambda role: owners[role][0]
        host.health.side_effect = lambda role, *_: (owners[role][0], {
            'bootId': owners[role][1], 'personVmRecovery': 'host-ready',
        })
        host.await_healthy.return_value = ('unwitnessed-worker', {
            'bootId': 'replacement-boot', 'admissionReady': True,
        })
        with self.assertRaisesRegex(OpsError, 'OPS_SUCCESSOR_OWNER_CHANGED'):
            ops.verify_and_open(install, host, release, env, None, owners)
        self.assertEqual(ops.load(install.admission)['state'], 'open')
        self.assertEqual(ops.load(install.transaction_path)['phase'], 'starting-candidate')

        host.await_healthy.side_effect = lambda role, *_, **__: (owners[role][0], {
            'bootId': owners[role][1], 'admissionReady': True,
        })
        options = SimpleNamespace(root=self.root, action='deploy', bundle='bundle', host_config='host')
        with patch.object(ops, 'Installation', return_value=install), \
             patch.object(ops, 'Host', return_value=host), \
             patch.object(ops, 'db_command') as database, \
             patch('builtins.print'):
            self.assertEqual(ops.run(options), 0)
            database.assert_not_called()
        install.stage.assert_called_once_with('bundle', 'host', expected_digest='candidate')
        host.start.assert_not_called()
        self.assertFalse(install.transaction_path.exists())
        self.assertEqual(ops.load(self.root / (pending['operationId'] + '.json'))['phase'], 'complete')

    def test_stale_wake_proof_keeps_the_gate_closed_before_atomic_publication(self):
        release = {'manifestDigest': 'candidate', 'manifest': {'sourceSha': 'same'}}
        admission = self.root / 'admission.json'
        install = SimpleNamespace(admission=admission)
        install.gate = lambda *args, **kwargs: ops.Installation.gate(install, *args, **kwargs)
        install.gate('closed', release)
        host = Mock()
        owners = {role: (role + '-process', role + '-boot') for role in ops.SERVICE_ROLES}
        host.health.side_effect = lambda role, *_: (owners[role][0], {
            'bootId': owners[role][1], 'personVmRecovery': 'wake-ready', 'wakeReadyForMs': 15000,
        })
        host.proof.side_effect = lambda role: owners[role][0]
        wake = {'count': 1}
        with patch.object(ops, 'db_command', return_value=wake), \
             patch.object(ops.time, 'monotonic', side_effect=[1, 2, 3, 6]):
            with self.assertRaisesRegex(OpsError, 'OPS_SCHEDULE_HANDOFF_PROOF_EXPIRED'):
                ops.verify_and_open(install, host, release, {}, wake, owners, release_window=True)
        self.assertEqual(ops.load(admission)['state'], 'closed')
        self.assertEqual(list(self.root.iterdir()), [admission])

    def test_restore_resume_checks_previously_published_disks_before_opening(self):
        install, host = Mock(), Mock()
        operation = str(uuid4())
        install.state = self.root
        install.admission = self.root / 'admission.json'
        install.transaction_path = self.root / 'operation.json'
        install.site = {'runtimeGid': os.getegid(), 'workerUid': os.geteuid(),
                        'workerUser': 'isolated-fixture', 'scheduleRoot': '/schedules'}
        journal = self.root / ('restore-' + operation)
        journal.mkdir(mode=0o750)
        (journal / 'rebind').mkdir(mode=0o700)
        env = {'DATABASE_URL': 'postgres://fixture@127.0.0.1/allrice_test_ops_pr1'}
        release = {'manifestDigest': 'candidate', 'installation': {'installationId': 'target'},
                   'manifest': {'sourceSha': 'locked'}, 'layout': {}}
        install.stage.return_value = release, env
        install.release_dir.return_value = self.root / 'bundle'
        active = {'current': 'candidate', 'previous': None}
        install.active.return_value = active
        ops.atomic_json(install.admission, {'state': 'closed', 'manifestDigest': 'candidate', 'sourceSha': 'locked'})
        ops.atomic_json(journal / 'layout.json', {})
        wake = {'count': 1}
        authority = {'receipt': {'operationId': 'source', 'wake': wake}}
        pending = {'operationId': operation, 'action': 'restore', 'candidate': 'candidate',
                   'installationId': 'target', 'backupOperationId': 'source', 'handoff': authority,
                   'databaseKeysDigest': ops.hashlib.sha256(b'{}').hexdigest(), 'dataRoots': {},
                   'database': {k: v for k, v in pg_environment(env['DATABASE_URL']).items() if k != 'PGPASSWORD'},
                   'phase': 'starting-restore'}
        ops.atomic_json(install.transaction_path, pending)
        options = SimpleNamespace(bundle='bundle', host_config='host', source='backup', disaster_authorization='grant')

        def invoke(arguments, **_kwargs):
            if arguments[-1] == '--protocol':
                return b'allrice-restore-rebind-v4'
            self.assertEqual(arguments[-1], '--verify-only')
            self.assertEqual([call.args[0] for call in host.stop.call_args_list], ['web', 'worker'])
            raise OpsError('OPS_RESTORE_VM_IDENTITY_UNCONFIRMED')

        install.run.side_effect = invoke
        with patch.object(ops, 'authorize_restore', return_value=authority), \
             patch.object(ops, 'components', return_value={}), \
             patch.object(ops, 'database_keys', return_value={}), \
             patch.object(ops, 'verify_restored_copy'), \
             patch.object(ops, 'db_command', return_value={'wake': wake}):
            with self.assertRaisesRegex(OpsError, 'OPS_RESTORE_VM_IDENTITY_UNCONFIRMED'):
                ops.run_restore(install, host, options, active)
        self.assertEqual(ops.load(install.transaction_path), pending)
        self.assertEqual(ops.load(install.admission)['state'], 'closed')
        host.start.assert_not_called()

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
        role = 'allrice_test_ops_pr1_app_' + suffix[:12]
        password = uuid4().hex
        self.install.run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-v', 'app=' + role,
                          '-v', 'password=' + password], env=admin,
                         stdin=b"create role :\"app\" login nosuperuser nocreatedb nocreaterole password :'password';")
        self.addCleanup(lambda: self.install.run(['dropuser', '--if-exists', role], env=admin))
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
        self.install.run(['psql', '-X', '-v', 'ON_ERROR_STOP=1',
                          '-c', 'create extension vector; create extension pg_trgm',
                          '-c', "create table manifest (value int, embedding vector(3)); insert into manifest values(27, '[1,2,3]')"],
                         env=source_env)
        dump = self.root / 'postgres.dump'
        self.install.run(['pg_dump', '--format=custom', '--file', dump], env=source_env)
        authority = endpoint.netloc.rsplit('@', 1)[-1]
        app_endpoint = endpoint._replace(netloc=f'{role}:{password}@{authority}', path='/' + target)
        env = {'DATABASE_URL': urlunsplit(app_endpoint)}
        self.install.interrupt_rename = True
        with self.assertRaises(InterruptedError):
            restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'a' * 64)
        restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'a' * 64)
        restore_database(self.install, env, None, self.root, operation, 'sha256:' + 'a' * 64)
        self.assertEqual(self.install.imports, 1)
        found = self.install.run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-Atc',
                                  "select value,embedding from manifest",
                                  '-Atc', "select current_user=tableowner from pg_tables where tablename='manifest'",
                                  '-Atc', "select not rolsuper from pg_roles where rolname=current_user",
                                  '-Atc', "select extname from pg_extension where extname in ('vector', 'pg_trgm') order by extname",
                                  '-Atc', "select bool_and(pg_get_userbyid(extowner)<>current_user) from pg_extension where extname<>'plpgsql'"],
                                 env=pg_environment(env['DATABASE_URL']))
        self.assertEqual(found.splitlines(), [b'27|[1,2,3]', b't', b't', b'pg_trgm', b'vector', b't'])
        with self.assertRaisesRegex(OpsError, 'OPS_RESTORE_DATABASE_EXISTS'):
            restore_database(self.install, env, dump, self.root, operation, 'sha256:' + 'b' * 64)


if __name__ == "__main__":
    unittest.main()
