import {
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryAccountHostStore,
  readDEntryEmployeeSessionOrigin,
} from '@allrice/database';
import {
  PersonVmService,
  PostgresPersonVmStore,
  type PersonVmEgressReceipt,
} from '@allrice/person-vm';
import { expect, vi } from 'vitest';
import {
  createStageAAccountWorkbenchOwner,
  type OpenAccountNativeCarrier,
} from '../../../../apps/worker/src/d-entry/account-workbench-owner';
import {
  createStageAAccountRuntime,
  type StageAAccountGuestControl,
} from '../../../../apps/worker/src/native-web/account-runtime';
import { createProductionPersonVmAuthority } from '../../../../apps/worker/src/person-vm/production-authority';
import {
  createDedicatedDatabase,
  type getDatabase,
} from '../../../database/src/core/client';
import { harness } from '../../../person-vm/src/test-support';

export async function openBrandMediaBenchmarkOwner(input: {
  db: ReturnType<typeof getDatabase>;
  host: DEntryAccountHostKey;
  jobId: string;
  context: RequestContext;
  initial: DEntryAccountWorkbenchRoot;
  roots: readonly DEntryAccountWorkbenchRoot[];
  nativeSessions(): Promise<string[]>;
  openCarrier: OpenAccountNativeCarrier;
  signal: AbortSignal;
}) {
  const { db, host, jobId, context, initial, roots, signal } = input;
  const store = new PostgresPersonVmStore(() => createDedicatedDatabase(db));
  const vm = harness(store);
  const authority = createProductionPersonVmAuthority(signal);
  const unused = async (): Promise<never> => {
    throw Error('BrandMedia benchmark must reuse the running fixture Host');
  };
  const accountStore = createDEntryAccountHostStore(db, undefined, {
    requireCutover: true,
  });
  const guest: StageAAccountGuestControl = {
    host,
    jobId,
    async employeeWorkspace(employeeId, active) {
      active.throwIfAborted();
      return (
        roots.find((root) => root.employeeInstanceId === employeeId)
          ?.nativeWorkspaceId ?? null
      );
    },
    sessions: {
      async ensurePreset(_snapshot, active) {
        active?.throwIfAborted();
      },
      create: unused,
      selectBlankPreset: unused,
      // The installed rc.2 fixture uses temporary Workspaces and its stock
      // preset. Verify its live native session and supply the corresponding
      // pinned account placement from PG at the simulated Guest boundary.
      async inspect(sessionId, workspaceId, active) {
        active.throwIfAborted();
        const root = roots.find(
          (item) =>
            item.nativeSessionId === sessionId &&
            item.nativeWorkspaceId === workspaceId,
        );
        if (!root) return unused();
        const pinned = await readDEntryEmployeeSessionOrigin(root, db);
        if (!pinned || !(await input.nativeSessions()).includes(sessionId))
          return unused();
        active.throwIfAborted();
        const { binding } = pinned;
        return {
          nativeSessionId: binding.nativeSessionId,
          nativeWorkspaceId: binding.nativeWorkspaceId,
          cwd: binding.cwd,
          agentPreset: binding.preset.agentPreset,
          parentNativeSessionId: binding.parentNativeSessionId,
          liveAgentPreset: undefined,
          started: true,
          subagent: false,
        };
      },
    },
    editor: unused,
    activity: unused,
    assertScheduledReady: unused,
  };
  const runtime = createStageAAccountRuntime({
    native: {
      attestAccountGuest: unused,
      launchPreparedAccountGuest: unused,
      inspectAccountGuestJob: unused,
    },
    vmStore: store,
    disk: { inspect: unused },
    resolveLaunchProfile() {
      throw Error('BrandMedia benchmark must not resolve a new VM profile');
    },
    memoryGuestPlan: unused,
    control: {
      command: unused,
      retireAfterPhysicalStop: unused,
      async get(target, targetJob, active) {
        active.throwIfAborted();
        return sameDEntryAccountHost(host, target) && targetJob === jobId
          ? guest
          : null;
      },
    },
    lifetime: signal,
    accountStore,
    requireCutover: true,
  });
  const owner = createStageAAccountWorkbenchOwner({
    runtime: {
      ...runtime,
      service: new PersonVmService({
        ...vm.options,
        authority: authority.authority,
      }),
    },
    lifetime: signal,
    openCarrier: input.openCarrier,
  });
  let egress: PersonVmEgressReceipt | undefined;
  let receiptInstalled = false;
  const close = async () => {
    try {
      await owner.close();
    } finally {
      try {
        await runtime.close();
        await authority.close();
      } finally {
        if (egress)
          await vm.egress.revoke(egress, 'stop', new AbortController().signal);
        if (receiptInstalled)
          await db`update person_virtual_machines set egress_receipt='{}'::jsonb
            where vm_id=${host.vmId} and person_id=${host.personId}`;
      }
    }
  };
  try {
    egress = await vm.egress.prepare(
      host,
      { gatewayPorts: [38_990], mount: '/synthetic/' + host.vmId },
      signal,
    );
    await db`update person_virtual_machines set egress_receipt=${db.json(egress)}
      where vm_id=${host.vmId} and person_id=${host.personId}`;
    receiptInstalled = true;
    const boot = await owner.bootstrap(
      context,
      {
        workspaceId: initial.workspaceId,
        employeeInstanceId: initial.employeeInstanceId,
        threadId: initial.threadId,
      },
      signal,
    );
    const document = await owner.lookup(boot.accountId);
    if (!document) throw Error('Missing production benchmark document');
    document.setConnected?.(true);
    // Keep the blocker held until the exact observed Host query has rejected.
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const blocker = db.begin(async (tx) => {
      await tx`lock table allrice_d_entry_account_hosts in access exclusive mode`;
      const [backend] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      locked.resolve(backend!.pid);
      await release.promise;
    });
    void blocker.catch(locked.reject);
    const cancel = new AbortController();
    const reason = Error('BrandMedia Host proof cancelled during its SQL read');
    let check: Promise<unknown> | undefined;
    let settled = false;
    try {
      const pid = await locked.promise;
      const waiting = () => db`select pid from pg_stat_activity
        where ${pid}::int=any(pg_blocking_pids(pid))`;
      check = document
        .assertCurrent(context, cancel.signal, true)
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(async () => expect(await waiting()).toHaveLength(1), {
        interval: 10,
      });
      cancel.abort(reason);
      await vi.waitFor(() => expect(settled).toBe(true));
      await expect(check).resolves.toBe(reason);
      await vi.waitFor(async () => expect(await waiting()).toHaveLength(0));
      console.info(
        'BrandMedia Host read cancelled with the SQL lock still held',
      );
    } finally {
      cancel.abort(reason);
      release.resolve();
      await Promise.all([blocker, check]);
    }
    return { document, close };
  } catch (error) {
    await close();
    throw error;
  }
}
