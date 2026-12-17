import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().with_name('reclaim-dev-ram')
HARNESS = r'''
source "$1"
DEV=$2
scenario=$3
shift 3
M1_LAUNCHCTL=fake_launchctl
function /usr/bin/uname { echo 'Darwin arm64'; }
function /usr/bin/memory_pressure { echo 'System-wide memory free percentage: 68%'; }
function /bin/sleep { echo "sleep $1"; }
flock_fd() { echo 'acquire deploy lock'; [ "$scenario" != locked ]; }
dev_plist() { echo /fixture/worker.plist; }
worker_directory() { echo /fixture/release; }
port_closed() { return 0; }
job_state() {
  if [ "$1" = "$WEB" ]; then
    [ ! -f "$DEV/web-exited" ] && echo 'running 11' || echo gone
  elif [ -f "$DEV/worker-exited" ]; then
    echo gone
  elif [ -e "$DEV/worker-replacement" ] ||
    { [ "$scenario" = replaced-by-web ] && [ -e "$DEV/web-exited" ]; }; then
    echo 'running 13'
  elif [ -f "$DEV/worker-exiting" ]; then
    [ "$scenario" = restarted ] && echo 'running 13' || echo loaded
  else
    echo 'running 12'
  fi
}
fake_launchctl() {
  if [ "$1" = print ]; then
    if [ "$scenario" = failed-exit ]; then echo 'last exit code = 1';
    else echo 'last exit code = 0'; fi
    if [ "$scenario" = replaced-before-bootout ]; then touch "$DEV/worker-replacement"; fi
    return 0
  fi
  [ "$1" = bootout ] && [ "$2" = "gui/$M1_UID/$WORKER" ] || return 2
  echo "bootout $WORKER"
  touch "$DEV/worker-exited"
}
stop_job() {
  echo "bootout $1"
  if [ "$1" = "$WEB" ]; then touch "$DEV/web-exited"; else touch "$DEV/worker-exited"; fi
}
machines() {
  if [ ! -f "$DEV/vm-terminated" ] || [ "$scenario" = residual ]; then
    printf '%s\t%s\t%s\n' 45 allrice-fixture 'Wed Dec 16 00:00:00 2026'
  fi
}
kill() {
  if [ "$1" = -TERM ]; then
    echo "kill $*"
    if [ "$2" = 12 ]; then
      [ -e "$DEV/web-exited" ] || return 2
      touch "$DEV/worker-exiting"
    else
      [ "$2" = 45 ] && [ -e "$DEV/worker-exited" ] || return 2
      touch "$DEV/vm-terminated"
    fi
  else
    [ "$1" = -0 ] && [ ! -f "$DEV/worker-exiting" ]
  fi
}
main "$@"
'''


