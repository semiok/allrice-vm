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
from ops_state import (
    atomic_json, durable_directory, durable_state, load, operator_file, sealed_path, sync_directory,
)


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


def claim_restore(install, authority, operation_id, *, existing=False):
    receipt = authority['receipt']
    directory = Path('/var/lib' if sys.platform == 'linux' else '/var/db').resolve() / 'allrice-ops' / 'restores'
    durable_directory(directory)
    for parent in (directory, directory.parent):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                'OPS_RESTORE_CLAIM_DIRECTORY_INVALID')
    claim = directory / (receipt['operationId'] + '.json')
    body = json.dumps({'root': str(install.root), 'target': authority['restoreTarget'],
                       'source': receipt['installationId'], 'digest': authority['digest'],
                       'operationId': operation_id}, sort_keys=True).encode()
    if existing:
        require(operator_file(claim, secret=True).read_bytes() == body, 'OPS_RESTORE_ALREADY_CLAIMED')
        durable_state(claim)
        return
    with tempfile.NamedTemporaryFile(dir=directory, prefix='.claim-') as record:
        record.write(body)
        record.flush()
        os.fsync(record.fileno())
        try:
            os.link(record.name, claim, follow_symlinks=False)
        except FileExistsError:
            require(operator_file(claim, secret=True).read_bytes() == body,
                    'OPS_RESTORE_ALREADY_CLAIMED')
        durable_state(claim)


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
        **({'accountGuestRuntime': release['installation']['accountGuestRuntime']}
           if 'accountGuestRuntime' in release['installation'] else {}),
        'createdAt': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'sourceRetired': target_installation is not None,
        **({'restoreTarget': target_installation} if target_installation else {}),
        'workerUid': install.site['workerUid'],
        'runtimeGid': install.site['runtimeGid'],
        'payload': checksum(stage / 'data.age'), 'keys': checksum(stage / 'keys.age'),
        'wake': quiet['wake'],
        'layout': release['layout'],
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


def authorize_restore(install, path, grant, release):
    path = sealed_path(path)
    source_key = operator_file(sealed_path(install.site['backupSourcePublicKey']))
    args = ['authorize-restore', path, source_key]
    if grant:
        args += [sealed_path(grant), operator_file(sealed_path(install.site['disasterRecoveryPublicKey']))]
    authority = install.control(args)
    receipt = authority['receipt']
    require(receipt['releaseDigest'] == release['manifestDigest']
            and receipt['host'] == release['manifest']['target']
            and receipt['workerUid'] == install.site['workerUid']
            and receipt['runtimeGid'] == install.site['runtimeGid']
            and receipt['installationId'] != release['installation']['installationId'],
            'OPS_RESTORE_RELEASE_OR_INSTALLATION_MISMATCH')
    require(authority['restoreTarget'] == restore_target(install, release['installation']['installationId']),
            'OPS_RESTORE_TARGET_MISMATCH')
    return authority


def database_admin_environment(install, env):
    target = pg_environment(env['DATABASE_URL'])
    admin_path = operator_file(sealed_path(install.site['databaseAdminUrlFile']), secret=True)
    admin = pg_environment(admin_path.read_text().strip(), maintenance=True)
    require((target['PGHOST'], target['PGPORT']) == (admin['PGHOST'], admin['PGPORT']),
            'OPS_DATABASE_ADMIN_TARGET_CHANGED')
    return target, {**admin, 'PGDATABASE': 'postgres'}


def restore_archive(install, dump, scratch):
    # Only the operator provisions extensions. The dump's SQL will run under
    # the application role, including schemas, rows, and the commit marker.
    allowed = {'vector', 'pg_trgm'}
    extensions = {}
    retained = []
    comments = set()
    archive_list = install.run(['pg_restore', '--list', dump]).decode()
    for line in archive_list.splitlines():
        extension = re.fullmatch(r'\d+; \d+ \d+ EXTENSION - (\S+)\s*', line)
        comment = re.fullmatch(r'\d+; \d+ \d+ COMMENT - EXTENSION (\S+)\s*', line)
        if extension:
            name = extension[1]
            require(name in allowed and name not in extensions, 'OPS_RESTORE_EXTENSION_UNSUPPORTED')
            extensions[name] = line
        elif comment:
            comments.add(comment[1])
        else:
            retained.append(line)
    require(comments <= extensions.keys(), 'OPS_RESTORE_EXTENSION_UNSUPPORTED')
    selected = scratch / 'postgres-objects.list'
    selected.write_text('\n'.join(retained) + '\n')
    if extensions:
        definitions = scratch / 'postgres-extensions.list'
        definitions.write_text('\n'.join(extensions.values()) + '\n')
        ddl = install.run(['pg_restore', '--no-owner', '--no-privileges',
                           '--use-list', definitions, '--file', '-', dump]).decode()
        emitted = re.findall(r'^CREATE EXTENSION[^\n]*$', ddl, re.MULTILINE)
        require(sorted(emitted) == [
            f'CREATE EXTENSION IF NOT EXISTS {name} WITH SCHEMA public;'
            for name in sorted(extensions)
        ], 'OPS_RESTORE_EXTENSION_SCHEMA_UNSUPPORTED')
    return selected, sorted(extensions)


