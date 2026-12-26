import importlib.machinery
from pathlib import Path
import os
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from ops_host import Host, OpsError, SINGLE_COMPANY_NAMESPACES

linux = importlib.machinery.SourceFileLoader(
    'allrice_storage_linux_test', str(Path(__file__).with_name('allrice-storage-linux')),
).load_module()


class LinuxStorageTest(unittest.TestCase):
    def test_inventory_accepts_empty_output_and_unrelated_unbacked_loop(self):
        with patch.object(linux, 'run', return_value=''):
            self.assertEqual(linux.loop_devices(), [])
        rows = '{"loopdevices":[{"name":"/dev/loop0","back-file":null}]}'
        with patch.object(linux, 'run', return_value=rows), \
             patch.object(linux, 'mount_entries', return_value=[]), \
             patch.object(linux, 'loop_holders', return_value=[]):
            self.assertEqual(linux.inventory(Path('/var/lib/example/disks')), [])

    def test_local_postmaster_requires_the_witness_to_own_every_listener(self):
        with tempfile.TemporaryDirectory() as temporary:
            proc = Path(temporary)
            (proc / 'net').mkdir()
            (proc / '21/fd').mkdir(parents=True)
            (proc / '21/fd/3').symlink_to('socket:[150]')
            header = 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n'
            row = '0: 0100007F:1538 00000000:0000 0A 0:0 0:0 0 501 0 {}\n'
            (proc / 'net/tcp').write_text(header + row.format(150))
            (proc / 'net/tcp6').write_text(header)
            postgres = '/usr/lib/postgresql/17/bin/postgres'
            executable = SimpleNamespace(st_uid=0, st_mode=0o100755)
            identities = {21: (1, '701', executable, postgres), 22: (21, '702', executable, postgres)}

            def fixture_path(raw):
                path = Path(raw)
                return proc / path.relative_to('/proc') if path.is_relative_to('/proc') else path

            with patch.object(linux, 'Path', side_effect=fixture_path), \
                 patch.object(linux, 'process_identity', side_effect=identities.__getitem__):
                self.assertEqual(linux.local_postmaster(5432, 22), [21, '701', '702'])
                (proc / 'net/tcp6').write_text(header + row.format(151))
                with self.assertRaisesRegex(ValueError, 'identity unconfirmed'):
                    linux.local_postmaster(5432, 22)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux O_PATH required')
    def test_failed_create_unlinks_only_the_owned_image_without_loop_residue(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            first = root / (str(uuid4()) + '.luks.img')
            other = root / (str(uuid4()) + '.luks.img')
            other.write_bytes(b'preserved')
            with patch.object(linux, 'create_image', side_effect=OSError('fixture mkfs failure')), \
                 patch.object(linux, 'image_loops', return_value=[]):
                with self.assertRaisesRegex(OSError, 'fixture mkfs failure'):
                    linux.create_owned_image(root, first, os.getuid(), os.getgid(), 1, b'key')
            self.assertFalse(first.exists())
            self.assertEqual(other.read_bytes(), b'preserved')


class AccountGuestModeTest(unittest.TestCase):
    def preflight(self, mode=None, database_error=None):
        site = {'servicePrefix': 'allrice-fixture', 'workerUser': 'worker',
                'webUser': 'web', 'workerUid': 4101, 'runtimeGid': 4102}
        installation = {'capabilities': []}
        if mode:
            installation['accountGuestRuntime'] = mode
        release = {'installation': installation, 'diskRoot': '/fixture/disks', 'capacityGiB': 20}
        bundle = Path('/fixture/bundle')
        worker = SimpleNamespace(pw_uid=4101, pw_name='worker', pw_dir='/fixture/worker')
        policy = '{"diskRoot":"/fixture/disks","workerUid":4101,"workerGid":4102,"capacityGiB":20}'
        with patch('ops_host.sys.platform', 'linux'), patch('ops_host.pwd.getpwnam', return_value=worker):
            host = Host(site, None)
            with patch.object(Path, 'lstat', return_value=SimpleNamespace(st_uid=0, st_mode=0o100644)), \
                 patch.object(Path, 'is_file', return_value=True), \
                 patch.object(Path, 'is_symlink', return_value=False), \
                 patch.object(Path, 'read_text', return_value=policy), \
                 patch('ops_host.file_sha256', return_value='sha256:witness'), \
                 patch.object(host, 'invoke') as commands, \
                 patch.object(host, 'check_single_company_database', side_effect=database_error) as database, \
                 patch.object(host, 'check_account_namespace') as namespace:
                if database_error:
                    with self.assertRaisesRegex(OpsError, 'OPS_SINGLE_COMPANY_MULTIPLE_ORGANIZATIONS'):
                        host.preflight(bundle, release, {})
                else:
                    host.preflight(bundle, release, {})
                return [call.args for call in commands.call_args_list], database.call_count, namespace.call_count

    def test_hardware_mode_requires_kvm_read_and_write(self):
        calls, database, namespace = self.preflight()
        self.assertIn(('/usr/bin/test', '-r', '/dev/kvm'), [args[-3:] for args in calls])
        self.assertIn(('/usr/bin/test', '-w', '/dev/kvm'), [args[-3:] for args in calls])
        self.assertEqual((database, namespace), (0, 0))

    def test_explicit_mode_checks_database_and_namespace_dependencies(self):
        calls, database, namespace = self.preflight(SINGLE_COMPANY_NAMESPACES)
        self.assertFalse(any('/dev/kvm' in args for args in calls))
        self.assertEqual((database, namespace), (1, 1))
        _, database, namespace = self.preflight(
            SINGLE_COMPANY_NAMESPACES, OpsError('OPS_SINGLE_COMPANY_MULTIPLE_ORGANIZATIONS'),
        )
        self.assertEqual((database, namespace), (1, 0))


if __name__ == '__main__':
    unittest.main()
