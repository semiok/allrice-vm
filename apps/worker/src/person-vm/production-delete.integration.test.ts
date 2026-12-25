import type { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import {
  createServer,
  maxHeaderSize,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  accountFramePrefix,
  dEntrySavedThreadUnavailable,
  DEntryNativePrewarmAcceptedSchema,
  DEntryNativePrewarmResultSchema,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  accountPublicationHeader,
  accountPublicationPeerHeader,
  authenticatePlatformSession,
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryAuthorityFeed,
  createDedicatedDatabase,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  employeeManifest,
  employeeManifestChecksum,
  ensureBootstrapPortalPrincipal,
  findExistingDEntryAccountThread,
  hasUnfinishedDEntryA2Writes,
  openDEntryAccountThread,
  preparePersonNativeWebRoster,
  publishDEntryAccountOutput,
  readDEntryAccountDirectory,
  readDEntryEmployeeSessionOrigin,
  readPersonNativeWebRoster,
  recordDEntryA2Write,
  requireDEntryNativeIdentity,
  revokeSession,
  updateDEntryReleasePolicy,
  withDEntryAccountWorkDisk,
} from '@allrice/database';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  PersonVmDiskPool,
  PersonVmError,
  PersonVmService,
  PostgresPersonVmStore,
  type PersonVmAuthority,
  type PersonVmBinding,
} from '@allrice/person-vm';
import * as client from '../../../../packages/database/src/core/client.ts';
import { DiskPoolLedger } from '../../../../packages/person-vm/src/disk-pool-ledger.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { authorizeFixturePlatformAdministrator } from '../../../../packages/database/src/platform-authority.fixture.ts';
import {
  harness,
  signal,
  syntheticApfsRunner,
} from '../../../../packages/person-vm/src/test-support.ts';
import { createProductionPersonVmDeleteHttp } from './production-delete-http.js';
import {
  authorizeProductionPersonVmDeletion,
  createProductionPersonVmAuthority,
} from './production-authority.js';
import { createProductionCurrentPrewarm } from './production-prewarm.js';
import { createProductionAccountWorkbench } from './production-account-workbench.js';
import { installAssignedDEntryNativeRuntime } from '../business-runtime/native-prewarm.js';
import * as profile from '../d-entry/released-profile.js';
import type { OpenAccountNativeCarrier } from '../d-entry/account-workbench-owner.js';
import { createProductionAccountCarrier } from '../native-web/production-account-carrier.js';
import { createAccountTaskRuntime } from '../native-web/account-task-runtime.js';
import { accountWorkbenchCarrierRead } from '../native-web/account-authority-cache.js';
import { personNativeWebRoster } from '../native-web/composition.js';
import type {
  StageAAccountControlPort,
  StageAAccountGuestControl,
} from '../native-web/account-runtime.js';
import {
  captureDEntryAccountPublicationOwner,
  createDEntryAccountWorkbenchHandlers,
} from '../d-entry/account-workbench-http.js';
import { dEntryHttpDefaults } from '../d-entry/http.js';
import {
  installDEntryNativeDataPort,
  type DEntryNativeDataPort,
} from '../d-entry/native-data.js';
import {
  deferred,
  nativeEntryFixture,
  nativeEntryServer,
} from '../d-entry/native-entry.fixture.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
suite(
  'platform administrator personal VM deletion through real HTTP and PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let token: string, otherLogin: string;
    let operator: string, nonAdmin: string;
    let worker: ReturnType<typeof createServer>;
    let origin: string;
    let service: PersonVmService;
    let newService: (
      usePool?: boolean,
      prewarmAuthority?: PersonVmAuthority,
    ) => PersonVmService;
    let ledger: DiskPoolLedger;
    let store: PostgresPersonVmStore;
    let diskRoot: string;
    let disk: ApfsPersonVmDisk;
    let failKeyRemoval = false;
    let disconnectLeaseOnErase = false;
    let failImageCreation = false;
    let failRuntimeStart = false;
    let diskCreateAttempts = 0;
    let failDetach = false;
    let loseDetachReceipt = false;
    let revokeBeforeErase: string | undefined;
    let revokeAfterCheckpoint: string | undefined;
    let revokeDuringDiskRead: string | undefined;
    let checkLockedSessionId: string | undefined;
    let failDiskRead = false;
    let disconnectLeaseInPreflight = false;
    let leaseClient: ReturnType<typeof createDedicatedDatabase>;
    const nativeStates = new Map<string, 'running' | 'stopped' | 'absent'>();
    const retireAccount = new Map<string, () => Promise<void>>();
    const attachments = new Map<string, string>();
    const releasedHomes = new Set<string>();
    const stopped = new AbortController();

    async function post(
      login: string,
      body: Record<string, unknown>,
      extra?: HeadersInit,
    ) {
      const response = await fetch(
        origin + '/internal/platform/person-vm-delete',
        {
          method: 'POST',
          headers: {
            ...extra,
            ...(login && { authorization: `Bearer ${login}` }),
          },
          body: JSON.stringify(body),
        },
      );
      return { status: response.status, json: await response.json() };
    }
    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
      if (!fixture.databaseUrl)
        throw Error('Isolated database required for advisory lock namespace');
      // The authority feed owns a separate pg listener from the fixture pool.
      vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      await fixture.db.unsafe(`
        create function assert_retained_owner_released() returns trigger language plpgsql as $$
        begin
          if new.action='person_vm.platform.retain-disk.succeeded' and exists (
            select 1 from person_virtual_machines where vm_id=new.resource_id and lease_owner is not null
          ) then raise exception 'retained deletion committed before physical lease release'; end if;
          return new;
        end $$;
        create constraint trigger retained_owner_at_commit after insert on allrice_audit_events
          deferrable initially deferred for each row execute function assert_retained_owner_released();
      `);
      const admin = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'allrice-platform',
        organizationName: 'Platform',
        workspaceSlug: 'control-plane',
        workspaceName: 'Control',
        email: 'vm-delete-platform@example.test',
        displayName: 'Platform operator',
        role: 'member',
      });
      operator = admin.user.id;
      await authorizeFixturePlatformAdministrator(fixture.db, operator);
      token = (await createSession(operator)).token;
      otherLogin = (await createSession(operator)).token;
      const orgAdmin = await createTarget('admin');
      nonAdmin = (await createSession(orgAdmin.actor.id)).token;
      const root = join(fixture.storageRoot, 'vm-delete');
      await mkdir(root, { mode: 0o700 });
      const keys = new FilePersonVmKeyStore(join(root, 'keys'));
      const eraseKey = keys.delete.bind(keys);
      keys.delete = async (vmId) => {
        if (revokeAfterCheckpoint) await revokeSession(revokeAfterCheckpoint);
        if (disconnectLeaseOnErase) {
          await leaseClient.end({ timeout: 0 });
          throw Error('synthetic death of the erasing lease owner');
        }
        if (failKeyRemoval) throw Error('synthetic interruption after unlink');
        await eraseKey(vmId);
      };
      diskRoot = join(root, 'volume');
      ledger = new DiskPoolLedger(diskRoot);
      disk = new ApfsPersonVmDisk({
        root: diskRoot,
        keys,
        capacityGiB: 1,
        runner: syntheticApfsRunner(async ({ args, input, executable }) => {
          if (executable === '/usr/bin/plutil')
            return Buffer.from(input!).toString();
          if (args[0] === 'info')
            return JSON.stringify({
              images: [...attachments].map(([path, mount]) => ({
                'image-path': path,
                'system-entities': [{ 'mount-point': mount }],
              })),
            });
          if (args[0] === 'create') {
            diskCreateAttempts += 1;
            if (failImageCreation)
              throw Error('synthetic failure before APFS image creation');
            await writeFile(args.at(-1)!, 'isolated QA fixture');
          } else if (args[0] === 'imageinfo') {
            if (disconnectLeaseInPreflight) {
              await leaseClient.end({ timeout: 0 });
              throw Error('synthetic checkpoint preflight disconnection');
            }
            if (failDiskRead) throw Error('synthetic unreadable disk');
            await lstat(args[1]!);
            if (revokeDuringDiskRead) await revokeSession(revokeDuringDiskRead);
          } else if (args[0] === 'attach')
            attachments.set(args[1]!, args.at(-1)!);
          else if (args[0] === 'detach') {
            if (failDetach) throw Error('synthetic detach failure');
            for (const [path, mount] of attachments)
              if (mount === args[1]) attachments.delete(path);
            if (loseDetachReceipt) throw Error('synthetic detach reply lost');
          } else throw Error('Unexpected hdiutil operation');
          return '';
        }),
      });
      newService = (usePool = true, prewarmAuthority) => {
        store = new PostgresPersonVmStore(() => {
          leaseClient = createDedicatedDatabase(fixture.db);
          return leaseClient;
        });
        const h = harness(store);
        return new PersonVmService({
          store,
          disk,
          ...(usePool && {
            diskPool: new PersonVmDiskPool(
              diskRoot,
              store.diskPoolLocks(diskRoot),
              () => {},
            ),
          }),
          authority: prewarmAuthority ?? h.options.authority,
          ...(prewarmAuthority && {
            egress: h.egress,
            ownsEgressReceipt: (receipt) => h.active.has(receipt.bindingId),
          }),
          native: {
            ...h.native,
            status: async (binding, active) =>
              nativeStates.get(binding.vmId) ??
              h.native.status(binding, active),
            assertRetainedStartup: async (binding, mount, active) => {
              active.throwIfAborted();
              expect(nativeStates.get(binding.vmId)).toBe('stopped');
              expect([...attachments.values()]).toContain(mount);
            },
            releaseDiskHome: async (vmId) => {
              releasedHomes.add(vmId);
            },
          },
          runtime: {
            ...h.runtime,
            async start(...args) {
              if (failRuntimeStart) throw Error('synthetic startup failure');
              await h.runtime.start(...args);
            },
            async retireAfterNativeStop(binding) {
              if (revokeBeforeErase) await revokeSession(revokeBeforeErase);
              await retireAccount.get(binding.vmId)?.();
            },
          },
          async authorizePlatformDeletion(context, signal, sql) {
            await authorizeProductionPersonVmDeletion(context, signal, sql);
            if (sql && checkLockedSessionId)
              await expect(fixture.db`select id from allrice_sessions
                where id=${checkLockedSessionId} for update nowait`).rejects.toMatchObject(
                { code: '55P03' },
              );
          },
          leaseTtlMs: 5000,
          activityMaxAgeMs: 100,
          cleanupTimeoutMs: 1000,
        });
      };
      service = newService();
      const http = createProductionPersonVmDeleteHttp({
        authenticate: authenticatePlatformSession,
        lifetime: stopped.signal,
        execute: (context, input, active) =>
          service.deleteForPlatform(context, input, active),
      });
      worker = createServer((req, res) => void http.handle(req, res));
      worker.listen(0, '127.0.0.1');
      await once(worker, 'listening');
      const address = worker.address();
      if (!address || typeof address === 'string')
        throw Error('No test endpoint');
      origin = `http://127.0.0.1:${address.port}`;
    }, 120_000);
    afterAll(async () => {
      stopped.abort();
      if (worker?.listening) {
        worker.close();
        await once(worker, 'close');
      }
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await fixture?.close();
      }
      expect(attachments.size).toBe(0);
    });
    it('audits and clears an initial failed reservation that never produced an image', async () => {
      const owner = await createTarget();
      failImageCreation = true;
      try {
        await expect(service.create(owner, signal())).rejects.toMatchObject({
          code: 'PROVIDER_FAILED',
        });
      } finally {
        failImageCreation = false;
      }
      const personId = owner.actor.id;
      const review = await post(token, { action: 'review', personId });
      expect(review.json.target).toMatchObject({
        phase: 'failed',
        diskIdentitySha256: null,
      });
      const removed = await post(token, {
        action: 'purge-disk',
        personId,
        vmId: review.json.target.vmId,
        confirmationId: review.json.confirmationId,
      });
      expect(removed.json.vm).toMatchObject({
        phase: 'deleted',
        diskRetained: false,
      });
      expect(await store.read(personId)).toMatchObject({
        phase: 'deleted',
        diskRetained: false,
        verifiedWebSlotCapacity: null,
      });
    });
    const expiredTicket = { status: 410, json: { state: 'expired' } };
    const failedTicket = {
      status: 200,
      json: { state: 'failed', code: 'START_UNAVAILABLE' },
    };

    async function prewarmDeletionTarget(withThread = false) {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const admin = await authenticatePlatformSession(token);
      if (!admin) throw Error('Expected fixture administrator');
      await updateDEntryReleasePolicy(admin, {
        revision: 'initial',
        defaultGeneration: '3.x',
        selections: [{ organizationId: owner.organizationId, personId }],
      });
      const employee = await createEmployeeInstance(owner, {
        requestId: randomUUID(),
        workspaceId: owner.workspaceId,
        expectedOwnerId: personId,
        profile: { name: 'Disposable employee', description: 'Prewarm QA' },
      });
      const login = await createSession(personId);
      const thread = withThread
        ? await createChatSession(
            owner,
            {
              workspaceId: owner.workspaceId,
              employeeInstanceId: employee.id,
              title: 'Worker prewarm fixture',
            },
            { executionGeneration: '4.0' },
          )
        : undefined;
      const selection = {
        workspaceId: owner.workspaceId,
        employeeInstanceId: employee.id,
        ...(thread && { threadId: thread.id }),
      };
      const identity = await requireDEntryNativeIdentity(owner, selection);
      const originalService = service;
      const originalStore = store;
      const current = createProductionPersonVmAuthority(stopped.signal);
      const vm = (service = newService(true, current.authority));
      const prewarm = createProductionCurrentPrewarm({ vm, current });
      const dispatch = vi.fn(prewarm);
      const watch = vi.fn(dEntryHttpDefaults.watch);
      const isCurrent = vi.fn(dEntryHttpDefaults.prewarm.isCurrent!);
      const startPrewarm = vi.fn(dEntryHttpDefaults.prewarm.prewarm);
      const releaseGates: (() => void)[] = [];
      function gate() {
        const entered = deferred<void>();
        const resume = deferred<void>();
        releaseGates.push(resume.resolve);
        return { entered, resume };
      }
      function pauseDispatch() {
        const { entered, resume } = gate();
        const finished = deferred<boolean>();
        const publishBy = deferred<AbortSignal>();
        dispatch.mockImplementationOnce(async (...args) => {
          entered.resolve();
          await resume.promise;
          try {
            const result = await prewarm(...args);
            finished.resolve(true);
            return result;
          } catch (error) {
            finished.resolve(false);
            throw error;
          } finally {
            publishBy.resolve(AbortSignal.timeout(1_000));
          }
        });
        return { entered, resume, finished, publishBy: publishBy.promise };
      }
      function pauseCreate(when: 'before' | 'after') {
        const { entered, resume } = gate();
        const create = vm.create.bind(vm);
        vi.spyOn(vm, 'create').mockImplementationOnce(async (...args) => {
          const result = when === 'after' ? await create(...args) : undefined;
          entered.resolve();
          await resume.promise;
          return result ?? create(...args);
        });
        return { entered, resume };
      }
      function pauseBeforeIssue() {
        const { entered, resume } = gate();
        const watchCurrent = watch.getMockImplementation()!;
        watch.mockImplementationOnce(async (...args) => {
          const subscription = await watchCurrent(...args);
          entered.resolve();
          await resume.promise;
          return subscription;
        });
        return { entered, resume };
      }
      function pauseAfterSuccessfulIssueRead(purpose?: 'publish') {
        const { entered, resume } = gate();
        const check = isCurrent.getMockImplementation()!;
        isCurrent.mockImplementation(async (...args) => {
          if (args[4] !== 'issue' || args[5] !== purpose) return check(...args);
          isCurrent.mockImplementation(check);
          // Hold delivery of the real repeatable-read result to the handler.
          const current = await check(...args);
          expect(current).toBe(true);
          entered.resolve();
          await resume.promise;
          return current;
        });
        return { entered, resume };
      }
      function pauseAfterLeaseClaim() {
        const { entered, resume } = gate();
        const withLease = store.withLease.bind(store);
        vi.spyOn(store, 'withLease').mockImplementationOnce(
          (person, options, work) =>
            withLease(person, options, async (lease) => {
              entered.resolve();
              await resume.promise;
              return work(lease);
            }),
        );
        return { entered, resume };
      }
      const proof = vi.fn<
        NonNullable<DEntryNativeDataPort['assertEditorReady']>
      >(async (context, _identity, active, binding) => {
        if (!binding) throw Error('Expected the exact published binding');
        await vm.assertCurrentBinding(context, binding, active);
        return stopped.signal;
      });
      const uninstallData = installDEntryNativeDataPort({
        ...nativeEntryFixture().data,
        assertEditorReady: proof,
      });
      const runtime = installAssignedDEntryNativeRuntime({
        vm,
        startup: { catalog: vi.fn() },
        prewarmCurrent: dispatch,
        lifetime: stopped.signal,
      });
      const entry = await nativeEntryServer(undefined, {
        ...dEntryHttpDefaults,
        watch,
        prewarm: {
          ...dEntryHttpDefaults.prewarm,
          isCurrent,
          prewarm: startPrewarm,
        },
      });
      const headers = (loginToken: string) => ({
        authorization: `Bearer ${loginToken}`,
      });
      function open(loginToken = login.token) {
        return entry.request(
          'native-prewarm',
          {
            organizationId: owner.organizationId,
            selection,
            trigger: 'page',
          },
          headers(loginToken),
        );
      }
      async function openTicket(loginToken = login.token) {
        const response = await open(loginToken);
        expect(response.status).toBe(202);
        return DEntryNativePrewarmAcceptedSchema.parse(await response.json())
          .ticket.operationId;
      }
      function nextPrewarmCompletion() {
        const index = startPrewarm.mock.calls.length;
        return () =>
          vi.waitFor(
            () => {
              const result = startPrewarm.mock.settledResults[index];
              if (!result || result.type === 'incomplete')
                throw Error(`Prewarm operation ${index + 1} did not finish`);
            },
            { timeout: 5_000, interval: 20 },
          );
      }
      function nextColdPublication() {
        const startup = pauseDispatch();
        startup.resume.resolve();
        return () => vi.waitFor(() => startup.publishBy, { timeout: 5_000 });
      }
      async function openColdTicket(loginToken = login.token) {
        // Start the status deadline when physical startup finishes. The editor
        // proof and HTTP publication still share the original one-second budget.
        const publication = nextColdPublication();
        const operationId = await openTicket(loginToken);
        return { operationId, deadline: await publication() };
      }
      async function status(
        operationId: string,
        loginToken = login.token,
        active?: AbortSignal,
      ) {
        const query = new URLSearchParams({
          organizationId: owner.organizationId,
          ...selection,
          operationId,
        });
        const response = await fetch(
          `${entry.origin}/internal/d-entry/native-prewarm/status?${query}`,
          { headers: headers(loginToken), signal: active },
        );
        return { status: response.status, json: await response.json() };
      }
      async function ready(
        ticket: string | { operationId: string; deadline: AbortSignal },
        loginToken = login.token,
        timeout?: number,
      ) {
        // Plain tickets allow asynchronous publication. Cold tickets carry
        // the budget anchored to physical startup completion.
        const { operationId, deadline } =
          typeof ticket === 'string'
            ? {
                operationId: ticket,
                deadline: AbortSignal.timeout(timeout ?? 5_000),
              }
            : ticket;
        let stage = 'status';
        let observed: Awaited<ReturnType<typeof status>> | undefined;
        try {
          observed = await status(operationId, loginToken, deadline);
          while (
            observed.status === 200 &&
            observed.json?.state === 'starting'
          ) {
            await delay(50, undefined, { signal: deadline });
            observed = await status(operationId, loginToken, deadline);
          }
          expect(observed).toEqual({
            status: 200,
            json: { state: 'ready' },
          });
          stage = 'binding';
          return await vm.resolve(
            owner,
            timeout === undefined ? signal() : deadline,
          );
        } catch (error) {
          if (deadline.aborted && (stage === 'status' || timeout !== undefined))
            throw Error(
              `Prewarm ${stage} deadline (last HTTP status: ${observed?.status ?? 'none'}, state: ${observed?.json?.state ?? 'none'})`,
              {
                cause: error,
              },
            );
          throw error;
        }
      }
      async function row() {
        const value = await store.read(personId);
        if (!value) throw Error('Expected a persisted VM');
        return value;
      }
      async function deletionFence() {
        const [stored] = await fixture.db<
          { prewarm_deletion_fence: string | null }[]
        >`select prewarm_deletion_fence from person_virtual_machines where person_id=${personId}`;
        return stored?.prewarm_deletion_fence;
      }
      async function leaseRowVersion() {
        const [stored] = await fixture.db<
          { version: string; lease_owner: string | null }[]
        >`select xmin::text as version, lease_owner from person_virtual_machines
          where person_id=${personId}`;
        if (!stored) throw Error('Expected a VM row for lease observation');
        return stored;
      }
      async function purge(vmId: string, status = 200) {
        const review = await post(token, { action: 'review', personId });
        expect(review.status).toBe(200);
        expect(review.json.target.vmId).toBe(vmId);
        const erased = await post(token, {
          action: 'purge-disk',
          personId,
          vmId,
          confirmationId: review.json.confirmationId,
        });
        expect(erased.status, JSON.stringify(erased.json)).toBe(status);
        if (status === 200)
          expect(erased.json.vm).toMatchObject({
            vmId,
            phase: 'deleted',
            diskRetained: false,
          });
      }
      async function close(predecessor?: PersonVmBinding) {
        failImageCreation = false;
        failRuntimeStart = false;
        for (const release of releaseGates) release();
        const failures: unknown[] = [];
        async function cleanup(operation: () => unknown) {
          try {
            await operation();
          } catch (error) {
            failures.push(error);
          }
        }
        await cleanup(() => entry.close());
        await cleanup(() => runtime.close());
        if (failures.length === 0) await cleanup(purgeRetainedDisk);
        await cleanup(uninstallData);
        await cleanup(() => current.close());
        service = originalService;
        store = originalStore;
        if (failures.length)
          throw new AggregateError(failures, 'Prewarm fixture cleanup failed');

        async function purgeRetainedDisk() {
          const persisted = await store.read(personId);
          if (persisted?.diskRetained) {
            if (predecessor && persisted.phase === 'starting') {
              // The fixture seeded this stopped predecessor. Its cancelled
              // takeover has joined and released the original lease.
              expect(persisted).toMatchObject({
                ...predecessor,
                leaseOwner: null,
              });
              expect(nativeStates.get(predecessor.vmId)).toBe('stopped');
              await vm.shutdownOwned(predecessor, false);
              expect(await row()).toMatchObject({
                ...predecessor,
                phase: 'stopped',
                leaseOwner: null,
                egressReceipt: null,
              });
              expect(
                [...attachments.values()].map((mount) => basename(mount)),
              ).not.toContain(predecessor.vmId);
            }
            if (persisted.nativeCreated)
              nativeStates.set(persisted.vmId, 'stopped');
            await purge(persisted.vmId);
            nativeStates.delete(persisted.vmId);
          }
        }
      }
      return {
        owner,
        identity,
        personId,
        proof,
        dispatch,
        watch,
        isCurrent,
        pauseDispatch,
        pauseCreate,
        pauseBeforeIssue,
        pauseAfterSuccessfulIssueRead,
        pauseAfterLeaseClaim,
        open,
        openTicket,
        openColdTicket,
        nextPrewarmCompletion,
        nextColdPublication,
        status,
        ready,
        row,
        deletionFence,
        leaseRowVersion,
        purge,
        close,
        shutdownOwned: (binding: PersonVmBinding) =>
          vm.shutdownOwned(binding, false),
        create: () =>
          current.withCurrentSelection(owner, identity, signal(), () =>
            vm.create(owner, signal()),
          ),
      };
    }

    it.each(['pending reopen', 'first image failure'] as const)(
      'keeps a purged prewarm ticket expired through replacement (%s)',
      async (scenario) => {
        const f = await prewarmDeletionTarget();
        try {
          const diskAttemptsBefore = diskCreateAttempts;
          const pending =
            scenario === 'pending reopen' ? f.pauseDispatch() : undefined;
          if (pending) expect((await f.create()).phase).toBe('stopped');
          else failImageCreation = true;
          const completeOriginal = f.nextPrewarmCompletion();
          const originalTicket = await f.openTicket();
          if (pending) {
            await pending.entered.promise;
            expect(await f.status(originalTicket)).toEqual({
              status: 200,
              json: { state: 'starting' },
            });
          } else {
            await completeOriginal();
            await vi.waitFor(async () =>
              expect(await f.status(originalTicket)).toEqual(failedTicket),
            );
            failImageCreation = false;
          }
          const predecessor = await f.row();
          expect(predecessor).toMatchObject({
            leaseEpoch: 0,
            instanceId: null,
          });
          await f.purge(predecessor.vmId);
          expect(await f.status(originalTicket)).toEqual(expiredTicket);
          const replacement = f.pauseDispatch();
          const replacementTicket = await f.openTicket();
          expect(replacementTicket).not.toBe(originalTicket);
          await replacement.entered.promise;
          expect(await f.openTicket()).toBe(replacementTicket);
          expect(await f.status(originalTicket)).toEqual(expiredTicket);
          replacement.resume.resolve();
          expect(await replacement.finished.promise).toBe(true);
          const binding = await f.ready({
            operationId: replacementTicket,
            deadline: await replacement.publishBy,
          });
          expect(binding.vmId).not.toBe(predecessor.vmId);
          expect(binding.leaseEpoch).toBe(1);
          if (pending) {
            pending.resume.resolve();
            expect(await pending.finished.promise).toBe(false);
            await completeOriginal();
          }
          expect(await f.status(originalTicket)).toEqual(expiredTicket);
          expect(f.dispatch).toHaveBeenCalledTimes(2);
          expect(f.proof).toHaveBeenCalledOnce();
          expect(diskCreateAttempts - diskAttemptsBefore).toBe(2);
        } finally {
          await f.close();
        }
      },
    );

    it('keeps a parked initial ticket expired while its saved VM is purged and replaced', async () => {
      const f = await prewarmDeletionTarget();
      try {
        const paused = f.pauseCreate('after');
        const completeOriginal = f.nextPrewarmCompletion();
        const original = await f.openTicket();
        await paused.entered.promise;
        const predecessor = await f.row();
        expect(predecessor).toMatchObject({
          phase: 'stopped',
          leaseEpoch: 0,
          leaseOwner: null,
        });
        expect(await f.deletionFence()).toBeNull();
        expect(await f.status(original)).toEqual({
          status: 200,
          json: { state: 'starting' },
        });
        failKeyRemoval = true;
        try {
          await f.purge(predecessor.vmId, 503);
        } finally {
          failKeyRemoval = false;
        }
        expect(await f.row()).toMatchObject({
          vmId: predecessor.vmId,
          phase: 'deleted',
          diskRetained: true,
        });
        const fence = await f.deletionFence();
        expect(fence).toBeTruthy();
        expect(await f.status(original)).toEqual(expiredTicket);
        await f.purge(predecessor.vmId);
        expect(await f.deletionFence()).toBe(fence);
        const replacement = await f.openColdTicket();
        expect(replacement.operationId).not.toBe(original);
        expect(await f.ready(replacement)).toMatchObject({
          vmId: expect.not.stringContaining(predecessor.vmId),
          leaseEpoch: 1,
        });
        expect(await f.deletionFence()).toBe(fence);
        expect(await f.status(original)).toEqual(expiredTicket);
        paused.resume.resolve();
        await completeOriginal();
        expect(await f.status(original)).toEqual(expiredTicket);
        expect(f.proof).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    });

    it('never dispatches an unpolled first ticket in another login’s replacement VM', async () => {
      const f = await prewarmDeletionTarget();
      try {
        const paused = f.pauseDispatch();
        const completeOriginal = f.nextPrewarmCompletion();
        const original = await f.openTicket();
        await paused.entered.promise;
        const independent = (await createSession(f.personId)).token;
        failImageCreation = true;
        const failed = await f.openColdTicket(independent);
        await vi.waitFor(async () =>
          expect(await f.status(failed.operationId, independent)).toEqual(
            failedTicket,
          ),
        );
        failImageCreation = false;
        const predecessor = await f.row();
        await f.purge(predecessor.vmId);
        // No GET ever looked at the original ticket or saw the tombstone.
        const replacement = await f.openColdTicket(independent);
        const binding = await f.ready(replacement, independent);
        expect(binding.leaseEpoch).toBe(1);
        expect(binding.vmId).not.toBe(predecessor.vmId);
        paused.resume.resolve();
        expect(await paused.finished.promise).toBe(false);
        await completeOriginal();
        expect(await f.status(original)).toEqual(expiredTicket);
        expect(f.proof).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    });

    it('fences an older cold ticket across retaining and reopening the same VM', async () => {
      const f = await prewarmDeletionTarget();
      try {
        const prior = await f.create();
        const paused = f.pauseDispatch();
        const completeOriginal = f.nextPrewarmCompletion();
        const original = await f.openTicket();
        await paused.entered.promise;
        const retain = {
          action: 'retain-disk',
          personId: f.personId,
          vmId: prior.vmId,
          leaseEpoch: 0,
        };
        const retained = await post(token, retain);
        expect(retained.status).toBe(200);
        expect(retained.json.vm).toMatchObject({
          vmId: prior.vmId,
          phase: 'deleted',
          diskRetained: true,
        });
        const fence = await f.deletionFence();
        expect(fence).toBeTruthy();
        expect((await post(token, retain)).status).toBe(200);
        expect(await f.deletionFence()).toBe(fence);
        const restored = await f.openColdTicket();
        expect(restored.operationId).not.toBe(original);
        expect(await f.ready(restored)).toMatchObject({
          vmId: prior.vmId,
          leaseEpoch: 1,
        });
        expect(await f.deletionFence()).toBe(fence);
        paused.resume.resolve();
        expect(await paused.finished.promise).toBe(false);
        await completeOriginal();
        expect(await f.status(original)).toEqual(expiredTicket);
        expect(f.proof).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    });

    it('reports the real failure after an initial ticket claims an existing same-generation disk', async () => {
      const f = await prewarmDeletionTarget();
      try {
        const diskAttemptsBefore = diskCreateAttempts;
        const paused = f.pauseDispatch();
        const complete = f.nextPrewarmCompletion();
        const original = await f.openTicket();
        await paused.entered.promise;
        const prior = await f.create();
        expect(prior.phase).toBe('stopped');
        failRuntimeStart = true;
        paused.resume.resolve();
        expect(await paused.finished.promise).toBe(false);
        await complete();
        expect(await f.row()).toMatchObject({
          vmId: prior.vmId,
          leaseEpoch: 1,
          instanceId: expect.any(String),
          phase: 'stopped',
          leaseOwner: null,
        });
        expect(await f.deletionFence()).toBeNull();
        await vi.waitFor(async () =>
          expect(await f.status(original)).toEqual(failedTicket),
        );
        expect(f.proof).not.toHaveBeenCalled();
        expect(diskCreateAttempts - diskAttemptsBefore).toBe(1);
      } finally {
        await f.close();
      }
    });

    it.for(['before', 'after'] as const)(
      'starts an exact running request independently of a cold ticket parked %s create',
      { timeout: 25_000 },
      async (stage, test) => {
        const f = await prewarmDeletionTarget();
        try {
          const paused = f.pauseCreate(stage);
          const completeOlder = f.nextPrewarmCompletion();
          const older = await f.openTicket();
          const entered = new AbortController();
          try {
            await Promise.race([
              paused.entered.promise,
              delay(5_000, undefined, {
                signal: AbortSignal.any([test.signal, entered.signal]),
              }).then(() => {
                throw Error('Cold ticket did not enter VM create');
              }),
            ]);
          } catch (cause) {
            const last = await f
              .status(older, undefined, AbortSignal.timeout(1_000))
              .catch(() => undefined);
            throw Error(
              `Prewarm create was not reached (HTTP ${last?.status ?? 'none'}, state: ${last?.json?.state ?? 'none'})`,
              { cause },
            );
          } finally {
            entered.abort();
          }
          const independent = await createSession(f.personId);
          const current = await f.openTicket(independent.token);
          const binding = await f.ready(current, independent.token, 8_000);
          expect(f.proof.mock.calls).toEqual([
            [
              expect.objectContaining({ sessionId: independent.id }),
              f.identity,
              expect.any(AbortSignal),
              binding,
              expect.any(Function),
            ],
          ]);
          const fresh = await f.open();
          if (fresh.status === 202) {
            const { ticket } = DEntryNativePrewarmAcceptedSchema.parse(
              await fresh.json(),
            );
            expect(ticket.operationId).not.toBe(older);
            expect(await f.ready(ticket.operationId, undefined, 8_000)).toEqual(
              binding,
            );
          } else {
            expect(fresh.status).toBe(200);
            expect(
              DEntryNativePrewarmResultSchema.parse(await fresh.json()),
            ).toEqual({
              identity: f.identity,
              trigger: 'page',
            });
          }
          const healthy = await f.leaseRowVersion();
          expect(healthy.lease_owner).toBeNull();
          paused.resume.resolve();
          await completeOlder();
          await vi.waitFor(async () => {
            expect(await f.status(older)).toEqual(
              stage === 'after' ? failedTicket : expiredTicket,
            );
          });
          // A claim and subsequent release would still advance this PG version.
          expect(await f.leaseRowVersion()).toEqual(healthy);
          expect(await f.ready(current, independent.token, 8_000)).toEqual(
            binding,
          );
          expect(f.proof.mock.calls.map(([, , , binding]) => binding)).toEqual([
            binding,
            binding,
          ]);
          expect(f.dispatch).toHaveBeenCalledTimes(3);
        } finally {
          await f.close();
        }
      },
    );

    it('reuses the cold ticket after its create lease publishes a VM before the first instance', async () => {
      const f = await prewarmDeletionTarget();
      try {
        expect(await store.read(f.personId)).toBeNull();
        const paused = f.pauseCreate('after');
        const publication = f.nextColdPublication();
        const original = await f.openTicket();
        await paused.entered.promise;
        const reserved = await f.row();
        expect(reserved).toMatchObject({
          vmId: expect.any(String),
          phase: 'stopped',
          leaseEpoch: 0,
          instanceId: null,
          leaseOwner: null,
          diskRetained: true,
          nativeCreated: false,
        });
        const version = await f.leaseRowVersion();
        expect(await f.openTicket()).toBe(original);
        expect(await f.status(original)).toEqual({
          status: 200,
          json: { state: 'starting' },
        });
        expect(await f.leaseRowVersion()).toEqual(version);
        expect(f.dispatch).toHaveBeenCalledOnce();
        expect(f.proof).not.toHaveBeenCalled();
        paused.resume.resolve();
        expect(
          await f.ready({
            operationId: original,
            deadline: await publication(),
          }),
        ).toMatchObject({
          vmId: reserved.vmId,
          leaseEpoch: 1,
          instanceId: expect.any(String),
        });
        expect(f.dispatch).toHaveBeenCalledOnce();
        expect(f.proof).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    });

    it.each([
      ['same login', 'before issue'],
      ['same login', 'after a successful issue read'],
      ['different login', 'before issue'],
    ] as const)(
      'checks a cold POST prepared before the exact instance was saved by the %s (%s)',
      async (login, timing) => {
        const f = await prewarmDeletionTarget();
        const entered = deferred<void>();
        const resume = deferred<void>();
        const prove = f.proof.getMockImplementation()!;
        f.proof.mockImplementationOnce(async (...args) => {
          entered.resolve();
          await resume.promise;
          return prove(...args);
        });
        try {
          const owner =
            login === 'different login'
              ? (await createSession(f.personId)).token
              : undefined;
          const paused =
            timing === 'before issue'
              ? f.pauseBeforeIssue()
              : f.pauseAfterSuccessfulIssueRead();
          const opening = f.open();
          await Promise.race([
            paused.entered.promise,
            opening.then((response) => {
              throw Error(
                'POST ended before its watch barrier: ' + response.status,
              );
            }),
          ]);
          const original = await f.openTicket(owner);
          await entered.promise;
          expect(await f.row()).toMatchObject({
            phase: 'running',
            instanceId: expect.any(String),
            leaseOwner: null,
          });
          paused.resume.resolve();
          const delayed = await opening;
          const body = await delayed.json();
          if (login === 'same login')
            expect({ status: delayed.status, json: body }).toMatchObject({
              status: 202,
              json: {
                ticket: { operationId: original },
                identity: f.identity,
              },
            });
          else
            expect({ status: delayed.status, json: body }).toEqual(
              expiredTicket,
            );
          // A new prepare after publication still joins its own exact ticket.
          expect(await f.openTicket(owner)).toBe(original);
          expect(f.dispatch).toHaveBeenCalledOnce();
          resume.resolve();
          expect(await f.ready(original, owner)).toMatchObject({
            leaseEpoch: 1,
          });
        } finally {
          resume.resolve();
          await f.close();
        }
      },
    );

    it.each(['before issue', 'after a successful issue read'] as const)(
      'rejects a cold POST delayed %s when its login only has a hot ticket for the instance started by another login',
      async (timing) => {
        const f = await prewarmDeletionTarget();
        const proving = deferred<void>();
        const resume = deferred<void>();
        try {
          const independent = (await createSession(f.personId)).token;
          const paused =
            timing === 'before issue'
              ? f.pauseBeforeIssue()
              : f.pauseAfterSuccessfulIssueRead();
          const opening = f.open();
          await Promise.race([
            paused.entered.promise,
            opening.then((response) => {
              throw Error(
                'POST ended before its issue barrier: ' + response.status,
              );
            }),
          ]);
          expect(await store.read(f.personId)).toBeNull();
          const starter = await f.openColdTicket(independent);
          const binding = await f.ready(starter, independent);
          const healthy = await f.leaseRowVersion();
          expect(healthy.lease_owner).toBeNull();

          const prove = f.proof.getMockImplementation()!;
          f.proof.mockImplementationOnce(async (...args) => {
            proving.resolve();
            await resume.promise;
            return prove(...args);
          });
          const hot = await f.openTicket();
          await proving.promise;
          expect(hot).not.toBe(starter.operationId);
          expect(await f.status(hot)).toEqual({
            status: 200,
            json: { state: 'starting' },
          });

          paused.resume.resolve();
          const delayed = await opening;
          expect({
            status: delayed.status,
            json: await delayed.json(),
          }).toEqual(expiredTicket);
          // Hot proof precedes a call to the existing VM lifecycle in this fixture.
          expect(f.dispatch).toHaveBeenCalledOnce();
          expect(f.proof.mock.calls.map(([, , , current]) => current)).toEqual([
            binding,
            binding,
          ]);
          expect(await f.leaseRowVersion()).toEqual(healthy);
          resume.resolve();
          expect(await f.ready(hot)).toEqual(binding);
          expect(await f.ready(starter.operationId, independent)).toEqual(
            binding,
          );
          expect(f.dispatch).toHaveBeenCalledTimes(2);
          const [, employee, input] = f.dispatch.mock.calls[1]!;
          expect(employee).toEqual(f.identity);
          expect(input.target).toMatchObject({
            vmId: binding.vmId,
            instanceId: binding.instanceId,
            leaseEpoch: binding.leaseEpoch,
          });
          expect(await f.leaseRowVersion()).toEqual(healthy);
        } finally {
          resume.resolve();
          await f.close();
        }
      },
    );

    it.each([
      'normal failure',
      'failure during waiting verification',
      'thread revoked',
    ] as const)(
      'checks a duplicate hot thread POST after the original observer closes (%s)',
      async (outcome) => {
        const f = await prewarmDeletionTarget(true);
        const proving = deferred<void>();
        const finish = deferred<void>();
        try {
          const binding = await f.ready(await f.openTicket(), undefined, 8_000);
          const healthy = await f.leaseRowVersion();
          f.proof.mockImplementationOnce(
            async (_context, _identity, active) => {
              proving.resolve();
              await finish.promise;
              active.throwIfAborted();
              throw new PersonVmError('RUNTIME_NOT_READY');
            },
          );
          const hot = await f.openTicket();
          await proving.promise;
          const threadChecks = vi.fn();
          if (outcome === 'failure during waiting verification') {
            const watch = f.watch.getMockImplementation()!;
            f.watch.mockImplementationOnce(async (...args) => {
              const observation = await watch(...args);
              const assertThread = observation.assertTicketThread;
              if (!assertThread) throw Error('Expected a live thread observer');
              return {
                ...observation,
                async assertTicketThread(active: AbortSignal) {
                  await assertThread(active);
                  threadChecks();
                },
              };
            });
          }
          const paused = f.pauseAfterSuccessfulIssueRead();
          const duplicate = f.open();
          await Promise.race([
            paused.entered.promise,
            duplicate.then((response) => {
              throw Error(
                'POST ended before its issue barrier: ' + response.status,
              );
            }),
          ]);
          const incoming = await f.watch.mock.results.at(-1)!.value;
          const waiting =
            outcome === 'failure during waiting verification'
              ? f.pauseAfterSuccessfulIssueRead('publish')
              : undefined;
          paused.resume.resolve();
          // Let the POST select the still pending ticket and await its proof.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (outcome === 'thread revoked') {
            const archived =
              await fixture.db`update allrice_chat_sessions set archived_at=clock_timestamp()
              where id=${f.identity.threadId} and owner_id=${f.personId} and archived_at is null returning id`;
            expect(archived).toHaveLength(1);
            await vi.waitFor(() => expect(incoming.revoked.aborted).toBe(true));
          }
          if (waiting) {
            await Promise.race([
              waiting.entered.promise,
              duplicate.then((response) => {
                throw Error(
                  'POST ended before its waiting reply check: ' +
                    response.status,
                );
              }),
            ]);
            expect(threadChecks).toHaveBeenCalledTimes(2);
          }
          finish.resolve();
          if (waiting) {
            await vi.waitFor(async () =>
              expect(await f.status(hot)).toEqual(failedTicket),
            );
            waiting.resume.resolve();
          }
          const reply = await duplicate;
          if (outcome !== 'thread revoked') {
            expect(reply.status).toBe(202);
            expect(
              DEntryNativePrewarmAcceptedSchema.parse(await reply.json()),
            ).toMatchObject({
              identity: f.identity,
              ticket: { operationId: hot },
            });
            expect(await f.status(hot)).toEqual(failedTicket);
            if (waiting) {
              expect(threadChecks).toHaveBeenCalledTimes(3);
              expect(
                f.isCurrent.mock.calls.filter(
                  (call) => call[4] === 'failed' && call[5] === 'publish',
                ),
              ).toHaveLength(1);
            }
          } else {
            expect(reply.status).toBe(404);
            expect(await reply.json()).toMatchObject({
              error: { code: 'RESOURCE_NOT_FOUND' },
            });
            expect((await f.status(hot)).status).toBe(404);
          }
          expect(f.proof.mock.calls.map(([, , , current]) => current)).toEqual([
            binding,
            binding,
          ]);
          expect(f.dispatch).toHaveBeenCalledOnce();
          expect(await f.leaseRowVersion()).toEqual(healthy);
        } finally {
          finish.resolve();
          await f.close();
        }
      },
    );

    it('issues a fresh hot ticket when the old thread observation ended before the new one began', async () => {
      const f = await prewarmDeletionTarget(true);
      const feed = createDEntryAuthorityFeed(process.env.DATABASE_URL!);
      const detached = deferred<void>();
      const joinOriginal = deferred<void>();
      const failOriginal = deferred<void>();
      const finishNewProof = deferred<void>();
      f.watch.mockImplementation(
        (context, selection, identity, active, _feed, verify) =>
          dEntryHttpDefaults.watch(
            context,
            selection,
            identity,
            active,
            feed,
            verify,
          ),
      );
      try {
        const binding = await f.ready(await f.openColdTicket());
        const healthy = await f.leaseRowVersion();
        const watch = f.watch.getMockImplementation()!;
        f.watch.mockImplementationOnce(async (...args) => {
          const original = await watch(...args);
          return {
            ...original,
            async close() {
              await original.close();
              detached.resolve();
              await joinOriginal.promise;
            },
          };
        });
        const prove = f.proof.getMockImplementation()!;
        f.proof.mockImplementationOnce(async () => {
          await failOriginal.promise;
          throw new PersonVmError('RUNTIME_NOT_READY');
        });
        const old = await f.openTicket();
        const original = await f.watch.mock.results.at(-1)!.value;
        failOriginal.resolve();
        await detached.promise;

        // A database fixture for the continuity boundary, with no restore route.
        for (const archivedAt of [new Date(), null]) {
          const changed =
            await fixture.db`update allrice_chat_sessions set archived_at=${archivedAt}
            where id=${f.identity.threadId} and owner_id=${f.personId} returning id`;
          expect(changed).toHaveLength(1);
          await feed.observeThroughCommit(signal());
        }
        expect(original.revoked.aborted).toBe(false);
        f.proof.mockImplementationOnce(async (...args) => {
          await finishNewProof.promise;
          return prove(...args);
        });
        const paused = f.pauseAfterSuccessfulIssueRead();
        const response = f.open();
        await Promise.race([
          paused.entered.promise,
          response.then((reply) => {
            throw Error('POST ended before fresh issue: ' + reply.status);
          }),
        ]);
        paused.resume.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        joinOriginal.resolve();
        const reply = await response;
        expect(reply.status).toBe(202);
        const { ticket } = DEntryNativePrewarmAcceptedSchema.parse(
          await reply.json(),
        );
        expect(ticket.operationId).not.toBe(old);
        expect(f.proof).toHaveBeenCalledTimes(3);
        expect(await f.leaseRowVersion()).toEqual(healthy);
        finishNewProof.resolve();
        expect(await f.ready(ticket.operationId)).toEqual(binding);
        expect(f.dispatch).toHaveBeenCalledTimes(2);
      } finally {
        failOriginal.resolve();
        joinOriginal.resolve();
        finishNewProof.resolve();
        try {
          await f.close();
        } finally {
          await feed.close();
        }
      }
    });

    it.each(['ready read', 'timeout fallback'] as const)(
      'expires a shared hot reply with the ordinary stop lease during %s',
      async (timing) => {
        const f = await prewarmDeletionTarget();
        const finishProof = deferred<void>();
        const readyEntered = deferred<void>();
        const allowReadyRead = deferred<void>();
        let releaseStop: (() => void) | undefined;
        let stopping: Promise<void> | undefined;
        try {
          const binding = await f.ready(await f.openColdTicket());
          const prove = f.proof.getMockImplementation()!;
          f.proof.mockImplementationOnce(async (...args) => {
            await finishProof.promise;
            return prove(...args);
          });
          const hot = await f.openTicket();
          const paused = f.pauseAfterSuccessfulIssueRead();
          const duplicate = f.open();
          await Promise.race([
            paused.entered.promise,
            duplicate.then((response) => {
              throw Error(
                'POST ended before its issue barrier: ' + response.status,
              );
            }),
          ]);
          const check = f.isCurrent.getMockImplementation()!;
          f.isCurrent.mockImplementation(async (...args) => {
            if (args[4] !== 'ready' || args[5] !== 'publish')
              return check(...args);
            readyEntered.resolve();
            await allowReadyRead.promise;
            const current = await check(...args);
            expect(current).toBe(false);
            return current;
          });
          paused.resume.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
          finishProof.resolve();
          await Promise.race([
            readyEntered.promise,
            duplicate.then((response) => {
              throw Error(
                'POST ended before its ready read: ' + response.status,
              );
            }),
          ]);

          const stop = f.pauseAfterLeaseClaim();
          releaseStop = stop.resume.resolve;
          nativeStates.set(binding.vmId, 'stopped');
          stopping = f.shutdownOwned(binding);
          void stopping.catch(() => {});
          await stop.entered.promise;
          expect(await f.row()).toMatchObject({
            ...binding,
            phase: 'running',
            leaseOwner: expect.any(String),
          });
          const claimed = await f.leaseRowVersion();
          if (timing === 'ready read') allowReadyRead.resolve();
          const reply = await duplicate;
          expect({ status: reply.status, json: await reply.json() }).toEqual(
            expiredTicket,
          );
          expect(await f.status(hot)).toEqual(expiredTicket);
          expect(
            f.isCurrent.mock.calls.filter(
              (call) => call[4] === 'issue' && call[5] === 'publish',
            ),
          ).toHaveLength(0);
          expect(
            f.isCurrent.mock.calls.filter(
              (call) => call[4] === 'waiting' && call[5] === 'publish',
            ),
          ).toHaveLength(timing === 'timeout fallback' ? 1 : 0);
          expect(await f.leaseRowVersion()).toEqual(claimed);
          expect(f.dispatch).toHaveBeenCalledTimes(2);
          stop.resume.resolve();
          await stopping;
        } finally {
          finishProof.resolve();
          allowReadyRead.resolve();
          releaseStop?.();
          try {
            await stopping;
          } finally {
            await f.close();
          }
        }
      },
    );

    it.each(['issue', 'reuse', 'operation'] as const)(
      'uses the correct HTTP result when %s SQL sees revocation before its notification is handled',
      async (mode) => {
        const f = await prewarmDeletionTarget();
        const feed = createDEntryAuthorityFeed(process.env.DATABASE_URL!);
        const subscribe = feed.subscribe.bind(feed);
        const blocked: (() => void)[] = [];
        vi.spyOn(feed, 'subscribe').mockImplementation((listener, active) =>
          subscribe(
            {
              ...listener,
              changed(change) {
                if (
                  change.table === 'allrice_memberships' &&
                  change.personId === f.personId
                )
                  blocked.push(() => listener.changed(change));
                else listener.changed(change);
              },
            },
            active,
          ),
        );
        f.watch.mockImplementation(
          (context, selection, identity, signal, _feed, verify) =>
            dEntryHttpDefaults.watch(
              context,
              selection,
              identity,
              signal,
              feed,
              verify,
            ),
        );
        const productionCheck = dEntryHttpDefaults.prewarm.isCurrent!;
        let withdraw = false;
        let predecessor: PersonVmBinding | undefined;
        f.isCurrent.mockImplementation(async (...args) => {
          const active = args[3];
          if (withdraw && args[4] === mode) {
            withdraw = false;
            const withdrawn =
              await fixture.db`update allrice_memberships set active=false
                where user_id=${f.personId} and organization_id=${f.owner.organizationId} and active
                returning id`;
            expect(withdrawn.length).toBeGreaterThan(0);
            await feed.observeThroughCommit(active);
            expect(blocked).toHaveLength(
              withdrawn.length * (mode === 'reuse' ? 2 : 1),
            );
            expect(active.aborted).toBe(false);
          }
          return productionCheck(...args);
        });
        async function expectDenied(response: Response) {
          expect(response.status).toBe(404);
          expect(await response.json()).toMatchObject({
            error: { code: 'RESOURCE_NOT_FOUND' },
          });
        }
        try {
          if (mode === 'issue') {
            withdraw = true;
            await expectDenied(await f.open());
            expect(withdraw).toBe(false);
            expect(f.dispatch).not.toHaveBeenCalled();
            expect(await store.read(f.personId)).toBeNull();
            return;
          }

          const prior = await f.ready(await f.openColdTicket());
          nativeStates.set(prior.vmId, 'stopped');
          // Emulate a prior worker loss before it published running. Its exact
          // stopped instance, retained disk and port receipt are from real startup.
          const orphaned =
            await fixture.db`update person_virtual_machines set phase='starting'
            where vm_id=${prior.vmId} and instance_id=${prior.instanceId} and phase='running'
              and lease_epoch=${prior.leaseEpoch} and lease_owner is null
            returning instance_id`;
          expect(orphaned).toHaveLength(1);
          predecessor = prior;
          const delayed = mode === 'reuse' ? f.pauseBeforeIssue() : undefined;
          const opening = delayed && f.open();
          if (delayed && opening)
            await Promise.race([
              delayed.entered.promise,
              opening.then((response) => {
                throw Error(
                  'POST ended before its watch barrier: ' + response.status,
                );
              }),
            ]);

          const physical = f.pauseAfterLeaseClaim();
          const original = await f.openTicket();
          await physical.entered.promise;
          expect(await f.row()).toMatchObject({
            ...prior,
            phase: 'starting',
            leaseOwner: expect.any(String),
          });
          const claimed = await f.leaseRowVersion();
          withdraw = true;
          if (delayed && opening) {
            delayed.resume.resolve();
            await expectDenied(await opening);
          } else {
            expect(await f.status(original)).toEqual(expiredTicket);
          }
          expect(withdraw).toBe(false);
          expect(await f.leaseRowVersion()).toEqual(claimed);
          expect(f.dispatch).toHaveBeenCalledTimes(2);
        } finally {
          for (const notify of blocked) notify();
          try {
            await f.close(predecessor);
          } finally {
            await feed.close();
          }
        }
      },
    );

    it('does not issue a retained-disk ticket when an actual purge finishes during the prepared POST', async () => {
      const f = await prewarmDeletionTarget();
      try {
        const prior = await f.create();
        failKeyRemoval = true;
        try {
          await f.purge(prior.vmId, 503);
        } finally {
          failKeyRemoval = false;
        }
        const fence = await f.deletionFence();
        expect(fence).toBeTruthy();
        expect(await f.row()).toMatchObject({
          phase: 'deleted',
          diskRetained: true,
        });
        const paused = f.pauseBeforeIssue();
        const opening = f.open();
        await Promise.race([
          paused.entered.promise,
          opening.then((response) => {
            throw Error(
              'POST finished before the issuance barrier: ' + response.status,
            );
          }),
        ]);
        await f.purge(prior.vmId);
        expect(await f.deletionFence()).toBe(fence);
        expect(await f.row()).toMatchObject({
          phase: 'deleted',
          diskRetained: false,
        });
        paused.resume.resolve();
        const expired = await opening;
        expect({ status: expired.status, json: await expired.json() }).toEqual(
          expiredTicket,
        );
        expect(f.dispatch).not.toHaveBeenCalled();
        const replacement = f.pauseDispatch();
        const next = await f.openTicket();
        const startupWait = { timeout: 5_000 };
        await vi.waitFor(() => replacement.entered.promise, startupWait);
        expect(await f.status(next)).toEqual({
          status: 200,
          json: { state: 'starting' },
        });
        replacement.resume.resolve();
        expect(
          await vi.waitFor(() => replacement.finished.promise, startupWait),
        ).toBe(true);
        expect(
          await f.ready({
            operationId: next,
            deadline: await replacement.publishBy,
          }),
        ).toMatchObject({
          vmId: expect.not.stringContaining(prior.vmId),
          leaseEpoch: 1,
        });
        expect(f.dispatch).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    }, 15_000);
    it('retains the complete image when an administrator is revoked or detach cannot be confirmed', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const { vmId } = await service.create(owner, signal());
      const instanceId = randomUUID();
      await fixture.db`update person_virtual_machines
        set instance_id=${instanceId},native_created=true,lease_epoch=1 where vm_id=${vmId}`;
      nativeStates.set(vmId, 'stopped');
      const review = { action: 'review', personId };
      const revoke = (await createSession(operator)).token;
      const first = await post(revoke, review);
      function purge(confirmationId: string) {
        return { action: 'purge-disk', personId, vmId, confirmationId };
      }
      const receipt = {
        bindingId: randomUUID(),
        gatewayPorts: [49152],
        binding: {
          vmId,
          instanceId,
          personId,
          organizationId: owner.organizationId,
          leaseEpoch: 1,
        },
      };
      await fixture.db`update person_virtual_machines
        set egress_receipt=${fixture.db.json(receipt)} where vm_id=${vmId}`;
      const unowned = await post(token, review);
      expect(
        (await post(token, purge(unowned.json.confirmationId))).status,
      ).toBe(409);
      const [rejected] =
        await fixture.db`select egress_receipt from person_virtual_machines where vm_id=${vmId}`;
      expect(rejected?.egress_receipt).toEqual(receipt);
      const releasedCapacity = () =>
        fixture.db`select lease_epoch::integer as lease_epoch from person_vm_audit
          where vm_id=${vmId} and action='capacity.release' and result='succeeded'`;
      expect(await releasedCapacity()).toEqual([]);
      await fixture.db`update person_virtual_machines set egress_receipt=null where vm_id=${vmId}`;
      revokeBeforeErase = revoke;
      try {
        expect(
          (await post(revoke, purge(first.json.confirmationId))).status,
        ).toBe(403);
        expect(nativeStates.get(vmId)).toBe('stopped');
        expect(releasedHomes.delete(vmId)).toBe(true);
      } finally {
        revokeBeforeErase = undefined;
      }
      // Even with no configured budget, preserve proof of the physical join.
      // The later erasure authorization cannot replace that host fact.
      expect(await releasedCapacity()).toEqual([{ lease_epoch: 1 }]);
      const second = await post(token, review);
      failDetach = true;
      try {
        expect(
          (await post(token, purge(second.json.confirmationId))).status,
        ).toBe(409);
        expect(nativeStates.get(vmId)).toBe('stopped');
        expect(releasedHomes.has(vmId)).toBe(false);
      } finally {
        failDetach = false;
      }
      expect(await releasedCapacity()).toEqual([{ lease_epoch: 1 }]);
      expect(
        (
          await post(token, {
            action: 'retain-disk',
            personId,
            vmId,
            leaseEpoch: 1,
          })
        ).json.vm,
      ).toMatchObject({
        phase: 'deleted',
        diskRetained: true,
      });
      expect(releasedHomes.has(vmId)).toBe(true);
      const third = await post(token, review);
      expect(
        (await post(token, purge(third.json.confirmationId))).json.vm
          .diskRetained,
      ).toBe(false);
    });
    it('purges after an exact external stop even when the local account dispatcher had failed', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const { vmId } = await service.create(owner, signal());
      const host = {
        personId,
        organizationId: owner.organizationId,
        vmId,
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      await fixture.db`update person_virtual_machines
        set phase='failed',instance_id=${host.instanceId},native_created=true,
          lease_epoch=${host.leaseEpoch} where vm_id=${vmId}`;
      nativeStates.set(vmId, 'running');
      const accountStore = createDEntryAccountHostStore(fixture.db);
      const failure = Error('isolated account dispatcher failure');
      const writer = vi
        .spyOn(accountStore, 'withWriter')
        .mockRejectedValueOnce(failure);
      // An empty dispatcher no longer calls the writer. Stage a due task
      // so this fixture still fails at its original writer boundary.
      const ticket = randomUUID();
      await fixture.db`insert into allrice_d_entry_task_quotas (person_id)
        values (${personId}) on conflict do nothing`;
      await fixture.db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
          thread_id,vm_id,native_session_id,source,request_id,input)
        values (${ticket},1,1,${personId},${owner.organizationId},${owner.workspaceId},
          ${randomUUID()},${randomUUID()},${vmId},${randomUUID()},'schedule',${randomUUID()},'{}')`;
      const forbidden = async () => {
        throw Error('unexpected native task');
      };
      const runtime = createAccountTaskRuntime({
        host,
        lifetime: stopped.signal,
        store: accountStore,
        authorizePrompt: forbidden,
        businessProof: {
          assertSource: forbidden,
          assertBuiltinModule: forbidden,
          assertScheduleAdmission: forbidden,
        },
        ports: {
          sessionAuthority: { dispatch: forbidden },
          sessionNative: {
            ensurePreset: forbidden,
            create: forbidden,
            inspect: forbidden,
            selectBlankPreset: forbidden,
          },
          recoveryAuthority: { withCurrent: forbidden },
          nativeInbox: {
            send: forbidden,
            observe: forbidden,
            resume: forbidden,
          },
        },
      });
      const retire = vi.fn(runtime.close);
      retireAccount.set(vmId, retire);
      const attached = () =>
        [...attachments.values()].some((mount) => basename(mount) === vmId);
      const review = { action: 'review', personId };
      const purge = async () => {
        const reviewed = await post(token, review);
        expect(reviewed.status).toBe(200);
        return post(token, {
          action: 'purge-disk',
          personId,
          vmId,
          confirmationId: reviewed.json.confirmationId,
        });
      };
      try {
        await expect(runtime.done).rejects.toBe(failure);
        expect(writer).toHaveBeenCalledOnce();
        await fixture.db`delete from allrice_d_entry_task_queue where id=${ticket}`;
        expect(runtime.revoked.reason).toBe(failure);
        expect(await purge()).toEqual({
          status: 409,
          json: { error: 'ACTIVITY_UNKNOWN' },
        });
        expect(retire).not.toHaveBeenCalled();
        expect(releasedHomes.has(vmId)).toBe(false);
        expect(attached()).toBe(true);

        nativeStates.set(vmId, 'stopped');
        expect(await purge()).toMatchObject({
          status: 200,
          json: { vm: { phase: 'deleted', diskRetained: false } },
        });
        expect(retire).toHaveBeenCalledOnce();
        expect(releasedHomes.has(vmId)).toBe(true);
        expect(attached()).toBe(false);
        expect(await store.read(personId)).toMatchObject({
          phase: 'deleted',
          diskRetained: false,
          leaseOwner: null,
        });
      } finally {
        retireAccount.delete(vmId);
        await Promise.allSettled([runtime.close()]);
        await fixture.db`delete from allrice_d_entry_task_queue where id=${ticket}`;
      }
    });
    async function createTarget(role: 'admin' | 'member' = 'member') {
      const person = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'vm-delete-company',
        organizationName: 'Company',
        workspaceSlug: 'test-workspace',
        workspaceName: 'Workspace',
        email: `${randomUUID()}@example.test`,
        displayName: 'Disposable target',
        role,
      });
      if (role === 'admin')
        await fixture.db`update allrice_memberships set role='admin' where user_id=${person.user.id}`;
      const login = await createSession(person.user.id);
      const context = await authenticateSession(login.token, {
        organizationId: person.organizationId,
        workspaceId: person.workspaceId,
      });
      if (!context?.workspaceId) throw Error('Expected scoped fixture owner');
      return { ...context, workspaceId: context.workspaceId };
    }
    it('uses the ordinary canonical lock for mixed-case IDs and never reports retention after purge', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id.toUpperCase();
      const { vmId } = await service.create(owner, signal());
      const review = { action: 'review', personId };
      await store.withLease(
        owner.actor.id,
        { now: () => new Date(), ttlMs: 5000 },
        async () => {
          expect((await post(token, review)).status).toBe(409);
        },
      );
      const candidate = await post(token, review);
      expect(candidate.status).toBe(200);
      expect(candidate.json.target.personId).toBe(owner.actor.id);
      const erased = await post(token, {
        action: 'purge-disk',
        personId,
        vmId: vmId.toUpperCase(),
        confirmationId: candidate.json.confirmationId.toUpperCase(),
      });
      expect(erased.json.vm).toMatchObject({
        phase: 'deleted',
        diskRetained: false,
      });
      expect(
        (
          await post(token, {
            action: 'retain-disk',
            personId,
            vmId: vmId.toUpperCase(),
            leaseEpoch: candidate.json.target.leaseEpoch,
          })
        ).status,
      ).toBe(409);
      const [denied] =
        await fixture.db`select actor_id from allrice_audit_events
        where resource_id=${vmId} and action='person_vm.platform.retain-disk.denied'`;
      expect(denied?.actor_id).toBe(operator);
    });
    it.each([
      ['retain-disk', false],
      ['retain-disk', true],
      ['purge-disk', false],
      ['purge-disk', true],
    ] as const)(
      'sets detach recovery from platform %s with native instance=%s',
      async (action, hasInstance) => {
        const owner = await createTarget();
        const personId = owner.actor.id;
        const { vmId } = await service.create(owner, signal());
        const target = { vmId, tier: 'warm' } as const;
        await disk.attach(target, signal());
        if (hasInstance) {
          await fixture.db`update person_virtual_machines
            set instance_id=${randomUUID()},native_created=true,lease_epoch=1
            where vm_id=${vmId}`;
          nativeStates.set(vmId, 'stopped');
        }
        const review = await post(token, { action: 'review', personId });
        expect(review.status).toBe(200);
        const purge = action === 'purge-disk';
        const detach = vi.spyOn(disk, 'detach');
        try {
          const result = await post(token, {
            action,
            personId,
            vmId,
            ...(purge
              ? { confirmationId: review.json.confirmationId }
              : { leaseEpoch: review.json.target.leaseEpoch }),
          });
          expect(result.status).toBe(200);
          expect(result.json.vm).toMatchObject({
            phase: 'deleted',
            diskRetained: !purge,
          });
          expect(detach).toHaveBeenCalledExactlyOnceWith(
            target,
            expect.any(AbortSignal),
            expect.any(Function),
            purge ? { skipWorkDiskRecovery: true } : undefined,
          );
          expect(releasedHomes.has(vmId)).toBe(true);
        } finally {
          detach.mockRestore();
        }
      },
    );
    it('audits a broken disk read and permits a new Worker to resume before a retained disk has an erase checkpoint', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const { vmId } = await service.create(owner, signal());
      const review = { action: 'review', personId };
      const first = await post(token, review);
      const epoch = first.json.target.leaseEpoch;
      expect(
        (
          await post(token, {
            action: 'retain-disk',
            personId,
            vmId,
            leaseEpoch: epoch,
          })
        ).status,
      ).toBe(200);
      const reviewed = await post(token, review);
      function purge(confirmationId: string) {
        return { action: 'purge-disk', personId, vmId, confirmationId };
      }
      failDiskRead = true;
      try {
        expect(
          (await post(token, purge(reviewed.json.confirmationId))).status,
        ).toBe(503);
      } finally {
        failDiskRead = false;
      }
      const [failed] =
        await fixture.db`select actor_id,request_id,metadata from allrice_audit_events
        where resource_id=${vmId} and action='person_vm.platform.purge-disk.failed'`;
      expect(failed).toMatchObject({
        actor_id: operator,
        request_id: expect.any(String),
        metadata: {
          personId,
          vmId,
          diskUnverified: true,
          diskIdentitySha256: null,
          reviewedDiskIdentitySha256: reviewed.json.target.diskIdentitySha256,
        },
      });
      disconnectLeaseInPreflight = true;
      try {
        expect(
          (await post(token, purge(reviewed.json.confirmationId))).status,
        ).toBe(503);
      } finally {
        disconnectLeaseInPreflight = false;
      }
      const [unstranded] =
        await fixture.db`select phase,disk_retained,lease_owner from person_virtual_machines where vm_id=${vmId}`;
      expect(unstranded).toEqual({
        phase: 'deleted',
        disk_retained: true,
        lease_owner: null,
      });
      service = newService();
      const renewed = await post(token, review);
      expect(
        (await post(token, purge(renewed.json.confirmationId))).json.vm
          .diskRetained,
      ).toBe(false);
    });
    it('completes an already-authorized erasure after the platform login is revoked', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const { vmId } = await service.create(owner, signal());
      const session = await createSession(operator);
      const reviewed = await post(session.token, {
        action: 'review',
        personId,
      });
      revokeAfterCheckpoint = session.token;
      checkLockedSessionId = session.id;
      try {
        const erased = await post(session.token, {
          action: 'purge-disk',
          personId,
          vmId,
          confirmationId: reviewed.json.confirmationId,
        });
        expect(erased.json.vm).toMatchObject({
          phase: 'deleted',
          diskRetained: false,
        });
      } finally {
        revokeAfterCheckpoint = undefined;
        checkLockedSessionId = undefined;
      }
      expect(
        (await post(session.token, { action: 'review', personId })).status,
      ).toBe(403);
    });
    it('audits a purge denied when the administrator is revoked during inspection', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const { vmId } = await service.create(owner, signal());
      const session = await createSession(operator);
      const reviewed = await post(session.token, {
        action: 'review',
        personId,
      });
      revokeDuringDiskRead = session.token;
      try {
        expect(
          (
            await post(session.token, {
              action: 'purge-disk',
              personId,
              vmId,
              confirmationId: reviewed.json.confirmationId,
            })
          ).status,
        ).toBe(403);
      } finally {
        revokeDuringDiskRead = undefined;
      }
      const [denied] =
        await fixture.db`select actor_id, reason, metadata from allrice_audit_events
        where resource_id=${vmId} and action='person_vm.platform.purge-disk.denied'`;
      expect(denied).toMatchObject({
        actor_id: operator,
        reason: 'AUTHORIZATION_DENIED',
        metadata: {
          personId,
          diskIdentitySha256: reviewed.json.target.diskIdentitySha256,
        },
      });
      expect((await store.read(personId))?.diskRetained).toBe(true);
    });
    it('requires real platform authorization for exact disk purge, preserving employees created after compute retirement', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      const admin = await authenticatePlatformSession(token);
      if (!admin) throw Error('Expected fixture administrator');
      await updateDEntryReleasePolicy(admin, {
        revision: 'initial',
        defaultGeneration: '3.x',
        selections: [{ organizationId: owner.organizationId, personId }],
      });
      const employee = {
        requestId: randomUUID(),
        workspaceId: owner.workspaceId,
        expectedOwnerId: personId,
        profile: {
          name: 'Disposable employee',
          description: 'QA creation after compute retirement',
        },
      };
      const created = await service.create(owner, signal());
      const request = { action: 'review', personId };
      expect((await post('', request)).status).toBe(401);
      expect((await post(nonAdmin, request)).status).toBe(403);
      expect(
        (await post(token, request, { origin: 'https://other.example.test' }))
          .status,
      ).toBe(404);
      expect(
        (await post(token, { ...request, extra: 'a'.repeat(2048) })).status,
      ).toBe(413);
      const review = await post(token, request);
      expect(review.status).toBe(200);
      const target = review.json.target;
      expect(target).toMatchObject({
        personId,
        vmId: created.vmId,
        phase: 'stopped',
        diskRetained: true,
        diskIdentitySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const purge = {
        action: 'purge-disk',
        personId,
        vmId: created.vmId,
        confirmationId: review.json.confirmationId,
      };
      expect((await post(otherLogin, purge)).status).toBe(403);
      expect((await post(token, { ...purge, vmId: randomUUID() })).status).toBe(
        409,
      );
      expect(
        (
          await post(token, {
            action: 'retain-disk',
            personId,
            vmId: created.vmId,
            leaseEpoch: target.leaseEpoch + 1,
          })
        ).status,
      ).toBe(409);
      const retained = await post(token, {
        action: 'retain-disk',
        personId,
        vmId: created.vmId,
        leaseEpoch: target.leaseEpoch,
      });
      expect(retained.json.vm).toMatchObject({
        phase: 'deleted',
        diskRetained: true,
      });
      const instance = await createEmployeeInstance(owner, employee);
      expect(instance).toMatchObject({
        profile: { name: employee.profile.name },
      });
      expect((await post(token, purge)).status).toBe(403);
      const next = await post(token, request);
      const confirmed = { ...purge, confirmationId: next.json.confirmationId };
      const deleted = await post(token, confirmed);
      expect(deleted.json.vm).toMatchObject({
        phase: 'deleted',
        diskRetained: false,
      });
      expect((await post(token, confirmed)).status).toBe(403);
      expect(await createEmployeeInstance(owner, employee)).toEqual(instance);
      const audit =
        await fixture.db`select actor_id,resource_id,action,metadata,occurred_at
      from allrice_audit_events where resource_id=${created.vmId} order by occurred_at,action`;
      expect(audit.map((row) => row.action)).toEqual(
        expect.arrayContaining([
          'person_vm.platform.review.reviewed',
          'person_vm.platform.retain-disk.succeeded',
          'person_vm.platform.purge-disk.started',
          'person_vm.platform.purge-disk.erasing',
          'person_vm.platform.purge-disk.succeeded',
        ]),
      );
      for (const row of audit.filter(
        (row) => !row.action.endsWith('.denied'),
      )) {
        expect(row).toMatchObject({
          actor_id: operator,
          resource_id: created.vmId,
          occurred_at: expect.any(Date),
          metadata: { personId, diskIdentitySha256: target.diskIdentitySha256 },
        });
      }
      expect(JSON.stringify(audit)).not.toContain(token);
    });
    it('refuses an unfinished pool claim and allows a fresh VM after the committed claim is purged', async () => {
      const owner = await createTarget();
      const personId = owner.actor.id;
      // Stage the formal disk separately to model a crash after the disk name
      // was published but before the pool committed the ownership transition.
      const legacyService = newService(false);
      const { vmId } = await legacyService.create(owner, signal());
      await fixture.db`update person_virtual_machines set lease_epoch=2
        where vm_id=${vmId}`;
      service = newService();
      const claim = {
        ref: randomUUID(),
        source: 'isolated-test-source',
        proof: 'isolated-test-image',
        intent: {
          id: randomUUID(),
          requestId: randomUUID(),
          owner: { personId, organizationId: owner.organizationId, vmId },
        },
      };
      const slot = (await ledger.read(signal())).slots[0]!;
      const filling = {
        ref: claim.ref,
        source: claim.source,
        state: 'filling',
      } as const;
      const ready = { ...filling, proof: claim.proof, state: 'ready' } as const;
      const claiming = { ...claim, state: 'claiming' } as const;
      await ledger.append(slot, filling, signal());
      await ledger.append(
        { ...slot, entry: filling, revision: slot.revision + 1 },
        ready,
        signal(),
      );
      await ledger.append(
        { ...slot, entry: ready, revision: slot.revision + 2 },
        claiming,
        signal(),
      );
      const review = { action: 'review', personId };
      expect(await post(token, review)).toEqual({
        status: 409,
        json: { error: 'CLEANUP_INCOMPLETE' },
      });
      const retain = { action: 'retain-disk', personId, vmId, leaseEpoch: 2 };
      expect(await post(token, retain)).toEqual({
        status: 409,
        json: { error: 'CLEANUP_INCOMPLETE' },
      });
      expect(await store.read(personId)).toMatchObject({
        vmId,
        phase: 'stopped',
        diskRetained: true,
        leaseOwner: null,
      });

      await ledger.append(
        { ...slot, entry: claiming, revision: slot.revision + 3 },
        { ...claim, state: 'bound' },
        signal(),
      );
      expect((await post(token, retain)).status).toBe(200);
      const reviewed = await post(token, review);
      expect(reviewed.status).toBe(200);
      expect(
        (
          await post(token, {
            action: 'purge-disk',
            personId,
            vmId,
            confirmationId: reviewed.json.confirmationId,
          })
        ).json.vm,
      ).toMatchObject({ phase: 'deleted', diskRetained: false });
      expect((await ledger.read(signal())).bound.has(vmId)).toBe(true);

      const fresh = await service.create(owner, signal());
      expect(fresh.vmId).not.toBe(vmId);
      expect(await store.read(personId)).toMatchObject({
        vmId: fresh.vmId,
        leaseEpoch: 2,
        diskRetained: true,
      });
    });
    it.each(['retain-disk', 'purge-disk'] as const)(
      'settles the retained startup mount before platform %s and preserves the verified width until erase',
      async (action) => {
        const owner = await createTarget();
        const personId = owner.actor.id;
        const { vmId } = await service.create(owner, signal());
        const binding = {
          personId,
          organizationId: owner.organizationId,
          vmId,
          instanceId: randomUUID(),
          leaseEpoch: 1,
        };
        const width = 8;
        await fixture.db`update person_virtual_machines
          set instance_id=${binding.instanceId},native_created=true,lease_epoch=${binding.leaseEpoch},verified_web_slot_capacity=${width}
          where vm_id=${vmId}`;
        nativeStates.set(vmId, 'stopped');
        loseDetachReceipt = true;
        try {
          await expect(
            service.reconcileStoppedEntryForPrewarm(
              owner,
              binding,
              signal(),
              true,
            ),
          ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        } finally {
          loseDetachReceipt = false;
        }
        expect(attachments.size).toBe(0);
        const review = { action: 'review', personId };
        const reviewed = await post(token, review);
        expect(reviewed.status).toBe(200);
        if (action === 'retain-disk') {
          const retained = await post(token, {
            action,
            personId,
            vmId,
            leaseEpoch: binding.leaseEpoch,
          });
          expect(retained.status).toBe(200);
          expect(await store.read(personId)).toMatchObject({
            ...binding,
            phase: 'deleted',
            diskRetained: true,
            verifiedWebSlotCapacity: width,
          });
          expect((await service.create(owner, signal())).vmId).toBe(vmId);
        } else {
          const purge = { action, personId, vmId };
          failKeyRemoval = true;
          try {
            expect(
              (
                await post(token, {
                  ...purge,
                  confirmationId: reviewed.json.confirmationId,
                })
              ).status,
            ).toBe(503);
          } finally {
            failKeyRemoval = false;
          }
          expect(await store.read(personId)).toMatchObject({
            vmId,
            phase: 'deleted',
            diskRetained: true,
            verifiedWebSlotCapacity: width,
          });
          const retry = await post(token, review);
          expect(retry.status).toBe(200);
          expect(
            (
              await post(token, {
                ...purge,
                confirmationId: retry.json.confirmationId,
              })
            ).status,
          ).toBe(200);
          expect(await store.read(personId)).toMatchObject({
            vmId,
            phase: 'deleted',
            diskRetained: false,
            verifiedWebSlotCapacity: null,
          });
          expect((await service.create(owner, signal())).vmId).not.toBe(vmId);
        }
        await service.settleRetainedStartupMounts(signal());
        expect(attachments.size).toBe(0);
      },
    );
    it.each(['key removal failure', 'lease connection loss'] as const)(
      'recovers an interrupted physical purge after %s with normal creation fenced in between',
      async (failure) => {
        const owner = await createTarget();
        const personId = owner.actor.id;
        const { vmId } = await service.create(owner, signal());
        const review = { action: 'review', personId };
        const initial = await post(token, review);
        const purge = {
          action: 'purge-disk',
          personId,
          vmId,
          confirmationId: initial.json.confirmationId,
        };
        failKeyRemoval = failure === 'key removal failure';
        disconnectLeaseOnErase = failure === 'lease connection loss';
        try {
          expect((await post(token, purge)).status).toBe(503);
        } finally {
          failKeyRemoval = false;
          disconnectLeaseOnErase = false;
        }
        const [checkpoint] =
          await fixture.db`select phase,disk_retained,lease_owner
        from person_virtual_machines where vm_id=${vmId}`;
        expect(checkpoint).toEqual({
          phase: 'deleted',
          disk_retained: true,
          lease_owner: null,
        });
        if (failure === 'lease connection loss') {
          const crash = store.withLease(
            personId,
            {
              now: () => new Date(),
              ttlMs: 5000,
              deletionAction: 'purge-disk',
            },
            async (lease) => {
              expect(await lease.readPlatformErasingDisk?.()).toBeDefined();
              const [resumed] = await fixture.db`select lease_owner
            from person_virtual_machines where vm_id=${vmId}`;
              expect(resumed?.lease_owner).toBeNull();
              await leaseClient.end({ timeout: 0 });
              throw Error('resume preflight interrupted');
            },
          );
          await expect(crash).rejects.toThrow('resume preflight interrupted');
        }
        await expect(service.create(owner, signal())).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        expect((await post(token, purge)).status).toBe(403);
        const newReview = await post(token, review);
        expect(newReview.json.target.diskIdentitySha256).toBe(
          initial.json.target.diskIdentitySha256,
        );
        const revoked = await createSession(operator);
        const stale = await post(revoked.token, review);
        await revokeSession(revoked.token);
        expect(
          (
            await post(revoked.token, {
              ...purge,
              confirmationId: stale.json.confirmationId,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await post(token, {
              ...purge,
              confirmationId: newReview.json.confirmationId,
            })
          ).json.vm.diskRetained,
        ).toBe(false);
        expect(await store.read(personId)).toMatchObject({
          phase: 'deleted',
          diskRetained: false,
          verifiedWebSlotCapacity: null,
        });
      },
    );

    async function accountWorkbenchDeletionTarget(
      options: {
        openCarrier?: OpenAccountNativeCarrier;
        createEmployee?: boolean;
        useProductionRoster?: boolean;
        waitForStartupMemory?: Parameters<
          typeof createProductionAccountWorkbench
        >[0]['waitForStartupMemory'];
        beforeCarrierAssert?: () => Promise<void> | void;
        onLeaseSession?: (
          sql: ReturnType<typeof createDedicatedDatabase>,
        ) => void;
        onNativeCreate?: (
          binding: PersonVmBinding,
          signal: AbortSignal,
        ) => Promise<void> | void;
        onNativeStart?: (
          binding: PersonVmBinding,
          signal: AbortSignal,
        ) => Promise<void> | void;
      } = {},
    ) {
      const withEmployee = options.createEmployee !== false;
      const previousSettings = await fixture.db<
        { key: string; value: unknown }[]
      >`select key, value from allrice_settings
        where scope_type='system' and scope_id is null
          and key in (${dEntryReleasePolicyKey}, 'd_entry_account_cutover')`;
      const owner = await createTarget();
      const personId = owner.actor.id;
      const admin = await authenticatePlatformSession(token);
      if (!admin) throw Error('Expected fixture administrator');
      await updateDEntryReleasePolicy(admin, {
        revision: `account-delete-${randomUUID()}`,
        defaultGeneration: '3.x',
        selections: [{ organizationId: owner.organizationId, personId }],
      });
      const gate = fixture.db.json({
        state: 'new-open',
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
        activation: 'b'.repeat(64),
      });
      await fixture.db`delete from allrice_settings
        where scope_type='system' and scope_id is null and key='d_entry_account_cutover'`;
      await fixture.db`insert into allrice_settings (scope_type,key,value)
        values ('system','d_entry_account_cutover',${gate})`;
      const employee = withEmployee
        ? await createEmployeeInstance(owner, {
            requestId: randomUUID(),
            workspaceId: owner.workspaceId,
            expectedOwnerId: personId,
            profile: {
              name: 'Account delete recreate employee',
              description: 'Account workbench delete/recreate QA',
            },
          })
        : null;
      const login = await createSession(personId);
      async function createThread(
        auth = {
          token: login.token,
          organizationId: owner.organizationId,
        },
      ) {
        if (!employee) throw Error('Expected Workbench employee');
        const context = await authenticateSession(auth.token, {
          organizationId: auth.organizationId,
          workspaceId: owner.workspaceId,
        });
        if (!context) throw Error('Expected Workbench login');
        return openDEntryAccountThread(
          context,
          { workspaceId: owner.workspaceId, employeeInstanceId: employee.id },
          randomUUID(),
          stopped.signal,
        );
      }
      const selection = employee ? await createThread() : null;
      const identity = selection
        ? await requireDEntryNativeIdentity(owner, selection)
        : null;
      const originalService = service;
      const originalStore = store;
      const localLifetime = new AbortController();
      const current = createProductionPersonVmAuthority(localLifetime.signal);
      const accountVmStore = new PostgresPersonVmStore(() => {
        leaseClient = createDedicatedDatabase(fixture.db);
        options.onLeaseSession?.(leaseClient);
        return leaseClient;
      });
      const accountStore = createDEntryAccountHostStore(fixture.db, undefined, {
        requireCutover: true,
      });
      const h = harness(accountVmStore);
      const runtimeDigest = 'c'.repeat(64);
      // Enforce the production single-controller-per-person invariant
      // (account-host/lifecycle.ts:519) so lingering old controllers are caught.
      const activeControls = new Map<
        string,
        {
          host: DEntryAccountHostKey;
          jobId: string;
          revoked: AbortController;
          control: StageAAccountGuestControl;
        }
      >();
      // Per-VM native DSH session storage: retained disks preserve sessions
      // across retain-disk, while a new replacement VM starts fresh.
      const nativeSessionsByVm = new Map<
        string,
        Map<
          string,
          {
            nativeSessionId: string;
            workspaceId: string;
            cwd: string;
            agentPreset: string;
          }
        >
      >();
      const workspaceToCwd = new Map<string, string>();
      const control: StageAAccountControlPort = {
        async command(host) {
          if (activeControls.has(host.personId))
            throw Error('D_ENTRY_ACCOUNT_CONTROL_UNAVAILABLE');
          return {
            executable: 'node',
            args: [
              `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
            ],
            env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
            workdir: '/var/lib/allrice/host-private/dsh',
          };
        },
        adopt(host, job) {
          const existing = activeControls.get(host.personId);
          if (
            existing &&
            (!sameDEntryAccountHost(existing.host, host) ||
              existing.jobId !== job.jobId)
          )
            throw Error('D_ENTRY_ACCOUNT_CONTROL_CONFLICT');
          const revoked = new AbortController();
          let vmSessions = nativeSessionsByVm.get(host.vmId);
          if (!vmSessions) {
            vmSessions = new Map();
            nativeSessionsByVm.set(host.vmId, vmSessions);
          }
          const guest: StageAAccountGuestControl = {
            host,
            jobId: job.jobId,
            revoked: revoked.signal,
            startTaskObserver: async () => {},
            scheduleRetirement: {
              active: async () => [],
              delete: async () => {},
            },
            sessions: {
              async ensurePreset() {},
              async create(createInput) {
                const sessionId = createInput.sessionId ?? randomUUID();
                const cwd = workspaceToCwd.get(createInput.workspaceId) ?? '';
                vmSessions!.set(sessionId, {
                  nativeSessionId: sessionId,
                  workspaceId: createInput.workspaceId,
                  cwd,
                  agentPreset: createInput.agentPreset,
                });
                return { sessionId, agentPreset: createInput.agentPreset };
              },
              async inspect(sessionId, workspaceId) {
                const entry = vmSessions!.get(sessionId);
                if (!entry || entry.workspaceId !== workspaceId)
                  throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
                return {
                  nativeSessionId: entry.nativeSessionId,
                  parentNativeSessionId: null,
                  cwd: entry.cwd,
                  nativeWorkspaceId: entry.workspaceId,
                  agentPreset: entry.agentPreset,
                  liveAgentPreset: entry.agentPreset,
                  started: false,
                  subagent: false,
                };
              },
              async selectBlankPreset(sessionId, agentPreset) {
                const entry = vmSessions!.get(sessionId);
                if (!entry) throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
                entry.agentPreset = agentPreset;
              },
            },
            employeeWorkspace: async (employeeInstanceId) => {
              const wsId = `native-ws-${employeeInstanceId}`;
              workspaceToCwd.set(wsId, `/work/employees/${employeeInstanceId}`);
              return wsId;
            },
            editor: async () => ({
              authenticated: true,
              editorReady: true,
              canSend: true,
            }),
            activity: async () => ({
              binding: host,
              observedAt: new Date().toISOString(),
              state: 'known',
              activeTurns: 0,
              activeJobs: 0,
              activeSubtasks: 0,
              pendingApprovals: 0,
            }),
            assertScheduledReady: async () => {},
          };
          activeControls.set(host.personId, {
            host,
            jobId: job.jobId,
            revoked,
            control: guest,
          });
        },
        async get(host, jobId) {
          const entry = activeControls.get(host.personId);
          return entry &&
            !entry.revoked.signal.aborted &&
            sameDEntryAccountHost(entry.host, host) &&
            entry.jobId === jobId
            ? entry.control
            : null;
        },
        async retireAfterPhysicalStop(binding) {
          const entry = activeControls.get(binding.personId);
          if (entry && sameDEntryAccountVm(entry.host, binding)) {
            entry.revoked.abort(new PersonVmError('LEASE_LOST'));
            activeControls.delete(binding.personId);
          }
        },
      };
      const native = {
        ...h.native,
        requireAccountLaunchProfile: () => {},
        bootstrap: async (binding: PersonVmBinding) => ({
          launch: async () => ({
            jobId: randomUUID(),
            binding,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          }),
        }),
        create: async (binding: PersonVmBinding, ...rest: unknown[]) => {
          nativeStates.delete(binding.vmId);
          const active =
            rest[1] instanceof AbortSignal
              ? rest[1]
              : new AbortController().signal;
          await options.onNativeCreate?.(binding, active);
          await (
            h.native.create as (
              b: PersonVmBinding,
              ...args: unknown[]
            ) => Promise<void>
          )(binding, ...rest);
          nativeStates.set(binding.vmId, 'running');
        },
        start: async (binding: PersonVmBinding, ...rest: unknown[]) => {
          nativeStates.delete(binding.vmId);
          const active =
            rest[1] instanceof AbortSignal
              ? rest[1]
              : new AbortController().signal;
          await options.onNativeStart?.(binding, active);
          await (
            h.native.start as (
              b: PersonVmBinding,
              ...args: unknown[]
            ) => Promise<void>
          )(binding, ...rest);
          nativeStates.set(binding.vmId, 'running');
        },
        stop: async (
          binding: PersonVmBinding,
          active: AbortSignal,
          stopOptions?: Parameters<typeof h.native.stop>[2],
        ) => {
          await h.native.stop(binding, active, stopOptions);
          nativeStates.set(binding.vmId, 'stopped');
        },
        status: async (binding: PersonVmBinding, active: AbortSignal) =>
          nativeStates.get(binding.vmId) ?? h.native.status(binding, active),
        ping: async (binding: PersonVmBinding, active: AbortSignal) => {
          if (nativeStates.get(binding.vmId) === 'running') return;
          await h.native.ping(binding, active);
        },
        prepareWebEndpoints: async (
          binding: PersonVmBinding,
          roster: {
            digest: string;
            entries: readonly {
              workspaceId: string;
              employeeInstanceId: string;
              employeeRevision: number;
              employeeVersionId: string;
            }[];
          },
        ) => ({
          binding,
          rosterDigest: roster.digest,
          endpoints: roster.entries.map((entry, index) => ({
            ...entry,
            hostPort: 39_000 + index,
            guestPort: 39_000 + index,
          })),
          slots: Array.from(
            { length: Math.max(10, roster.entries.length) },
            (_, index) => ({
              hostPort: 39_000 + index,
              guestPort: 39_000 + index,
            }),
          ),
        }),
        assertWebEndpoints: async () => {},
        attestAccountGuest: async () => ({ runtimeDigest }),
        launchPreparedAccountGuest: async (
          scope: { binding: PersonVmBinding; signal: AbortSignal },
          _plan: unknown,
          _command: unknown,
          _profile: unknown,
          _mount: string,
          dispatch: (
            active: AbortSignal,
            launch: (current: AbortSignal) => Promise<string>,
          ) => Promise<string>,
        ) => {
          const jobId = await dispatch(scope.signal, async () => randomUUID());
          return {
            jobId,
            binding: scope.binding,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          };
        },
        inspectAccountGuestJob: async () => ({
          joined: false as const,
          job: { state: 'running' as const },
        }),
        releaseDiskHome: async (vmId: string) => {
          releasedHomes.add(vmId);
        },
      };
      const unexpectedCarrierOp = async () => {
        throw Error('Unexpected carrier sub-operation in deletion test');
      };
      let muxOpenCount = 0;
      const muxOpenWaiters = new Set<() => void>();
      const muxSenders = new Set<(frame: string) => Promise<void>>();
      const workbench = createProductionAccountWorkbench({
        providers: {
          native: native as unknown as Parameters<
            typeof createProductionAccountWorkbench
          >[0]['providers']['native'],
          disk,
          resolveLaunchProfile: () => ({
            imageRef: 'registry.example.test/allrice-account:test',
            imageDigest: 'sha256:' + 'd'.repeat(64),
            platform: 'linux/arm64',
            memoryMiB: 2048,
            readOnlyVolumes: [],
          }),
          memoryGuestPlan: async () => ({
            files: [],
            initialize: { executable: 'node', args: [] },
            launcher: '/synthetic/launcher',
            env: {},
          }),
        },
        vm: {
          store: accountVmStore,
          diskPool: new PersonVmDiskPool(
            diskRoot,
            accountVmStore.diskPoolLocks(diskRoot),
            () => {},
          ),
          authority: current.authority,
          egress: h.egress,
          ownsEgressReceipt: (receipt) => h.active.has(receipt.bindingId),
          nativeWeb: options.useProductionRoster
            ? personNativeWebRoster
            : {
                async prepare(context) {
                  const entries =
                    employee && identity
                      ? [
                          {
                            workspaceId: owner.workspaceId,
                            employeeInstanceId: employee.id,
                            employeeRevision: identity.employeeRevision,
                            employeeVersionId: identity.employeeVersionId,
                          },
                        ]
                      : [];
                  const facts = {
                    personId: context.actor.id,
                    organizationId: context.organizationId,
                    entries,
                  };
                  const digest = `sha256:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`;
                  return { ...facts, digest };
                },
              },
          authorizePlatformDeletion: async (context, active, sql) => {
            await authorizeProductionPersonVmDeletion(context, active, sql);
          },
          observeOwnedStop: async (binding) => {
            await workbench.confirmPhysicalStop(
              binding,
              AbortSignal.timeout(2_000),
            );
          },
          leaseTtlMs: 5000,
          activityMaxAgeMs: 100,
          cleanupTimeoutMs: 1000,
        },
        upgradeVmReader: accountVmStore,
        store: accountStore,
        control,
        openCarrier: async (input) => {
          const { host, jobId, initial } = input;
          let currentRoot = initial;
          const carrier: Awaited<ReturnType<OpenAccountNativeCarrier>> = {
            host,
            jobId,
            profile: {
              manifestSha256: 'e'.repeat(64),
              graph: {
                rev: 'test',
                release: { version: '0.2.1-rc.2' },
                entries: [
                  {
                    id: 'app',
                    url: 'plugins/??app.js',
                    rev: 'test',
                  },
                ],
                batches: [
                  {
                    phase: 'bootstrap',
                    url: 'plugins/??boot.js',
                    rev: 'test',
                    entries: ['app'],
                  },
                ],
              },
              injections: [
                {
                  kind: 'script',
                  placement: 'head',
                  text: 'window.__allriceDeleteTest__=true;',
                },
              ],
            },
            revoked:
              activeControls.get(host.personId)?.revoked.signal ??
              localLifetime.signal,
            setSelection(next) {
              currentRoot = next;
            },
            assertCurrent: async (_context, active) => {
              await options.beforeCarrierAssert?.();
              const carrierRead = accountWorkbenchCarrierRead(host, jobId);
              if (carrierRead) await carrierRead(active, async () => {});
              captureDEntryAccountPublicationOwner(
                { host, jobId },
                currentRoot && {
                  employeeInstanceId: currentRoot.employeeInstanceId,
                  threadId: currentRoot.threadId,
                  nativeSessionId: currentRoot.nativeSessionId,
                  nativeWorkspaceId: currentRoot.nativeWorkspaceId,
                },
              );
            },
            close: async () => {},
            bundle: unexpectedCarrierOp,
            mux: async ({ signal: muxSignal, send }) => {
              const push = (frame: string) =>
                muxSignal.aborted
                  ? Promise.resolve()
                  : send(
                      frame,
                      undefined,
                      undefined,
                      undefined,
                      currentRoot
                        ? [
                            {
                              employeeInstanceId:
                                currentRoot.employeeInstanceId,
                              threadId: currentRoot.threadId,
                              nativeSessionId: currentRoot.nativeSessionId,
                              nativeWorkspaceId: currentRoot.nativeWorkspaceId,
                            },
                          ]
                        : [],
                    );
              muxSenders.add(push);
              muxOpenCount += 1;
              for (const wake of [...muxOpenWaiters]) wake();
              try {
                if (!muxSignal.aborted)
                  await once(muxSignal, 'abort').catch(() => {});
              } finally {
                muxSenders.delete(push);
              }
            },
            rpc: unexpectedCarrierOp,
            task: { prompt: unexpectedCarrierOp },
          };
          return options.openCarrier
            ? {
                ...(await options.openCarrier(input)),
                profile: carrier.profile,
              }
            : carrier;
        },
        ...(options.waitForStartupMemory && {
          waitForStartupMemory: options.waitForStartupMemory,
        }),
        lifetime: localLifetime.signal,
        idle: {
          idleMs: 1_200_000,
          sampleIntervalMs: 60_000,
          enabled: () => false,
        },
        authority: current,
      });
      service = workbench.runtime.service;
      store = accountVmStore;
      workbench.publish();
      const handlers = createDEntryAccountWorkbenchHandlers(
        localLifetime.signal,
      );
      const accountServer = createServer((req, res) => {
        void handlers.handle(req, res).then((handled) => {
          if (!handled && !res.writableEnded) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      accountServer.on('upgrade', (req, socket, head) => {
        if (handlers.matches(req)) handlers.upgrade(req, socket, head);
        else socket.destroy();
      });
      accountServer.listen(0, '127.0.0.1');
      await once(accountServer, 'listening');
      const address = accountServer.address();
      if (!address || typeof address === 'string')
        throw Error('No account workbench test endpoint');
      const accountPort = address.port;
      const accountOrigin = `http://127.0.0.1:${accountPort}`;
      const openSockets = new Set<WebSocket>();
      async function openMux(accountId: string) {
        const peer = new WebSocket(
          `ws://127.0.0.1:${accountPort}/internal/d-entry/account/mux?` +
            new URLSearchParams({
              accountId,
              organizationId: owner.organizationId,
              workspaceId: owner.workspaceId,
              brandMedia: '1',
            }),
          {
            headers: {
              authorization: `Bearer ${login.token}`,
              [accountPublicationPeerHeader]: randomUUID(),
            },
          },
        );
        openSockets.add(peer);
        peer.once('close', () => openSockets.delete(peer));
        const firstMessage = once(peer, 'message');
        await once(peer, 'open');
        const [raw] = await firstMessage;
        const envelope = JSON.parse(String(raw)) as { frame?: string };
        const payload = envelope.frame ?? String(raw);
        const { brandMediaConnectionId } = JSON.parse(
          payload.startsWith(accountFramePrefix)
            ? payload.slice(accountFramePrefix.length)
            : payload,
        ) as { brandMediaConnectionId: string };
        let sequence = 0;
        return {
          peer,
          nextNavigation: () => ({
            connectionId: brandMediaConnectionId,
            sequence: ++sequence,
          }),
          close: () => {
            if (peer.readyState === WebSocket.OPEN) peer.close();
          },
        };
      }

      async function prepareOnce(
        retry = false,
        overrideToken?: string,
        targetSelection = selection,
      ) {
        if (!targetSelection) throw Error('Expected employee selection');
        const response = await fetch(
          `${accountOrigin}/internal/d-entry/account/prepare`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${overrideToken ?? login.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              organizationId: owner.organizationId,
              selection: targetSelection,
              ...(retry && { retry: true }),
            }),
          },
        );
        return {
          status: response.status,
          json: (await response.json()) as { state?: string },
        };
      }
      async function waitForPrepare(
        expected: 'ready' | 'failed',
        retry = false,
        overrideToken?: string,
        targetSelection = selection,
      ) {
        let first = true;
        const deadline = Date.now() + 10_000;
        for (;;) {
          const result = await prepareOnce(
            first && retry,
            overrideToken,
            targetSelection,
          );
          first = false;
          expect(result.status).toBe(200);
          if (result.json.state === expected) return result.json;
          if (result.json.state !== 'preparing' || Date.now() >= deadline)
            throw Error(
              `Expected account prepare state ${expected}, got ${JSON.stringify(result.json)}`,
            );
          await delay(25);
        }
      }
      async function bootstrap(
        overrideSelection?: {
          workspaceId: string;
          employeeInstanceId: string;
          threadId?: string | null;
          mode?: 'draft';
        },
        overrideAuth?: { token: string; organizationId: string },
      ) {
        const targetSelection = overrideSelection ?? selection;
        if (!targetSelection) throw Error('Expected employee selection');
        const response = await fetch(
          `${accountOrigin}/internal/d-entry/account/bootstrap`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${overrideAuth?.token ?? login.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              organizationId:
                overrideAuth?.organizationId ?? owner.organizationId,
              selection: targetSelection,
            }),
          },
        );
        return {
          status: response.status,
          json: (await response.json()) as {
            accountId?: string;
            vmId?: string;
            initial?: {
              workspaceId: string;
              employeeInstanceId: string;
              threadId?: string;
              mode?: 'draft';
            };
            directory?: {
              workspace: {
                sessions: {
                  id: string;
                  employeeInstanceId?: string;
                  title: string;
                }[];
              };
              roots: {
                vmId: string;
                threadId: string;
                employeeInstanceId: string;
                nativeSessionId: string;
                nativeWorkspaceId: string;
              }[];
            };
          },
        };
      }
      async function select(
        accountId: string,
        targetSelection: {
          workspaceId: string;
          employeeInstanceId: string;
          threadId?: string;
        },
        overrideAuth?: { token: string; organizationId: string },
        navigation?: { connectionId: string; sequence: number },
      ) {
        const response = await fetch(
          `${accountOrigin}/internal/d-entry/account/select`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${overrideAuth?.token ?? login.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              organizationId:
                overrideAuth?.organizationId ?? owner.organizationId,
              accountId,
              selection: targetSelection,
              ...(navigation && { navigation }),
            }),
          },
        );
        return {
          status: response.status,
          json: (await response.json()) as {
            threadId?: string;
            directory?: {
              workspace: {
                sessions: { id: string; title: string }[];
              };
              roots: {
                vmId: string;
                threadId: string;
                employeeInstanceId: string;
                nativeSessionId: string;
                nativeWorkspaceId: string;
              }[];
            };
          },
        };
      }
      async function firstEntryOnce(
        fields:
          | { phase: 'prepare'; retry?: true }
          | { phase: 'create'; proofId: string },
      ) {
        const response = await fetch(
          `${accountOrigin}/internal/d-entry/account/first-entry`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${login.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              organizationId: owner.organizationId,
              workspaceId: owner.workspaceId,
              ...fields,
            }),
          },
        );
        return {
          status: response.status,
          json: (await response.json()) as {
            state?: string;
            proofId?: string;
            selection?: {
              workspaceId: string;
              employeeInstanceId: string;
              threadId: string;
            };
          },
        };
      }
      async function waitForFirstEntryReady(retry = false) {
        let first = true;
        const deadline = Date.now() + 10_000;
        for (;;) {
          const result = await firstEntryOnce({
            phase: 'prepare',
            ...(first && retry ? { retry: true as const } : {}),
          });
          first = false;
          expect(result.status).toBe(200);
          if (result.json.state === 'ready' && result.json.proofId)
            return result.json as { state: 'ready'; proofId: string };
          if (result.json.state !== 'preparing' || Date.now() >= deadline)
            throw Error(
              `Expected firstEntry ready, got ${JSON.stringify(result.json)}`,
            );
          await delay(25);
        }
      }
      async function purge(vmId: string, expectedStatus = 200) {
        const review = await post(token, { action: 'review', personId });
        expect(review.status).toBe(200);
        expect(review.json.target.vmId).toBe(vmId);
        const erased = await post(token, {
          action: 'purge-disk',
          personId,
          vmId,
          confirmationId: review.json.confirmationId,
        });
        expect(erased.status, JSON.stringify(erased.json)).toBe(expectedStatus);
        return erased;
      }
      async function retain(vmId: string, leaseEpoch: number) {
        const retained = await post(token, {
          action: 'retain-disk',
          personId,
          vmId,
          leaseEpoch,
        });
        expect(retained.status, JSON.stringify(retained.json)).toBe(200);
        return retained;
      }
      async function close() {
        failKeyRemoval = false;
        const errors: unknown[] = [];
        const step = async (fn: () => Promise<void> | void) => {
          try {
            await fn();
          } catch (error) {
            errors.push(error);
          }
        };
        await step(async () => {
          for (const ws of openSockets) ws.terminate();
          openSockets.clear();
          if (accountServer.listening) {
            accountServer.close();
            await once(accountServer, 'close');
          }
        });
        await step(() => handlers.close());
        await step(() => {
          localLifetime.abort();
        });
        await step(() => workbench.close());
        await step(async () => {
          const persisted = await accountVmStore.read(personId);
          if (persisted?.diskRetained) {
            nativeStates.set(persisted.vmId, 'stopped');
            await purge(persisted.vmId);
            nativeStates.delete(persisted.vmId);
          }
        });
        await step(async () => {
          await fixture.db`delete from allrice_settings
            where scope_type='system' and scope_id is null
              and key in (${dEntryReleasePolicyKey}, 'd_entry_account_cutover')`;
          for (const row of previousSettings) {
            await fixture.db`insert into allrice_settings (scope_type,key,value)
              values ('system',${row.key},${fixture.db.json(row.value as never)})`;
          }
        });
        await step(() => current.close());
        service = originalService;
        store = originalStore;
        if (errors.length)
          throw new AggregateError(
            errors,
            'Account workbench deletion fixture cleanup failed',
          );
      }
      return {
        owner,
        personId,
        login,
        employee,
        selection,
        identity,
        current,
        workbench,
        accountVmStore,
        accountStore,
        activeControls,
        nativeSessionsByVm,
        accountServer,
        accountOrigin,
        accountPort,
        native,
        muxOpenCount: () => muxOpenCount,
        waitForMuxOpen: async (expectedCount: number) => {
          if (muxOpenCount >= expectedCount) return;
          await new Promise<void>((resolve, reject) => {
            const check = () => {
              if (muxOpenCount >= expectedCount) {
                clearTimeout(timer);
                muxOpenWaiters.delete(check);
                resolve();
              }
            };
            const timer = setTimeout(() => {
              muxOpenWaiters.delete(check);
              reject(
                Error(`Timed out waiting for muxOpenCount >= ${expectedCount}`),
              );
            }, 3_000);
            muxOpenWaiters.add(check);
            check();
          });
        },
        emitMuxEvent: async (frame: string) => {
          await Promise.allSettled([...muxSenders].map((send) => send(frame)));
        },
        prepareOnce,
        waitForPrepare,
        createThread,
        bootstrap,
        openMux,
        select,
        firstEntryOnce,
        waitForFirstEntryReady,
        purge,
        retain,
        close,
      };
    }

    it('reopens the original root after retain-disk and requires an explicit new thread after purge-disk', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        await f.waitForPrepare('ready');
        const initial = await f.accountVmStore.read(f.personId);
        expect(initial).toMatchObject({
          phase: 'running',
          diskRetained: true,
          nativeCreated: true,
          leaseEpoch: 1,
        });
        const firstDoc = await f.bootstrap();
        expect(firstDoc.status, JSON.stringify(firstDoc.json)).toBe(200);
        expect(firstDoc.json.vmId).toBe(initial!.vmId);
        expect(firstDoc.json.initial?.threadId).toBe(f.selection!.threadId);
        const originalRootId = firstDoc.json.directory?.roots.find(
          (r) => r.threadId === f.selection!.threadId,
        )?.nativeSessionId;
        expect(originalRootId).toBeTruthy();

        // 1. retain-disk -> reopen: same vmId, reuses the original native root session.
        nativeStates.set(initial!.vmId, 'stopped');
        await f.retain(initial!.vmId, initial!.leaseEpoch);
        const retained = await f.accountVmStore.read(f.personId);
        expect(retained).toMatchObject({
          vmId: initial!.vmId,
          phase: 'deleted',
          diskRetained: true,
          leaseEpoch: 1,
        });
        expect(await f.accountStore.read(f.personId)).toMatchObject({
          phase: 'stopped',
        });

        await f.waitForPrepare('ready');
        const restored = await f.accountVmStore.read(f.personId);
        expect(restored).toMatchObject({
          vmId: initial!.vmId,
          phase: 'running',
          diskRetained: true,
          leaseEpoch: 2,
          prewarmDeletionFence: retained!.prewarmDeletionFence,
        });
        expect(restored!.instanceId).not.toBe(initial!.instanceId);
        const retainedDoc = await f.bootstrap();
        expect(retainedDoc.status, JSON.stringify(retainedDoc.json)).toBe(200);
        expect(retainedDoc.json.vmId).toBe(initial!.vmId);
        expect(retainedDoc.json.initial?.threadId).toBe(f.selection!.threadId);
        expect(
          retainedDoc.json.directory?.roots.find(
            (r) => r.threadId === f.selection!.threadId,
          )?.nativeSessionId,
        ).toBe(originalRootId);

        // 2. purge-disk preserves the original origin and requires a new thread.
        nativeStates.set(initial!.vmId, 'stopped');
        await f.purge(initial!.vmId);
        const purged = await f.accountVmStore.read(f.personId);
        expect(purged).toMatchObject({
          vmId: initial!.vmId,
          phase: 'deleted',
          diskRetained: false,
          nativeCreated: false,
          instanceId: null,
          leaseEpoch: 2,
        });
        expect(await f.accountStore.read(f.personId)).toMatchObject({
          phase: 'stopped',
        });

        expect(await f.prepareOnce()).toMatchObject({
          status: 404,
          json: { error: { code: 'RESOURCE_NOT_FOUND' } },
        });
        const replacement = await f.createThread();
        expect(replacement.threadId).not.toBe(f.selection!.threadId);
        await f.waitForPrepare('ready', false, undefined, replacement);
        const recreated = await f.accountVmStore.read(f.personId);
        expect(recreated).toMatchObject({
          phase: 'running',
          diskRetained: true,
          nativeCreated: true,
          leaseEpoch: 3,
          prewarmDeletionFence: purged!.prewarmDeletionFence,
        });
        expect(recreated!.vmId).not.toBe(initial!.vmId);
        const purgedDoc = await f.bootstrap();
        expect(purgedDoc.status).toBe(404);
        expect(purgedDoc.json).toMatchObject({
          error: { code: dEntrySavedThreadUnavailable },
        });
        expect(purgedDoc.json.directory).toBeUndefined();
        const freshDoc = await f.bootstrap(replacement);
        expect(freshDoc.status, JSON.stringify(freshDoc.json)).toBe(200);
        expect(freshDoc.json.vmId).toBe(recreated!.vmId);
        expect(freshDoc.json.initial?.threadId).toBe(replacement.threadId);
        const replacementRootId = freshDoc.json.directory?.roots.find(
          (r) => r.threadId === replacement.threadId,
        )?.nativeSessionId;
        expect(replacementRootId).toBeTruthy();
        expect(replacementRootId).not.toBe(originalRootId);

        // V1's original thread stays unarchived and V2 has a separate origin.
        const roots = await fixture.db<
          {
            vm_id: string;
            native_session_id: string;
            thread_id: string;
            archived_at: Date | null;
          }[]
        >`select vm_id, native_session_id, thread_id, archived_at
          from allrice_d_entry_employee_sessions
          join allrice_chat_sessions on id=thread_id
          where thread_id in (${f.selection!.threadId},${replacement.threadId})
          and parent_native_session_id is null
          order by vm_id`;
        expect(roots).toEqual(
          [
            {
              vm_id: initial!.vmId,
              native_session_id: originalRootId!,
              thread_id: f.selection!.threadId,
              archived_at: null,
            },
            {
              vm_id: recreated!.vmId,
              native_session_id: replacementRootId!,
              thread_id: replacement.threadId,
              archived_at: null,
            },
          ].sort((a, b) => a.vm_id.localeCompare(b.vm_id)),
        );
        const audits = await fixture.db<{ action: string; result: string }[]>`
          select action, result from person_vm_audit
          where person_id=${f.personId} and vm_id=${recreated!.vmId}
          order by id`;
        expect(audits).toEqual(
          expect.arrayContaining([
            { action: 'create', result: 'succeeded' },
            { action: 'start', result: 'succeeded' },
          ]),
        );
      } finally {
        await f.close();
      }
    });

    it('fences pure deletionFence-only change, create-to-start races, LEASE_CONFLICT retries, and interrupted erasure with zero stale start side effects', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        await f.waitForPrepare('ready');
        const initial = await f.accountVmStore.read(f.personId);
        nativeStates.set(initial!.vmId, 'stopped');
        await f.retain(initial!.vmId, initial!.leaseEpoch);
        const retainFence1 = (await f.accountVmStore.read(f.personId))!
          .prewarmDeletionFence;
        expect(retainFence1).toBeTruthy();

        const loginContext = (await authenticateSession(f.login.token, {
          organizationId: f.owner.organizationId,
          workspaceId: f.owner.workspaceId,
        }))!;
        const countStartAudits = async (vmId?: string) => {
          const [row] = await fixture.db<{ count: number }[]>`
            select count(*)::int as count from person_vm_audit
            where person_id=${f.personId} and action='start'
              ${vmId ? fixture.db`and vm_id=${vmId}` : fixture.db``}`;
          return row!.count;
        };

        // 1. Pure deletionFence-only race: vmId, leaseEpoch, phase='deleted', and
        //    diskRetained=true are ALL identical; ONLY prewarmDeletionFence changes.
        {
          const entered = deferred<void>();
          const release = deferred<void>();
          const originalCreate = f.workbench.runtime.service.create.bind(
            f.workbench.runtime.service,
          );
          const createSpy = vi
            .spyOn(f.workbench.runtime.service, 'create')
            .mockImplementationOnce(async (...args) => {
              entered.resolve();
              await release.promise;
              return originalCreate(...args);
            });
          const startSpy = vi.spyOn(f.workbench.runtime.service, 'start');
          const startAuditsBefore = await countStartAudits();
          const racing = f.waitForPrepare('failed');
          try {
            await entered.promise;
            // Restore to stopped using retainFence1, then retain-disk again at the SAME
            // vmId & leaseEpoch to advance ONLY prewarmDeletionFence -> retainFence2.
            await f.current.withCurrentSelection(
              loginContext,
              f.identity!,
              signal(),
              () =>
                originalCreate(loginContext, signal(), {
                  vmId: initial!.vmId,
                  instanceId: null,
                  leaseEpoch: initial!.leaseEpoch + 1,
                  restoreRetained: true,
                  deletionFence: retainFence1,
                  assertAuthority: async () => {},
                }),
            );
            await f.retain(initial!.vmId, initial!.leaseEpoch);
            const afterSecondRetain = await f.accountVmStore.read(f.personId);
            expect(afterSecondRetain).toMatchObject({
              vmId: initial!.vmId,
              leaseEpoch: initial!.leaseEpoch,
              phase: 'deleted',
              diskRetained: true,
            });
            expect(afterSecondRetain!.prewarmDeletionFence).not.toBe(
              retainFence1,
            );
            release.resolve();
            await racing;
            expect(startSpy).not.toHaveBeenCalled();
            expect(await countStartAudits()).toBe(startAuditsBefore);
          } finally {
            release.resolve();
            await Promise.allSettled([racing]);
            createSpy.mockRestore();
            startSpy.mockRestore();
          }
        }

        // 2. create() -> start() race (tombstone left): admin deletes between create() and start().
        {
          const entered = deferred<void>();
          const release = deferred<void>();
          const originalStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          const startSpy = vi
            .spyOn(f.workbench.runtime.service, 'start')
            .mockImplementationOnce(async (...args) => {
              entered.resolve();
              await release.promise;
              return originalStart(...args);
            });
          const startAuditsBefore = await countStartAudits();
          const racing = f.waitForPrepare('failed', true);
          try {
            await entered.promise;
            await f.retain(initial!.vmId, initial!.leaseEpoch);
            release.resolve();
            await racing;
            expect(await countStartAudits()).toBe(startAuditsBefore);
            expect(await f.accountVmStore.read(f.personId)).toMatchObject({
              vmId: initial!.vmId,
              phase: 'deleted',
              diskRetained: true,
            });
          } finally {
            release.resolve();
            await Promise.allSettled([racing]);
            startSpy.mockRestore();
          }
        }

        // 3. create() -> start() race (another legitimate request restores 'stopped' with newer fence):
        //    stale open's start() must still reject with LEASE_LOST and zero start audits.
        {
          const entered = deferred<void>();
          const release = deferred<void>();
          const originalCreate = f.workbench.runtime.service.create.bind(
            f.workbench.runtime.service,
          );
          const originalStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          const startSpy = vi
            .spyOn(f.workbench.runtime.service, 'start')
            .mockImplementationOnce(async (...args) => {
              entered.resolve();
              await release.promise;
              return originalStart(...args);
            });
          const startAuditsBefore = await countStartAudits();
          const racing = f.waitForPrepare('failed', true);
          try {
            await entered.promise;
            await f.retain(initial!.vmId, initial!.leaseEpoch);
            const newerFence = (await f.accountVmStore.read(f.personId))!
              .prewarmDeletionFence;
            // Another request restores the VM to 'stopped' at the exact same vmId & leaseEpoch.
            await f.current.withCurrentSelection(
              loginContext,
              f.identity!,
              signal(),
              () =>
                originalCreate(loginContext, signal(), {
                  vmId: initial!.vmId,
                  instanceId: null,
                  leaseEpoch: initial!.leaseEpoch + 1,
                  restoreRetained: true,
                  deletionFence: newerFence,
                  assertAuthority: async () => {},
                }),
            );
            expect(await f.accountVmStore.read(f.personId)).toMatchObject({
              vmId: initial!.vmId,
              leaseEpoch: initial!.leaseEpoch,
              phase: 'stopped',
              prewarmDeletionFence: newerFence,
            });
            release.resolve();
            await racing;
            expect(await countStartAudits()).toBe(startAuditsBefore);
            expect(await f.accountVmStore.read(f.personId)).toMatchObject({
              vmId: initial!.vmId,
              phase: 'stopped',
            });
          } finally {
            release.resolve();
            await Promise.allSettled([racing]);
            startSpy.mockRestore();
          }
        }

        // 4. Admin holds deletion lease -> stale open hits LEASE_CONFLICT -> owner retries
        //    after deletion completes: retry preserves the original fence and fails with LEASE_LOST
        //    instead of resurrecting the just-deleted VM!
        {
          const deleteEntered = deferred<void>();
          const releaseDelete = deferred<void>();
          const originalDetach = disk.detach.bind(disk);
          const detachSpy = vi
            .spyOn(disk, 'detach')
            .mockImplementationOnce(async (...args) => {
              deleteEntered.resolve();
              await releaseDelete.promise;
              return originalDetach(...args);
            });
          const startAuditsBefore = await countStartAudits();
          const deleting = f.retain(initial!.vmId, initial!.leaseEpoch);
          let racing: Promise<{ state?: string }> | undefined;
          try {
            await deleteEntered.promise;
            // Launch prepare while admin holds the physical lease -> triggers LEASE_CONFLICT.
            const conflictSeen = deferred<void>();
            const originalStart = f.workbench.runtime.service.start.bind(
              f.workbench.runtime.service,
            );
            const startSpy = vi
              .spyOn(f.workbench.runtime.service, 'start')
              .mockImplementationOnce(async (...args) => {
                try {
                  return await originalStart(...args);
                } catch (error) {
                  if (
                    error instanceof PersonVmError &&
                    error.code === 'LEASE_CONFLICT'
                  )
                    conflictSeen.resolve();
                  throw error;
                }
              });
            try {
              racing = f.waitForPrepare('failed', true);
              await conflictSeen.promise;
              releaseDelete.resolve();
              await deleting;
              await racing;
              expect(await countStartAudits()).toBe(startAuditsBefore);
              expect(await f.accountVmStore.read(f.personId)).toMatchObject({
                vmId: initial!.vmId,
                phase: 'deleted',
                diskRetained: true,
              });
            } finally {
              startSpy.mockRestore();
            }
          } finally {
            releaseDelete.resolve();
            await Promise.allSettled([deleting, ...(racing ? [racing] : [])]);
            detachSpy.mockRestore();
          }
        }

        // 5. A fresh request after deletion succeeds, and interrupted purge-disk erasure is fenced.
        await f.purge(initial!.vmId);
        await f.waitForPrepare('ready', true);
        const second = await f.accountVmStore.read(f.personId);
        expect(second).toMatchObject({
          phase: 'running',
          diskRetained: true,
          leaseEpoch: 2,
        });
        expect(second!.vmId).not.toBe(initial!.vmId);

        nativeStates.set(second!.vmId, 'stopped');
        failKeyRemoval = true;
        try {
          await f.purge(second!.vmId, 503);
        } finally {
          failKeyRemoval = false;
        }
        expect(await f.accountVmStore.read(f.personId)).toMatchObject({
          vmId: second!.vmId,
          phase: 'deleted',
          diskRetained: true,
        });
        await f.waitForPrepare('failed', true);
        expect(await f.accountVmStore.read(f.personId)).toMatchObject({
          vmId: second!.vmId,
          phase: 'deleted',
          diskRetained: true,
        });

        await f.purge(second!.vmId);
        await f.waitForPrepare('ready', true);
        const third = await f.accountVmStore.read(f.personId);
        expect(third).toMatchObject({
          phase: 'running',
          diskRetained: true,
          leaseEpoch: 3,
        });
        expect(third!.vmId).not.toBe(second!.vmId);
      } finally {
        await f.close();
      }
    }, 30_000);

    it('settles a pre-existing purged tombstone with active old host + local controller and a lagging job-joined host with open A2 writes', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        await f.waitForPrepare('ready');
        const doc1 = await f.bootstrap();
        expect(doc1.status).toBe(200);
        const initial = await f.accountVmStore.read(f.personId);
        const host1 = (await f.accountStore.read(f.personId))!;
        expect(host1.phase).toBe('running');
        expect(f.activeControls.has(f.personId)).toBe(true);

        // 1. Pre-existing purged tombstone (as if purged BEFORE this fix deployed)
        //    while allrice_d_entry_account_hosts is STILL 'running' AND the local
        //    in-memory controller for V1 is still occupying activeControls[personId]!
        nativeStates.set(initial!.vmId, 'stopped');
        await f.purge(initial!.vmId);
        // Simulate pre-upgrade state: Host row remained 'running' and old controller stayed alive.
        await fixture.db`update allrice_d_entry_account_hosts
          set phase='running', stop_reason=null, stop_receipt=null
          where person_id=${f.personId} and generation=${host1.key.generation}`;
        const staleRevoked = new AbortController();
        f.activeControls.set(f.personId, {
          host: host1.key,
          jobId: host1.jobId!,
          revoked: staleRevoked,
          control: {} as StageAAccountGuestControl,
        });

        // A new conversation must settle the old Host, retire its local
        // controller, and bootstrap on the replacement VM.
        const replacement = await f.createThread();
        await f.waitForPrepare('ready', false, undefined, replacement);
        expect(staleRevoked.signal.aborted).toBe(true);
        const recreated = await f.accountVmStore.read(f.personId);
        expect(recreated).toMatchObject({
          phase: 'running',
          diskRetained: true,
          leaseEpoch: 2,
        });
        expect(recreated!.vmId).not.toBe(initial!.vmId);
        expect(await f.accountStore.read(f.personId)).toMatchObject({
          phase: 'running',
          key: expect.objectContaining({
            vmId: recreated!.vmId,
            instanceId: recreated!.instanceId,
            leaseEpoch: 2,
          }),
        });
        expect((await f.bootstrap()).status).toBe(404);
        const doc2 = await f.bootstrap(replacement);
        expect(doc2.status).toBe(200);
        expect(doc2.json.vmId).toBe(recreated!.vmId);

        // 2. Lagging prior-epoch Host already marked 'stopped' by job-joined with an open
        //    A2 write: confirmPhysicalStop during purge-disk must settle the A2 write cleanly.
        const host2 = (await f.accountStore.read(f.personId))!;
        const root2 = doc2.json.initial!;
        expect(root2.threadId).toBe(replacement.threadId);
        const root2SessionId = doc2.json.directory!.roots.find(
          (r) => r.threadId === root2.threadId,
        )!.nativeSessionId;
        const [session2] = await fixture.db<
          {
            native_workspace_id: string;
            cwd: string;
            preset_id: string;
            employee_revision: number;
            employee_version_id: string;
          }[]
        >`select s.native_workspace_id, s.cwd, s.preset_id, p.employee_revision, p.employee_version_id
          from allrice_d_entry_employee_sessions s
          join allrice_d_entry_employee_presets p on p.id=s.preset_id
          where s.vm_id=${recreated!.vmId} and s.native_session_id=${root2SessionId}`;
        await f.accountStore.withWriter(host2.key, ({ tx }) =>
          recordDEntryA2Write(
            tx,
            host2.key,
            host2.jobId!,
            {
              organizationId: f.owner.organizationId,
              personId: f.personId,
              vmId: recreated!.vmId,
              workspaceId: root2.workspaceId,
              employeeInstanceId: root2.employeeInstanceId,
              threadId: replacement.threadId,
              nativeWorkspaceId: session2!.native_workspace_id,
              cwd: session2!.cwd,
              nativeSessionId: root2SessionId,
              parentNativeSessionId: null,
              preset: {
                agentPreset: session2!.preset_id,
                employeeRevision: session2!.employee_revision,
                employeeVersionId: session2!.employee_version_id,
              },
            },
            randomUUID(),
          ),
        );
        expect(await hasUnfinishedDEntryA2Writes(host2.key, fixture.db)).toBe(
          true,
        );
        // Mark host2 stopped via job-joined (A2 write remains unfinished) and advance VM to epoch 3.
        await f.accountStore.confirmStopped({
          kind: 'job-joined',
          host: host2.key,
          jobId: host2.jobId!,
          receiptId: randomUUID(),
        });
        expect(await hasUnfinishedDEntryA2Writes(host2.key, fixture.db)).toBe(
          true,
        );
        await fixture.db`insert into person_vm_audit
          (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
          values (${recreated!.vmId},${f.personId},${f.owner.organizationId},
            ${randomUUID()},'stop','succeeded',${host2.key.leaseEpoch})`;
        await fixture.db`update person_virtual_machines
          set phase='stopped', instance_id=${randomUUID()}, lease_epoch=3,
            egress_receipt=null, stopped_at=now()
          where person_id=${f.personId}`;
        nativeStates.set(recreated!.vmId, 'stopped');

        await f.purge(recreated!.vmId);
        expect(await hasUnfinishedDEntryA2Writes(host2.key, fixture.db)).toBe(
          false,
        );

        await f.waitForPrepare(
          'ready',
          false,
          undefined,
          await f.createThread(),
        );
        const third = await f.accountVmStore.read(f.personId);
        expect(third).toMatchObject({
          phase: 'running',
          leaseEpoch: 4,
        });
        expect(third!.vmId).not.toBe(recreated!.vmId);
      } finally {
        await f.close();
      }
    });

    it('recovers employee-less firstEntry on normal refresh (!retry) after purge-disk and completes first employee creation', async () => {
      const f = await accountWorkbenchDeletionTarget({ createEmployee: false });
      try {
        const firstReady = await f.waitForFirstEntryReady();
        const initial = await f.accountVmStore.read(f.personId);
        expect(initial).toMatchObject({
          phase: 'running',
          leaseEpoch: 1,
        });

        nativeStates.set(initial!.vmId, 'stopped');
        await f.purge(initial!.vmId);

        // Normal refresh WITHOUT retry: true must NOT return the dead firstReady.proofId!
        const refreshed = await f.firstEntryOnce({ phase: 'prepare' });
        expect(refreshed.status).toBe(200);
        expect(refreshed.json).toEqual({ state: 'preparing' });

        const secondReady = await f.waitForFirstEntryReady();
        expect(secondReady.proofId).not.toBe(firstReady.proofId);
        const recreated = await f.accountVmStore.read(f.personId);
        expect(recreated!.vmId).not.toBe(initial!.vmId);

        const created = await f.firstEntryOnce({
          phase: 'create',
          proofId: secondReady.proofId,
        });
        expect(created.status, JSON.stringify(created.json)).toBe(200);
        expect(created.json).toEqual({
          state: 'created',
          selection: {
            mode: 'draft',
            workspaceId: f.owner.workspaceId,
            employeeInstanceId: expect.any(String),
          },
        });
        const sessions = await fixture.db`select id from allrice_chat_sessions
          where organization_id=${f.owner.organizationId}
            and workspace_id=${f.owner.workspaceId} and owner_id=${f.personId}`;
        expect(sessions).toEqual([]);
      } finally {
        await f.close();
      }
    });

    it('delivers zero VM start or bootstrap content on mid-recreate revocation, pre-final-send revocation, and same/cross-tenant unauthorized access on replacement VM', async () => {
      let hookBeforeCarrierAssert: (() => Promise<void> | void) | undefined;
      const f = await accountWorkbenchDeletionTarget({
        beforeCarrierAssert: () => hookBeforeCarrierAssert?.(),
      });
      try {
        await f.waitForPrepare('ready');
        const initial = await f.accountVmStore.read(f.personId);
        nativeStates.set(initial!.vmId, 'stopped');
        await f.purge(initial!.vmId);

        // 1. Mid-recreate login revocation: deterministically await background attempt settlement (no fixed sleep!).
        const entered = deferred<void>();
        const release = deferred<void>();
        const settled = deferred<void>();
        const originalCreate = f.workbench.runtime.service.create.bind(
          f.workbench.runtime.service,
        );
        const createSpy = vi
          .spyOn(f.workbench.runtime.service, 'create')
          .mockImplementationOnce(async (...args) => {
            entered.resolve();
            await release.promise;
            try {
              return await originalCreate(...args);
            } finally {
              settled.resolve();
            }
          });
        const startSpy = vi.spyOn(f.workbench.runtime.service, 'start');
        const [auditsBefore] = await fixture.db<{ count: number }[]>`
          select count(*)::int as count from person_vm_audit
          where person_id=${f.personId} and action='start'`;
        const kickoff = await f.prepareOnce();
        expect(kickoff.status).toBe(200);
        expect(kickoff.json).toEqual({ state: 'preparing' });
        try {
          await entered.promise;
          await revokeSession(f.login.token);
          release.resolve();
          await settled.promise;
          // Fresh valid login verifies the stale attempt settled cleanly without starting a VM.
          const freshLogin = await createSession(f.personId);
          await expect
            .poll(async () => {
              const row = await f.accountVmStore.read(f.personId);
              return row?.leaseOwner ?? null;
            })
            .toBeNull();
          expect(startSpy).not.toHaveBeenCalled();
          const [auditsAfter] = await fixture.db<{ count: number }[]>`
            select count(*)::int as count from person_vm_audit
            where person_id=${f.personId} and action='start'`;
          expect(auditsAfter!.count).toBe(auditsBefore!.count);
          expect(await f.accountVmStore.read(f.personId)).toMatchObject({
            vmId: initial!.vmId,
            phase: 'deleted',
            diskRetained: false,
          });
          // Revoked login receives 401 on bootstrap with zero delivered content.
          const deniedBootstrap = await f.bootstrap();
          expect(deniedBootstrap.status).toBe(401);
          expect(deniedBootstrap.json.initial).toBeUndefined();

          // 2. Recreate cleanly with fresh login, then test pre-final-send delivery revocation
          //    and same-tenant / cross-tenant unauthorized thread access on replacement VM V2!
          const freshAuth = {
            token: freshLogin.token,
            organizationId: f.owner.organizationId,
          };
          createSpy.mockRestore();
          startSpy.mockRestore();

          // Use fresh login directly on real HTTP /prepare -> ready on V2.
          await f.waitForPrepare('ready', true, freshLogin.token);
          const recreated = await f.accountVmStore.read(f.personId);
          expect(recreated!.vmId).not.toBe(initial!.vmId);
          const replacement = await f.createThread(freshAuth);

          // 2a. Pre-final-send Web delivery revocation on V2: revoke freshLogin INSIDE carrier
          //     assertCurrent (after root opened on V2, before HTTP response bytes are published!).
          let revokedBeforeSend = false;
          hookBeforeCarrierAssert = async () => {
            if (!revokedBeforeSend) {
              revokedBeforeSend = true;
              await revokeSession(freshLogin.token);
            }
          };
          const revokedBeforeSendResp = await f.bootstrap(
            replacement,
            freshAuth,
          );
          hookBeforeCarrierAssert = undefined;
          expect(revokedBeforeSend).toBe(true);
          expect([401, 404]).toContain(revokedBeforeSendResp.status);
          expect(revokedBeforeSendResp.json.initial).toBeUndefined();
          expect(revokedBeforeSendResp.json.directory).toBeUndefined();

          // 2b. Legitimate owner with third valid session opens V2 cleanly.
          const ownerLogin3 = await createSession(f.personId);
          const ownerAuth3 = {
            token: ownerLogin3.token,
            organizationId: f.owner.organizationId,
          };
          const okDoc = await f.bootstrap(replacement, ownerAuth3);
          expect(okDoc.status, JSON.stringify(okDoc.json)).toBe(200);
          expect(okDoc.json.vmId).toBe(recreated!.vmId);

          // 2c. Same-tenant unauthorized user targeting owner's recreated thread on V2 -> 404, 0 bytes.
          const sameTenantPeer = await createTarget('member');
          const sameTenantPeerLogin = await createSession(
            sameTenantPeer.actor.id,
          );
          const peerAuth = {
            token: sameTenantPeerLogin.token,
            organizationId: sameTenantPeer.organizationId,
          };
          const sameTenantBoot = await f.bootstrap(replacement, peerAuth);
          expect(sameTenantBoot.status).toBe(404);
          expect(sameTenantBoot.json.initial).toBeUndefined();
          expect(sameTenantBoot.json.directory).toBeUndefined();
          const sameTenantSelect = await f.select(
            okDoc.json.accountId!,
            replacement,
            peerAuth,
          );
          expect(sameTenantSelect.status).toBe(404);
          expect(sameTenantSelect.json.directory).toBeUndefined();

          // 2d. Cross-tenant user targeting owner's recreated thread on V2 -> 404, 0 bytes.
          const otherTenant = await ensureBootstrapPortalPrincipal({
            organizationSlug: `other-tenant-${randomUUID()}`,
            organizationName: 'Other Org',
            workspaceSlug: 'other-workspace',
            workspaceName: 'Other Workspace',
            email: `${randomUUID()}@other.test`,
            displayName: 'Other Tenant User',
            role: 'member',
          });
          const otherTenantLogin = await createSession(otherTenant.user.id);
          const otherAuth = {
            token: otherTenantLogin.token,
            organizationId: otherTenant.organizationId,
          };
          const crossTenantBoot = await f.bootstrap(replacement, otherAuth);
          expect(crossTenantBoot.status).toBe(404);
          expect(crossTenantBoot.json.initial).toBeUndefined();
          const crossTenantSelect = await f.select(
            okDoc.json.accountId!,
            replacement,
            otherAuth,
          );
          expect(crossTenantSelect.status).toBe(404);
          expect(crossTenantSelect.json.directory).toBeUndefined();
        } finally {
          hookBeforeCarrierAssert = undefined;
          release.resolve();
          createSpy.mockRestore();
          startSpy.mockRestore();
        }
      } finally {
        await f.close();
      }
    }, 30_000);

    it.each(['prepare', 'firstEntry'] as const)(
      'P1-1: binds initial VM target and deletionFence before returning preparing (%s) so admin deletion during memory wait yields zero disk create or VM start',
      async (entryMode) => {
        let gate: ReturnType<typeof deferred<void>> | null = null;
        let memoryEntered: ReturnType<typeof deferred<void>> | null = null;
        const f = await accountWorkbenchDeletionTarget({
          createEmployee: entryMode === 'prepare',
          waitForStartupMemory: async (waitSignal) => {
            if (!gate) return;
            memoryEntered?.resolve();
            await gate.promise;
            waitSignal.throwIfAborted();
          },
        });
        try {
          // 1. Bring VM up, then stop it so the next open must wait for startup memory.
          if (entryMode === 'prepare') await f.waitForPrepare('ready');
          else await f.waitForFirstEntryReady();
          const initial = (await f.accountVmStore.read(f.personId))!;
          nativeStates.set(initial.vmId, 'stopped');
          await f.retain(initial.vmId, initial.leaseEpoch);
          // Restore to stopped cleanly first? Wait: VM is now deleted/retained — test
          // deletion transitioning from stopped (after ordinary restore -> stopped) or retained -> purge!
          // Let's put VM into ordinary stopped state so admin purge-disk happens DURING memory wait!
          await fixture.db`update person_virtual_machines
            set phase='stopped', disk_retained=true, stopped_at=clock_timestamp(), egress_receipt=null
            where person_id=${f.personId}`;

          // 2. Arm memory gate, invoke HTTP prepare / firstEntry -> MUST return { state: 'preparing' }.
          gate = deferred<void>();
          memoryEntered = deferred<void>();
          const createSpy = vi.spyOn(f.workbench.runtime.service, 'create');
          const startSpy = vi.spyOn(f.workbench.runtime.service, 'start');
          const kickoff =
            entryMode === 'prepare'
              ? await f.prepareOnce()
              : await f.firstEntryOnce({ phase: 'prepare' });
          expect(kickoff.status).toBe(200);
          expect(kickoff.json).toEqual({ state: 'preparing' });
          try {
            await memoryEntered.promise;
            // Admin purges the stopped VM AFTER HTTP returned { state: 'preparing' }!
            await f.purge(initial.vmId);
            const [auditsAfterPurge] = await fixture.db<{ count: number }[]>`
              select count(*)::int as count from person_vm_audit
              where person_id=${f.personId} and action in ('create','start')`;

            // Release memory gate -> stale attempt must fail immediately with ZERO create/start!
            gate.resolve();
            gate = null;
            if (entryMode === 'prepare') {
              await f.waitForPrepare('failed');
            } else {
              await expect
                .poll(
                  async () =>
                    (await f.firstEntryOnce({ phase: 'prepare' })).json.state,
                  { timeout: 10_000 },
                )
                .toBe('failed');
            }
            expect(createSpy).not.toHaveBeenCalled();
            expect(startSpy).not.toHaveBeenCalled();
            const [auditsAfterStale] = await fixture.db<{ count: number }[]>`
              select count(*)::int as count from person_vm_audit
              where person_id=${f.personId} and action in ('create','start')`;
            expect(auditsAfterStale!.count).toBe(auditsAfterPurge!.count);
            expect(await f.accountVmStore.read(f.personId)).toMatchObject({
              vmId: initial.vmId,
              phase: 'deleted',
              diskRetained: false,
            });
          } finally {
            gate?.resolve();
            gate = null;
            createSpy.mockRestore();
            startSpy.mockRestore();
          }

          // 3. A fresh post-deletion retry request succeeds and creates a replacement VM.
          if (entryMode === 'prepare') await f.waitForPrepare('ready', true);
          else await f.waitForFirstEntryReady(true);
          const fresh = (await f.accountVmStore.read(f.personId))!;
          expect(fresh.vmId).not.toBe(initial.vmId);
          expect(fresh.phase).toBe('running');
        } finally {
          gate?.resolve();
          await f.close();
        }
      },
      30_000,
    );

    it('P1-2: fences erasing-checkpoint LEASE_CONFLICT retry so a restore-retained attempt cannot flip to replacesVmId when disk erasure completes with the same fence', async () => {
      const f = await accountWorkbenchDeletionTarget();
      const erasingEntered = deferred<void>();
      const releaseErasure = deferred<void>();
      const originalDiskDelete = disk.delete.bind(disk);
      let pauseNextErase = false;
      const diskDeleteSpy = vi
        .spyOn(disk, 'delete')
        .mockImplementation(async (...args) => {
          if (pauseNextErase) {
            pauseNextErase = false;
            erasingEntered.resolve();
            await releaseErasure.promise;
          }
          return originalDiskDelete(...args);
        });
      try {
        await f.waitForPrepare('ready');
        const initial = (await f.accountVmStore.read(f.personId))!;
        nativeStates.set(initial.vmId, 'stopped');

        // Start purge-disk and pause inside disk.delete AFTER erasing checkpoint committed
        // (row is phase='deleted', disk_retained=true, prewarmDeletionFence=F2, physical lock HELD!).
        pauseNextErase = true;
        const purgeInFlight = f.purge(initial.vmId);
        await erasingEntered.promise;

        const duringErase = (await f.accountVmStore.read(f.personId))!;
        expect(duringErase).toMatchObject({
          vmId: initial.vmId,
          phase: 'deleted',
          diskRetained: true,
          instanceId: null,
          nativeCreated: false,
        });
        expect(duringErase.prewarmDeletionFence).toBeTruthy();

        const createConflictSeen = deferred<void>();
        const originalCreate = f.workbench.runtime.service.create.bind(
          f.workbench.runtime.service,
        );
        const createSpy = vi
          .spyOn(f.workbench.runtime.service, 'create')
          .mockImplementation(async (...args) => {
            try {
              return await originalCreate(...args);
            } catch (error) {
              if (
                error instanceof PersonVmError &&
                error.code === 'LEASE_CONFLICT'
              )
                createConflictSeen.resolve();
              throw error;
            }
          });
        const startSpy = vi.spyOn(f.workbench.runtime.service, 'start');
        try {
          // Open attempt reads erasing checkpoint (mode='restore-retained', fence=F2) and hits LEASE_CONFLICT.
          const kickoff = await f.prepareOnce();
          expect(kickoff.status).toBe(200);
          expect(kickoff.json).toEqual({ state: 'preparing' });
          await createConflictSeen.promise;

          // Complete purge-disk: disk_retained flips true -> false while deletionFence STAYS F2!
          releaseErasure.resolve();
          await purgeInFlight;
          const afterPurge = (await f.accountVmStore.read(f.personId))!;
          expect(afterPurge).toMatchObject({
            vmId: initial.vmId,
            phase: 'deleted',
            diskRetained: false,
            prewarmDeletionFence: duringErase.prewarmDeletionFence,
          });

          // Stale attempt retries after 1s and MUST reject with LEASE_LOST — NEVER flipping to replacesVmId!
          await f.waitForPrepare('failed');
          expect(createSpy).toHaveBeenCalledTimes(1);
          expect(startSpy).not.toHaveBeenCalled();
          expect(await f.accountVmStore.read(f.personId)).toMatchObject({
            vmId: initial.vmId,
            phase: 'deleted',
            diskRetained: false,
          });
        } finally {
          releaseErasure.resolve();
          createSpy.mockRestore();
          startSpy.mockRestore();
        }

        // Fresh retry request cleanly creates replacement VM V2.
        await f.waitForPrepare('ready', true);
        const recreated = (await f.accountVmStore.read(f.personId))!;
        expect(recreated.vmId).not.toBe(initial.vmId);
        expect(recreated.phase).toBe('running');
      } finally {
        releaseErasure.resolve();
        diskDeleteSpy.mockRestore();
        await f.close();
      }
    }, 30_000);

    it('P1-1 & P2-4: completes cold start, retain-disk restore, purge-disk recreate, and 1/8/50-workspace roster using real personNativeWebRoster and withDEntryAccountWorkDisk with zero shared-pool borrows, zero lock-held disk I/O, and O(1) SQL', async () => {
      const businessPool = createDedicatedDatabase(fixture.db, {
        max: 1,
        lockTimeoutMs: 500,
        statementTimeoutMs: 2_000,
      });
      let insideCreateOrStartLease = false;
      let businessPoolQueriesInsideLease = 0;
      let businessPoolQueriesTotal = 0;
      let leaseSqlCount = 0;
      let workDiskInvocations = 0;
      let unlockedDuringDiskIo = 0;
      const leaseConnections = new Set<number>();
      const businessConnections = new Set<number>();
      const getDbSpy = vi
        .spyOn(client, 'getDatabase')
        .mockReturnValue(businessPool);
      const originalBusinessDebug = businessPool.options.debug;
      let measuredPersonId = '';
      businessPool.options.debug = (connection) => {
        businessPoolQueriesTotal += 1;
        businessConnections.add(connection);
        if (
          insideCreateOrStartLease &&
          measuredPersonId &&
          PostgresPersonVmStore.activeLeaseFor(measuredPersonId)
        )
          businessPoolQueriesInsideLease += 1;
      };
      const f = await accountWorkbenchDeletionTarget({
        useProductionRoster: true,
        onLeaseSession(sql) {
          sql.options.debug = (connection) => {
            if (
              !insideCreateOrStartLease ||
              !measuredPersonId ||
              !PostgresPersonVmStore.activeLeaseFor(measuredPersonId)
            )
              return;
            leaseSqlCount += 1;
            leaseConnections.add(connection);
          };
        },
        async onNativeCreate(binding, active) {
          // Exercise REAL production withDEntryAccountWorkDisk (used by provisionFresh &
          // readPreparedPublicImageCache) inside withLease while businessPool is 100% saturated!
          await withDEntryAccountWorkDisk(
            businessPool,
            binding,
            true,
            active,
            async (_scoped, assertCurrent) => {
              workDiskInvocations += 1;
              // Prove ZERO PG row lock is held on person_virtual_machines during disk I/O (D3):
              await fixture.db.begin(async (probe) => {
                await probe`select vm_id from person_virtual_machines
                  where person_id=${binding.personId} for update nowait`;
              });
              unlockedDuringDiskIo += 1;
              await assertCurrent();
            },
          );
        },
      });
      measuredPersonId = f.personId;
      // Wrap withLease to saturate the ENTIRE max:1 shared businessPool while physical lock is held!
      const originalWithLease = f.accountVmStore.withLease.bind(
        f.accountVmStore,
      );
      const leaseSpy = vi
        .spyOn(f.accountVmStore, 'withLease')
        .mockImplementation((personIdArg, opts, work) =>
          originalWithLease(personIdArg, opts, async (lease) => {
            if (opts.deletionAction) return work(lease);
            const held = await businessPool.reserve();
            insideCreateOrStartLease = true;
            try {
              return await work(lease);
            } finally {
              insideCreateOrStartLease = false;
              held.release();
            }
          }),
        );
      try {
        const metrics: Record<
          string,
          { sqlCount: number; connections: number; durationMs: number }
        > = {};

        // 1. Ordinary cold start (1 employee) under 100% saturated shared businessPool during withLease.
        leaseSqlCount = 0;
        leaseConnections.clear();
        let t0 = performance.now();
        await f.waitForPrepare('ready');
        metrics.coldStart = {
          sqlCount: leaseSqlCount,
          connections: leaseConnections.size,
          durationMs: Math.round(performance.now() - t0),
        };
        const initial = (await f.accountVmStore.read(f.personId))!;
        expect(initial.phase).toBe('running');

        // 2. retain-disk restore under 100% saturated shared businessPool during withLease.
        nativeStates.set(initial.vmId, 'stopped');
        await f.retain(initial.vmId, initial.leaseEpoch);
        leaseSqlCount = 0;
        leaseConnections.clear();
        t0 = performance.now();
        await f.waitForPrepare('ready');
        metrics.retainRestore = {
          sqlCount: leaseSqlCount,
          connections: leaseConnections.size,
          durationMs: Math.round(performance.now() - t0),
        };
        const restored = (await f.accountVmStore.read(f.personId))!;
        expect(restored.vmId).toBe(initial.vmId);
        expect(restored.phase).toBe('running');

        // 3. purge-disk recreate (1 employee) under 100% saturated shared businessPool during withLease.
        nativeStates.set(initial.vmId, 'stopped');
        await f.purge(initial.vmId);
        leaseSqlCount = 0;
        leaseConnections.clear();
        t0 = performance.now();
        await f.waitForPrepare('ready');
        metrics.purgeRecreate1 = {
          sqlCount: leaseSqlCount,
          connections: leaseConnections.size,
          durationMs: Math.round(performance.now() - t0),
        };
        const recreated1 = (await f.accountVmStore.read(f.personId))!;
        expect(recreated1.vmId).not.toBe(initial.vmId);
        expect(recreated1.phase).toBe('running');

        // 4. Add 7 more employees (total = 8) and purge-disk recreate again -> O(1) SQL independent of employee count!
        for (let i = 0; i < 7; i++) {
          await createEmployeeInstance(f.owner, {
            requestId: randomUUID(),
            workspaceId: f.owner.workspaceId,
            expectedOwnerId: f.personId,
            profile: { name: `Roster scale employee ${i + 2}` },
          });
        }
        nativeStates.set(recreated1.vmId, 'stopped');
        await f.purge(recreated1.vmId);
        leaseSqlCount = 0;
        leaseConnections.clear();
        t0 = performance.now();
        await f.waitForPrepare('ready');
        metrics.purgeRecreate8 = {
          sqlCount: leaseSqlCount,
          connections: leaseConnections.size,
          durationMs: Math.round(performance.now() - t0),
        };
        const recreated8 = (await f.accountVmStore.read(f.personId))!;
        expect(recreated8.vmId).not.toBe(recreated1.vmId);
        expect(recreated8.phase).toBe('running');

        // 5. P2-4: Scale across 1 / 8 / 50 authorized workspaces and verify O(1) SQL & O(1) connections
        // for BOTH direct roster prepare/read AND complete account recreate request.
        const rosterMetrics: Record<
          string,
          { prepareSql: number; readSql: number; connections: number }
        > = {};
        const measureRoster = async (label: string) => {
          businessPoolQueriesTotal = 0;
          businessConnections.clear();
          await preparePersonNativeWebRoster(f.owner, businessPool);
          const prepareSql = businessPoolQueriesTotal;
          businessPoolQueriesTotal = 0;
          await readPersonNativeWebRoster(f.owner, businessPool);
          const readSql = businessPoolQueriesTotal;
          rosterMetrics[label] = {
            prepareSql,
            readSql,
            connections: businessConnections.size,
          };
        };
        await measureRoster('workspaces1');
        const addWorkspaces = async (count: number, offset: number) => {
          for (let i = 0; i < count; i++) {
            const wsId = randomUUID();
            const idx = offset + i;
            await fixture.db`insert into allrice_workspaces (id, organization_id, slug, name)
              values (${wsId}, ${f.owner.organizationId}, ${`scale-ws-${idx}-${wsId.slice(0, 8)}`}, ${`Scale WS ${idx}`})`;
            await fixture.db`insert into allrice_memberships (organization_id, workspace_id, user_id, role, active)
              values (${f.owner.organizationId}, ${wsId}, ${f.personId}, 'member', true)`;
          }
        };
        await addWorkspaces(7, 2);
        await measureRoster('workspaces8');
        // A blocked identity row must not strand earlier organization/workspace locks.
        await fixture.db.begin(async (tx) => {
          await tx`select id from allrice_users where id=${f.personId} for update`;
          await expect(
            preparePersonNativeWebRoster(f.owner, businessPool),
          ).rejects.toMatchObject({ code: '55P03' });
          await tx`select id from allrice_organizations where id=${f.owner.organizationId} for update nowait`;
          await tx`select id from allrice_workspaces where organization_id=${f.owner.organizationId}
            order by id for update nowait`;
        });
        await addWorkspaces(42, 9);
        await measureRoster('workspaces50');
        // Exact O(1) SQL across 1 / 8 / 50 workspaces (zero per-workspace SQL loop!).
        expect(rosterMetrics.workspaces8!.prepareSql).toBe(
          rosterMetrics.workspaces1!.prepareSql,
        );
        expect(rosterMetrics.workspaces50!.prepareSql).toBe(
          rosterMetrics.workspaces1!.prepareSql,
        );
        expect(rosterMetrics.workspaces8!.readSql).toBe(
          rosterMetrics.workspaces1!.readSql,
        );
        expect(rosterMetrics.workspaces50!.readSql).toBe(
          rosterMetrics.workspaces1!.readSql,
        );
        expect(rosterMetrics.workspaces50!.connections).toBeLessThanOrEqual(1);

        // Full end-to-end purge-disk recreate with 50 authorized workspaces (counting both
        // shared-pool SQL and in-lease SQL!).
        nativeStates.set(recreated8.vmId, 'stopped');
        await f.purge(recreated8.vmId);
        leaseSqlCount = 0;
        businessPoolQueriesTotal = 0;
        leaseConnections.clear();
        businessConnections.clear();
        t0 = performance.now();
        await f.waitForPrepare('ready');
        metrics.purgeRecreate50Workspaces = {
          sqlCount: leaseSqlCount + businessPoolQueriesTotal,
          connections: leaseConnections.size + businessConnections.size,
          durationMs: Math.round(performance.now() - t0),
        };
        const recreated50 = (await f.accountVmStore.read(f.personId))!;
        expect(recreated50.vmId).not.toBe(recreated8.vmId);
        expect(recreated50.phase).toBe('running');
        expect(
          metrics.purgeRecreate50Workspaces!.connections,
        ).toBeLessThanOrEqual(3);
        expect(metrics.purgeRecreate50Workspaces!.sqlCount).toBeLessThanOrEqual(
          1100,
        );

        // Zero shared-pool queries occurred while holding ANY physical advisory lock!
        expect(businessPoolQueriesInsideLease).toBe(0);
        // Real withDEntryAccountWorkDisk ran on all 4 fresh creates (coldStart + purgeRecreate1 + purgeRecreate8 + purgeRecreate50)
        // with ZERO row lock held during disk I/O!
        expect(workDiskInvocations).toBe(4);
        expect(unlockedDuringDiskIo).toBe(4);
        // Bounded O(1) SQL on at most 2 sequential lease connections (1 per lease for create + start),
        // and 8 employees uses the EXACT same SQL budget as 1 employee (no per-employee N+1 loop!).
        for (const key of [
          'coldStart',
          'retainRestore',
          'purgeRecreate1',
          'purgeRecreate8',
        ]) {
          expect(metrics[key]!.sqlCount).toBeGreaterThan(0);
          expect(metrics[key]!.sqlCount).toBeLessThanOrEqual(800);
          expect(metrics[key]!.connections).toBeLessThanOrEqual(2);
        }
        expect(metrics.retainRestore!.sqlCount).toBeLessThanOrEqual(
          metrics.coldStart!.sqlCount + 25,
        );
        expect(metrics.purgeRecreate1!.sqlCount).toBeLessThanOrEqual(
          metrics.coldStart!.sqlCount + 25,
        );
        expect(metrics.purgeRecreate8!.sqlCount).toBeLessThanOrEqual(
          metrics.purgeRecreate1!.sqlCount + 4,
        );
        console.info(
          'P1_1_ACCOUNT_START_METRICS',
          JSON.stringify({ ...metrics, rosterMetrics }),
        );
      } finally {
        insideCreateOrStartLease = false;
        measuredPersonId = '';
        leaseSpy.mockRestore();
        businessPool.options.debug = originalBusinessDebug;
        getDbSpy.mockReturnValue(fixture.db);
        await f.close();
        await businessPool.end({ timeout: 2 });
      }
    }, 60_000);

    it('P1-2 & P2-1: revoking thread, employee revision, org release, or first-employee eligibility before native start stops all native side effects and persists deferred denial audits after lease unlock', async () => {
      async function waitForRevokedPrepare(
        poll: () => Promise<{ status: number; json: { state?: string } }>,
      ) {
        await expect
          .poll(
            async () => {
              const res = await poll();
              return res.status === 404 || res.json.state === 'failed';
            },
            { timeout: 5_000, interval: 25 },
          )
          .toBe(true);
      }

      async function addLateAssignment(
        organizationId: string,
        workspaceId: string,
        userId: string,
      ) {
        const id = randomUUID();
        const employeeId = randomUUID();
        const versionId = randomUUID();
        const manifest = employeeManifest({
          key: `fixture-roster-${employeeId.slice(0, 6)}`,
          name: `Roster late assignment`,
          description: 'Concurrent cold materialization fixture',
          role: 'Fixture collaborator',
        });
        await fixture.db.begin(async (tx) => {
          await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          values(${employeeId},${organizationId},${workspaceId},${manifest.key},${manifest.name})`;
          await tx`insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,
           description,manifest,provider_snapshot,skill_version_ids,config_checksum)
          values(${versionId},${organizationId},${workspaceId},${employeeId},1,
            ${manifest.name},${manifest.provider.model},${manifest.systemPrompt},
            ${tx.json(manifest.capabilities)},${manifest.description},${tx.json(manifest)},
            ${tx.json(manifest.provider)},'[]',${employeeManifestChecksum(manifest)})`;
          await tx`insert into allrice_employee_assignments
          (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
          values(${id},${organizationId},${workspaceId},${employeeId},${versionId},${userId},false)`;
        });
        return id;
      }

      // Case A: Thread archived between initial admission and native start dispatch -> 0 native create/start calls!
      {
        let assignment: string | undefined;
        let nativeCreateCalls = 0;
        let nativeStartCalls = 0;
        const f = await accountWorkbenchDeletionTarget({
          useProductionRoster: true,
          onNativeCreate() {
            nativeCreateCalls += 1;
          },
          onNativeStart() {
            nativeStartCalls += 1;
          },
        });
        try {
          const origStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          vi.spyOn(f.workbench.runtime.service, 'start').mockImplementationOnce(
            async (ctx, active, target) => {
              assignment = await addLateAssignment(
                f.owner.organizationId,
                f.owner.workspaceId,
                f.personId,
              );
              await fixture.db`update allrice_chat_sessions set archived_at=now()
                where id=${f.selection!.threadId}`;
              return origStart(ctx, active, target);
            },
          );
          await waitForRevokedPrepare(() => f.prepareOnce());
          expect(nativeCreateCalls).toBe(0);
          expect(nativeStartCalls).toBe(0);
          expect(assignment).toBeDefined();
          expect(
            await fixture.db`select id from allrice_employee_instances where id=${assignment!}`,
          ).toHaveLength(0);
          expect(
            await fixture.db`select instance_id from allrice_employee_instance_revisions where instance_id=${assignment!}`,
          ).toHaveLength(0);
          // Confirm this is a valid assignment that the authorized path materializes.
          await fixture.db`update allrice_chat_sessions set archived_at=null where id=${f.selection!.threadId}`;
          await f.waitForPrepare('ready', true);
          expect(
            await fixture.db`select i.id from allrice_employee_instances i
            join allrice_employee_instance_revisions r on r.instance_id=i.id and r.revision=1
            where i.id=${assignment!}`,
          ).toHaveLength(1);
        } finally {
          await f.close();
        }
      }

      // Case B: Employee revision incremented between admission and native start -> 0 native create/start calls!
      {
        let nativeCreateCalls = 0;
        let nativeStartCalls = 0;
        const f = await accountWorkbenchDeletionTarget({
          useProductionRoster: true,
          onNativeCreate() {
            nativeCreateCalls += 1;
          },
          onNativeStart() {
            nativeStartCalls += 1;
          },
        });
        try {
          const origStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          vi.spyOn(f.workbench.runtime.service, 'start').mockImplementationOnce(
            async (ctx, active, target) => {
              await fixture.db`update allrice_employee_instances set revision=revision+1
                where id=${f.employee!.id}`;
              return origStart(ctx, active, target);
            },
          );
          await waitForRevokedPrepare(() => f.prepareOnce());
          expect(nativeCreateCalls).toBe(0);
          expect(nativeStartCalls).toBe(0);
        } finally {
          await f.close();
        }
      }

      // Case C: Org release policy revoked between admission and native start -> 0 native create/start calls!
      {
        let nativeCreateCalls = 0;
        let nativeStartCalls = 0;
        const f = await accountWorkbenchDeletionTarget({
          useProductionRoster: true,
          onNativeCreate() {
            nativeCreateCalls += 1;
          },
          onNativeStart() {
            nativeStartCalls += 1;
          },
        });
        try {
          const admin = await authenticatePlatformSession(token);
          const origStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          vi.spyOn(f.workbench.runtime.service, 'start').mockImplementationOnce(
            async (ctx, active, target) => {
              await updateDEntryReleasePolicy(admin!, {
                revision: `revoked-${randomUUID()}`,
                defaultGeneration: '3.x',
                selections: [],
              });
              return origStart(ctx, active, target);
            },
          );
          await waitForRevokedPrepare(() => f.prepareOnce());
          expect(nativeCreateCalls).toBe(0);
          expect(nativeStartCalls).toBe(0);
        } finally {
          await f.close();
        }
      }

      // Case D: First-employee eligibility disappears between first-entry admission and native start -> 0 native side effects!
      {
        let nativeCreateCalls = 0;
        let nativeStartCalls = 0;
        const f = await accountWorkbenchDeletionTarget({
          createEmployee: false,
          useProductionRoster: true,
          onNativeCreate() {
            nativeCreateCalls += 1;
          },
          onNativeStart() {
            nativeStartCalls += 1;
          },
        });
        try {
          let startRejected = false;
          const origStart = f.workbench.runtime.service.start.bind(
            f.workbench.runtime.service,
          );
          vi.spyOn(f.workbench.runtime.service, 'start').mockImplementationOnce(
            async (ctx, active, target) => {
              await createEmployeeInstance(f.owner, {
                requestId: randomUUID(),
                workspaceId: f.owner.workspaceId,
                expectedOwnerId: f.personId,
                profile: { name: 'Raced employee invalidating first-entry' },
              });
              try {
                return await origStart(ctx, active, target);
              } catch (error) {
                startRejected = true;
                throw error;
              }
            },
          );
          const firstPrep = await f.firstEntryOnce({ phase: 'prepare' });
          expect(firstPrep.status).toBe(200);
          await expect
            .poll(
              async () => {
                const res = await f.firstEntryOnce({ phase: 'prepare' });
                return (
                  startRejected &&
                  res.status === 200 &&
                  res.json.state === 'existing'
                );
              },
              { timeout: 5_000, interval: 25 },
            )
            .toBe(true);
          expect(nativeCreateCalls).toBe(0);
          expect(nativeStartCalls).toBe(0);
        } finally {
          await f.close();
        }
      }

      // Case E (P2-1): In-lease resource_policy_denied audit is deferred until AFTER physical lease
      // unlock (zero pool borrow while locked) and actually persisted to allrice_audit_events!
      {
        const businessPool = createDedicatedDatabase(fixture.db, {
          max: 1,
          lockTimeoutMs: 500,
          statementTimeoutMs: 2_000,
        });
        let insideLease = false;
        let poolQueriesInLease = 0;
        const getDbSpy = vi
          .spyOn(client, 'getDatabase')
          .mockReturnValue(businessPool);
        businessPool.options.debug = () => {
          if (insideLease) poolQueriesInLease += 1;
        };
        const f = await accountWorkbenchDeletionTarget({
          useProductionRoster: true,
        });
        const originalWithLease = f.accountVmStore.withLease.bind(
          f.accountVmStore,
        );
        const leaseSpy = vi
          .spyOn(f.accountVmStore, 'withLease')
          .mockImplementation((personIdArg, opts, work) =>
            originalWithLease(personIdArg, opts, async (lease) => {
              if (opts.deletionAction) return work(lease);
              const held = await businessPool.reserve();
              insideLease = true;
              try {
                return await work(lease);
              } finally {
                insideLease = false;
                held.release();
              }
            }),
          );
        try {
          // Create a second user in the SAME org & workspace with a private chat session!
          const siblingUserId = randomUUID();
          await fixture.db`insert into allrice_users (id, email, display_name, password_hash, status)
            values (${siblingUserId}, ${`sibling-${siblingUserId}@example.test`}, 'Sibling User', 'not-a-real-password', 'active')`;
          await fixture.db`insert into allrice_memberships (organization_id, workspace_id, user_id, role, active)
            values (${f.owner.organizationId}, ${f.owner.workspaceId}, ${siblingUserId}, 'member', true)`;
          const siblingLogin = await createSession(siblingUserId);
          const siblingCtx = (await authenticateSession(siblingLogin.token, {
            organizationId: f.owner.organizationId,
            workspaceId: f.owner.workspaceId,
          }))!;
          const siblingThread = await createChatSession(
            siblingCtx,
            {
              workspaceId: f.owner.workspaceId,
              title: 'Private sibling thread for P2-1 audit proof',
            },
            { executionGeneration: '4.0' },
          );
          // Invoke in-lease authority check targeting siblingThread (triggers canReadSession=false -> deferDenialAudit).
          const auditResult = f.accountVmStore.withLease(
            f.personId,
            { now: () => new Date(), ttlMs: 5_000 },
            async (lease) => {
              await lease.withTransaction!(async (tx) => {
                await requireDEntryNativeIdentity(
                  f.owner,
                  {
                    workspaceId: f.owner.workspaceId,
                    employeeInstanceId: f.employee!.id,
                    threadId: siblingThread.id,
                  },
                  {
                    tx,
                    deferDenialAudit: (record) => {
                      expect(
                        PostgresPersonVmStore.deferAfterActiveLease(
                          f.personId,
                          record,
                        ),
                      ).toBe(true);
                    },
                  },
                );
              });
            },
          );
          await expect(auditResult).rejects.toMatchObject({
            code: 'authorization_denied',
          });
          expect(poolQueriesInLease).toBe(0);
          const persistedAudit = await fixture.db`
            select action, resource_type, resource_id, decision, reason
            from allrice_audit_events
            where organization_id=${f.owner.organizationId}
              and actor_id=${f.personId}
              and action='session.read'
              and resource_type='chat_session'
              and resource_id=${siblingThread.id}
              and decision='denied'
              and reason='resource_policy_denied'`;
          expect(persistedAudit).toHaveLength(1);

          // P2-3: When a deferred post-lease audit callback rejects, the original
          // authorization_denied error is preserved AND operational error telemetry is emitted!
          const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {});
          try {
            await expect(
              f.accountVmStore.withLease(
                f.personId,
                { now: () => new Date(), ttlMs: 5_000 },
                async () => {
                  expect(
                    PostgresPersonVmStore.deferAfterActiveLease(
                      f.personId,
                      async () => {
                        throw Object.assign(new Error('audit sink failed'), {
                          code: '57P01',
                        });
                      },
                    ),
                  ).toBe(true);
                  throw Object.assign(new Error('authorization_denied'), {
                    code: 'authorization_denied',
                  });
                },
              ),
            ).rejects.toMatchObject({ code: 'authorization_denied' });
            expect(errorSpy).toHaveBeenCalledWith(
              '[person-vm] deferred post-lease callback failed',
              expect.objectContaining({
                personId: f.personId,
                errorName: 'Error',
                errorCode: '57P01',
              }),
            );
          } finally {
            errorSpy.mockRestore();
          }
        } finally {
          insideLease = false;
          leaseSpy.mockRestore();
          getDbSpy.mockReturnValue(fixture.db);
          await f.close();
          await businessPool.end({ timeout: 2 });
        }
      }
    }, 60_000);

    it('P1-4: refuses recreation when predecessor Host is stopped with unfinished A2 writes and no physical stop proof, preserving old generation', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        await f.waitForPrepare('ready');
        const boot1 = await f.bootstrap();
        expect(boot1.status).toBe(200);
        const oldHost = (await f.accountStore.read(f.personId))!;
        expect(oldHost.phase).toBe('running');
        const root1 = boot1.json.directory!.roots[0]!;
        const v1Origin = await readDEntryEmployeeSessionOrigin({
          organizationId: f.owner.organizationId,
          personId: f.personId,
          vmId: root1.vmId,
          nativeSessionId: root1.nativeSessionId,
        });
        expect(v1Origin).not.toBeNull();
        const openA2OpId = randomUUID();
        await f.accountStore.withWriter(oldHost.key, async ({ tx }) => {
          await recordDEntryA2Write(
            tx,
            oldHost.key,
            oldHost.jobId!,
            v1Origin!.binding,
            openA2OpId,
          );
        });
        // Stop Host via job-joined ONLY (Host is now 'stopped', A2 write is STILL open, NO physical stop proof!).
        expect(
          await f.accountStore.confirmStopped({
            kind: 'job-joined',
            host: oldHost.key,
            jobId: oldHost.jobId!,
            receiptId: randomUUID(),
          }),
        ).toBe(true);
        expect(await hasUnfinishedDEntryA2Writes(oldHost.key, fixture.db)).toBe(
          true,
        );
        const replacement = await f.createThread();
        // Mark VM deleted without purge-disk/delete-disk physical stop audit (no proof!).
        await fixture.db`update person_virtual_machines
          set phase='deleted', disk_retained=false, native_created=false,
            instance_id=null, egress_receipt=null, stopped_at=clock_timestamp()
          where person_id=${f.personId}`;
        try {
          // Even an explicit new thread cannot recreate before physical cleanup.
          await f.waitForPrepare('failed', true, undefined, replacement);
          const preserved = (await f.accountStore.read(f.personId))!;
          expect(preserved.key).toEqual(oldHost.key);
          expect(preserved.phase).toBe('stopped');
          expect(
            await hasUnfinishedDEntryA2Writes(oldHost.key, fixture.db),
          ).toBe(true);
        } finally {
          // Restore the retained flag for the synthetic APFS teardown.
          await fixture.db`update person_virtual_machines
            set disk_retained=true where person_id=${f.personId}`;
        }
      } finally {
        await f.close();
      }
    }, 30_000);

    it('P2-3: opens a draft after purge-disk and fences revoked Web HTTP and WS delivery', async () => {
      const f = await accountWorkbenchDeletionTarget({
        useProductionRoster: true,
      });
      const loadNext = createRequire(
        new URL('../../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench, renderAccountWorkbenchDocument },
        { default: employeeEntryPage },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new (
            listener?: (
              request: IncomingMessage,
              response: ServerResponse,
            ) => void,
          ) => Server & { dEntryNativeGateway: unknown };
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            run: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(input: {
            port: number;
            probe: () => Promise<Response>;
            publishAccount: typeof publishDEntryAccountOutput;
          }): {
            matches(req: IncomingMessage): boolean;
            upgrade(req: IncomingMessage, sock: Socket, head: Buffer): void;
            close(): Promise<void>;
          };
        }>('../../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
          renderAccountWorkbenchDocument(request: Request): Promise<Response>;
        }>('../../../web/lib/d-entry/account-workbench-http.ts'),
        vi.importActual<{
          default(input: {
            searchParams: Promise<Record<string, string>>;
          }): Promise<{ props: Record<string, unknown> }>;
        }>('../../../web/app/chatflow/4.0/employee-entry-page.tsx'),
      ]);

      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      process.env.ALLRICE_WORKER_INTERNAL_URL = f.accountOrigin;
      let beforeBrowserWrite: (() => Promise<void>) | undefined;
      let beforeWsWrite: (() => Promise<void>) | undefined;
      const webServer = new AllRiceHttpServer((request, response) => {
        const url = new URL(request.url!, 'http://' + request.headers.host);
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (typeof value === 'string') headers.set(key, value);
        void handleDEntryBrowserHttp(
          request,
          response,
          async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const webReq = new Request(url, {
              method: request.method,
              headers,
              ...(request.method !== 'GET' && request.method !== 'HEAD'
                ? { body: Buffer.concat(chunks) }
                : {}),
            });
            const result = await workAsyncStorage.run(
              { route: url.pathname },
              () =>
                workUnitAsyncStorage.run(
                  createRequestStoreForAPI(request, url),
                  async () => {
                    if (url.pathname === '/') {
                      const { props } = await employeeEntryPage({
                        searchParams: Promise.resolve(
                          Object.fromEntries(url.searchParams),
                        ),
                      });
                      return Response.json(props);
                    }
                    if (url.pathname === '/api/v1/d-entry/account/document')
                      return renderAccountWorkbenchDocument(webReq);
                    const op = url.pathname.split('/').at(-1) ?? '';
                    return controlAccountWorkbench(webReq, op);
                  },
                ),
            );
            response.statusCode = result.status;
            for (const [key, value] of result.headers)
              response.setHeader(key, value);
            if (result.body) await pipeToNodeResponse(result.body, response);
            else response.end();
          },
          async (scope, pubToken, active, write) => {
            active.throwIfAborted();
            await beforeBrowserWrite?.();
            await publishDEntryAccountOutput(scope, pubToken, active, write);
          },
        ).catch(() => {
          response.destroy();
        });
      });
      webServer.listen(0, '127.0.0.1');
      await once(webServer, 'listening');
      const webPort = (webServer.address() as AddressInfo).port;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      const webGateway = createDEntryNativeGateway({
        port: webPort,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: async (scope, pubToken, active, write) => {
          await beforeWsWrite?.();
          await publishDEntryAccountOutput(scope, pubToken, active, write);
        },
      });
      webServer.dEntryNativeGateway = webGateway;
      webServer.on('upgrade', (_req, sock) => sock.destroy());
      const webSockets = new Set<WebSocket>();
      const webHeaders = {
        origin: webOrigin,
        cookie: 'allrice_session=' + f.login.token,
        'content-type': 'application/json',
        'x-allrice-organization-id': f.owner.organizationId,
        'x-allrice-workspace-id': f.owner.workspaceId,
        'x-allrice-expected-session-id': f.login.id,
        'x-allrice-expected-viewer-id': f.personId,
      };
      const webPost = (op: string, body: object) =>
        fetch(`${webOrigin}/api/v1/d-entry/account/${op}`, {
          method: 'POST',
          headers: webHeaders,
          body: JSON.stringify(body),
        });
      const openWebMux = async (accountId: string) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${webPort}/api/v1/d-entry/account-mux?` +
            new URLSearchParams({
              accountId,
              organizationId: f.owner.organizationId,
              workspaceId: f.owner.workspaceId,
              brandMedia: '1',
            }),
          {
            headers: {
              origin: webOrigin,
              cookie: 'allrice_session=' + f.login.token,
            },
          },
        );
        webSockets.add(ws);
        ws.once('close', () => webSockets.delete(ws));
        const received: string[] = [];
        const firstMessage = once(ws, 'message');
        await once(ws, 'open');
        const [raw] = await firstMessage;
        const text = String(raw);
        const payload = text.startsWith(accountFramePrefix)
          ? text.slice(accountFramePrefix.length)
          : text;
        const { brandMediaConnectionId } = JSON.parse(payload) as {
          brandMediaConnectionId: string;
        };
        ws.on('message', (msg) => received.push(String(msg)));
        let sequence = 0;
        return {
          ws,
          received,
          nextNavigation: () => ({
            connectionId: brandMediaConnectionId,
            sequence: ++sequence,
          }),
          close: () => {
            if (ws.readyState === WebSocket.OPEN) ws.close();
          },
        };
      };

      try {
        // Create a second business thread on the same employee before V1 is purged.
        const secondTitle = 'Secret Second Pre-Purge Thread Title';
        const sel1 = f.selection!;
        const sel2 = await f.createThread();
        await fixture.db`update allrice_chat_sessions set title=${secondTitle}
          where id=${sel2.threadId}`;
        const employeeSelection = {
          workspaceId: f.owner.workspaceId,
          employeeInstanceId: f.employee!.id,
        };
        const entryFor = (
          selection: typeof employeeSelection & { threadId?: string },
        ) =>
          fetch(
            `${webOrigin}/api/v1/d-entry/account/entry?` +
              new URLSearchParams(selection),
            { method: 'POST', headers: webHeaders },
          );

        // Open BOTH threads on V1 through real Web + Worker path.
        await f.waitForPrepare('ready');
        const initial = (await f.accountVmStore.read(f.personId))!;
        const boot1 = await f.bootstrap(sel1);
        expect(boot1.status).toBe(200);
        const v1Root1 = boot1.json.directory!.roots.find(
          (r) => r.threadId === sel1.threadId,
        )!.nativeSessionId;
        const mux1 = await openWebMux(boot1.json.accountId!);
        try {
          const select1Res = await webPost('select', {
            accountId: boot1.json.accountId!,
            selection: sel2,
            navigation: mux1.nextNavigation(),
          });
          expect(select1Res.status).toBe(200);
          const select1Json = (await select1Res.json()) as {
            directory: {
              roots: { threadId: string; nativeSessionId: string }[];
            };
          };
          const v1Root2 = select1Json.directory.roots.find(
            (r) => r.threadId === sel2.threadId,
          )!.nativeSessionId;
          expect(v1Root2).toBeTruthy();
          mux1.close();

          const shell = await fetch(
            `${webOrigin}/?` + new URLSearchParams(sel1),
            {
              headers: webHeaders,
            },
          );
          expect(shell.status).toBe(200);
          expect(await shell.json()).toEqual({});
          const priorEntry = await entryFor(sel1);
          expect(priorEntry.status).toBe(200);
          expect(await priorEntry.json()).toMatchObject({
            kind: 'opening',
            selection: sel1,
          });

          // Purge V1!
          nativeStates.set(initial.vmId, 'stopped');
          await f.purge(initial.vmId);

          // 1) The employee draft can prepare and open a new Host before the
          // browser asks for any new native Session.
          const noThreadEntry = await fetch(
            `${webOrigin}/api/v1/d-entry/account/document?` +
              new URLSearchParams(employeeSelection),
            {
              headers: {
                cookie: 'allrice_session=' + f.login.token,
                'sec-fetch-dest': 'document',
              },
              redirect: 'manual',
            },
          );
          expect(noThreadEntry.status).toBe(307);
          expect(noThreadEntry.headers.get('location')).toBe(
            '/?' + new URLSearchParams(employeeSelection),
          );
          await expect(
            findExistingDEntryAccountThread(f.owner, employeeSelection),
          ).resolves.toBeNull();
          const recoveredEntry = await entryFor(employeeSelection);
          expect(recoveredEntry.status).toBe(200);
          const recoveredView = await recoveredEntry.json();
          expect(recoveredView.kind).toBe('opening');
          const draft = { mode: 'draft' as const, ...employeeSelection };
          expect(recoveredView.selection).toEqual(draft);
          const stale = await entryFor(sel1);
          expect(stale.status).toBe(200);
          expect(await stale.json()).toMatchObject({
            kind: 'opening',
            selection: draft,
          });
          let preparedState = '';
          const prepDeadline = Date.now() + 10_000;
          while (preparedState !== 'ready' && Date.now() < prepDeadline) {
            const prepRes = await webPost('prepare', {
              selection: draft,
            });
            expect(prepRes.status).toBe(200);
            preparedState = ((await prepRes.json()) as { state: string }).state;
            if (preparedState !== 'ready') await delay(25);
          }
          expect(preparedState).toBe('ready');
          const recreated = (await f.accountVmStore.read(f.personId))!;
          expect(recreated.vmId).not.toBe(initial.vmId);

          // 2) A V2 draft publishes the old rows without V1 native targets.
          // A first-send allocation grants its root to the originating tab.
          const lost = await f.bootstrap(sel1);
          expect(lost.status).toBe(404);
          expect(lost.json.directory).toBeUndefined();
          const boot2 = await f.bootstrap(draft);
          expect(boot2.status).toBe(200);
          expect(boot2.json.initial).toEqual(draft);
          expect(boot2.json.directory?.roots).toEqual([]);
          expect(
            boot2.json.directory!.workspace.sessions.map((s) => s.id),
          ).toEqual(expect.arrayContaining([sel1.threadId, sel2.threadId]));
          expect(JSON.stringify(boot2.json)).not.toContain(v1Root1);
          expect(JSON.stringify(boot2.json)).not.toContain(v1Root2);

          expect(
            await fixture.db`select id from allrice_chat_sessions where owner_id=${f.personId}`,
          ).toEqual(
            expect.arrayContaining([
              { id: sel1.threadId },
              { id: sel2.threadId },
            ]),
          );
          expect(
            await fixture.db`select id from allrice_chat_sessions where owner_id=${f.personId}`,
          ).toHaveLength(2);

          const mux2 = await openWebMux(boot2.json.accountId!);
          try {
            const lostSelect = await webPost('select', {
              accountId: boot2.json.accountId!,
              selection: sel2,
              navigation: mux2.nextNavigation(),
            });
            expect(lostSelect.status).toBe(404);
            expect(await lostSelect.json()).toMatchObject({
              error: { code: dEntrySavedThreadUnavailable },
            });
            const operationId = randomUUID();
            const firstSend = await webPost('select', {
              accountId: boot2.json.accountId!,
              selection: employeeSelection,
              operationId,
              draft: true,
              navigation: mux2.nextNavigation(),
            });
            expect(firstSend.status).toBe(200);
            expect(await firstSend.json()).toMatchObject({
              threadId: operationId,
              directory: {
                workspace: {
                  sessions: expect.arrayContaining([
                    expect.objectContaining({
                      id: operationId,
                      awaitingFirstPrompt: true,
                    }),
                  ]),
                },
                roots: expect.arrayContaining([
                  expect.objectContaining({
                    vmId: recreated.vmId,
                    threadId: operationId,
                  }),
                ]),
              },
            });
            const freshDraft = await f.bootstrap(draft);
            expect(freshDraft.status).toBe(200);
            expect(
              freshDraft.json.directory?.workspace.sessions.map(({ id }) => id),
            ).not.toContain(operationId);

            const otherThreadId = randomUUID();
            const select2Res = await webPost('select', {
              accountId: boot2.json.accountId!,
              selection: employeeSelection,
              operationId: otherThreadId,
              navigation: mux2.nextNavigation(),
            });
            expect(select2Res.status).toBe(200);
            const select2Text = await select2Res.text();
            expect(select2Text).not.toContain(v1Root1);
            expect(select2Text).not.toContain(v1Root2);
            const select2Json = JSON.parse(select2Text) as {
              threadId: string;
              directory: {
                roots: {
                  vmId: string;
                  threadId: string;
                  nativeSessionId: string;
                }[];
              };
            };
            expect(select2Json.threadId).toBe(otherThreadId);
            const v2RootOther = select2Json.directory.roots.find(
              (r) => r.threadId === otherThreadId,
            )!.nativeSessionId;
            expect(select2Json.directory.roots).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  vmId: recreated.vmId,
                  threadId: otherThreadId,
                }),
              ]),
            );

            // Reload lists the committed history and the ordinary V2 root.
            const reloadStatus = await webPost('status', {
              accountId: boot2.json.accountId!,
              workspaceId: f.owner.workspaceId,
            });
            expect(reloadStatus.status).toBe(200);
            const reloadText = await reloadStatus.text();
            expect(reloadText).toContain(secondTitle);
            expect(reloadText).toContain(v2RootOther);
            expect(reloadText).not.toContain(operationId);
            expect(reloadText).not.toContain(v1Root1);
            expect(reloadText).not.toContain(v1Root2);

            // 3) Final Web send revocation (HTTP): Worker ACCEPTS /status (200), THEN membership
            // is revoked right BEFORE Web publishDEntryAccountOutput writes final bytes -> 0 protected bytes!
            beforeBrowserWrite = async () => {
              beforeBrowserWrite = undefined;
              await fixture.db`update allrice_memberships set active=false
                where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
            };
            const revokedHttp = await webPost('status', {
              accountId: boot2.json.accountId!,
              workspaceId: f.owner.workspaceId,
            });
            expect(revokedHttp.status).toBe(403);
            const revokedBody = await revokedHttp.text();
            expect(revokedBody).not.toContain(secondTitle);
            expect(revokedBody).not.toContain(v2RootOther);

            // 4) Final Web send revocation (WS /mux event): Close mux2, restore membership,
            // open a fresh live Web /mux socket, verify an authorized event delivers, THEN
            // revoke membership right BEFORE Web gateway relays the next protected event ->
            // 0 protected events delivered after revocation!
            mux2.close();
            await fixture.db`update allrice_memberships set active=true
              where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
            const boot3 = await f.bootstrap({
              workspaceId: f.owner.workspaceId,
              employeeInstanceId: f.employee!.id,
              threadId: otherThreadId,
            });
            expect(boot3.status).toBe(200);
            const beforeMux3 = f.muxOpenCount();
            const mux3 = await openWebMux(boot3.json.accountId!);
            await f.waitForMuxOpen(beforeMux3 + 1);
            try {
              const allowedMarker = `allowed-ws-event-${randomUUID()}`;
              await f.emitMuxEvent(JSON.stringify({ event: allowedMarker }));
              await expect
                .poll(
                  () => mux3.received.some((m) => m.includes(allowedMarker)),
                  {
                    timeout: 3_000,
                    interval: 20,
                  },
                )
                .toBe(true);

              const revokedMarker = `protected-ws-event-${randomUUID()}`;
              let wsGateTriggered = false;
              beforeWsWrite = async () => {
                beforeWsWrite = undefined;
                wsGateTriggered = true;
                await fixture.db`update allrice_memberships set active=false
                  where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
              };
              const closed = once(mux3.ws, 'close');
              await f.emitMuxEvent(JSON.stringify({ event: revokedMarker }));
              await closed;
              expect(wsGateTriggered).toBe(true);
              expect(mux3.received.some((m) => m.includes(revokedMarker))).toBe(
                false,
              );
            } finally {
              mux3.close();
              await fixture.db`update allrice_memberships set active=true
                where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
            }
          } finally {
            mux2.close();
          }
        } finally {
          mux1.close();
        }
      } finally {
        beforeBrowserWrite = undefined;
        beforeWsWrite = undefined;
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        for (const ws of webSockets) ws.terminate();
        webSockets.clear();
        await webGateway.close();
        if (webServer.listening) {
          webServer.close();
          await once(webServer, 'close');
        }
        await f.close();
      }
    }, 60_000);

    it('P1-5: deterministically serializes leased and standalone withDEntryAccountWorkDisk provisioning on the shared per-person PG advisory lock in both directions', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        const vm = {
          organizationId: f.owner.organizationId,
          personId: f.personId,
          vmId: randomUUID(),
          instanceId: randomUUID(),
          leaseEpoch: 1,
        };
        await fixture.db`insert into person_virtual_machines
          (vm_id, organization_id, person_id, instance_id, lease_epoch, phase, disk_tier,
           lease_owner, lease_expires_at, disk_retained, native_created)
          values (${vm.vmId}, ${vm.organizationId}, ${vm.personId}, ${vm.instanceId}, ${vm.leaseEpoch},
           'starting', 'warm', null, null, true, false)`;

        // Direction 1: Leased path holds withLease + enters withDEntryAccountWorkDisk ->
        // concurrent standalone withDEntryAccountWorkDisk(provision: true) is immediately denied!
        const leasedEntered = deferred<void>();
        const releaseLeased = deferred<void>();
        let standaloneEnteredCount = 0;
        let leasedEnteredCount = 0;
        let leasedVm = vm;
        const leasedPromise = f.accountVmStore.withLease(
          f.personId,
          { now: () => new Date(), ttlMs: 5_000 },
          async (lease) => {
            leasedVm = {
              ...vm,
              leaseEpoch: lease.row?.leaseEpoch ?? vm.leaseEpoch,
            };
            await withDEntryAccountWorkDisk(
              fixture.db,
              leasedVm,
              true,
              signal(),
              async () => {
                leasedEnteredCount += 1;
                leasedEntered.resolve();
                await releaseLeased.promise;
              },
            );
          },
        );
        try {
          await Promise.race([
            leasedEntered.promise,
            leasedPromise.then(() => {
              throw Error('leased path exited before entering work disk');
            }),
          ]);
          await expect(
            withDEntryAccountWorkDisk(
              fixture.db,
              leasedVm,
              true,
              signal(),
              async () => {
                standaloneEnteredCount += 1;
              },
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
        } finally {
          releaseLeased.resolve();
          await leasedPromise;
        }
        expect(leasedEnteredCount).toBe(1);
        expect(standaloneEnteredCount).toBe(0);

        // Direction 2: Standalone path enters withDEntryAccountWorkDisk(provision: true) FIRST ->
        // holds person-vm:<personId> PG advisory lock, so concurrent withLease cannot enter until
        // standalone finishes (deterministic conflict / serialization)!
        await fixture.db`update person_virtual_machines
          set lease_owner=${randomUUID()}, lease_expires_at=clock_timestamp() + interval '1 minute'
          where person_id=${f.personId}`;
        const standaloneEntered = deferred<void>();
        const releaseStandalone = deferred<void>();
        let leasedDuringStandalone = false;
        const standalonePromise = withDEntryAccountWorkDisk(
          fixture.db,
          leasedVm,
          true,
          signal(),
          async () => {
            standaloneEnteredCount += 1;
            standaloneEntered.resolve();
            await releaseStandalone.promise;
          },
        );
        let competingLease: Promise<void> | undefined;
        try {
          await Promise.race([
            standaloneEntered.promise,
            standalonePromise.then(() => {
              throw Error('standalone path exited before entering work disk');
            }),
          ]);
          await fixture.db`select vm_id from person_virtual_machines
            where person_id=${f.personId} for update nowait`;
          // Direct non-blocking probe on the exact same PG advisory lock key proves mutual exclusion!
          const [tryLock] = await fixture.db<{ locked: boolean }[]>`
            select pg_try_advisory_lock(hashtextextended(${'person-vm:' + f.personId}, 0)) as locked`;
          expect(tryLock?.locked).toBe(false);
          competingLease = f.accountVmStore
            .withLease(
              f.personId,
              { now: () => new Date(Date.now() + 120_000), ttlMs: 5_000 },
              async () => {
                leasedDuringStandalone = true;
              },
            )
            .catch(() => {});
          await delay(100);
          expect(leasedDuringStandalone).toBe(false);
        } finally {
          releaseStandalone.resolve();
          await standalonePromise;
          await competingLease;
        }
        expect(standaloneEnteredCount).toBe(1);
        // Clean up synthetic starting row before f.close()
        await fixture.db`delete from person_virtual_machines where person_id=${f.personId}`;
      } finally {
        await f.close();
      }
    }, 30_000);

    it.each(['session', 'membership'])(
      'rejects upgrade stop when %s revocation commits after selection but before dispatch',
      async (kind) => {
        const f = await accountWorkbenchDeletionTarget();
        const admitted = deferred<void>();
        const proceed = deferred<void>();
        const dispatch = vi.fn(async () => {});
        try {
          await f.waitForPrepare('ready');
          const row = (await f.accountVmStore.read(f.personId))!;
          const upgrade = f.current.withCurrentSelection(
            f.owner,
            f.identity!,
            signal(),
            async () => {
              admitted.resolve();
              await proceed.promise;
              await f.current.dispatchUpgradeStop(
                f.owner,
                f.identity!,
                { ...row, instanceId: row.instanceId! },
                signal(),
                async () => {},
                dispatch,
              );
            },
          );
          await Promise.race([admitted.promise, upgrade]);
          const changed =
            kind === 'session'
              ? await fixture.db`update allrice_sessions set revoked_at=now()
              where id=${f.owner.sessionId} and revoked_at is null returning id`
              : await fixture.db`update allrice_memberships set active=false
              where user_id=${f.personId} and organization_id=${f.owner.organizationId} and active returning id`;
          try {
            proceed.resolve();
            expect(changed.length).toBeGreaterThan(0);
            await expect(upgrade).rejects.toMatchObject({
              code: 'AUTHORIZATION_DENIED',
            });
            expect(dispatch).not.toHaveBeenCalled();
          } finally {
            if (kind === 'session')
              await fixture.db`update allrice_sessions set revoked_at=null where id=${f.owner.sessionId}`;
            else
              await fixture.db`update allrice_memberships set active=true where id=any(${changed.map((r) => r.id)}::uuid[])`;
          }
        } finally {
          proceed.resolve();
          await f.close();
        }
      },
      30_000,
    );

    it('admits upgrade stop before COMMIT and releases authority locks before slow command join', async () => {
      const f = await accountWorkbenchDeletionTarget();
      try {
        await f.waitForPrepare('ready');
        const running = (await f.accountVmStore.read(f.personId))!;
        const binding = {
          personId: f.personId,
          organizationId: f.owner.organizationId,
          vmId: running.vmId,
          instanceId: running.instanceId!,
          leaseEpoch: running.leaseEpoch,
        };
        const stopStarted = deferred<void>();
        const releaseStop = deferred<void>();
        const revocationDb = createDedicatedDatabase(fixture.db, {
          max: 1,
          lockTimeoutMs: 250,
          statementTimeoutMs: 2_000,
        });
        const previousDebug = fixture.db.options.debug;
        const events: string[] = [];
        let authorityConnection: number | undefined;
        fixture.db.options.debug = (connection, query) => {
          if (query.includes('upgrade_stop_ticket_probe'))
            authorityConnection = connection;
          if (
            authorityConnection === connection &&
            query.toLowerCase() === 'commit'
          )
            events.push('commit');
        };
        try {
          const upgradePromise = f.current.withCurrentSelection(
            f.owner,
            f.identity!,
            signal(),
            () =>
              f.current.dispatchUpgradeStop(
                f.owner,
                f.identity!,
                binding,
                signal(),
                async (tx) => {
                  await tx`select 1 as upgrade_stop_ticket_probe`;
                },
                async () => {
                  events.push('dispatch');
                  stopStarted.resolve();
                  await releaseStop.promise;
                },
              ),
          );
          await Promise.race([stopStarted.promise, upgradePromise]);
          // While slow native stop is in flight, real PG revocations on session, thread, and
          // membership MUST commit immediately with 0 lock wait (no 55P03)!
          await revocationDb.begin(async (tx) => {
            await tx`set local lock_timeout = '200ms'`;
            await tx`update allrice_sessions set revoked_at=now() where id=${f.owner.sessionId}`;
            await tx`update allrice_chat_sessions set archived_at=now() where id=${f.selection!.threadId}`;
            await tx`update allrice_memberships set active=false
              where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
          });
          releaseStop.resolve();
          // Post-stop withCurrentSelection rechecks authority and detects the revocation cleanly.
          await expect(upgradePromise).rejects.toMatchObject({
            code: 'authorization_denied',
          });
          expect(events).toEqual(['dispatch', 'commit']);
          // Restore membership/session/thread cleanly before f.close()
          await fixture.db`update allrice_sessions set revoked_at=null where id=${f.owner.sessionId}`;
          await fixture.db`update allrice_chat_sessions set archived_at=null where id=${f.selection!.threadId}`;
          await fixture.db`update allrice_memberships set active=true
            where user_id=${f.personId} and organization_id=${f.owner.organizationId}`;
        } finally {
          fixture.db.options.debug = previousDebug;
          releaseStop.resolve();
          await revocationDb.end({ timeout: 2 });
        }
      } finally {
        await f.close();
      }
    }, 30_000);

    it('keeps anchor #205 and delivers unselected #204 in Web schedule/catalog, WS streams, title sync and select', async () => {
      // Use the production carrier and both publication gates. Only the Guest
      // transport and released asset bundle are fixtures.
      const sessions: string[] = [];
      const foreign = randomUUID();
      let scheduled: string[] = [];
      let nativeWorkspaceId: string;
      const title = '第 204 条会话的后台标题';
      const seal = vi
        .spyOn(profile, 'readWorkerEmployeeWebSeal')
        .mockResolvedValue({
          directory: 'test-profile',
        } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
      const held = vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
        injections: [],
      } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const openCarrier = createProductionAccountCarrier(
        async ({ host, jobId }) => {
          const revoked = new AbortController().signal;
          return {
            host,
            jobId,
            revoked,
            async assertCurrent(_context: unknown, active: AbortSignal) {
              active.throwIfAborted();
              const read = accountWorkbenchCarrierRead(host, jobId);
              if (read) await read(active, async () => {});
            },
            owner: {
              async runSchedule(endpoint: string) {
                expect(endpoint).toBe('schedule/catalog');
                return {
                  ok: true,
                  value: scheduled.map((sessionId) => ({
                    id: randomUUID(),
                    target: { kind: 'session', sessionId },
                    involvedSessionIds: [sessionId],
                    title: '原生定时任务',
                    prompt: '生成报告',
                    kind: 'every',
                    everySeconds: 60,
                    scheduledAt: '2028-01-01T00:00:00.000Z',
                    status: 'active',
                  })),
                };
              },
              acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
                async run() {
                  return {
                    revoked,
                    async invokePage({ endpoint }: { endpoint: string }) {
                      if (endpoint === 'session/projections')
                        return {
                          value: {
                            kind: 'sequenced',
                            asOfSeq: 1,
                            values: { title },
                          },
                          attachments: [],
                        };
                      expect(endpoint).toBe('session/list');
                      return {
                        value: {
                          items: [...sessions, foreign].map((sessionId) => ({
                            sessionId,
                            running: false,
                            agentAvailable: true,
                            blank: false,
                            updatedAt: 1,
                          })),
                        },
                        attachments: [],
                      };
                    },
                    async *stream() {
                      yield {
                        scopeId,
                        value: {
                          type: 'ready',
                          clientId: 'fixture',
                          host: { home: '/work' },
                        },
                      };
                      for (const id of [foreign, sessions[1]])
                        yield {
                          scopeId,
                          value: {
                            type: 'emit',
                            event: 'api-session/status',
                            args: [id, true],
                          },
                        };
                    },
                    async *streamPage({ endpoint }: { endpoint: string }) {
                      if (endpoint === 'workspace/follow') {
                        yield {
                          scopeId,
                          value: {
                            type: 'upsert',
                            workspace: {
                              workspaceId: nativeWorkspaceId,
                              sessionIds: [sessions[1], foreign],
                            },
                          },
                        };
                        return;
                      }
                      expect(endpoint).toBe('session/control');
                      for (const sessionId of [foreign, sessions[1]])
                        yield {
                          scopeId,
                          value: {
                            type: 'projection',
                            seq: 1,
                            sessionId,
                            changes: [{ key: 'title', val: title }],
                          },
                        };
                    },
                  };
                },
                async close() {},
              }),
            },
          } as unknown as Awaited<ReturnType<OpenNative>>;
        },
      );
      const f = await accountWorkbenchDeletionTarget({ openCarrier });
      const catalogHeaders: number[] = [];
      f.accountServer.on('request', (_request, response) => {
        response.once('finish', () => {
          if (response.getHeader(accountPublicationHeader) === 'catalog')
            catalogHeaders.push(
              Buffer.byteLength(JSON.stringify(response.getHeaders())),
            );
        });
      });
      const published: string[][] = [];
      const publishedHttp: string[][] = [];
      let beforeWebPublication: (() => Promise<unknown>) | undefined;
      // The open account carrier can send directory updates during the HTTP
      // RPC. Each assertion must see the publication for its own transport.
      const recordPublication =
        (destination: string[][]): typeof publishDEntryAccountOutput =>
        async (proof, token, active, write) => {
          if (
            destination === publishedHttp &&
            proof.sources.some(
              ({ nativeSessionId }) => nativeSessionId === sessions[1],
            )
          )
            await beforeWebPublication?.();
          destination.push(
            proof.sources.flatMap(({ nativeSessionId }) =>
              nativeSessionId ? [nativeSessionId] : [],
            ),
          );
          await publishDEntryAccountOutput(proof, token, active, write);
        };
      const loadNext = createRequire(
        new URL('../../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new (
            listener?: (
              request: IncomingMessage,
              response: ServerResponse,
            ) => void,
          ) => Server & { dEntryNativeGateway: unknown };
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            run: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(input: {
            port: number;
            probe: () => Promise<Response>;
            publishAccount: typeof publishDEntryAccountOutput;
          }): {
            matches(req: IncomingMessage): boolean;
            upgrade(req: IncomingMessage, sock: Socket, head: Buffer): void;
            close(): Promise<void>;
          };
        }>('../../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
        }>('../../../web/lib/d-entry/account-workbench-http.ts'),
      ]);
      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      process.env.ALLRICE_WORKER_INTERNAL_URL = f.accountOrigin;
      const webServer = new AllRiceHttpServer((request, response) => {
        const url = new URL(request.url!, 'http://' + request.headers.host);
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (typeof value === 'string') headers.set(key, value);
        void handleDEntryBrowserHttp(
          request,
          response,
          async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const webReq = new Request(url, {
              method: request.method,
              headers,
              ...(request.method !== 'GET' && request.method !== 'HEAD'
                ? { body: Buffer.concat(chunks) }
                : {}),
            });
            const result = await workAsyncStorage.run(
              { route: url.pathname },
              () =>
                workUnitAsyncStorage.run(
                  createRequestStoreForAPI(request, url),
                  () => {
                    const op = url.pathname.split('/').at(-1) ?? '';
                    return controlAccountWorkbench(webReq, op);
                  },
                ),
            );
            response.statusCode = result.status;
            for (const [key, value] of result.headers)
              response.setHeader(key, value);
            if (result.body) await pipeToNodeResponse(result.body, response);
            else response.end();
          },
          recordPublication(publishedHttp),
        ).catch(() => {
          response.destroy();
        });
      });
      webServer.listen(0, '127.0.0.1');
      await once(webServer, 'listening');
      const webPort = (webServer.address() as AddressInfo).port;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      const webGateway = createDEntryNativeGateway({
        port: webPort,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: recordPublication(published),
      });
      webServer.dEntryNativeGateway = webGateway;
      webServer.on('upgrade', (_req, sock) => sock.destroy());
      const webSockets = new Set<WebSocket>();
      const webHeaders = {
        origin: webOrigin,
        cookie: 'allrice_session=' + f.login.token,
        'content-type': 'application/json',
        'x-allrice-organization-id': f.owner.organizationId,
        'x-allrice-workspace-id': f.owner.workspaceId,
        'x-allrice-expected-session-id': f.login.id,
        'x-allrice-expected-viewer-id': f.personId,
      };
      try {
        await f.waitForPrepare('ready');
        const vm = (await f.accountVmStore.read(f.personId))!;
        // Bootstrap the oldest thread (thread #205, pushed far in the past) first so it has a real root.
        const oldestBoot = await f.bootstrap(f.selection!);
        expect(oldestBoot.status).toBe(200);
        const oldestRoot = oldestBoot.json.directory!.roots.find(
          (r) => r.threadId === f.selection!.threadId,
        )!;
        expect(oldestRoot).toBeTruthy();
        nativeWorkspaceId = oldestRoot.nativeWorkspaceId;
        sessions.push(oldestRoot.nativeSessionId);
        await fixture.db`update allrice_chat_sessions
          set updated_at = '2020-01-01T00:00:00Z'::timestamptz
          where id = ${f.selection!.threadId}`;
        // Seed 204 newer visible private 4.0 sessions & pinned roots on the same VM so f.selection!
        // sits at rank #205 (past the 200-row page cap!).
        const [presetRow] = await fixture.db<{ id: string }[]>`
          select id from allrice_d_entry_employee_presets
          where employee_instance_id=${f.employee!.id} order by id limit 1`;
        await fixture.db.begin(async (tx) => {
          for (let i = 0; i < 204; i++) {
            const tid = randomUUID();
            const nsid = randomUUID();
            sessions.push(nsid);
            f.nativeSessionsByVm.get(vm.vmId)!.set(nsid, {
              nativeSessionId: nsid,
              workspaceId: oldestRoot.nativeWorkspaceId,
              cwd: '/work/employees/' + f.employee!.id,
              agentPreset: presetRow!.id,
            });
            const ts = new Date(
              Date.UTC(2026, 0, 1, 0, 0, i + 1),
            ).toISOString();
            await tx`insert into allrice_chat_sessions
              (id, organization_id, workspace_id, owner_id, title, visibility,
               employee_assignment_id, employee_version_id, employee_instance_id,
               execution_generation, updated_at)
              values (${tid}, ${f.owner.organizationId}, ${f.owner.workspaceId}, ${f.personId},
                ${`Visible thread #${i + 1}`}, 'private', ${f.employee!.assignmentId},
                ${f.employee!.source.employeeVersionId}, ${f.employee!.id}, '4.0', ${ts}::timestamptz)`;
            await tx`insert into allrice_d_entry_employee_root_claims
              (thread_id, operation_id, vm_id, native_workspace_id, preset_id)
              values (${tid}, ${nsid}, ${vm.vmId}, ${oldestRoot.nativeWorkspaceId}, ${presetRow!.id})`;
            await tx`insert into allrice_d_entry_employee_sessions
              (vm_id, native_session_id, organization_id, workspace_id, person_id,
               employee_instance_id, thread_id, native_workspace_id, cwd, preset_id, parent_native_session_id)
              values (${vm.vmId}, ${nsid}, ${f.owner.organizationId}, ${f.owner.workspaceId}, ${f.personId},
                ${f.employee!.id}, ${tid}, ${oldestRoot.nativeWorkspaceId},
                ${'/work/employees/' + f.employee!.id}, ${presetRow!.id}, null)`;
          }
        });

        // 1) Real Web POST /status refresh with selected thread #205 (uses allowArchivedAnchor: true!)
        // MUST preserve thread #205 in BOTH sessions and roots AND emit non-null nextCursor!
        const statusRes = await fetch(
          `${webOrigin}/api/v1/d-entry/account/status`,
          {
            method: 'POST',
            headers: webHeaders,
            body: JSON.stringify({
              accountId: oldestBoot.json.accountId!,
              workspaceId: f.owner.workspaceId,
            }),
          },
        );
        expect(statusRes.status).toBe(200);
        const statusDir = (await statusRes.json()) as {
          nextCursor?: string | null;
          workspace: { sessions: { id: string }[] };
          roots: { threadId: string; nativeSessionId: string }[];
        };
        expect(statusDir.nextCursor).toBeTruthy();
        expect(
          statusDir.workspace.sessions.some(
            (s) => s.id === f.selection!.threadId,
          ),
        ).toBe(true);
        expect(
          statusDir.roots.some(
            (r) =>
              r.threadId === f.selection!.threadId &&
              r.nativeSessionId === oldestRoot.nativeSessionId,
          ),
        ).toBe(true);

        // 2) Real Web WS /api/v1/d-entry/account-mux directory publication MUST ALSO preserve
        // selected thread #205's session & root AND emit nextCursor!
        const ws = new WebSocket(
          `ws://127.0.0.1:${webPort}/api/v1/d-entry/account-mux?` +
            new URLSearchParams({
              accountId: oldestBoot.json.accountId!,
              organizationId: f.owner.organizationId,
              workspaceId: f.owner.workspaceId,
              brandMedia: '1',
            }),
          {
            headers: {
              origin: webOrigin,
              cookie: 'allrice_session=' + f.login.token,
            },
          },
        );
        webSockets.add(ws);
        ws.once('close', () => webSockets.delete(ws));
        const firstMsg = once(ws, 'message');
        await once(ws, 'open');
        const [raw] = await firstMsg;
        const text = String(raw);
        const frameJson = JSON.parse(
          text.startsWith(accountFramePrefix)
            ? text.slice(accountFramePrefix.length)
            : text,
        ) as {
          type: string;
          brandMediaConnectionId: string;
          directory: {
            nextCursor?: string | null;
            workspace: { sessions: { id: string }[] };
            roots: { threadId: string; nativeSessionId: string }[];
          };
        };
        expect(frameJson.type).toBe('directory');
        expect(frameJson.directory.nextCursor).toBeTruthy();
        expect(
          frameJson.directory.workspace.sessions.some(
            (s) => s.id === f.selection!.threadId,
          ),
        ).toBe(true);
        expect(
          frameJson.directory.roots.some(
            (r) =>
              r.threadId === f.selection!.threadId &&
              r.nativeSessionId === oldestRoot.nativeSessionId,
          ),
        ).toBe(true);
        const post = (op: string, fields: object) =>
          fetch(`${webOrigin}/api/v1/d-entry/account/${op}`, {
            method: 'POST',
            headers: webHeaders,
            body: JSON.stringify({
              accountId: oldestBoot.json.accountId,
              ...fields,
            }),
          });
        // #204 is neither selected nor loaded. The Guest may return no
        // schedules, one late root, or enough roots to overflow a v1 header.
        expect(statusDir.roots.map((r) => r.nativeSessionId)).not.toContain(
          sessions[1],
        );
        const catalogTimes: { tasks: number; elapsedMs: number }[] = [];
        for (const expected of [
          [],
          sessions.slice(1, 2),
          sessions.slice(1, 9),
          sessions.slice(1, 51),
          sessions,
        ]) {
          scheduled = expected.length ? [...expected, foreign] : [];
          const count = catalogHeaders.length;
          const publicationsBefore = publishedHttp.length;
          const started = performance.now();
          const response = await post('rpc', {
            endpoint: 'schedule/catalog',
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: 'schedule/catalog',
              payload: { args: {} },
            }),
          });
          const result = await response.json();
          catalogTimes.push({
            tasks: expected.length,
            elapsedMs: Math.round(performance.now() - started),
          });
          expect(response.status, JSON.stringify(result)).toBe(200);
          expect(response.headers.has(accountPublicationHeader)).toBe(false);
          expect(result).not.toHaveProperty('publication');
          expect(result.result.ok).toBe(true);
          expect(
            result.result.value.map(
              (row: { target: { sessionId: string } }) => row.target.sessionId,
            ),
          ).toEqual(expected);
          expect(
            result.scheduleDirectory.tasks.map(
              (row: { sessionId: string }) => row.sessionId,
            ),
          ).toEqual(expected);
          expect(result.scheduleDirectory.employees).toContainEqual(
            expect.objectContaining({ id: f.employee!.id }),
          );
          expect(publishedHttp).toHaveLength(publicationsBefore + 1);
          expect(publishedHttp.at(-1)?.toSorted()).toEqual(expected.toSorted());
          expect(catalogHeaders).toHaveLength(count + 1);
          expect(catalogHeaders.at(-1)).toBeLessThan(maxHeaderSize);
        }
        console.info('Web schedule/catalog time', JSON.stringify(catalogTimes));
        const continuation = await post('status', {
          workspaceId: f.owner.workspaceId,
          cursor: statusDir.nextCursor,
        });
        expect(continuation.status).toBe(200);
        const page2 = (await continuation.json()) as typeof statusDir;
        expect(page2.workspace.sessions).toHaveLength(5);
        expect(
          page2.workspace.sessions.some((s) => s.id === f.selection!.threadId),
        ).toBe(true);
        expect(page2.nextCursor).toBeNull();
        const threadId = page2.workspace.sessions[3]!.id;
        expect(
          statusDir.workspace.sessions.some((s) => s.id === threadId),
        ).toBe(false);
        const root = page2.roots.find((r) => r.threadId === threadId)!;
        expect(root.nativeSessionId).toBe(sessions[1]);
        const targeted = await readDEntryAccountDirectory(
          f.owner,
          f.selection!,
          vm.vmId,
          signal(),
          { nativeSessionIds: [root.nativeSessionId] },
        );
        expect(targeted.roots).toEqual([root]);
        const catalog = await post('rpc', {
          endpoint: 'session/list',
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: 'session/list',
            payload: { args: { _request: {} } },
          }),
        });
        expect(catalog.status).toBe(200);
        const frame = await catalog.json();
        expect(frame).not.toHaveProperty('publication');
        const ids = frame.result.value.items.map(
          (item: { sessionId: string }) => item.sessionId,
        );
        expect(ids).toHaveLength(205);
        expect(ids).toContain(root.nativeSessionId);
        expect(ids).not.toContain(foreign);
        published.length = 0;
        const items: unknown[] = [];
        ws.on('message', (raw) => {
          const text = String(raw);
          const frame = JSON.parse(
            text.startsWith(accountFramePrefix)
              ? text.slice(accountFramePrefix.length)
              : text,
          );
          if (frame.type === 'item') items.push(frame.value);
        });
        for (const endpoint of [
          '$events',
          'workspace/follow',
          'session/control',
        ])
          ws.send(
            JSON.stringify({
              type: 'open',
              endpoint,
              streamId: endpoint,
              payload: { args: {} },
            }),
          );
        await expect
          .poll(() => items)
          .toEqual(
            expect.arrayContaining([
              {
                type: 'emit',
                event: 'api-session/status',
                args: [root.nativeSessionId, true],
              },
              {
                type: 'upsert',
                workspace: {
                  workspaceId: oldestRoot.nativeWorkspaceId,
                  sessionIds: [root.nativeSessionId],
                },
              },
              {
                type: 'projection',
                sessionId: root.nativeSessionId,
                seq: 1,
                changes: [{ key: 'title', val: title }],
              },
            ]),
          );
        expect(JSON.stringify(items)).not.toContain(foreign);
        // Each background update proves only its own root, even with both
        // pages loaded. Stream endings use the original anchor instead.
        expect(published.every((ids) => ids.length <= 1)).toBe(true);
        expect(
          published.filter((ids) => ids.includes(root.nativeSessionId)),
        ).toHaveLength(3);
        await expect
          .poll(
            async () =>
              (
                await fixture.db`select title from allrice_chat_sessions where id=${threadId}`
              )[0]?.title,
          )
          .toBe(title);
        const selection = await post('select', {
          selection: { ...f.selection, threadId },
          navigation: {
            connectionId: frameJson.brandMediaConnectionId,
            sequence: 1,
          },
        });
        expect(selection.status).toBe(200);
        expect(await selection.json()).toMatchObject({
          threadId,
          directory: { roots: expect.arrayContaining([root]) },
        });
        const reload = await post('status', {
          workspaceId: f.owner.workspaceId,
        });
        expect((await reload.json()).roots).toContainEqual(root);
        scheduled = [root.nativeSessionId];
        beforeWebPublication = () => revokeSession(f.login.token);
        const denied = await post('rpc', {
          endpoint: 'schedule/catalog',
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: 'schedule/catalog',
            payload: { args: {} },
          }),
        });
        expect(denied.status).toBe(401);
        expect(await denied.text()).not.toContain(root.nativeSessionId);
        ws.close();
      } finally {
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        for (const ws of webSockets) ws.terminate();
        webSockets.clear();
        await webGateway.close();
        if (webServer.listening) {
          webServer.close();
          await once(webServer, 'close');
        }
        seal.mockRestore();
        held.mockRestore();
        await f.close();
      }
    }, 60_000);
  },
);