def restore_database(install, env, dump, scratch, operation_id, digest):
    target, admin = database_admin_environment(install, env)
    name = target['PGDATABASE']
    stage = 'allrice_restore_' + UUID(operation_id).hex
    marker = 'allrice restore ' + operation_id + ' ' + digest
    require(stage != name, 'OPS_RESTORE_DATABASE_TARGET_INVALID')
    psql = ['psql', '-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1']

    def lookup(database):
        result = install.run([*psql, '-v', 'database=' + database], env=admin, stdin=b"""
            select json_build_object('owner',pg_get_userbyid(datdba),'marker',shobj_description(oid,'pg_database'))
            from pg_database where datname=:'database';
        """).strip()
        return json.loads(result) if result else None

    def marked(record):
        return record == {'owner': target['PGUSER'], 'marker': marker}

    final = lookup(name)
    if final:
        require(marked(final) and lookup(stage) is None, 'OPS_RESTORE_DATABASE_EXISTS')
        return
    require(dump is not None, 'OPS_RESTORE_DATABASE_COMMIT_UNCONFIRMED')
    found = lookup(stage)
    if not found:
        install.run(['createdb', '--maintenance-db', 'postgres', '--template', 'template0',
                     '--owner', target['PGUSER'], '--', stage], env=admin)
        found = lookup(stage)
    require(found and found['owner'] == target['PGUSER'] and found['marker'] in (None, marker),
            'OPS_RESTORE_STAGING_DATABASE_CHANGED')
    if not marked(found):
        require(dump is not None, 'OPS_RESTORE_DATABASE_DUMP_REQUIRED')
        selected, extensions = restore_archive(install, dump, scratch)
        if extensions:
            commands = '\n'.join(
                f'CREATE EXTENSION IF NOT EXISTS "{name}" WITH SCHEMA public;'
                for name in extensions
            )
            install.run([*psql, '--single-transaction', '-f', '-'],
                        env={**admin, 'PGDATABASE': stage}, stdin=commands.encode())
            observed = install.run([*psql, '-c',
                "select extname from pg_extension where extnamespace='public'::regnamespace order by extname"
            ], env={**admin, 'PGDATABASE': stage}).decode().splitlines()
            require(observed == extensions, 'OPS_RESTORE_EXTENSION_SCHEMA_UNSUPPORTED')
        commands = scratch / 'postgres.sql'
        install.run(['pg_restore', '--exit-on-error', '--no-owner', '--no-privileges',
                     '--use-list', selected, '--file', commands, dump], limit=86400)
        # The dump and this ownership marker commit in the same transaction.
        # The final database name is published only after that exact commit.
        install.run([*psql, '--single-transaction', '-f', commands,
                     '-c', f"COMMENT ON DATABASE {stage} IS '{marker}'"],
                    env={**target, 'PGDATABASE': stage}, capture=False, limit=86400)
    require(marked(lookup(stage)), 'OPS_RESTORE_DATABASE_COMMIT_UNCONFIRMED')
    install.run([*psql, '-v', 'stage=' + stage, '-v', 'target=' + name], env=admin,
                stdin=b'alter database :"stage" rename to :"target";\n')
    require(marked(lookup(name)), 'OPS_RESTORE_DATABASE_COMMIT_UNCONFIRMED')


