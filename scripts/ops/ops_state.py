"""Durable, single-owner installation state and verified release staging."""

import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import uuid

from ops_host import OpsError, launch, require

MANIFEST = re.compile(r'sha256:[a-f0-9]{64}')


def sync_directory(path):
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def durable_directory(path, mode=0o700):
    if not path.exists():
        durable_directory(path.parent, mode)
        path.mkdir(mode=mode, exist_ok=True)
    require(path.is_dir() and path == path.resolve(), 'OPS_DIRECTORY_IDENTITY_UNKNOWN')
    sync_directory(path.parent)


def durable_state(path):
    with operator_file(path, secret=True).open('rb') as stream:
        os.fsync(stream.fileno())
    sync_directory(path.parent)


def atomic_json(path, value, mode=0o600, *, before_publish=None):
    staging = path.parent / ('.' + path.name + '-' + uuid.uuid4().hex)
    with os.fdopen(os.open(staging, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode), 'w') as stream:
        try:
            os.fchmod(stream.fileno(), mode)
            json.dump(value, stream, sort_keys=True)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
            if before_publish is not None:
                before_publish()
            os.replace(staging, path)
        finally:
            staging.unlink(missing_ok=True)
    sync_directory(path.parent)

def load(path):
    return json.loads(path.read_text())


def sealed_path(raw):
    path = Path(raw)
    require(path.is_absolute() and path == path.resolve(),
            'OPS_CONFIGURATION_PATH_INVALID')
    return path


def operator_file(path, secret=False):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and not (info.st_mode & (0o077 if secret else 0o022)),
            'OPS_CONFIGURATION_FILE_INVALID')
    require(info.st_uid in (0, os.geteuid()), 'OPS_CONFIGURATION_OWNER_INVALID')
    return path


