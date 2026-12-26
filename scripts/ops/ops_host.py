"""Platform service proof and commands for the installation named by site.json."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import os
import pwd
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit

SERVICE_ROLES = ('worker', 'web')
TOOLS = '/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin'
SINGLE_COMPANY_NAMESPACES = 'single-company-namespaces'


class OpsError(Exception):
    pass


def require(condition, code):
    if not condition:
        raise OpsError(code)


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return 'sha256:' + digest.hexdigest()


def launch(args, *, env=None, stdin=None, capture=True, limit=120, lock=None):
    try:
        result = subprocess.run(
            [str(item) for item in args], stdin=subprocess.DEVNULL if stdin is None else None,
            input=stdin, stdout=subprocess.PIPE if capture else sys.stderr,
            stderr=subprocess.PIPE, timeout=limit, check=True,
            env={'PATH': TOOLS, 'LC_ALL': 'C', **(env or {})},
            pass_fds=() if lock is None else (lock,),
        )
    except subprocess.CalledProcessError as error:
        output = error.stderr.decode('utf-8', errors='replace')
        codes = re.findall(r'\b(?:OPS_|RELEASE_BUNDLE_|DSH_NATIVE_JOURNAL_)[A-Z0-9_]+\b', output)
        maintenance = re.search(
            r'(?m)^person-vm-drain: Worker declined drain \(HTTP [0-9]{3}\)'
            r'(?: [A-Z_]{1,64})?(?: phase=[A-Z_]{1,64})?(?: request=[a-f0-9-]{36})?$',
            output,
        )
        raise OpsError(f'{Path(str(args[0])).name} exit {error.returncode}' +
                       (f' {codes[0]}' if codes else '') +
                       (f' {maintenance[0]}' if maintenance else '')) from None
    except subprocess.TimeoutExpired:
        raise OpsError(f'{Path(str(args[0])).name} OPS_COMMAND_TIMEOUT') from None
    return result.stdout


@dataclass(frozen=True)
class ServiceProof:
    role: str
    pid: int
    start: str
    cgroup: str | None = None


def pid_start(pid):
    if sys.platform == 'linux':
        try:
            raw = Path(f'/proc/{pid}/stat').read_text()
        except FileNotFoundError:
            return ''
        fields = raw.rsplit(') ', 1)[-1].split()
        require(len(fields) > 19 and fields[19].isdigit(), 'OPS_PROCESS_START_UNKNOWN')
        return fields[19] if fields[0] not in ('X', 'Z') else ''
    try:
        return launch(['/bin/ps', '-p', pid, '-o', 'lstart='], limit=3).decode().strip()
    except OpsError:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return ''
        raise


class Host:
    def __init__(self, site, lock):
        self.lock = lock
        self.site = site
        require(sys.platform in ('darwin', 'linux'), 'OPS_HOST_UNSUPPORTED')
        self.kind = 'systemd' if sys.platform == 'linux' else 'launchd'
        prefix = site['servicePrefix']
        require(re.fullmatch(r'allrice-[a-z0-9][a-z0-9-]{0,40}', prefix), 'OPS_SERVICE_PREFIX_INVALID')
        self.prefix = prefix

    def label(self, role):
        require(role in SERVICE_ROLES, 'OPS_SERVICE_ROLE_INVALID')
        return (f'{self.prefix}-{role}.service' if self.kind == 'systemd'
                else f'system/com.allrice.{self.prefix}.{role}')

    def invoke(self, *args, **kwargs):
        return launch(args, lock=self.lock, **kwargs)

    def proof(self, role):
        label = self.label(role)
        if self.kind == 'systemd':
            state = dict(line.split('=', 1) for line in self.invoke(
                '/usr/bin/systemctl', 'show', '-p', 'LoadState,ActiveState,MainPID,ControlGroup',
                '--', label, limit=10,
            ).decode().splitlines())
            require(state.get('LoadState') == 'loaded', 'OPS_SERVICE_UNIT_UNLOADED')
            pid = int(state['MainPID'])
            cgroup = state.get('ControlGroup')
            if not pid:
                require(state['ActiveState'] in ('inactive', 'failed'),
                        'OPS_SERVICE_TRANSITION_IN_PROGRESS')
                self.empty_cgroup(cgroup or '/system.slice/' + label)
                return None
            require(cgroup and cgroup.startswith('/'), 'OPS_SERVICE_CGROUP_UNKNOWN')
            actual = Path(f'/proc/{pid}/cgroup').read_text().splitlines()
            require(f'0::{cgroup}' in actual, 'OPS_SERVICE_CGROUP_CHANGED')
            start = pid_start(pid)
            require(bool(start), 'OPS_SERVICE_PROCESS_GONE')
            return ServiceProof(role, pid, start, cgroup)
        output = self.invoke('/bin/launchctl', 'print', label, limit=10).decode()
        pid_match = re.search(r'^\s+pid = (\d+)\s*$', output, re.MULTILINE)
        if not pid_match:
            require(re.search(r'^\s+state = (not running|waiting)\s*$', output,
                              re.MULTILINE), 'OPS_LAUNCHD_STATE_UNKNOWN')
            return None
        pid = int(pid_match[1])
        start = pid_start(pid)
        require(bool(start), 'OPS_SERVICE_PROCESS_GONE')
        return ServiceProof(role, pid, start)

    def empty_cgroup(self, name):
        base = Path('/sys/fs/cgroup')
        path = base / name.removeprefix('/')
        require(path.resolve().is_relative_to(base), 'OPS_SERVICE_CGROUP_UNKNOWN')
        try:
            path.stat()
        except FileNotFoundError:
            return
        for current, _directories, files in os.walk(path, onerror=lambda error: self.invalid_cgroup(error)):
            require('cgroup.procs' in files and not (Path(current) / 'cgroup.procs').read_text().strip(),
                    'OPS_SERVICE_CGROUP_NOT_EMPTY')

    def invalid_cgroup(self, _error):
        raise OpsError('OPS_SERVICE_CGROUP_UNKNOWN')

    def install_units(self, root):
        require(os.geteuid() == 0 and re.fullmatch(r'/[A-Za-z0-9_./-]+', str(root)),
                'OPS_SERVICE_INSTALL_REQUIRES_ROOT')
        launcher = Path(__file__).resolve().with_name('allrice-run-service')
        require(launcher.lstat().st_uid == 0 and not launcher.stat().st_mode & 0o022,
                'OPS_SERVICE_LAUNCHER_OWNER_INVALID')
        for role in SERVICE_ROLES:
            args = [str(launcher), str(root), role]
            if self.kind == 'systemd':
                target = Path('/etc/systemd/system') / self.label(role)
                content = ('[Unit]\nDescription=AllRice ' + role + '\nAfter=network.target\n'
                           '[Service]\nType=simple\nExecStart=' + ' '.join(args) +
                           '\nRestart=no\nKillMode=mixed\nSendSIGKILL=no\nTimeoutStopSec=130\n'
                           '[Install]\nWantedBy=multi-user.target\n').encode()
            else:
                name = self.label(role).removeprefix('system/')
                target = Path('/Library/LaunchDaemons') / (name + '.plist')
                content = plistlib.dumps({'Label': name, 'ProgramArguments': args,
                                          'KeepAlive': False, 'RunAtLoad': False,
                                          'ProcessType': 'Background'})
            try:
                with target.open('xb') as stream:
                    stream.write(content)
                    stream.flush()
                    os.fsync(stream.fileno())
                target.chmod(0o644)
            except FileExistsError:
                require(not target.is_symlink() and target.lstat().st_uid == 0
                        and target.read_bytes() == content, 'OPS_FOREIGN_SERVICE_UNIT')
            if self.kind == 'launchd':
                try:
                    self.invoke('/bin/launchctl', 'print', self.label(role), limit=10)
                except OpsError:
                    self.invoke('/bin/launchctl', 'bootstrap', 'system', target, limit=30)
        if self.kind == 'systemd':
            self.invoke('/usr/bin/systemctl', 'daemon-reload', limit=30)

    def check_single_company_database(self, bundle, environment):
        self.invoke(bundle / 'native/node/bin/node',
                    bundle / 'packages/database/dist/production-ops-db.js',
                    'single-company-check', env=environment, limit=15)

    def preflight(self, bundle, release, environment, *, database_exists=True):
        worker = pwd.getpwnam(self.site['workerUser'])
        web = pwd.getpwnam(self.site['webUser'])
        require(worker.pw_uid == self.site['workerUid'] and worker.pw_uid > 0
                and web.pw_uid > 0, 'OPS_SERVICE_USER_INVALID')
        run_worker = ['/usr/bin/sudo', '-n', '-u', worker.pw_name, '--']
        self.invoke(*run_worker, bundle / 'native/node/bin/node', '--version', limit=10)
        single_company = release['installation'].get('accountGuestRuntime') == SINGLE_COMPANY_NAMESPACES
        if single_company:
            require(self.kind == 'systemd', 'OPS_SINGLE_COMPANY_LINUX_REQUIRED')
            if database_exists:
                self.check_single_company_database(bundle, environment)
        if self.kind == 'systemd':
            helper = Path('/usr/local/libexec/allrice-storage-linux')
            policy = Path('/etc/allrice/storage.json')
            for path in (helper, policy):
                info = path.lstat()
                require(path.is_file() and not path.is_symlink() and info.st_uid == 0
                        and not info.st_mode & 0o022, 'OPS_STORAGE_PLATFORM_POLICY_INVALID')
            require(file_sha256(helper) == file_sha256(bundle / 'scripts/ops/allrice-storage-linux'),
                    'OPS_STORAGE_HELPER_RELEASE_MISMATCH')
            configured = json.loads(policy.read_text())
            require(configured['diskRoot'] == release['diskRoot']
                    and configured['workerUid'] == worker.pw_uid
                    and configured['workerGid'] == self.site['runtimeGid']
                    and configured['capacityGiB'] >= release['capacityGiB'],
                    'OPS_STORAGE_PLATFORM_POLICY_INVALID')
            if single_company:
                self.check_account_namespace(bundle, run_worker)
            else:
                self.invoke(*run_worker, '/usr/bin/test', '-r', '/dev/kvm', limit=5)
                self.invoke(*run_worker, '/usr/bin/test', '-w', '/dev/kvm', limit=5)
            for program in ('losetup', 'cryptsetup', 'mkfs.xfs', 'xfs_info', 'xfs_repair', 'debugfs', 'e2fsck'):
                self.invoke('/bin/sh', '-c', 'command -v "$1"', 'allrice', program, limit=5)
            self.invoke('/usr/bin/sudo', '-n', '-l', '-U', worker.pw_name, '--', helper, 'inventory', limit=5)
        if 'sidebarBrowser' in release['installation']['capabilities']:
            self.invoke(*run_worker, '/usr/bin/python3', bundle / 'scripts/ops/exec-with-environment.py',
                        bundle / 'native/node/bin/node', bundle / 'scripts/ops/check-browser.mjs',
                        stdin=json.dumps({'HOME': worker.pw_dir, 'PATH': TOOLS, **environment}).encode(),
                        limit=65)

    def check_account_namespace(self, bundle, run_worker):
        helper = Path('/usr/local/libexec/allrice-account-namespace')
        profile = Path('/etc/apparmor.d/allrice-account-namespace')
        files = ((helper, 'allrice-account-namespace'), (profile, 'allrice-account-namespace.apparmor'))
        for installed, filename in files:
            info = installed.lstat()
            require(installed.is_file() and not installed.is_symlink() and info.st_uid == 0
                    and not info.st_mode & 0o022
                    and file_sha256(installed) == file_sha256(bundle / 'scripts/ops' / filename),
                    'OPS_ACCOUNT_NAMESPACE_HELPER_RELEASE_MISMATCH')
        proof = json.loads(self.invoke(*run_worker, '/usr/bin/sudo', '-n', '--', helper, 'preflight', limit=10))
        require(proof == {'protocol': 'allrice-account-namespace-v1'}, 'OPS_ACCOUNT_NAMESPACE_PROOF_FAILED')

    def start(self, role):
        if self.kind == 'systemd':
            self.invoke('/usr/bin/systemctl', 'start', '--', self.label(role))
        else:
            self.invoke('/bin/launchctl', 'kickstart', self.label(role))

    def stop(self, role):
        old = self.proof(role)
        if old:
            if self.kind == 'systemd':
                self.invoke('/usr/bin/systemctl', 'stop', '--', self.label(role))
            else:
                self.invoke('/bin/launchctl', 'kill', 'SIGTERM', self.label(role))
            self.wait_stopped(old)

    def wait_stopped(self, old):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if not pid_start(old.pid):
                require(self.proof(old.role) is None, 'OPS_SERVICE_REPLACED_DURING_DRAIN')
                if old.cgroup:
                    self.empty_cgroup(old.cgroup)
                return
            require(pid_start(old.pid) == old.start, 'OPS_SERVICE_PID_REUSED')
            time.sleep(0.5)
        raise OpsError('OPS_SERVICE_STOP_UNCONFIRMED')

    def verify_runtime_gone(self):
        require(all(self.proof(role) is None for role in SERVICE_ROLES),
                'OPS_PREVIOUS_WRITER_LIVE')
        owners = {str(self.site['workerUid']), str(pwd.getpwnam(self.site['webUser']).pw_uid)}
        census = self.invoke('/bin/ps', '-axww', '-o', 'uid=,pid=,command=', limit=10).decode()
        for line in census.splitlines():
            owner, _pid, command = line.strip().split(maxsplit=2)
            if owner in owners:
                require(not (re.search(r'/apps/(worker/dist/(index|person-vm/restore-installation)\.js|web/server\.mjs)(\s|$)', command)
                             or re.search(r'\b(?:msb|msb-linux-aarch64) machine\b', command)),
                        'OPS_PREVIOUS_WRITER_OR_VM_LIVE')

    def verify_storage_offline(self, release):
        if release['installation'].get('accountGuestRuntime') == SINGLE_COMPANY_NAMESPACES:
            guests = json.loads(self.invoke('/usr/bin/sudo', '-n', '-u', self.site['workerUser'], '--',
                                            '/usr/bin/sudo', '-n', '--', '/usr/local/libexec/allrice-account-namespace',
                                            'inventory', limit=15))
            require(guests == [], 'OPS_PREVIOUS_ACCOUNT_NAMESPACE_LIVE')
        disk_root = Path(release['diskRoot'])
        if self.kind == 'systemd':
            rows = json.loads(self.invoke('/usr/bin/sudo', '-n', '-u', self.site['workerUser'], '--',
                                          '/usr/bin/sudo', '-n', '--', '/usr/local/libexec/allrice-storage-linux',
                                          'inventory', limit=20))
        else:
            rows = plistlib.loads(self.invoke('/usr/bin/hdiutil', 'info', '-plist', limit=20))['images']
        require(isinstance(rows, list), 'OPS_STORAGE_INVENTORY_UNKNOWN')
        for disk in rows:
            name = Path(disk['image-path'])
            require(name.is_absolute() and not name.resolve().is_relative_to(disk_root),
                    'OPS_RETAINED_DISK_STILL_ATTACHED')
            for volume in disk['system-entities']:
                mount = volume.get('mount-point')
                require(not mount or not Path(mount).resolve().is_relative_to(disk_root),
                        'OPS_RETAINED_MOUNT_STILL_ATTACHED')

    def health(self, role, environment, expected):
        origin = environment['ALLRICE_PUBLIC_URL']
        port = environment['ALLRICE_WEB_PORT' if role == 'web' else 'ALLRICE_WORKER_PORT']
        path = '/api/health/ready' if role == 'web' else '/health/ready'
        process = self.proof(role)
        require(process is not None, 'OPS_SERVICE_NOT_STARTED')
        connection = HTTPConnection('127.0.0.1', int(port), timeout=4)
        try:
            connection.request('GET', path, headers={'Host': urlsplit(origin).netloc})
            with connection.getresponse() as response:
                require(response.status == 200, 'OPS_SERVICE_NOT_READY')
                value = json.loads(response.read(64 * 1024))
        except (HTTPException, ValueError) as error:
            raise OpsError('OPS_SERVICE_HEALTH_UNKNOWN') from error
        finally:
            connection.close()
        identity = value.get('identity', {})
        require(identity.get('version') == 2
                and identity.get('service') == role
                and identity.get('environment') == 'prod'
                and identity.get('manifestDigest') == expected['manifestDigest']
                and identity.get('sourceSha') == expected['manifest']['sourceSha']
                and identity.get('sourceTree') == expected['manifest']['sourceTree']
                and identity.get('installationId') == expected['installation']['installationId'],
                'OPS_RUNNING_RELEASE_MISMATCH')
        require(identity.get('pid') == process.pid and self.proof(role) == process,
                'OPS_RUNNING_PROCESS_MISMATCH')
        if role == 'worker':
            recovery = value.get('personVmRecovery', {})
            require(recovery.get('pid') == process.pid and recovery.get('maintenanceReady') is True
                    and recovery.get('state') in ('host-ready', 'wake-ready', 'drain-required'),
                    'OPS_WORKER_HOST_UNAVAILABLE')
            identity = {**identity, 'personVmRecovery': recovery['state'],
                        'wakeReadyForMs': recovery.get('wakeReadyForMs', 0),
                        'admissionReady': recovery.get('admissionReady') is True}
        return process, identity

    def await_healthy(self, role, environment, expected, *, wake_ready=False, admission_ready=False):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                proof, identity = self.health(role, environment, expected)
                require(not wake_ready or identity.get('personVmRecovery') == 'wake-ready',
                        'OPS_SUCCESSOR_SCHEDULER_UNCONFIRMED')
                require(not admission_ready or identity.get('admissionReady') is True,
                        'OPS_SUCCESSOR_ADMISSION_UNCONFIRMED')
                return proof, identity
            except (OSError, OpsError):
                time.sleep(0.5)
        raise OpsError('OPS_RELEASE_READINESS_UNCONFIRMED')

    def drain(self, bundle, environment, expected, token, before_claim):
        proof, identity = self.health('worker', environment, expected)
        cli = bundle / 'scripts/m1/person-vm-drain'
        worker_user = self.site['workerUser']
        require(re.fullmatch(r'[a-z_][a-z0-9_-]*', worker_user), 'OPS_SERVICE_USER_INVALID')
        argv = ['/usr/bin/sudo', '-n', '-u', worker_user, '--', '/usr/bin/python3', cli,
                '--pid', proof.pid, '--boot-id', identity['bootId'], '--allow-wake']
        receipt = json.loads(self.invoke(*argv, stdin=token, limit=180))
        require(self.proof('worker') == proof, 'OPS_WORKER_OWNER_CHANGED')
        before_claim(receipt)
        self.invoke(*argv, '--claim-expiry', receipt['expiresAt'], stdin=token, limit=45)
        self.wait_stopped(proof)
        return receipt
