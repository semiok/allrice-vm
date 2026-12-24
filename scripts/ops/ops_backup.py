"""Consistent local backup media. Source ownership is fenced by the caller."""

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import tarfile
import tempfile
import sys
from urllib.parse import unquote, urlsplit
from uuid import UUID

from ops_host import file_sha256 as checksum, require
from ops_state import atomic_json, load, operator_file, sealed_path, sync_directory


def pg_environment(url, *, maintenance=False):
    endpoint = urlsplit(url)
    database = unquote(endpoint.path.removeprefix('/'))
    require(endpoint.scheme in ('postgresql', 'postgres') and endpoint.hostname
            and endpoint.username and (database.startswith('allrice_') or (maintenance and database == 'postgres'))
            and database not in ('allrice_dev', 'allrice_b2')
            and '/' not in database and not endpoint.query,
            'OPS_ISOLATED_DATABASE_REQUIRED')
    return {
        'PGHOST': endpoint.hostname,
        'PGPORT': str(endpoint.port or 5432),
        'PGUSER': unquote(endpoint.username),
        'PGPASSWORD': unquote(endpoint.password or ''),
        'PGDATABASE': database,
    }


def components(install, env, release):
    components = {
        'disks': sealed_path(release['diskRoot']),
        'keys': sealed_path(release['keyRoot']),
        'storage': sealed_path(env['ALLRICE_STORAGE_ROOT']),
        'runtime': sealed_path(env['ALLRICE_DSH_RUNTIME_ROOT']),
        'execution': sealed_path(env['ALLRICE_EXECUTION_ROOT']),
        'schedules': sealed_path(install.site['scheduleRoot']),
    }
    resolved = [str(path) for path in components.values()]
    require(len(set(resolved)) == len(resolved) and
            not any(right.startswith(left + '/') for left in resolved for right in resolved),
            'OPS_BACKUP_ROOTS_OVERLAP')
    schedule_root = components['schedules']
    for kind in ('ONCE', 'RECURRING'):
        if env.get(f'ALLRICE_NATIVE_{kind}_ENABLED') == '1':
            reference = json.loads(env[f'ALLRICE_NATIVE_{kind}_REFERENCE'])
            require(sealed_path(reference['stateRoot']).is_relative_to(schedule_root),
                    'OPS_SCHEDULE_STORAGE_OUTSIDE_BACKUP')
    return components


def restore_target(install, installation_id):
    if sys.platform == 'linux':
        candidates = (Path('/sys/class/dmi/id/product_uuid'),
                      Path('/sys/firmware/devicetree/base/serial-number'))
        serial = next((path.read_bytes().strip(b'\0\n ') for path in candidates
                       if path.is_file()), b'')
        machine_id = Path('/etc/machine-id').read_bytes().strip()
        require(re.fullmatch(rb'[a-f0-9]{32}', machine_id) is not None,
                'OPS_RESTORE_MACHINE_ID_UNCONFIRMED')
    else:
        hardware = plistlib.loads(install.run(['/usr/sbin/ioreg', '-rd1', '-a',
                                                '-c', 'IOPlatformExpertDevice']))
        serial = hardware[0]['IOPlatformUUID'].encode()
        machine_id = b''
    require(len(serial) >= 8 and set(serial.lower()) - set(b'0f-'),
            'OPS_RESTORE_HOST_ID_UNCONFIRMED')
    identity = b'\0'.join((sys.platform.encode(), serial.lower(), machine_id))
    key = operator_file(sealed_path(install.site['instancePublicKey']))
    return {'installationId': installation_id,
            'hostIdentity': 'sha256:' + hashlib.sha256(identity).hexdigest(),
            'instanceKey': checksum(key)}


def read_restore_target(path):
    if path is None:
        return None
    value = load(operator_file(sealed_path(path)))
    require(isinstance(value, dict) and set(value) == {'installationId', 'hostIdentity', 'instanceKey'}
            and str(UUID(value['installationId'])) == value['installationId']
            and all(re.fullmatch(r'sha256:[a-f0-9]{64}', value[field])
                    for field in ('hostIdentity', 'instanceKey')), 'OPS_RESTORE_TARGET_INVALID')
    return value


def claim_restore(install, receipt):
    directory = Path('/var/lib/allrice-ops' if sys.platform == 'linux' else '/var/db/allrice-ops') / 'restores'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for parent in (directory, directory.parent):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                'OPS_RESTORE_CLAIM_DIRECTORY_INVALID')
    claim = directory / (receipt['operationId'] + '.json')
    body = json.dumps({'root': str(install.root), 'target': receipt['restoreTarget'],
                       'source': receipt['installationId']}, sort_keys=True).encode()
    with tempfile.NamedTemporaryFile(dir=directory, prefix='.claim-') as record:
        record.write(body)
        record.flush()
        os.fsync(record.fileno())
        try:
            os.link(record.name, claim, follow_symlinks=False)
        except FileExistsError:
            require(operator_file(claim, secret=True).read_bytes() == body,
                    'OPS_RESTORE_ALREADY_CLAIMED')
        sync_directory(directory)


