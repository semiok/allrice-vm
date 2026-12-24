"""Platform service proof and commands for the installation named by site.json."""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import time
from urllib.request import urlopen, Request
from urllib.parse import urlsplit

SERVICE_ROLES = ('worker', 'web')
TOOLS = '/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin'


class OpsError(Exception):
    pass


def require(condition, code):
    if not condition:
        raise OpsError(code)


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
        raise OpsError(f'{Path(str(args[0])).name} exit {error.returncode}' +
                       (f' {codes[0]}' if codes else '')) from None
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

    def start(self, role):
        if self.kind == 'systemd':
            self.invoke('/usr/bin/systemctl', 'start', '--', self.label(role))
        else:
            self.invoke('/bin/launchctl', 'kickstart', self.label(role))

    def stop_web(self):
        old = self.proof('web')
        if old:
            if self.kind == 'systemd':
                self.invoke('/usr/bin/systemctl', 'stop', '--', self.label('web'))
            else:
                self.invoke('/bin/launchctl', 'kill', 'SIGTERM', self.label('web'))
            self.wait_stopped(old)

    def wait_stopped(self, old):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if not pid_start(old.pid):
                require(self.proof(old.role) is None, 'OPS_SERVICE_REPLACED_DURING_DRAIN')
                if old.cgroup:
                    processes = Path('/sys/fs/cgroup' + old.cgroup + '/cgroup.procs')
                    require(not processes.exists() or not processes.read_text().strip(),
                            'OPS_SERVICE_CGROUP_NOT_EMPTY')
                return
            require(pid_start(old.pid) == old.start, 'OPS_SERVICE_PID_REUSED')
            time.sleep(0.5)
        raise OpsError('OPS_SERVICE_STOP_UNCONFIRMED')

    def verify_runtime_gone(self):
        require(all(self.proof(role) is None for role in SERVICE_ROLES),
                'OPS_PREVIOUS_WRITER_LIVE')
        uid = str(self.site['workerUid'])
        census = self.invoke('/bin/ps', '-axww', '-o', 'uid=,pid=,command=', limit=10).decode()
        for line in census.splitlines():
            owner, _pid, command = line.strip().split(maxsplit=2)
            if owner == uid:
                require(not (re.search(r'/apps/(worker/dist/index\.js|web/server\.mjs)(\s|$)', command)
                             or re.search(r'\b(?:msb|msb-linux-aarch64) machine\b', command)),
                        'OPS_PREVIOUS_WRITER_OR_VM_LIVE')

    def health(self, role, environment, expected):
        portal = self.site['installation']['portal']
        origin = portal.get('origin', portal.get('employeeOrigin'))
        port = environment['ALLRICE_WEB_PORT' if role == 'web' else 'ALLRICE_WORKER_PORT']
        path = '/api/health/ready' if role == 'web' else '/health/ready'
        request = Request(f'http://127.0.0.1:{int(port)}{path}',
                          headers={'Host': urlsplit(origin).netloc})
        with urlopen(request, timeout=4) as response:
            value = json.loads(response.read(1024 * 1024))
        identity = value.get('identity', {})
        require(identity.get('service') == role
                and identity.get('environment') == 'prod'
                and identity.get('manifestDigest') == expected['manifestDigest']
                and identity.get('sourceSha') == expected['manifest']['sourceSha'],
                'OPS_RUNNING_RELEASE_MISMATCH')
        process = self.proof(role)
        require(process and identity['pid'] == process.pid,
                'OPS_RUNNING_PROCESS_MISMATCH')
        return process, identity

    def await_healthy(self, role, environment, expected):
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                return self.health(role, environment, expected)
            except (OSError, OpsError):
                time.sleep(0.5)
        raise OpsError('OPS_RELEASE_READINESS_UNCONFIRMED')

    def drain(self, bundle, environment, expected, token):
        proof, identity = self.health('worker', environment, expected)
        cli = bundle / 'scripts/m1/person-vm-drain'
        worker_user = self.site['workerUser']
        require(re.fullmatch(r'[a-z_][a-z0-9_-]*', worker_user), 'OPS_SERVICE_USER_INVALID')
        argv = ['/usr/bin/sudo', '-n', '-u', worker_user, '--', '/usr/bin/python3', cli,
                '--pid', proof.pid, '--boot-id', identity['bootId'], '--allow-wake']
        receipt = json.loads(self.invoke(*argv, stdin=token, limit=180))
        require(self.proof('worker') == proof, 'OPS_WORKER_OWNER_CHANGED')
        self.invoke(*argv, '--claim-expiry', receipt['expiresAt'], stdin=token, limit=45)
        self.wait_stopped(proof)
        return receipt