def run_fixture(folder, command, *args):
    return subprocess.run(
        ['/bin/bash', '--noprofile', '--norc', '-c', command, 'reclaim-test', *args],
        cwd=folder,
        env={'HOME': str(folder), 'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
        text=True, capture_output=True, timeout=15,
    )


class ReclaimDevRamTest(unittest.TestCase):
    def invoke(self, scenario, *args):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / '.local').mkdir()
            return run_fixture(folder, HARNESS, SCRIPT, folder, scenario, *args)

    def test_dry_run_reports_without_stopping(self):
        result = self.invoke('success', '--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Before cleanup', result.stdout)
        self.assertIn('Free memory: 68%', result.stdout)
        self.assertIn('allrice-fixture', result.stdout)
        self.assertNotIn('acquire deploy lock', result.stdout)
        self.assertNotIn('bootout', result.stdout)
        self.assertNotIn('kill -TERM', result.stdout)

    def test_worker_exits_before_vm_term_and_final_rescan(self):
        result = self.invoke('success')
        self.assertEqual(result.returncode, 0, result.stderr)
        actions = [
            line for line in result.stdout.splitlines()
            if line.startswith(('bootout', 'kill', 'sleep'))
        ]
        self.assertEqual(actions, [
            'bootout ai.bplabs.allrice40-dev-web',
            'kill -TERM 12',
            'bootout ai.bplabs.allrice40-dev-worker',
            'kill -TERM 45',
            'sleep 3',
        ])
        self.assertIn('Dev msb machines: none', result.stdout)

    def test_refuses_on_deploy_lock_or_worker_restart(self):
        for scenario, code in [('locked', 3), ('restarted', 1), ('failed-exit', 1),
                               ('replaced-by-web', 1), ('replaced-before-bootout', 1)]:
            with self.subTest(scenario=scenario):
                result = self.invoke(scenario)
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                self.assertNotIn('kill -TERM 45', result.stdout)
                self.assertNotIn('kill -TERM 13', result.stdout)
                if scenario == 'replaced-by-web':
                    self.assertNotIn('kill -TERM 12', result.stdout)
                self.assertNotIn('bootout ai.bplabs.allrice40-dev-worker', result.stdout)
                self.assertNotIn('After cleanup', result.stdout)

    def test_detects_vm_still_running_after_term(self):
        result = self.invoke('residual')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('remain after TERM', result.stderr)
        self.assertIn('sleep 3', result.stdout)
        self.assertIn('allrice-fixture', result.stdout.split('After cleanup', 1)[1])

    def test_filters_processes_by_uid_executable_command_and_dev_disk(self):
        with tempfile.TemporaryDirectory() as folder:
            dev = Path(folder)
            runtime = dev / 'native/msb'
            disk = dev / 'disks'
            sockets = dev / 'sockets'
            for path in (disk, sockets, dev / 'config', dev / 'other'):
                path.mkdir()
            for suffix, owner in [('1', disk), ('2', dev / 'other')]:
                vm_id = '00000000-0000-0000-0000-00000000000' + suffix
                mount = owner / vm_id
                mount.mkdir()
                (mount / 'microsandbox').mkdir()
                (mount / 'msb-config.json').touch()
                (sockets / vm_id).symlink_to(mount / 'microsandbox')
            (dev / 'config/person-vm-host.json').write_text(json.dumps({
                'native': {'binary': str(runtime), 'socketRoot': str(sockets)},
                'disk': {'root': str(disk)},
            }))
            runner = dev / 'ps-fixture'
            runner.write_text(f'#!{sys.executable}\n' + r'''
import ctypes, os, struct, subprocess, sys
from pathlib import Path
root = Path(__file__).parent
binary = os.path.join(os.path.dirname(__file__), 'native/msb')
def process(pid, command, suffix='1', uid=None):
    return '{} {} Wed Dec 16 00:00:00 2026 {}\n'.format(
        os.getuid() if uid is None else uid,
        pid,
        command.format(binary) + ' allrice-00000000-0000-0000-0000-00000000000' + suffix,
    )
subprocess.check_output = lambda *a, **kw: (
    process(45, 'msb {} machine --name') +
    process(46, 'msb {} machine --name', '2') +
    process(47, 'msb {} machine --name', uid=os.getuid() + 1) +
    process(48, 'msb /other/bin/msb machine --name') +
    process(49, 'cloudflared /bin/cloudflared tunnel --name') +
    process(50, 'postgres /bin/postgres --name') +
    process(51, 'msb {} exec --name') +
    process(52, 'msb {} machine --name', '3') +
    process(53, 'msb msb machine --name')
)
class Kernel:
    def sysctl(self, mib, n, data, size, _, zero):
        pid = mib[2]
        suffix = {46: '2', 52: '3'}.get(pid, '1')
        vm = '00000000-0000-0000-0000-00000000000' + suffix
        actual_binary = '/other/bin/msb' if pid == 48 else binary
        home = root / ('sockets' if pid in (45, 48) else 'other') / vm
        args = [actual_binary, 'machine', '--name', 'allrice-' + vm]
        config = root / ('disks' if pid == 45 else 'other') / vm / 'msb-config.json'
        fields = [actual_binary, '', *args, f'MSB_HOME={home}', f'MSB_CONFIG_PATH={config}', '']
        evidence = struct.pack('=i', len(args)) + '\0'.join(fields).encode()
        ctypes.memmove(data, evidence, len(evidence))
        ctypes.cast(size, ctypes.POINTER(ctypes.c_size_t))[0] = len(evidence)
        return 0

ctypes.CDLL = lambda *args, **kwargs: Kernel()
sys.argv.pop(1)
exec(sys.stdin.read())
''')
            runner.chmod(0o700)
            result = run_fixture(
                folder, 'source "$1"; DEV=$2; M1_PY=$3; machines',
                SCRIPT, folder, runner,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines(), [
                '45\tallrice-00000000-0000-0000-0000-000000000001\tWed Dec 16 00:00:00 2026',
            ])


if __name__ == '__main__':
    unittest.main()