def database_keys(env):
    return {name: env[name] for name in ('ALLRICE_MCP_CREDENTIAL_KEY',) if env.get(name)}


def archive_source(install, archive, directory):
    require(directory.is_dir() and directory == directory.resolve(), 'OPS_SNAPSHOT_ROOT_UNKNOWN')
    device = directory.stat().st_dev
    # Verify that a forgotten VM mount, external volume or a substituted link
    # cannot appear in the consistent copy. Account disks are regular images.
    for current, dirs, files in os.walk(directory, followlinks=False):
        for name in dirs + files:
            info = (Path(current) / name).lstat()
            require(info.st_dev == device and (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)),
                    'OPS_SNAPSHOT_MOUNT_OR_SPECIAL_FILE')
    install.run([install.site['tar'], '--sparse', '--format=pax',
                 '-cf', archive, '-C', directory, '.'], limit=86400)


def extract_archive(install, archive, destination):
    # These archives were generated by archive_source. Preserve sparse files
    # and owned hardlinks with the same local tar implementation.
    with tarfile.open(archive) as stream:
        for member in stream:
            path = Path(member.name)
            require(not path.is_absolute() and '..' not in path.parts and
                    (member.isdir() or member.isfile() or member.islnk()),
                    'OPS_BACKUP_ARCHIVE_ENTRY_INVALID')
            if member.islnk():
                target = Path(member.linkname)
                require(not target.is_absolute() and '..' not in target.parts,
                        'OPS_BACKUP_ARCHIVE_LINK_INVALID')
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not any(destination.iterdir()), 'OPS_RESTORE_ROOT_NOT_EMPTY')
    install.run([install.site['tar'], '-xf', archive, '-C', destination],
                limit=86400)


def backup(install, env, release, operation_id, destination, quiet, target_installation):
    target = sealed_path(destination)
    require(target.parent.is_dir() and not target.exists(), 'OPS_BACKUP_DESTINATION_NOT_EMPTY')
    require(not any(target.is_relative_to(location) for location in components(install, env, release).values()),
            'OPS_BACKUP_DESTINATION_INSIDE_DATA')
    stage = Path(tempfile.mkdtemp(dir=target.parent, prefix='.allrice-backup-'))
    with tempfile.TemporaryDirectory(dir=install.state, prefix='sealed-copy-') as temporary:
        scratch = Path(temporary)
        pg_dump = scratch / 'postgres.dump'
        install.run(['pg_dump', '--format=custom', '--no-owner', '--no-privileges',
                     '--file', pg_dump], env=pg_environment(env['DATABASE_URL']), limit=86400)
        for name, path in components(install, env, release).items():
            archive_source(install, scratch / (name + '.tar'), path)
        keys = scratch / 'keys.tar'
        atomic_json(scratch / 'database-keys.json', database_keys(env))
        key_archive = scratch / 'key-payload.tar'
        install.run([install.site['tar'], '--format=pax', '-cf', key_archive, '-C',
                     scratch, 'keys.tar', 'database-keys.json'], limit=86400)
        install.run([install.site['age'], '-r', install.site['backupKeyRecipient'],
                     '-o', stage / 'keys.age', key_archive], limit=86400)
        key_archive.unlink()
        (scratch / 'database-keys.json').unlink()
        keys.unlink()
        payload = scratch / 'payload.tar'
        install.run([install.site['tar'], '--format=pax', '-cf', payload, '-C',
                     scratch, *sorted(path.name for path in scratch.iterdir())], limit=86400)
        install.run([install.site['age'], '-r', install.site['backupRecipient'],
                     '-o', stage / 'data.age', payload], limit=86400)
        for name in ('keys.age', 'data.age'):
            with (stage / name).open('rb') as stream:
                os.fsync(stream.fileno())
    atomic_json(stage / 'snapshot.json', {
        'version': 2, 'kind': 'allrice-backup', 'operationId': operation_id,
        'installationId': release['installation']['installationId'],
        'releaseDigest': release['manifestDigest'], 'host': release['manifest']['target'],
        'createdAt': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'sourceRetired': target_installation is not None,
        **({'restoreTarget': target_installation} if target_installation else {}),
        'workerUid': install.site['workerUid'],
        'runtimeGid': install.site['runtimeGid'],
        'payload': checksum(stage / 'data.age'), 'keys': checksum(stage / 'keys.age'),
        'wake': quiet['wake'],
    })
    sync_directory(stage)
    sync_directory(stage.parent)
    if target_installation:
        # The snapshot remains unsigned until the source launch fence is
        # durable. A crash can then resume signing and delivery from this record.
        retired = {'operationId': operation_id, 'manifestDigest': release['manifestDigest'],
                   'snapshotDigest': checksum(stage / 'snapshot.json'),
                   'restoreTarget': target_installation, 'staging': str(stage), 'destination': str(target)}
        atomic_json(install.retired, retired)
        return publish_retired_backup(install, retired, destination)
    verified = seal_backup(install, stage)
    os.rename(stage, target)
    sync_directory(target.parent)
    return verified


