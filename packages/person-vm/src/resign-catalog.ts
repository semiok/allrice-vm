import type { PersonVmBinding } from './contract.ts';
import { assertStoppedResignWebEndpoints } from './web-endpoints.ts';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  assertResignTransition,
  type ResignTransition,
  retainedNodeImageUpgrade,
  retainedReadonlyMounts,
} from './readonly-artifact.ts';

export type ResignMountRecord = Readonly<{
  config: string;
  overrides: string | null;
}>;
const maxConfigBytes = 1024 * 1024;
// Microsandbox v0.7.16's creation guards apply to status updates and
// deletion only. Refuse any other sandbox trigger before writing metadata.
const sandboxTriggerDigests = new Set([
  '9860ab725c3e8674329f1f10d812fe2e5e544c4f5c841f72e9960243f56b2a3c',
  '889f59512ad47ae1d09c2bc1bc412578b5b65afd468e518f229c9a6826de2974',
]);

function incompatible(): never {
  throw Error('vm_resign_native_mounts');
}

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) incompatible();
  return raw as Record<string, unknown>;
}

export function resumableMountRecord(raw: unknown): ResignMountRecord {
  const row = object(raw);
  if (
    typeof row.config !== 'string' ||
    Buffer.byteLength(row.config) > maxConfigBytes ||
    (row.overrides !== null &&
      (typeof row.overrides !== 'string' ||
        Buffer.byteLength(row.overrides) > maxConfigBytes))
  )
    incompatible();
  return { config: row.config, overrides: row.overrides };
}

function configDigest(config: string) {
  return [...createHash('sha256').update(config).digest()];
}

export function replaceResignMounts(
  record: ResignMountRecord,
  previous: unknown,
  next: unknown,
  previousControlsHost: string,
  controlsHost: string,
  replaceSystemDisk = false,
  transition?: ResignTransition,
): ResignMountRecord {
  if (transition) {
    if (replaceSystemDisk) incompatible();
    assertResignTransition(transition, previous, next);
  }
  const config = object(JSON.parse(record.config));
  const oldRef = object(previous);
  const mounts = Array.isArray(config.mounts)
    ? config.mounts.map(object)
    : incompatible();
  let imageFields:
    { image: unknown; manifest_digest: unknown; env: unknown } | undefined;
  let resourceFields: { resources: Record<string, unknown> } | undefined;
  if (oldRef.launch !== undefined) {
    const launch = object(oldRef.launch);
    const image = object(object(config.image).Oci);
    const resources = object(config.resources);
    if (
      image.reference !== launch.imageRef ||
      config.manifest_digest !== launch.imageDigest ||
      resources.memory_mib !== launch.memoryMiB ||
      resources.max_memory_mib !== launch.memoryMiB
    )
      incompatible();
    const target = object(object(next).launch);
    if (target.memoryMiB !== launch.memoryMiB) {
      if (transition !== 'industry-enable' && transition !== 'industry-disable')
        incompatible();
      resourceFields = {
        resources: {
          ...resources,
          memory_mib: target.memoryMiB,
          max_memory_mib: target.memoryMiB,
        },
      };
    }
    if (
      target.imageRef !== launch.imageRef ||
      target.imageDigest !== launch.imageDigest
    ) {
      const upgrade = retainedNodeImageUpgrade(
        launch.imageRef,
        target.imageRef,
      );
      if (!replaceSystemDisk || !upgrade || !Array.isArray(config.env))
        incompatible();
      const rootDisk = object(image.root_disk);
      if (
        rootDisk.kind !== 'flat' ||
        typeof rootDisk.size_mib !== 'number' ||
        !Number.isSafeInteger(rootDisk.size_mib) ||
        rootDisk.size_mib <= 0
      )
        incompatible();
      const versions = config.env
        .map(object)
        .filter(({ key }) => key === 'NODE_VERSION');
      if (versions.length !== 1 || versions[0]?.value !== upgrade.before)
        incompatible();
      imageFields = {
        image: { Oci: { ...image, reference: target.imageRef } },
        manifest_digest: target.imageDigest,
        env: config.env.map((entry) =>
          entry === versions[0]
            ? { ...versions[0], value: upgrade.after }
            : entry,
        ),
      };
    }
  }
  if (replaceSystemDisk !== Boolean(imageFields)) incompatible();
  const oldMounts = retainedReadonlyMounts(previous, previousControlsHost);
  const newMounts = retainedReadonlyMounts(next, controlsHost);
  const sameMounts = (a: unknown[], b: typeof oldMounts) =>
    a.length === b.length &&
    b.every((entry) => a.some((mount) => isDeepStrictEqual(entry, mount)));
  if (!sameMounts(mounts, oldMounts)) incompatible();
  const changed =
    Boolean(imageFields || resourceFields) || !sameMounts(mounts, newMounts);
  const updated = changed
    ? JSON.stringify({
        ...config,
        ...imageFields,
        ...resourceFields,
        mounts: newMounts,
      })
    : record.config;
  if (record.overrides === null) return { config: updated, overrides: null };
  const envelope = object(JSON.parse(record.overrides));
  if (!isDeepStrictEqual(envelope.config_digest, configDigest(record.config)))
    incompatible();
  // v0.7.16 keeps the caller's explicit mount intent separately. Rebinding
  // only the resolved config would invalidate the hash for all overrides.
  const patch = object(envelope.caller_config_overrides);
  const spec = object(patch.spec);
  if (imageFields) {
    const [inherit, explicit] = Array.isArray(spec.env) ? spec.env : [];
    if (
      !isDeepStrictEqual(spec.image, config.image) ||
      inherit !== true ||
      !Array.isArray(explicit) ||
      explicit
        .map(object)
        .some(({ key }) => typeof key !== 'string' || key === 'NODE_VERSION')
    )
      incompatible();
  }
  if (
    spec.mounts !== undefined &&
    (!Array.isArray(spec.mounts) || !sameMounts(spec.mounts, oldMounts))
  )
    incompatible();
  if (
    resourceFields &&
    spec.resources !== undefined &&
    !isDeepStrictEqual(spec.resources, config.resources)
  )
    incompatible();
  if (!changed) return record;
  return {
    config: updated,
    overrides: JSON.stringify({
      ...envelope,
      config_digest: configDigest(updated),
      caller_config_overrides: {
        ...patch,
        spec: {
          ...spec,
          ...(imageFields && { image: imageFields.image }),
          ...(resourceFields && spec.resources !== undefined && resourceFields),
          ...(spec.mounts !== undefined && { mounts: newMounts }),
        },
      },
    }),
  };
}