def entry_identity(path, device=None):
    info = path.lstat()
    require((stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
            and (device is None or info.st_dev == device), 'OPS_RESTORE_PATH_CHANGED')
    return info.st_ino


def volume_identity(install, path):
    if sys.platform == 'darwin':
        rows = install.run(['/bin/df', '-P', path]).decode().splitlines()
        require(len(rows) == 2, 'OPS_RESTORE_VOLUME_UNKNOWN')
        device = rows[1].split()[0]
        value = plistlib.loads(install.run(['/usr/sbin/diskutil', 'info', '-plist', device]))
        volume = value.get('VolumeUUID')
    else:
        value = json.loads(install.run(['findmnt', '--json', '--target', path, '--output', 'UUID']))
        rows = value.get('filesystems', [])
        volume = rows[0].get('uuid') if len(rows) == 1 else None
    require(isinstance(volume, str) and UUID(volume).int != 0, 'OPS_RESTORE_VOLUME_UNKNOWN')
    return volume.lower()


def component_record(install, destination, path):
    record = load(operator_file(path, secret=True))
    require(record['path'] == str(destination) and record['root'] ==
            [volume_identity(install, destination), entry_identity(destination)],
            'OPS_RESTORE_COMPONENT_REPLACED')
    durable_state(path)
    return record


def durable_tree(path):
    for entry in path.iterdir():
        if entry.is_dir():
            durable_tree(entry)
        else:
            with entry.open('rb') as file:
                os.fsync(file.fileno())
    sync_directory(path)


def copy_component(install, archive, destination, journal, operation_id, name):
    durable_directory(destination)
    root_identity = [volume_identity(install, destination), entry_identity(destination)]
    device = destination.stat().st_dev
    stage = destination / ('.allrice-restore-' + operation_id)
    record_path = journal / (name + '.json')
    if record_path.exists():
        record = component_record(install, destination, record_path)
    else:
        require(archive is not None and all(path == stage for path in destination.iterdir()),
                'OPS_RESTORE_ROOT_NOT_EMPTY')
        stage.mkdir(mode=0o700, exist_ok=True)
        info = stage.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                'OPS_RESTORE_STAGE_INVALID')
        files = stage / 'files'
        if files.exists():
            # Only this operation's private, unpublished extraction is retried.
            shutil.rmtree(files)
        extract_archive(install, archive, files)
        require(not any(path == files / stage.name for path in files.iterdir()),
                'OPS_RESTORE_STAGE_NAME_COLLISION')
        durable_tree(files)
        sync_directory(stage)
        sync_directory(destination)
        mode = files.stat()
        record = {
            'path': str(destination), 'root': root_identity,
            'owner': [mode.st_uid, mode.st_gid, stat.S_IMODE(mode.st_mode)],
            'entries': {entry.name: entry_identity(entry, device) for entry in files.iterdir()},
        }
        atomic_json(record_path, record)
    files = stage / 'files'
    require(all(path == stage or path.name in record['entries'] for path in destination.iterdir()),
            'OPS_RESTORE_UNACCOUNTED_FILE')
    for name, expected in record['entries'].items():
        entry = destination / name
        staged = files / name
        if not entry.exists():
            require(entry_identity(staged, device) == expected, 'OPS_RESTORE_STAGED_FILE_CHANGED')
            os.rename(staged, entry)
        require(not staged.exists() and entry_identity(entry, device) == expected,
                'OPS_RESTORE_COMPONENT_REPLACED')
    os.chown(destination, *record['owner'][:2])
    destination.chmod(record['owner'][2])
    sync_directory(destination)
    if files.exists():
        sync_directory(files)
        files.rmdir()
        sync_directory(stage)
    if stage.exists():
        stage.rmdir()
    sync_directory(destination)


def restore_copy(install, source, env, release, authority, operation_id, journal):
    complete = journal / 'copy-complete.json'
    if complete.exists():
        verify_restored_copy(install, env, release, authority, operation_id, journal)
        return
    identities = {name: operator_file(sealed_path(install.site[key]), secret=True)
                  for name, key in [('data', 'backupIdentityFile'), ('keys', 'backupKeyIdentityFile')]}
    claim_restore(install, authority, operation_id)
    data = components(install, env, release)
    scratch = journal / 'copy'
    if scratch.exists():
        # The installation lock is inherited by copy subprocesses. These
        # plaintext copies are private and solely owned by this transaction.
        shutil.rmtree(scratch)
    scratch.mkdir(mode=0o700)
    try:
        for name, identity in identities.items():
            envelope = scratch / (name + '.age')
            shutil.copyfile(sealed_path(source) / envelope.name, envelope)
            require(checksum(envelope) == authority['receipt']['payload' if name == 'data' else 'keys'],
                    'OPS_RESTORE_BACKUP_CHANGED')
            archive = scratch / (name + '.tar')
            install.run([install.site['age'], '-d', '-i', identity,
                         '-o', archive, envelope], limit=86400)
            envelope.unlink()
            extract_archive(install, archive, scratch / name)
            archive.unlink()
        require(load(scratch / 'keys/database-keys.json') == database_keys(env),
                'OPS_RESTORE_DATABASE_ENCRYPTION_KEY_CHANGED')
        restore_database(install, env, scratch / 'data/postgres.dump', scratch,
                         operation_id, authority['digest'])
        for name, destination in data.items():
            archive = scratch / ('keys' if name == 'keys' else 'data') / (name + '.tar')
            copy_component(install, archive, destination, journal, operation_id, name)
        atomic_json(complete, authority)
    finally:
        shutil.rmtree(scratch)


def verify_restored_copy(install, env, release, authority, operation_id, journal, *, admission_open=False):
    claim_restore(install, authority, operation_id, existing=True)
    complete = journal / 'copy-complete.json'
    require(load(operator_file(complete, secret=True)) == authority, 'OPS_RESTORE_SOURCE_CHANGED')
    durable_state(complete)
    restore_database(install, env, None, journal, operation_id, authority['digest'])
    for name, destination in components(install, env, release).items():
        record = component_record(install, destination, journal / (name + '.json'))
        if admission_open:
            continue
        current = {entry.name for entry in destination.iterdir()}
        # A rebind may still own its exact private mount following interruption.
        if name == 'disks':
            mine = re.compile(r'\.resign-' + re.escape(operation_id) + r'-[a-f0-9-]{36}')
            current = {entry for entry in current if not mine.fullmatch(entry)}
        require(current == set(record['entries']), 'OPS_RESTORE_UNACCOUNTED_FILE')
        device = destination.stat().st_dev
        for entry, expected in record['entries'].items():
            require(entry_identity(destination / entry, device) == expected,
                    'OPS_RESTORE_COMPONENT_REPLACED')
