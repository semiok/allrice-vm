import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '@allrice/contracts';
import * as client from './core/client.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import {
  BridgeDataError,
  createBridgeFolderGrant,
  createBridgePairing,
  pairBridgeDevice,
  revokeCurrentBridgeDevice,
} from './bridge.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

integration('bridge folder grant concurrency guarantees', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await fixture?.close();
  });

  async function pairFreshDevice() {
    const organizationId = randomUUID();
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const membershipId = randomUUID();
    await fixture.db`
      insert into allrice_organizations(id, slug, name)
      values(${organizationId}, ${`bridge-conc-${organizationId}`}, 'Bridge Concurrency Org')
    `;
    await fixture.db`
      insert into allrice_workspaces(id, organization_id, slug, name)
      values(${workspaceId}, ${organizationId}, 'default', '默认工作区')
    `;
    await fixture.db`
      update allrice_organizations set default_workspace_id = ${workspaceId}
      where id = ${organizationId}
    `;
    await fixture.db`
      insert into allrice_users(id, email, display_name, password_hash)
      values(${userId}, ${`${userId}@example.test`}, 'Bridge Owner', 'not-a-login')
    `;
    await fixture.db`
      insert into allrice_memberships(id, organization_id, user_id, role, active)
      values(${membershipId}, ${organizationId}, ${userId}, 'member', true)
    `;
    const context: RequestContext = {
      actor: { type: 'user', id: userId },
      organizationId,
      workspaceId,
      sessionId: randomUUID(),
      requestId: randomUUID(),
      authenticatedAt: new Date().toISOString(),
      memberships: [
        {
          id: membershipId,
          organizationId,
          workspaceId: null,
          userId,
          role: 'member',
          active: true,
        },
      ],
    };
    const pairing = await createBridgePairing(context, {
      workspaceId,
      deviceName: 'Concurrent Mac',
    });
    return pairBridgeDevice({
      code: pairing.code,
      name: 'Concurrent Bridge',
      platform: 'macos-arm64',
      protocolVersion: 2,
      capabilities: ['local.fs.list', 'local.fs.read'],
    });
  }

  async function runBehindDeviceLock<T>(
    deviceId: string,
    expectedWaiters: number,
    launch: () => Promise<T>,
  ): Promise<T> {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notifyPid!: (pid: number) => void;
    const held = new Promise<number>((resolve) => {
      notifyPid = resolve;
    });
    const locker = fixture.db.begin(async (tx) => {
      await tx`
        select id from allrice_bridge_devices
        where id = ${deviceId}
        for no key update
      `;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      notifyPid(row!.pid);
      await wait;
    });
    const pid = await Promise.race([
      held,
      locker.then(() => {
        throw new Error('Device lock closed early');
      }),
    ]);
    const running = launch();
    try {
      await expect
        .poll(
          async () => {
            const [row] = await fixture.db<{ count: number }[]>`
              with recursive blocked as (
                select pid from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid))
                union
                select a.pid from pg_stat_activity a
                join blocked b on b.pid = any(pg_blocking_pids(a.pid))
              )
              select count(*)::int as count from blocked
            `;
            return row?.count ?? 0;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(expectedWaiters);
    } finally {
      release();
      await locker;
    }
    return running;
  }

  function fingerprint(label: string) {
    return createHash('sha256').update(label).digest('hex');
  }

  it('serializes concurrent createBridgeFolderGrant calls for distinct folders on the same device without 23505', async () => {
    const paired = await pairFreshDevice();
    for (let round = 0; round < 6; round++) {
      const inputs = Array.from({ length: 6 }, (_, idx) => ({
        label: `Folder R${round}-${idx}`,
        rootFingerprint: fingerprint(`round-${round}-folder-${idx}`),
      }));
      const grants = await runBehindDeviceLock(paired.device.id, 6, () =>
        Promise.all(
          inputs.map((input) =>
            createBridgeFolderGrant(paired.deviceToken, input),
          ),
        ),
      );
      expect(grants).toHaveLength(6);
      const active = await fixture.db<
        { id: string; root_fingerprint: string }[]
      >`
        select id, root_fingerprint from allrice_bridge_folder_grants
        where device_id = ${paired.device.id} and revoked_at is null
      `;
      expect(active).toHaveLength(1);
      expect(inputs.map((item) => item.rootFingerprint)).toContain(
        active[0]!.root_fingerprint,
      );
    }

    // Re-authorizing previously revoked fingerprints concurrently must also remain conflict-free.
    const reusedInputs = [
      {
        label: 'Reused A',
        rootFingerprint: fingerprint('round-0-folder-0'),
      },
      {
        label: 'Reused B',
        rootFingerprint: fingerprint('round-0-folder-1'),
      },
      {
        label: 'Reused A duplicate',
        rootFingerprint: fingerprint('round-0-folder-0'),
      },
      {
        label: 'Reused C',
        rootFingerprint: fingerprint('round-0-folder-2'),
      },
    ];
    const reused = await runBehindDeviceLock(paired.device.id, 4, () =>
      Promise.all(
        reusedInputs.map((input) =>
          createBridgeFolderGrant(paired.deviceToken, input),
        ),
      ),
    );
    expect(reused).toHaveLength(4);
    const active = await fixture.db<{ id: string }[]>`
      select id from allrice_bridge_folder_grants
      where device_id = ${paired.device.id} and revoked_at is null
    `;
    expect(active).toHaveLength(1);
  }, 30_000);

  it('never leaves an active folder grant when createBridgeFolderGrant races with device revocation', async () => {
    for (let round = 0; round < 4; round++) {
      const paired = await pairFreshDevice();
      const results = await runBehindDeviceLock(paired.device.id, 3, () =>
        Promise.allSettled([
          createBridgeFolderGrant(paired.deviceToken, {
            label: `Race Folder A ${round}`,
            rootFingerprint: fingerprint(`revoke-race-a-${round}`),
          }),
          createBridgeFolderGrant(paired.deviceToken, {
            label: `Race Folder B ${round}`,
            rootFingerprint: fingerprint(`revoke-race-b-${round}`),
          }),
          revokeCurrentBridgeDevice(paired.deviceToken),
        ]),
      );
      expect(results[2].status).toBe('fulfilled');
      for (const grantResult of results.slice(0, 2)) {
        if (grantResult.status === 'rejected') {
          expect(grantResult.reason).toBeInstanceOf(BridgeDataError);
          expect((grantResult.reason as BridgeDataError).code).toBe(
            'device_unauthorized',
          );
        }
      }
      const activeGrants = await fixture.db<{ id: string }[]>`
        select id from allrice_bridge_folder_grants
        where device_id = ${paired.device.id} and revoked_at is null
      `;
      expect(activeGrants).toEqual([]);
    }
  }, 30_000);
});
