import importlib.machinery
from pathlib import Path
import os
import sys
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