class Installation:
    def __init__(self, root, *, readonly=False):
        self.root = sealed_path(root)
        self.state = self.root / 'state'
        self.releases = self.root / 'releases'
        self.instances = self.root / 'instances'
        self.guest_artifacts = self.root / 'guest-artifacts'
        self.site = load(operator_file(self.root / 'site.json'))
        self.admission = self.state / 'admission.json'
        self.active_path = self.state / 'active.json'
        self.transaction_path = self.state / 'operation.json'
        self.retired = self.state / 'retired.json'
        require(self.site['installation']['profile'] in ('cloud', 'onprem'),
                'OPS_INSTALLATION_PROFILE_INVALID')
        self.lock = None
        if not readonly:
            info = self.root.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                    'OPS_ROOT_NOT_OPERATOR_OWNED')
            for directory in (self.state, self.releases, self.instances, self.guest_artifacts):
                try:
                    directory.mkdir(mode=0o750)
                    os.chown(directory, -1, self.site['runtimeGid'])
                    directory.chmod(0o750)
                except FileExistsError:
                    pass
                current = directory.lstat()
                require(directory == directory.resolve() and stat.S_ISDIR(current.st_mode)
                        and current.st_uid == os.geteuid() and not current.st_mode & 0o022,
                        'OPS_ROOT_ALIAS')
            sync_directory(self.root)
            self.lock = os.open(self.state / 'operation.lock',
                                os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            self._validate_lock(self.lock)
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(self.lock)
                raise OpsError('OPS_OPERATION_LOCK_HELD') from None

    def _validate_lock(self, fd):
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and info.st_uid == self.root.stat().st_uid,
                'OPS_OPERATION_LOCK_UNKNOWN')

    def lock_state(self):
        try:
            fd = os.open(self.state / 'operation.lock', os.O_RDONLY | os.O_NOFOLLOW)
            try:
                self._validate_lock(fd)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return 'FREE'
            finally:
                os.close(fd)
        except BlockingIOError:
            return 'HELD'
        except (OSError, OpsError):
            return 'UNKNOWN'

    def run(self, args, **kwargs):
        return launch(args, lock=self.lock, **kwargs)

    def control(self, args, *, env=None):
        node = sealed_path(self.site['operatorNode'])
        script = Path(__file__).resolve().with_name('release.mjs')
        return json.loads(self.run([node, script, *args], env=env, limit=7200))

    def release_dir(self, digest):
        require(MANIFEST.fullmatch(digest), 'OPS_RELEASE_DIGEST_INVALID')
        return self.releases / digest.removeprefix('sha256:')

    def environment(self, digest, *, directory=None):
        if directory is None:
            directory = self.instances / digest.removeprefix('sha256:')
        installation = load(operator_file(directory / 'configuration.json'))
        portal = installation['portal']
        env = self.read_environment(directory / 'environment.json')
        return {
            **env,
            'ALLRICE_DEPLOYMENT_PROFILE': installation['profile'],
            'ALLRICE_ACCOUNT_GUEST_RUNTIME': installation.get(
                'accountGuestRuntime', 'hardware-virtualization'),
            'ALLRICE_PORTAL_MODE': portal['mode'],
            'ALLRICE_PUBLIC_URL': portal.get('origin', portal.get('employeeOrigin')),
            'ALLRICE_ADMIN_PUBLIC_URL': portal.get('origin', portal.get('adminOrigin')),
            'ALLRICE_PLATFORM_ADMIN_EMAILS': ','.join(installation['administratorEmails']),
            'ALLRICE_INSTALLATION_CAPABILITIES': ','.join(installation['capabilities']),
            'ALLRICE_RELEASE_PUBLIC_KEY_FILE': self.site['releasePublicKey'],
            'ALLRICE_INSTALLATION_PUBLIC_KEY_FILE': self.site['instancePublicKey'],
            'ALLRICE_INSTALLATION_DIRECTORY': str(directory),
            'ALLRICE_OPS_ADMISSION_FILE': str(self.admission),
            'ALLRICE_RELEASE_MANIFEST_DIGEST': digest,
            'ALLRICE_DSH_CORDIS_CONFIG': str(self.release_dir(digest) /
                                             'apps/worker/dsh/allrice-restricted.cordis.yml'),
            'ALLRICE_WORKER_HOST': '127.0.0.1',
            'NODE_ENV': 'production',
            'ALLRICE_DEV_MAINTENANCE_ENABLED': '0',
            'PLAYWRIGHT_BROWSERS_PATH': str(self.release_dir(digest) / 'browsers'),
        }

    def read_environment(self, path):
        env = load(operator_file(path, secret=True))
        require(all(isinstance(value, str) for value in env.values()) and
                not (set(env) & {'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH'}),
                'OPS_SERVICE_ENVIRONMENT_INVALID')
        return env

    def verify_installed(self, digest, *, directory=None):
        bundle = self.release_dir(digest)
        env = self.environment(digest, directory=directory)
        verified = self.control(['verify-installation', bundle], env=env)
        require(verified['manifestDigest'] == digest, 'OPS_RELEASE_DIGEST_CHANGED')
        return verified, {**env, 'ALLRICE_RELEASE_SHA': verified['manifest']['sourceSha'],
                          'ALLRICE_DSH_NATIVE_ARTIFACT_ID': verified['manifest']['dshNativeArtifactId']}

    def stage(self, source, host_config, *, check=None, expected_digest=None):
        origin = sealed_path(source)
        verified = self.control(['verify', origin, self.site['releasePublicKey']])
        digest = verified['manifestDigest']
        require(expected_digest in (None, digest), 'OPS_RELEASE_RETRY_INPUT_CHANGED')
        bundle = self.release_dir(digest)
        if not bundle.exists():
            stage = self.releases / ('.incoming-' + uuid.uuid4().hex)
            shutil.copytree(origin, stage, symlinks=True)
            for current, dirs, files in os.walk(stage, followlinks=False):
                Path(current).chmod(0o755)
                for child in files:
                    path = Path(current) / child
                    if not path.is_symlink():
                        mode = path.stat().st_mode
                        path.chmod(0o444 | (0o111 if mode & 0o111 else 0)
                                   | (0o200 if mode & 0o200 else 0))
            copy = self.control(['verify', stage, self.site['releasePublicKey']])
            require(copy['manifestDigest'] == digest, 'OPS_COPY_DIGEST_CHANGED')
            os.rename(stage, bundle)
            sync_directory(self.releases)
        guest = self.guest_artifacts / verified['manifest']['guestManifestDigest'].removeprefix('sha256:')
        if not guest.exists():
            temporary = self.guest_artifacts / ('.incoming-' + uuid.uuid4().hex)
            shutil.copytree(bundle / 'guest', temporary, symlinks=True)
            for current, directories, files in os.walk(temporary / 'cache', topdown=False):
                for child in directories + files:
                    require(not (Path(current) / child).is_symlink(), 'OPS_OCI_CACHE_ALIAS')
                for child in files:
                    (Path(current) / child).chmod(0o444)
                Path(current).chmod(0o555)
            os.rename(temporary, guest)
            sync_directory(self.guest_artifacts)
        instance = self.instances / digest.removeprefix('sha256:')
        inputs = {
            'configuration.json': self.site['installation'],
            'environment.json': self.read_environment(sealed_path(self.site['environmentFile'])),
            'person-vm-host.json': load(operator_file(sealed_path(host_config))),
        }

        def verify(directory):
            release, env = self.verify_installed(digest, directory=directory)
            if 'materialsScience' in release['installation']['capabilities']:
                self.control(['verify-media', env['ALLRICE_MATERIALS_MEDIA_ROOT'],
                              self.site['releasePublicKey'],
                              verified['manifest']['materialsScienceMediaDigest']])
            if check is not None:
                check(release, env)
            return release, env

        if instance.exists():
            require(instance == instance.resolve(), 'OPS_CONFIGURATION_PATH_INVALID')
            for name, value in inputs.items():
                saved = load(operator_file(instance / name, secret=name == 'environment.json'))
                require(json.dumps(saved, sort_keys=True) == json.dumps(value, sort_keys=True),
                        'OPS_RELEASE_RETRY_INPUT_CHANGED')
            return verify(instance)

        require(expected_digest is None, 'OPS_RELEASE_RETRY_INPUT_CHANGED')
        staging = self.instances / ('.incoming-' + uuid.uuid4().hex)
        staging.mkdir(mode=0o750)
        try:
            for name, value in inputs.items():
                atomic_json(staging / name, value, 0o640 if name == 'person-vm-host.json' else 0o600)
            self.control(['seal-installation', bundle, self.site['releasePublicKey'],
                          staging, staging / 'configuration.json', self.site['instancePrivateKey']])
            for name in ('installation.json', 'installation.sig', 'person-vm-host.json'):
                os.chown(staging / name, -1, self.site['runtimeGid'])
                (staging / name).chmod(0o640)
            os.chown(staging, -1, self.site['runtimeGid'])
            staging.chmod(0o750)
            release, env = verify(staging)
            sync_directory(staging)
            os.rename(staging, instance)
            sync_directory(self.instances)
            return release, {**env, 'ALLRICE_INSTALLATION_DIRECTORY': str(instance)}
        finally:
            if staging.exists():
                shutil.rmtree(staging)

    def active(self):
        return load(self.active_path) if self.active_path.exists() else None

    def point_at(self, digest, previous=None):
        atomic_json(self.active_path, {'current': digest, 'previous': previous}, 0o644)

    def gate(self, state, release, *, before_publish=None):
        atomic_json(self.admission, {
            'state': state, 'sourceSha': release['manifest']['sourceSha'],
            'manifestDigest': release['manifestDigest'],
        }, 0o644, before_publish=before_publish)
