import importlib.machinery
from pathlib import Path
import os
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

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


if __name__ == '__main__':
    unittest.main()