/** v0.7.16 start uses the persisted catalog and its public modify command
 * has no mount patch. This adapter touches only the selected stopped row's
 * read-only mount references and its caller-override checksum. */
export async function withResignCatalog<T>(
  mount: string,
  name: string,
  writable: boolean,
  operation: (catalog: {
    read(): ResignMountRecord;
    replace(before: ResignMountRecord, after: ResignMountRecord): void;
  }) => T,
): Promise<T> {
  const path = join(mount, 'microsandbox/db/msb.db');
  const [stat, root] = await Promise.all([lstat(path), lstat(mount)]);
  if (
    (await realpath(path)) !== path ||
    !stat.isFile() ||
    stat.dev !== root.dev ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o022) !== 0
  )
    incompatible();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = await lstat(path + suffix).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (
      sidecar &&
      (!sidecar.isFile() ||
        sidecar.dev !== root.dev ||
        sidecar.uid !== stat.uid ||
        sidecar.nlink !== 1 ||
        (sidecar.mode & 0o022) !== 0)
    )
      incompatible();
  }
  const { DatabaseSync } = await import('node:sqlite');
  // The offline mount already excludes native writers. unix-excl keeps the
  // WAL index in memory and reads committed frames on a read-only APFS mount,
  // without creating or updating sidecars on the original image.
  const catalogPath = writable
    ? path
    : pathToFileURL(path).href + '?mode=ro&vfs=unix-excl';
  const db = new DatabaseSync(catalogPath, {
    readOnly: !writable,
    allowExtension: false,
  });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0');
    if (writable) db.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON');
    const assertTriggers = () => {
      if (
        db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='sandbox'",
          )
          .all()
          .some(
            ({ sql }) =>
              typeof sql !== 'string' ||
              !sandboxTriggerDigests.has(
                createHash('sha256').update(sql).digest('hex'),
              ),
          )
      )
        incompatible();
    };
    assertTriggers();
    const readRows =
      db.prepare(`SELECT id,name,config,caller_config_overrides AS overrides,
      status,active_config,network_slot,ephemeral,creation_state FROM sandbox`);
    const read = () => {
      const rows = readRows.all();
      const [selected, duplicate] = rows.filter((row) => row.name === name);
      const alternate = name.endsWith('-web') ? name.slice(0, -4) : null;
      if (
        !selected ||
        duplicate ||
        typeof selected.id !== 'number' ||
        rows.some(
          (row) =>
            (row.name !== name && row.name !== alternate) ||
            row.status !== 'Stopped' ||
            row.active_config !== null ||
            row.creation_state !== null ||
            row.network_slot !== null ||
            row.ephemeral !== 0 ||
            object(JSON.parse(String(row.config))).name !== row.name,
        )
      )
        incompatible();
      return { id: selected.id, ...resumableMountRecord(selected) };
    };
    return operation({
      read() {
        return resumableMountRecord(read());
      },
      replace(before, after) {
        if (!writable) incompatible();
        db.exec('BEGIN IMMEDIATE');
        try {
          const { id, ...current } = read();
          if (!isDeepStrictEqual(current, before)) incompatible();
          assertTriggers();
          if (
            db
              .prepare(
                `UPDATE sandbox SET config=?, caller_config_overrides=?
              WHERE id=? AND name=? AND status='Stopped' AND active_config IS NULL
              AND config=? AND caller_config_overrides IS ?`,
              )
              .run(
                after.config,
                after.overrides,
                id,
                name,
                before.config,
                before.overrides,
              ).changes !== 1
          )
            incompatible();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    });
  } finally {
    db.close();
  }
}

/** Check the backed-up catalog against the source mount table and compute its
 * exact target layout before any inventory is published. */
export async function assertRestorableCatalog(input: {
  mount: string;
  name: string;
  scope: Pick<PersonVmBinding, 'vmId' | 'personId' | 'organizationId'>;
  original: unknown;
  replacement: unknown;
  sourceControls: string;
  targetControls: string;
}) {
  const {
    mount,
    name,
    scope,
    original,
    replacement,
    sourceControls,
    targetControls,
  } = input;
  const record = await withResignCatalog(mount, name, false, (catalog) =>
    catalog.read(),
  );
  const candidate = replaceResignMounts(
    record,
    original,
    replacement,
    sourceControls,
    targetControls,
    false,
    'restore-rebind',
  );
  await assertStoppedResignWebEndpoints(
    join(mount, 'microsandbox'),
    scope,
    name,
    JSON.parse(candidate.config),
  );
}
