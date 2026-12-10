import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicrosandboxPersonVm } from './microsandbox.ts';
import {
  bootstrapMicrosandbox,
  microsandboxWebProbes,
  stageAccountWebFiles,
} from './microsandbox-bootstrap.ts';
import type {
  PersonVmMemoryGuestPlan,
  PersonVmStartingScope,
} from './guest-bootstrap.ts';
import { PersonVmService } from './person-vm.ts';
import {
  emitPersonVmStartupTiming,
  measurePersonVmStartupTiming,
  measurePersonVmStartupTimingExcluded,
  withPersonVmStartupTiming,
  withoutPersonVmStartupTiming,
  type PersonVmStartupTimingEvent,
} from './startup-timing.ts';
import { context, harness, MemoryStore, signal } from './test-support.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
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

    const value = await withPersonVmStartupTiming(observer, () =>
      measurePersonVmStartupTimingExcluded(
        async () => {
          await delay(10);
          await measurePersonVmStartupTiming(
            () => delay(25),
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

    expect(value).toBe('ok');
    expect(recorded).toHaveLength(2);
    const stage = recorded.find((event) => event.phase === 'stage');
    const launchPrep = recorded.find((event) => event.phase === 'launchPrep');
    expect(stage).toMatchObject({ phase: 'stage', fileCount: 4 });
    expect(launchPrep?.phase).toBe('launchPrep');
    if (stage?.phase === 'stage' && launchPrep?.phase === 'launchPrep') {
      expect(stage.durationMs).toBeGreaterThanOrEqual(20);
      expect(launchPrep.durationMs).toBeGreaterThanOrEqual(10);
      expect(launchPrep.durationMs).toBeLessThan(stage.durationMs + 35);
    }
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

  it('emits check exactly 3 times in account ensurePostStartAccount without altering start view', async () => {
    const h = harness();
    const store = new MemoryStore();
    const recorded: PersonVmStartupTimingEvent[] = [];
    const runtime = {
      ...h.runtime,
      afterAccountPhysicalStart: vi.fn(async (_binding, check, active) => {
        await check(active);
      }),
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
    expect(checks).toHaveLength(3);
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
});