def seal_backup(install, stage, retirement=None):
    args = ['seal-backup', stage, install.site['instancePrivateKey']]
    if retirement is not None:
        args.append(retirement)
    install.control(args)
    verified = install.control(['verify-backup', stage, install.site['instancePublicKey']])
    for name in ('backup.json', 'backup.sig'):
        with (stage / name).open('rb') as stream:
            os.fsync(stream.fileno())
    sync_directory(stage)
    return verified


def publish_retired_backup(install, retired, destination):
    target = sealed_path(destination)
    stage = sealed_path(retired['staging'])
    require(target == sealed_path(retired['destination']) and stage.parent == target.parent
            and stage.name.startswith('.allrice-backup-'), 'OPS_BACKUP_PUBLICATION_TARGET_CHANGED')
    published = target.exists()
    require(published != stage.exists(), 'OPS_BACKUP_PUBLICATION_UNCONFIRMED')
    directory = target if published else stage
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
            'OPS_BACKUP_PUBLICATION_OWNER_CHANGED')
    if published:
        receipt = install.control(['verify-backup', target, install.site['instancePublicKey']])
    else:
        require(load(install.retired) == retired, 'OPS_BACKUP_RETIREMENT_CHANGED')
        # The previous process may have joined the rename before it synced the
        # state directory. Commit that entry before issuing a portable signature.
        sync_directory(install.retired.parent)
        receipt = seal_backup(install, stage, install.retired)
    require(receipt['sourceRetired'] and receipt['operationId'] == retired['operationId']
            and receipt['releaseDigest'] == retired['manifestDigest']
            and receipt['restoreTarget'] == retired['restoreTarget'],
            'OPS_BACKUP_PUBLICATION_RECEIPT_CHANGED')
    if not published:
        os.rename(stage, target)
    sync_directory(target.parent)
    return receipt


def restore_copy(install, path, env, release, wanted):
    path = sealed_path(path)
    receipt = install.control(['verify-backup', path, install.site['backupSourcePublicKey']])
    require(receipt['sourceRetired'] and receipt['releaseDigest'] == release['manifestDigest']
            and receipt['host'] == release['manifest']['target']
            and receipt['workerUid'] == install.site['workerUid']
            and receipt['runtimeGid'] == install.site['runtimeGid']
            and receipt['installationId'] != release['installation']['installationId'],
            'OPS_RESTORE_SOURCE_FENCE_OR_RELEASE_MISMATCH')
    require(receipt['restoreTarget'] == restore_target(install, release['installation']['installationId']),
            'OPS_RESTORE_TARGET_MISMATCH')
    data = components(install, env, release)
    require(all(not path.exists() or not any(path.iterdir()) for path in data.values()),
            'OPS_RESTORE_ROOT_NOT_EMPTY')
    claim_restore(install, receipt)
    with tempfile.TemporaryDirectory(dir=install.state, prefix='restore-copy-') as temporary:
        directory = Path(temporary)
        payload = directory / 'payload.tar'
        keys = directory / 'keys.tar'
        for source, output, identity in [('data', payload, 'backupIdentityFile'),
                                         ('keys', keys, 'backupKeyIdentityFile')]:
            install.run([install.site['age'], '-d', '-i', sealed_path(install.site[identity]),
                         '-o', output, path / (source + '.age')], limit=86400)
        content = directory / 'content'
        key_content = directory / 'key-content'
        extract_archive(install, payload, content)
        extract_archive(install, keys, key_content)
        require(load(key_content / 'database-keys.json') == database_keys(env),
                'OPS_RESTORE_DATABASE_ENCRYPTION_KEY_CHANGED')
        wanted()
        install.run(['pg_restore', '--exit-on-error', '--single-transaction', '--no-owner',
                     '--no-privileges', '-d', pg_environment(env['DATABASE_URL'])['PGDATABASE'],
                     content / 'postgres.dump'], env=pg_environment(env['DATABASE_URL']), limit=86400)
        for name, destination in data.items():
            extract_archive(install, (key_content if name == 'keys' else content) / (name + '.tar'),
                            destination)
    return receipt
