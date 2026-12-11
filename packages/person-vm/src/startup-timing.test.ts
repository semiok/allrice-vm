import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedPublicImageCache } from './image-cache.ts';
import {
  MicrosandboxPersonVm,
  type PublicImageCacheVerifyLogEvent,
} from './microsandbox.ts';
import {
  bootstrapMicrosandbox,
  microsandboxWebProbes,
  stageAccountWebFiles,
} from './microsandbox-bootstrap.ts';
import type {
  PersonVmMemoryGuestPlan,
  PersonVmStartingScope,
} from './guest-bootstrap.ts';
import { PersonVmError } from './contract.ts';
import { PersonVmService } from './person-vm.ts';
import {
  PERSON_VM_DISJOINT_START_PHASES,
  createPersonVmStartupTimingScope,
  emitPersonVmStartupTiming,
  hasActivePersonVmStartupTiming,
  measurePersonVmStartupTiming,
  measurePersonVmStartupTimingExcluded,
  readActivePersonVmStartupTimingTotal,
  withPersonVmStartupTiming,
  withoutPersonVmStartupTiming,
  type PersonVmStartupTimingEvent,
} from './startup-timing.ts';
import { context, harness, MemoryStore, signal } from './test-support.ts';

const dirs: string[] = [];
async function makeWritableTree(path: string) {
  let stats;
  try {
    stats = await lstat(path);
  } catch {
    return;
  }
  if (!stats.isDirectory()) return;
  await chmod(path, 0o700);
  for (const name of await readdir(path))
    await makeWritableTree(join(path, name));
}
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map(async (dir) => {
      await makeWritableTree(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function tempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe('person-vm startup timing helpers', () => {
  it('isolates concurrent cold starts and detaches background loops', async () => {
    const eventsA: PersonVmStartupTimingEvent[] = [];
    const eventsB: PersonVmStartupTimingEvent[] = [];
    const backgroundEvents: PersonVmStartupTimingEvent[] = [];

    await Promise.all([
      withPersonVmStartupTiming(
        (event) => eventsA.push(event),
        async () => {
          await measurePersonVmStartupTiming(
            () => delay(10),
            (durationMs) => ({ phase: 'attach', durationMs }),
          );
          await withoutPersonVmStartupTiming(async () => {
            emitPersonVmStartupTiming({ phase: 'check', durationMs: 999 });
          });
          emitPersonVmStartupTiming({ phase: 'acquire' }, (event) =>
            backgroundEvents.push(event),
          );
        },
      ),
      withPersonVmStartupTiming(
        (event) => eventsB.push(event),
        async () => {
          await measurePersonVmStartupTiming(
            () => delay(15),
            (durationMs) => ({ phase: 'msbCreate', durationMs }),
          );
        },
      ),
    ]);

    expect(eventsA.map((event) => event.phase)).toEqual(['attach', 'acquire']);
    expect(eventsB.map((event) => event.phase)).toEqual(['msbCreate']);
    expect(backgroundEvents).toEqual([{ phase: 'acquire' }]);
  });

  it('subtracts nested excluded phases without double-counting and deduplicates observers', async () => {
    const recorded: PersonVmStartupTimingEvent[] = [];
    const observer = (event: PersonVmStartupTimingEvent) => {
      recorded.push(event);
    };

    const startedAt = performance.now();
    const value = await withPersonVmStartupTiming(observer, () =>
      measurePersonVmStartupTimingExcluded(
        async () => {
          await delay(10);
          await measurePersonVmStartupTiming(
            () => delay(80),
            (durationMs) => ({ phase: 'stage', durationMs, fileCount: 4 }),
            observer,
          );
          await delay(10);
          return 'ok';
        },
        ['stage'],
        (durationMs) => ({ phase: 'launchPrep', durationMs }),
        observer,
      ),
    );
    const totalWallMs = performance.now() - startedAt;

    expect(value).toBe('ok');
    expect(recorded).toHaveLength(2);
    const stage = recorded.find((event) => event.phase === 'stage');
    const launchPrep = recorded.find((event) => event.phase === 'launchPrep');
    expect(stage).toMatchObject({ phase: 'stage', fileCount: 4 });
    expect(launchPrep?.phase).toBe('launchPrep');
    if (stage?.phase === 'stage' && launchPrep?.phase === 'launchPrep') {
      expect(stage.durationMs).toBeGreaterThanOrEqual(70);
      expect(launchPrep.durationMs).toBeGreaterThanOrEqual(15);
      // Without subtraction, launchPrep would be ~100ms (> stage.durationMs).
      expect(launchPrep.durationMs).toBeLessThan(stage.durationMs);
      expect(
        Math.abs(launchPrep.durationMs + stage.durationMs - totalWallMs),
      ).toBeLessThanOrEqual(25);
    }
  });

  it('severs closable scopes and excluded frames so late async children cannot emit or retain ancestors', async () => {
    const ownerEvents: PersonVmStartupTimingEvent[] = [];
    const explicitEvents: PersonVmStartupTimingEvent[] = [];
    const freshScopeEvents: PersonVmStartupTimingEvent[] = [];
    const scope = createPersonVmStartupTimingScope((event) =>
      ownerEvents.push(event),
    );

    let lateScopeChild!: Promise<void>;
    let lateExcludedChild!: Promise<void>;
    let childActiveAfterScopeClose = true;
    let childTotalAfterScopeClose = -1;
    let excludedChildActiveAfterExit = true;

    await scope.run(async () => {
      expect(hasActivePersonVmStartupTiming()).toBe(true);
      emitPersonVmStartupTiming({ phase: 'attach', durationMs: 12 });
      expect(
        readActivePersonVmStartupTimingTotal(PERSON_VM_DISJOINT_START_PHASES),
      ).toBe(12);

      lateScopeChild = delay(45).then(async () => {
        childActiveAfterScopeClose = hasActivePersonVmStartupTiming();
        childTotalAfterScopeClose = readActivePersonVmStartupTimingTotal(
          PERSON_VM_DISJOINT_START_PHASES,
        );
        emitPersonVmStartupTiming(
          { phase: 'guestAuth', durationMs: 4_000 },
          (event) => explicitEvents.push(event),
        );
        // A brand-new scope started later from a detached long-lived resource
        // must still work cleanly without inheriting the closed frame.
        await withPersonVmStartupTiming(
          (event) => freshScopeEvents.push(event),
          async () => {
            emitPersonVmStartupTiming({ phase: 'check', durationMs: 7 });
          },
        );
      });

      await measurePersonVmStartupTimingExcluded(
        async () => {
          lateExcludedChild = delay(35).then(() => {
            excludedChildActiveAfterExit = hasActivePersonVmStartupTiming();
            emitPersonVmStartupTiming(
              { phase: 'guestAuth', durationMs: 3_500 },
              (event) => explicitEvents.push(event),
            );
          });
          await delay(5);
        },
        ['dispatch'],
        (durationMs) => ({ phase: 'guestReadyWait', durationMs }),
      );
    });
    scope.close();

    // Post-close run() must not re-attach to the closed observer.
    await scope.run(async () => {
      emitPersonVmStartupTiming({ phase: 'bind', durationMs: 99 });
    });

    await Promise.all([lateScopeChild, lateExcludedChild]);

    expect(childActiveAfterScopeClose).toBe(false);
    expect(childTotalAfterScopeClose).toBe(0);
    expect(excludedChildActiveAfterExit).toBe(false);
    expect(ownerEvents.map((event) => event.phase)).toEqual([
      'attach',
      'guestReadyWait',
    ]);
    expect(explicitEvents).toEqual([]);
    expect(freshScopeEvents).toEqual([{ phase: 'check', durationMs: 7 }]);
  });

  it('never alters return values or business errors when callbacks throw or are absent', async () => {
    const throwing = () => {
      throw new Error('observer explosion');
    };

    await expect(
      measurePersonVmStartupTiming(
        async () => 'plain-value',
        (durationMs) => ({ phase: 'attach', durationMs }),
      ),
    ).resolves.toBe('plain-value');

    await expect(
      withPersonVmStartupTiming(throwing, () =>
        measurePersonVmStartupTiming(
          async () => 'still-ok',
          (durationMs) => ({ phase: 'attach', durationMs }),
          throwing,
        ),
      ),
    ).resolves.toBe('still-ok');

    const businessError = new Error('real-business-failure');
    await expect(
      withPersonVmStartupTiming(throwing, () =>
        measurePersonVmStartupTimingExcluded(
          async () => {
            emitPersonVmStartupTiming(
              { phase: 'attest', durationMs: 5, stage: 'host-start' },
              throwing,
            );
            throw businessError;
          },
          ['attest'],
          (durationMs) => ({ phase: 'launchPrep', durationMs }),
          throwing,
        ),
      ),
    ).rejects.toBe(businessError);
  });
});

describe('person-vm bootstrap, staging, and service timing integration', () => {
  it('emits bootstrap, stage (with fileCount), and guestAuth without affecting behavior even if callback throws', async () => {
    const root = await tempDir('person-vm-timing-');
    const binding = {
      vmId: randomUUID(),
      instanceId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      leaseEpoch: 1,
    };
    const name = `allrice-${binding.vmId}`;
    const scope: PersonVmStartingScope = {
      binding,
      signal: new AbortController().signal,
      assertCurrent: vi.fn(async () => {}),
    };
    const nonce = randomUUID();
    const origin = 'http://127.0.0.1:32199/';
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === 'cp') return '';
      if (args[0] === 'exec' && args.includes('--detach')) return 'job_1';
      if (args[0] === 'wait')
        return JSON.stringify({ code: 0, success: true, timed_out: false });
      if (args[0] === 'exec') {
        return JSON.stringify({
          v: 1,
          nonce,
          authenticatedUrl: `${origin}?token=${'a'.repeat(43)}`,
        });
      }
      throw Error(`unexpected command: ${args.join(' ')}`);
    });
    const plan: PersonVmMemoryGuestPlan = {
      files: [
        { path: '/work/init.cjs', contents: '', mode: 0o600 },
        { path: '/work/launcher', contents: '', mode: 0o700 },
      ],
      initialize: { executable: 'node', args: ['/work/init.cjs'] },
      launcher: '/work/launcher',
      env: {},
    };
    const files = [
      {
        path: '/var/lib/allrice/host-private/dsh/a.json',
        contents: '{}',
        mode: 0o600,
      },
      {
        path: '/var/lib/allrice/host-private/dsh/b.json',
        contents: '{}',
        mode: 0o600,
      },
      {
        path: '/var/lib/allrice/host-private/dsh/c.json',
        contents: '{}',
        mode: 0o600,
      },
    ];

    const recorded: PersonVmStartupTimingEvent[] = [];
    const onStartupTiming = (event: PersonVmStartupTimingEvent) => {
      recorded.push(event);
    };

    const boot = await bootstrapMicrosandbox({
      scope,
      plan,
      stagingRoot: root,
      name,
      cleanupTimeoutMs: 2_000,
      command,
      onStartupTiming,
    });
    await stageAccountWebFiles({
      scope,
      name,
      command,
      cleanupTimeoutMs: 2_000,
      stagingRoot: root,
      files,
      onStartupTiming,
    });
    const auth = await boot.readNativeWebAuth!({
      dshHome: '/work/dsh',
      origin,
      nonce,
      timeoutMs: 2_000,
    });
    expect(auth.authenticatedUrl).toContain('token=');

    expect(recorded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: 'bootstrap',
          durationMs: expect.any(Number),
        }),
        expect.objectContaining({
          phase: 'stage',
          fileCount: 3,
          durationMs: expect.any(Number),
        }),
        expect.objectContaining({
          phase: 'guestAuth',
          durationMs: expect.any(Number),
        }),
      ]),
    );
    expect(JSON.stringify(recorded)).not.toContain('a'.repeat(43));
    expect(JSON.stringify(recorded)).not.toContain(binding.personId);

    // Throwing callback must leave staging and auth probe behavior identical.
    const throwing = () => {
      throw new Error('boom');
    };
    await expect(
      stageAccountWebFiles({
        scope,
        name,
        command,
        cleanupTimeoutMs: 2_000,
        stagingRoot: root,
        files,
        onStartupTiming: throwing,
      }),
    ).resolves.toBeUndefined();
    const probes = microsandboxWebProbes({
      scope,
      name,
      command,
      cleanupTimeoutMs: 2_000,
      onStartupTiming: throwing,
    });
    await expect(
      probes.readNativeWebAuth!({
        dshHome: '/work/dsh',
        origin,
        nonce,
        timeoutMs: 2_000,
      }),
    ).resolves.toMatchObject({
      authenticatedUrl: `${origin}?token=${'a'.repeat(43)}`,
    });
  });

  it('emits check exactly 2 times in account ensurePostStartAccount without altering start view', async () => {
    const h = harness();
    const store = new MemoryStore();
    const recorded: PersonVmStartupTimingEvent[] = [];
    const runtime = {
      ...h.runtime,
      afterAccountPhysicalStart: vi.fn(async () => {}),
    };
    const service = new PersonVmService({
      store,
      authority: h.options.authority,
      disk: h.disk,
      native: h.native,
      egress: h.egress,
      runtime,
      leaseTtlMs: 30_000,
      activityMaxAgeMs: 5_000,
      cleanupTimeoutMs: 5_000,
      onStartupTiming: (event) => recorded.push(event),
    });

    const rc = context();
    const created = await service.create(rc, signal());
    const started = await service.start(rc, signal());
    expect(created.phase).toBe('stopped');
    expect(started.phase).toBe('running');
    expect(started.ready).toBe(true);

    const checks = recorded.filter((event) => event.phase === 'check');
    expect(checks).toHaveLength(2);
    expect(recorded.map((event) => event.phase)).toEqual(
      expect.arrayContaining([
        'diskCreate',
        'diskReconcile',
        'leaseWait',
        'attach',
        'egressAndWeb',
        'postCreateVerify',
        'startPing',
        'check',
      ]),
    );

    // Same flow with throwing callback succeeds identically.
    const throwingService = new PersonVmService({
      store: new MemoryStore(),
      authority: h.options.authority,
      disk: h.disk,
      native: h.native,
      egress: h.egress,
      runtime,
      leaseTtlMs: 30_000,
      activityMaxAgeMs: 5_000,
      cleanupTimeoutMs: 5_000,
      onStartupTiming: () => {
        throw new Error('timing callback failed');
      },
    });
    const rc2 = context();
    await expect(throwingService.create(rc2, signal())).resolves.toMatchObject({
      phase: 'stopped',
    });
    await expect(throwingService.start(rc2, signal())).resolves.toMatchObject({
      phase: 'running',
      ready: true,
    });
  });

  it('emits workDiskAndArtifact, cacheSeed, msbCreate, postCreateVerify, and msbStart from MicrosandboxPersonVm', async () => {
    const root = await tempDir('msb-timing-');
    const mount = join(root, 'mount');
    const socketRoot = await mkdtemp('/tmp/a-');
    dirs.push(socketRoot);
    const fw = join(root, 'fw');
    const agentd = join(root, 'agentd');
    const bin = join(root, 'msb');
    await mkdir(mount, { recursive: true });
    await Promise.all([
      writeFile(fw, ''),
      writeFile(agentd, ''),
      writeFile(bin, ''),
    ]);

    const binding = {
      vmId: randomUUID(),
      instanceId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      leaseEpoch: 1,
    };
    const name = `allrice-${binding.vmId}`;
    let status: 'absent' | 'Running' | 'Stopped' = 'absent';
    const runner = vi.fn(async ({ args }: { args: readonly string[] }) => {
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') {
        return JSON.stringify(status === 'absent' ? [] : [{ name, status }]);
      }
      if (args[0] === 'pull') return '';
      if (args[0] === 'create') {
        status = 'Running';
        return '';
      }
      if (args[0] === 'start') {
        status = 'Running';
        return '';
      }
      if (args[0] === 'inspect') {
        return JSON.stringify({
          name,
          status,
          config: {
            resources: { memory_mib: 2048, max_memory_mib: 2048 },
            mounts: [],
          },
          active_config:
            status === 'Running'
              ? {
                  resources: { memory_mib: 2048, max_memory_mib: 2048 },
                  mounts: [],
                }
              : null,
        });
      }
      throw Error(`unexpected msb command: ${args.join(' ')}`);
    });

    const recorded: PersonVmStartupTimingEvent[] = [];
    const native = new MicrosandboxPersonVm({
      binary: bin,
      libkrunfw: fw,
      agentd,
      image: 'registry/node@sha256:' + 'a'.repeat(64),
      rootDiskGiB: 20,
      socketRoot,
      memoryMiB: 2048,
      runner,
      onStartupTiming: (event) => recorded.push(event),
    });

    await native.prepare(binding, mount, signal());
    await native.create(
      binding,
      { binding, bindingId: randomUUID(), gatewayPorts: [38990] },
      signal(),
    );
    status = 'Stopped';
    await native.start(binding, signal());

    expect(recorded.map((event) => event.phase)).toEqual([
      'workDiskAndArtifact',
      'cacheSeed',
      'msbCreate',
      'postCreateVerify',
      'workDiskAndArtifact',
      'msbStart',
      'postCreateVerify',
    ]);
  });

  it('does not pollute attach or double-count diskReconcile on failure cleanup or takeover, and instruments running fast-path', async () => {
    const h = harness();
    const store = new MemoryStore();
    let failCreate = true;
    const slowDisk: typeof h.disk = {
      ...h.disk,
      async attach(disk, active) {
        await delay(25);
        return h.disk.attach(disk, active);
      },
    };
    const native: typeof h.native = {
      ...h.native,
      async create(binding, receipt, active, onDispatch) {
        if (failCreate) {
          failCreate = false;
          throw new PersonVmError('PROVIDER_FAILED');
        }
        return h.native.create(binding, receipt, active, onDispatch);
      },
    };
    const service = new PersonVmService({
      store,
      authority: h.options.authority,
      disk: slowDisk,
      native,
      egress: h.egress,
      runtime: h.runtime,
      leaseTtlMs: 30_000,
      activityMaxAgeMs: 5_000,
      cleanupTimeoutMs: 5_000,
    });

    const rc = context();
    await service.create(rc, signal());

    // 1. Failed start triggers cleanup() -> mounted(): attach must only be emitted once (startup mount), not during cleanup.
    const failedEvents: PersonVmStartupTimingEvent[] = [];
    await expect(
      withPersonVmStartupTiming(
        (event) => failedEvents.push(event),
        () => service.start(rc, signal()),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(
      failedEvents.filter((event) => event.phase === 'attach'),
    ).toHaveLength(1);

    // 2. Subsequent start takes over the failed VM (takeoverSafe + cleanup -> mounted() before startup mount):
    // attach must only be emitted once and disjoint phases must not double-count attach into diskReconcile.
    const takeoverEvents: PersonVmStartupTimingEvent[] = [];
    const takeoverStartedAt = performance.now();
    const started = await withPersonVmStartupTiming(
      (event) => takeoverEvents.push(event),
      () => service.start(rc, signal()),
    );
    const takeoverElapsedMs = performance.now() - takeoverStartedAt;
    expect(started.phase).toBe('running');
    expect(
      takeoverEvents.filter((event) => event.phase === 'attach'),
    ).toHaveLength(1);
    const disjointSum = takeoverEvents
      .filter(
        (
          event,
        ): event is Extract<
          PersonVmStartupTimingEvent,
          { durationMs: number }
        > =>
          'durationMs' in event &&
          PERSON_VM_DISJOINT_START_PHASES.includes(event.phase),
      )
      .reduce((sum, event) => sum + event.durationMs, 0);
    expect(Math.abs(disjointSum - takeoverElapsedMs)).toBeLessThanOrEqual(40);

    // 3. Calling start() on an already-running VM hits the running fast-path with diskReconcile + attach + startPing.
    const runningEvents: PersonVmStartupTimingEvent[] = [];
    const alreadyRunning = await withPersonVmStartupTiming(
      (event) => runningEvents.push(event),
      () => service.start(rc, signal()),
    );
    expect(alreadyRunning.phase).toBe('running');
    expect(runningEvents.map((event) => event.phase)).toEqual(
      expect.arrayContaining(['diskReconcile', 'attach', 'startPing']),
    );
  });

  it('emits cacheVerify, attest, stage, guestAuth, and dispatch directly from MicrosandboxPersonVm', async () => {
    const root = await tempDir('msb-account-timing-');
    const mount = join(root, 'mount');
    const socketRoot = await mkdtemp('/tmp/a-');
    dirs.push(socketRoot);
    const fw = join(root, 'fw');
    const agentd = join(root, 'agentd');
    const bin = join(root, 'msb');
    const runtimeDigest = 'a'.repeat(64);
    const readonlyDshHost = join(root, runtimeDigest, 'public');
    const readonlyDshDescriptor = join(root, runtimeDigest, 'descriptor.json');
    await Promise.all([
      mkdir(mount, { mode: 0o700 }),
      mkdir(readonlyDshHost, { recursive: true }),
      writeFile(fw, ''),
      writeFile(agentd, ''),
      writeFile(bin, ''),
    ]);
    await Promise.all([
      mkdir(join(mount, 'microsandbox'), { mode: 0o700 }),
      writeFile(readonlyDshDescriptor, '{}'),
    ]);

    const sha = (value: Buffer | string) =>
      createHash('sha256').update(value).digest('hex');
    const digestOf = (value: Buffer | string) => `sha256:${sha(value)}`;
    const blob = 'synthetic flat rootfs';
    const blobPath = `flat/blobs/${digestOf(blob).replace(':', '_')}.raw`;
    const layer = 'synthetic layer';
    const diffId = digestOf('original tar');
    const layerPath = `layers/${diffId.replace(':', '_')}.erofs`;
    const rawConfig = JSON.stringify({
      os: 'linux',
      architecture: 'arm64',
      rootfs: { type: 'layers', diff_ids: [diffId] },
      config: { Env: ['NODE_VERSION=22.23.2'], Cmd: ['node'] },
    });
    const configDesc = {
      digest: digestOf(rawConfig),
      size: Buffer.byteLength(rawConfig),
      mediaType: 'application/vnd.oci.image.config.v1+json',
    };
    const layerDesc = {
      digest: digestOf('tar.gz'),
      size: 64,
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
    };
    const oci = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: configDesc,
      layers: [layerDesc],
    };
    const ociManifest = JSON.stringify(oci, null, 2);
    const imageDigest = digestOf(ociManifest);
    const image = `docker.io/library/node@${imageDigest}`;
    const metadataPath = `manifests/${sha(image)}.json`;
    const entries: Record<string, string> = {
      [metadataPath]: JSON.stringify({
        manifest_digest: imageDigest,
        config_digest: configDesc.digest,
        raw_manifest_json: JSON.stringify(oci),
        raw_config_json: rawConfig,
        config: {
          env: ['NODE_VERSION=22.23.2'],
          cmd: ['node'],
          entrypoint: null,
          working_dir: null,
          user: null,
          exposed_ports: [],
          volumes: [],
          labels: {},
          stop_signal: null,
        },
        layers: [
          {
            digest: layerDesc.digest,
            media_type: layerDesc.mediaType,
            size_bytes: layerDesc.size,
            diff_id: diffId,
          },
        ],
      }),
      [`flat/refs/${imageDigest.replace(':', '_')}.json`]: JSON.stringify({
        schema: 1,
        manifest_digest: imageDigest,
        derivation_digest: digestOf(
          Buffer.concat([
            Buffer.from('microsandbox.flat-rootfs\0'),
            Buffer.from([2, 0, 0, 0]),
            Buffer.from(`\0linux/arm64\0${imageDigest}\0${diffId}`),
          ]),
        ),
        materializer_abi: 2,
        artifact_digest: digestOf(blob),
        virtual_size_bytes: Buffer.byteLength(blob),
      }),
      [layerPath]: layer,
      [blobPath]: blob,
    };
    const manifestJson = JSON.stringify({
      version: 1,
      microsandbox: '0.7.16',
      image,
      platform: 'linux/arm64',
      materialization: 'flat',
      ociManifest,
      files: Object.entries(entries).map(([path, contents]) => ({
        path,
        bytes: Buffer.byteLength(contents),
        sha256: sha(contents),
      })),
    });
    const manifestSha256 = sha(manifestJson);
    const sourceDir = join(root, 'published', manifestSha256);
    await mkdir(sourceDir, { recursive: true });
    const sourceDirs = new Set([sourceDir]);
    for (const [rel, contents] of Object.entries({
      ...entries,
      'manifest.json': manifestJson,
    })) {
      const target = join(sourceDir, rel);
      await mkdir(dirname(target), { recursive: true });
      for (
        let parent = dirname(target);
        parent !== sourceDir;
        parent = dirname(parent)
      ) {
        sourceDirs.add(parent);
      }
      await writeFile(target, contents, { mode: 0o444 });
    }
    for (const dir of sourceDirs) await chmod(dir, 0o555);
    const publicImageCache = {
      directory: sourceDir,
      manifestSha256,
    };
    await seedPublicImageCache(
      publicImageCache,
      image,
      join(mount, 'microsandbox'),
      signal(),
    );

    const binding = {
      vmId: randomUUID(),
      instanceId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      leaseEpoch: 1,
    };
    const name = `allrice-${binding.vmId}`;
    const nonce = randomUUID();
    const origin = 'http://127.0.0.1:38444/';
    let status: 'absent' | 'Running' = 'absent';
    let slots: readonly { hostPort: number; guestPort: number }[] = [];

    const inspectNetwork = () => ({
      ports: slots.map((slot) => ({
        host_bind: '127.0.0.1',
        host_port: slot.hostPort,
        guest_port: slot.guestPort,
        protocol: 'tcp',
      })),
      policy: {
        default_ingress: 'deny',
        rules: slots.map((slot) => ({
          action: 'allow',
          direction: 'ingress',
          destination: { cidr: '127.0.0.1/32' },
          protocols: ['tcp'],
          ports: [{ start: slot.guestPort, end: slot.guestPort }],
        })),
      },
    });

    const runner = vi.fn(async ({ args }: { args: readonly string[] }) => {
      if (args[0] === '--version') return 'microsandbox 0.7.16';
      if (args[0] === 'list') {
        return JSON.stringify(status === 'absent' ? [] : [{ name, status }]);
      }
      if (args[0] === 'create') {
        status = 'Running';
        return '';
      }
      if (args[0] === 'inspect') {
        return JSON.stringify({
          name,
          status,
          config: {
            resources: { memory_mib: 2048, max_memory_mib: 2048 },
            mounts: [],
            network: inspectNetwork(),
          },
          active_config:
            status === 'Running'
              ? {
                  resources: { memory_mib: 2048, max_memory_mib: 2048 },
                  mounts: [],
                  network: inspectNetwork(),
                }
              : null,
        });
      }
      if (args[0] === 'cp') return '';
      if (args[0] === 'exec' && args.includes('--detach')) return 'job_acc_1';
      if (args[0] === 'wait') {
        return JSON.stringify({ code: 0, success: true, timed_out: false });
      }
      if (args[0] === 'exec') {
        return JSON.stringify({
          v: 1,
          nonce,
          authenticatedUrl: `${origin}?token=${'z'.repeat(43)}`,
        });
      }
      throw Error(`unexpected msb command: ${args.join(' ')}`);
    });

    const recorded: PersonVmStartupTimingEvent[] = [];
    const native = new MicrosandboxPersonVm({
      binary: bin,
      libkrunfw: fw,
      agentd,
      image,
      rootDiskGiB: 20,
      socketRoot,
      memoryMiB: 2048,
      publicImageCache,
      seededPublicCache: async () => true,
      runner,
      onStartupTiming: (event) => recorded.push(event),
    });

    await native.prepare(binding, mount, signal());
    const rosterFacts = {
      personId: binding.personId,
      organizationId: binding.organizationId,
      entries: [],
    };
    const webReceipt = await native.prepareWebEndpoints(
      binding,
      {
        ...rosterFacts,
        digest: digestOf(JSON.stringify(rosterFacts)),
      },
      signal(),
    );
    slots = webReceipt.slots ?? [];
    await native.create(
      binding,
      { binding, bindingId: randomUUID(), gatewayPorts: [38990] },
      signal(),
    );

    expect(recorded.map((event) => event.phase)).toContain('cacheVerify');
    expect(recorded.map((event) => event.phase)).not.toContain('cacheSeed');

    const scope: PersonVmStartingScope = {
      binding,
      signal: signal(),
      assertCurrent: async () => {},
    };
    const guest = await native.openAccountWebGuest(scope, mount);
    await guest.stage([
      {
        path: '/var/lib/allrice/host-private/dsh/a.json',
        contents: '{}',
        mode: 0o600,
      },
      {
        path: '/var/lib/allrice/host-private/dsh/b.json',
        contents: '{}',
        mode: 0o600,
      },
    ]);
    await guest.readNativeWebAuth!({
      dshHome: '/work/dsh',
      origin,
      nonce,
      timeoutMs: 2_000,
    });

    // Direct attestAccountGuest emits `attest` even when profile validation rejects early.
    const profile = {
      imageRef: image,
      imageDigest,
      platform: 'linux/arm64' as const,
      memoryMiB: 2048,
      readOnlyVolumes: [],
    };
    await expect(
      native.attestAccountGuest(scope, profile, {
        attachedMount: mount,
        stage: 'before-layout',
      }),
    ).rejects.toThrow();

    // launchPreparedAccountGuest emits `attest` + `dispatch` against the running VM.
    const launchNative = new MicrosandboxPersonVm({
      binary: bin,
      libkrunfw: fw,
      agentd,
      image,
      rootDiskGiB: 20,
      socketRoot,
      memoryMiB: 2048,
      readonlyDshDirectory: {
        descriptorPath: readonlyDshDescriptor,
        hostDirectory: readonlyDshHost,
        guestDirectory: `/opt/allrice/dsh/${runtimeDigest}`,
        artifactSha256: runtimeDigest,
        manifestSha256: runtimeDigest,
        sealedManifestSha256: runtimeDigest,
        treeSha256: runtimeDigest,
      },
      runner,
      onStartupTiming: (event) => recorded.push(event),
    });
    vi.spyOn(launchNative, 'attestAccountGuest').mockImplementationOnce(
      async () => {
        emitPersonVmStartupTiming(
          { phase: 'attest', durationMs: 3, stage: 'host-start' },
          (event) => recorded.push(event),
        );
        return {
          runtimeDigest,
          bwrapSha256: 'c'.repeat(64),
          cliSha256: 'd'.repeat(64),
        };
      },
    );
    const launched = await launchNative.launchPreparedAccountGuest(
      scope,
      { launcher: '/work/launcher', env: {} },
      { executable: 'node', args: ['--version'], env: {}, workdir: '/work' },
      profile,
      mount,
      async (active, launch) => launch(active),
    );
    expect(launched.jobId).toBe('job_acc_1');

    expect(recorded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'cacheVerify' }),
        expect.objectContaining({ phase: 'stage', fileCount: 2 }),
        expect.objectContaining({ phase: 'guestAuth' }),
        expect.objectContaining({ phase: 'attest', stage: 'before-layout' }),
        expect.objectContaining({ phase: 'attest', stage: 'host-start' }),
        expect.objectContaining({ phase: 'dispatch' }),
      ]),
    );
  });

  it('logs [person-vm.startup] cacheReceipt hit/fallback-full with counts and runs fast fstat verification inside the lease fence', async () => {
    const root = await tempDir('msb-cache-receipt-obs-');
    const mountHit = join(root, 'mount-hit');
    const mountFallback = join(root, 'mount-fallback');
    const socketRoot = await mkdtemp('/tmp/a-');
    dirs.push(socketRoot);
    const fw = join(root, 'fw');
    const agentd = join(root, 'agentd');
    const bin = join(root, 'msb');
    await Promise.all([
      mkdir(join(mountHit, 'microsandbox'), { recursive: true, mode: 0o700 }),
      mkdir(join(mountFallback, 'microsandbox'), {
        recursive: true,
        mode: 0o700,
      }),
      writeFile(fw, ''),
      writeFile(agentd, ''),
      writeFile(bin, ''),
    ]);

    const sha = (value: Buffer | string) =>
      createHash('sha256').update(value).digest('hex');
    const digestOf = (value: Buffer | string) => `sha256:${sha(value)}`;
    const blob = 'synthetic flat rootfs for receipt observability';
    const blobPath = `flat/blobs/${digestOf(blob).replace(':', '_')}.raw`;
    const layer = 'synthetic layer for receipt observability';
    const diffId = digestOf('original tar obs');
    const layerPath = `layers/${diffId.replace(':', '_')}.erofs`;
    const rawConfig = JSON.stringify({
      os: 'linux',
      architecture: 'arm64',
      rootfs: { type: 'layers', diff_ids: [diffId] },
      config: { Env: ['NODE_VERSION=22.23.2'], Cmd: ['node'] },
    });
    const configDesc = {
      digest: digestOf(rawConfig),
      size: Buffer.byteLength(rawConfig),
      mediaType: 'application/vnd.oci.image.config.v1+json',
    };
    const layerDesc = {
      digest: digestOf('tar.gz obs'),
      size: 64,
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
    };
    const oci = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: configDesc,
      layers: [layerDesc],
    };
    const ociManifest = JSON.stringify(oci, null, 2);
    const imageDigest = digestOf(ociManifest);
    const image = `docker.io/library/node@${imageDigest}`;
    const metadataPath = `manifests/${sha(image)}.json`;
    const entries: Record<string, string> = {
      [metadataPath]: JSON.stringify({
        manifest_digest: imageDigest,
        config_digest: configDesc.digest,
        raw_manifest_json: JSON.stringify(oci),
        raw_config_json: rawConfig,
        config: {
          env: ['NODE_VERSION=22.23.2'],
          cmd: ['node'],
          entrypoint: null,
          working_dir: null,
          user: null,
          exposed_ports: [],
          volumes: [],
          labels: {},
          stop_signal: null,
        },
        layers: [
          {
            digest: layerDesc.digest,
            media_type: layerDesc.mediaType,
            size_bytes: layerDesc.size,
            diff_id: diffId,
          },
        ],
      }),
      [`flat/refs/${imageDigest.replace(':', '_')}.json`]: JSON.stringify({
        schema: 1,
        manifest_digest: imageDigest,
        derivation_digest: digestOf(
          Buffer.concat([
            Buffer.from('microsandbox.flat-rootfs\0'),
            Buffer.from([2, 0, 0, 0]),
            Buffer.from(`\0linux/arm64\0${imageDigest}\0${diffId}`),
          ]),
        ),
        materializer_abi: 2,
        artifact_digest: digestOf(blob),
        virtual_size_bytes: Buffer.byteLength(blob),
      }),
      [layerPath]: layer,
      [blobPath]: blob,
    };
    const manifestJson = JSON.stringify({
      version: 1,
      microsandbox: '0.7.16',
      image,
      platform: 'linux/arm64',
      materialization: 'flat',
      ociManifest,
      files: Object.entries(entries).map(([path, contents]) => ({
        path,
        bytes: Buffer.byteLength(contents),
        sha256: sha(contents),
      })),
    });
    const manifestSha256 = sha(manifestJson);
    const sourceDir = join(root, 'published', manifestSha256);
    await mkdir(sourceDir, { recursive: true });
    const sourceDirs = new Set([sourceDir]);
    for (const [rel, contents] of Object.entries({
      ...entries,
      'manifest.json': manifestJson,
    })) {
      const target = join(sourceDir, rel);
      await mkdir(dirname(target), { recursive: true });
      for (
        let parent = dirname(target);
        parent !== sourceDir;
        parent = dirname(parent)
      ) {
        sourceDirs.add(parent);
      }
      await writeFile(target, contents, { mode: 0o444 });
    }
    for (const dir of sourceDirs) await chmod(dir, 0o555);
    const publicImageCache = { directory: sourceDir, manifestSha256 };

    const hitSeed = await seedPublicImageCache(
      publicImageCache,
      image,
      join(mountHit, 'microsandbox'),
      signal(),
    );
    const fallbackSeed = await seedPublicImageCache(
      publicImageCache,
      image,
      join(mountFallback, 'microsandbox'),
      signal(),
    );
    // Add an extra stray file to trigger fail-closed entry-set-mismatch fallback.
    await writeFile(
      join(mountFallback, 'microsandbox', 'cache', 'layers', 'extra.erofs'),
      'extra',
      { mode: 0o600 },
    );

    const events: PublicImageCacheVerifyLogEvent[] = [];
    const leaseAssertions: string[] = [];
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const runner = vi.fn(async ({ args }: { args: readonly string[] }) => {
        if (args[0] === '--version') return 'microsandbox 0.7.16';
        if (args[0] === 'list') return '[]';
        if (args[0] === 'create') return '';
        return '';
      });
      const native = new MicrosandboxPersonVm({
        binary: bin,
        libkrunfw: fw,
        agentd,
        image,
        rootDiskGiB: 20,
        socketRoot,
        memoryMiB: 2048,
        publicImageCache,
        seededPublicCache: async () => true,
        readPreparedPublicImageCache: async (
          binding,
          mount,
          active,
          verify,
        ) => {
          const receipt = mount === mountHit ? hitSeed : fallbackSeed;
          await verify(receipt, active, async () => {
            leaseAssertions.push(binding.vmId);
          });
        },
        onCacheVerify: (event) => events.push(event),
        runner,
      });

      const hitBinding = {
        vmId: randomUUID(),
        instanceId: randomUUID(),
        personId: randomUUID(),
        organizationId: randomUUID(),
        leaseEpoch: 1,
      };
      await native.prepare(hitBinding, mountHit, signal());
      await native.create(
        hitBinding,
        { binding: hitBinding, bindingId: randomUUID(), gatewayPorts: [38990] },
        signal(),
      );

      // assertCurrent() ran inside the lease fence on hit!
      expect(leaseAssertions).toEqual([hitBinding.vmId]);
      expect(events[0]).toMatchObject({
        event: 'cache-verify',
        cacheReceipt: 'hit',
        outcome: 'ok',
        verifiedFiles: 4,
        receiptHitCount: 1,
        receiptFallbackCount: 0,
      });
      expect(infoSpy).toHaveBeenCalledWith(
        '[person-vm.startup]',
        expect.objectContaining({
          event: 'cache-verify',
          cacheReceipt: 'hit',
          receiptHitCount: 1,
        }),
      );

      const fallbackBinding = {
        vmId: randomUUID(),
        instanceId: randomUUID(),
        personId: randomUUID(),
        organizationId: randomUUID(),
        leaseEpoch: 1,
      };
      await native.prepare(fallbackBinding, mountFallback, signal());
      await native.create(
        fallbackBinding,
        {
          binding: fallbackBinding,
          bindingId: randomUUID(),
          gatewayPorts: [38991],
        },
        signal(),
      );

      // On fallback, assertCurrent() was NOT called inside the lease fence;
      // slow full SHA-256 ran outside the lease fence and succeeded, reporting verifiedFiles.
      expect(leaseAssertions).toEqual([hitBinding.vmId]);
      expect(events[1]).toMatchObject({
        event: 'cache-verify',
        cacheReceipt: 'fallback-full',
        reason: 'entry-set-mismatch',
        outcome: 'ok',
        verifiedFiles: 4,
        receiptHitCount: 1,
        receiptFallbackCount: 1,
        receiptFallbackByReason: { 'entry-set-mismatch': 1 },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        '[person-vm.startup]',
        expect.objectContaining({
          event: 'cache-verify',
          cacheReceipt: 'fallback-full',
          reason: 'entry-set-mismatch',
          verifiedFiles: 4,
          receiptFallbackCount: 1,
        }),
      );
      expect(native.publicImageCacheReceiptStats()).toEqual({
        hitCount: 1,
        fallbackCount: 1,
        fallbackByReason: { 'entry-set-mismatch': 1 },
      });

      // P1-1: a provider that omits invoking `verify` inside the lease fence
      // MUST NOT get a receipt hit — it must fail closed to full SHA-256.
      const unFencedEvents: PublicImageCacheVerifyLogEvent[] = [];
      const unFencedNative = new MicrosandboxPersonVm({
        binary: bin,
        libkrunfw: fw,
        agentd,
        image,
        rootDiskGiB: 20,
        socketRoot,
        memoryMiB: 2048,
        publicImageCache,
        seededPublicCache: async () => true,
        readPreparedPublicImageCache: async () => {
          // Deliberately does not call verify(...)
        },
        onCacheVerify: (event) => unFencedEvents.push(event),
        runner,
      });
      const unFencedBinding = {
        vmId: randomUUID(),
        instanceId: randomUUID(),
        personId: randomUUID(),
        organizationId: randomUUID(),
        leaseEpoch: 1,
      };
      await unFencedNative.prepare(unFencedBinding, mountHit, signal());
      await unFencedNative.create(
        unFencedBinding,
        {
          binding: unFencedBinding,
          bindingId: randomUUID(),
          gatewayPorts: [38992],
        },
        signal(),
      );
      expect(unFencedEvents).toEqual([
        expect.objectContaining({
          event: 'cache-verify',
          cacheReceipt: 'fallback-full',
          reason: 'missing-receipt',
          outcome: 'ok',
          verifiedFiles: 4,
          receiptHitCount: 0,
          receiptFallbackCount: 1,
        }),
      ]);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
