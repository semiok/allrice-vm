import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { retainedReadonlyMounts } from './readonly-artifact.ts';
import {
  createPersonVmResignSwitchover,
  type PersonVmResignRequest,
} from './resign-switchover.ts';

const roots: string[] = [];
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'resign-unit-')));
  roots.push(root);
  const scope = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
  };
  const nativeName = 'allrice-' + scope.vmId;
  const operationId = randomUUID();
  const dir = join(root, 'microsandbox');
  const path = join(dir, 'allrice-readonly-dsh.json');
  const backup = join(dir, '.allrice-dsh-resign-' + operationId + '.json');
  const dbPath = join(dir, 'db/msb.db');
  const endpointPath = join(dir, 'allrice-native-web-endpoints.json');
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  function reference(label: string) {
    const artifactSha256 = digest(label);
    return {
      version: 2,
      vmId: scope.vmId,
      personId: scope.personId,
      artifactSha256,
      descriptorSha256: digest(label + 'descriptor'),
      sealedManifestSha256: digest(label + 'descriptor'),
      treeSha256: digest(label + 'tree'),
      manifestSha256: digest(label + 'manifest'),
      hostDirectory: join(root, artifactSha256, 'public'),
      descriptorPath: join(root, artifactSha256, 'descriptor.json'),
      guestDirectory: '/opt/allrice/dsh/' + artifactSha256,
    };
  }
  const old = reference('old');
  const next = reference('new');
  const raw = Buffer.from(JSON.stringify(old, null, 2) + '\n');
  await writeFile(path, raw, { mode: 0o600 });
  const endpointManifest = {
    ...scope,
    version: 2,
    endpoints: [],
    digest:
      'sha256:' +
      digest(
        JSON.stringify({
          personId: scope.personId,
          organizationId: scope.organizationId,
          entries: [],
        }),
      ),
    slots: [{ hostPort: 32822, guestPort: 32823 }],
  };
  await writeFile(endpointPath, JSON.stringify(endpointManifest), {
    mode: 0o600,
  });
  const config = JSON.stringify({
    name: nativeName,
    network: {
      ports: [
        {
          host_bind: '127.0.0.1',
          host_port: 32822,
          guest_port: 32823,
          protocol: 'tcp',
        },
      ],
      policy: {
        default_ingress: 'deny',
        rules: [
          {
            direction: 'ingress',
            action: 'allow',
            destination: { cidr: '127.0.0.1/32' },
            protocols: ['tcp'],
            ports: [{ start: 32823, end: 32823 }],
          },
        ],
      },
    },
    mounts: retainedReadonlyMounts(old),
    untouched: { ports: [8888], image: 'retained' },
  });
  const overrides = JSON.stringify({
    config_digest: [...createHash('sha256').update(config).digest()],
    caller_config_overrides: {
      spec: { mounts: retainedReadonlyMounts(old), labels: { owned: 'true' } },
    },
  });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE sandbox(id integer primary key,name text,config text,
      caller_config_overrides text,status text,active_config text,network_slot integer,ephemeral integer,creation_state text)`);
    db.prepare(
      "INSERT INTO sandbox VALUES(1,?,?,?,'Stopped',NULL,NULL,0,NULL)",
    ).run(nativeName, config, overrides);
  } finally {
    db.close();
  }
  const readCatalog = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          'SELECT config, caller_config_overrides AS overrides FROM sandbox',
        )
        .get();
    } finally {
      db.close();
    }
  };
  const image = { device: '9', inode: '42' };
  const backing = { volumeUuid: randomUUID(), inode: image.inode };
  let stopped = true;
  let storageDigest = 'storage digest';
  let workDigest = 'work digest';
  let mounted = false;
  let writableMounts = 0;
  const runner = createPersonVmResignSwitchover({
    async withResignMount(disk, id, write, _signal, work) {
      expect([disk.vmId, id]).toEqual([scope.vmId, operationId]);
      if (mounted) throw Error('occupied mount');
      if (write) writableMounts++;
      mounted = true;
      try {
        return await work(root, image, backing);
      } finally {
        mounted = false;
      }
    },
  });
  const request: PersonVmResignRequest = {
    scope,
    originalDigest: 'sha256:' + digest(raw),
    imageInode: image.inode,
    tier: 'warm',
    phase: 'stopped',
    operationId,
    signal: new AbortController().signal,
    async assertStopped() {
      if (!stopped) throw Error('writer open');
    },
    async readNativeName() {
      return nativeName;
    },
    async readStorage() {
      return { storageDigest, workDigest };
    },
    original: {
      controlsHost: '',
      async verify(value) {
        expect(value).toEqual(old);
      },
    },
    candidate: {
      controlsHost: '',
      async prepare() {
        return next;
      },
      async verify(value) {
        expect(value).toEqual(next);
      },
    },
  };
  return {
    runner,
    request,
    path,
    raw,
    next,
    backup,
    endpointPath,
    replaceCatalog(nextConfig: string, nextOverrides: string | null) {
      const catalog = new DatabaseSync(dbPath);
      try {
        catalog
          .prepare('UPDATE sandbox SET config=?, caller_config_overrides=?')
          .run(nextConfig, nextOverrides);
      } finally {
        catalog.close();
      }
    },
    changeWork: () => {
      workDigest = 'changed outside native storage';
    },
    config,
    overrides,
    readCatalog,
    setStopped: (value: boolean) => {
      stopped = value;
    },
    changeStorage: () => {
      storageDigest = 'changed';
    },
    writableMounts: () => writableMounts,
    mounted: () => mounted,
  };
}

it('keeps the original receipt through an idempotent reapply and restores its bytes and saved mount intent', async () => {
  const f = await setup();
  expect(await f.runner.prepare(f.request)).toMatchObject({
    status: 'original',
  });
  expect(f.writableMounts()).toBe(0);
  await expect(f.runner.apply(f.request)).resolves.toMatchObject({
    status: 'applied',
  });
  const receipt = await readFile(f.backup);
  expect(JSON.parse(await readFile(f.path, 'utf8'))).toEqual(f.next);
  const row = f.readCatalog();
  const config = JSON.parse(String(row?.config));
  expect(config.mounts).toEqual(retainedReadonlyMounts(f.next));
  expect(config.untouched).toEqual({ ports: [8888], image: 'retained' });
  const overrides = JSON.parse(String(row?.overrides));
  expect(overrides.config_digest).toEqual([
    ...createHash('sha256').update(String(row?.config)).digest(),
  ]);
  expect(overrides.caller_config_overrides.spec.labels).toEqual({
    owned: 'true',
  });
  await f.runner.apply(f.request);
  expect(await readFile(f.backup)).toEqual(receipt);
  for (let retry = 0; retry < 2; retry++)
    await expect(f.runner.rollback(f.request)).resolves.toMatchObject({
      status: 'original',
    });
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toMatchObject({
    config: f.config,
    overrides: f.overrides,
  });
  expect(f.mounted()).toBe(false);
});

it('recovers after the catalog commits and the seal rename is interrupted', async () => {
  const f = await setup();
  const request = {
    ...f.request,
    async assertStopped() {
      if (f.readCatalog()?.config !== f.config)
        throw Error('release process interrupted');
    },
  };
  await expect(f.runner.apply(request)).rejects.toThrow(
    'release process interrupted',
  );
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.mounted()).toBe(false);
  await expect(f.runner.inspect(f.request)).resolves.toMatchObject({
    status: 'interrupted',
  });
  await f.runner.rollback(f.request);
  expect(await readFile(f.path)).toEqual(f.raw);
  expect(f.readCatalog()).toMatchObject({
    config: f.config,
    overrides: f.overrides,
  });
});

it('rejects an unauthorized write and refuses to restore over changed retained storage', async () => {
  const f = await setup();
  f.setStopped(false);
  await expect(f.runner.apply(f.request)).rejects.toThrow('writer open');
  expect(f.writableMounts()).toBe(0);
  f.setStopped(true);
  await expect(
    f.runner.apply({
      ...f.request,
      imageInode: '777',
    }),
  ).rejects.toThrow('vm_resign_image_identity');
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
  await f.runner.apply(f.request);
  const applied = await readFile(f.path);
  f.changeStorage();
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_storage_changed',
  );
  expect(await readFile(f.path)).toEqual(applied);
  expect(f.mounted()).toBe(false);
});

it('requires the unchanged original catalog and its caller override checksum even without a receipt', async () => {
  const f = await setup();
  f.replaceCatalog(f.config, '{"config_digest":[]}');
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_native_mounts',
  );
  const tampered = JSON.parse(f.config);
  tampered.mounts[0].host = '/wrong/source';
  f.replaceCatalog(JSON.stringify(tampered), null);
  await expect(f.runner.rollback(f.request)).rejects.toThrow(
    'vm_resign_native_mounts',
  );
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
});

it.each(['missing', 'port', 'ingress'] as const)(
  'refuses a volume with %s retained Web endpoint proof before writable attachment',
  async (fault) => {
    const f = await setup();
    const config = JSON.parse(f.config);
    if (fault === 'missing') await rm(f.endpointPath);
    if (fault === 'port') config.network.ports[0].host_port++;
    if (fault === 'ingress') config.network.policy.rules = [];
    f.replaceCatalog(JSON.stringify(config), null);
    await expect(f.runner.apply(f.request)).rejects.toThrow();
    expect(f.writableMounts()).toBe(0);
    expect(await readFile(f.path)).toEqual(f.raw);
  },
);

it('rolls back an unchanged native journal after the guest updated other filesystem bytes', async () => {
  const f = await setup();
  await f.runner.apply(f.request);
  f.changeWork();
  await expect(f.runner.rollback(f.request)).resolves.toMatchObject({
    status: 'original',
  });
  expect(await readFile(f.path)).toEqual(f.raw);
});

it('confirms an untouched original without comparing live journals to a pre-stop capture', async () => {
  const f = await setup();
  const request = {
    ...f.request,
    async readStorage(): Promise<never> {
      throw Error('pre-stop capture is stale');
    },
  };
  await expect(f.runner.inspectOriginal(request)).resolves.toMatchObject({
    status: 'original',
  });
  await writeFile(f.backup + '.seal.tmp', 'interrupted');
  await expect(f.runner.inspectOriginal(request)).rejects.toThrow(
    'vm_resign_unexpected_receipt',
  );
  expect(f.writableMounts()).toBe(0);
  expect(await readFile(f.path)).toEqual(f.raw);
});

it('rejects a non-UUID operation before reaching the mount adapter', async () => {
  const f = await setup();
  await expect(
    f.runner.inspectOriginal({ ...f.request, operationId: '../other' }),
  ).rejects.toThrow('vm_resign_operation_id');
  expect(f.writableMounts()).toBe(0);
});
