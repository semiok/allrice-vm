import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  accountMuxSeatStream,
  accountMuxStreamLimit,
  dEntryEmployeeAgentPresetId,
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountPublicationClaimMaxMs,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  readDEntryEmployeeSessionOrigin,
  readDEntryAccountDirectory,
  readContentPrincipal,
  requireDEntryNativeIdentity,
  withDatabaseShortRead,
  withContentPrincipalReadSnapshot,
} from '@allrice/database';
import { changeTeamTaskPlugin } from '@allrice/database/team-task-plugin';
import { expect, it, vi } from 'vitest';
import type { DEntryPageNativeCall } from '@allrice/d-entry-principal/types';
import { SessionId } from '@deepseek-ai/dsh-session';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { WebSocket } from 'ws';
import * as database from '../../../packages/database/src/core/client.ts';
import * as authority from '../../../packages/database/src/d-entry-authority.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import {
  closeServer,
  listen,
} from '../../../packages/model-gateway/src/gateway.fixture.js';
import { summary } from '../../../packages/d-entry-principal/test/host-fixture.js';
import { deferred } from '../src/d-entry/native-entry.fixture.js';
import * as profile from '../src/d-entry/released-profile.js';
import { createDEntryAccountWorkbenchHandlers } from '../src/d-entry/account-workbench-http.js';
import { createStageAAccountWorkbenchOwner } from '../src/d-entry/account-workbench-owner.js';
import type { BusinessTransaction } from '../src/person-vm/production-dentry-business.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';
import { createDEntryNativeGateway } from '../../web/server/d-entry-native.mjs';

async function accountResource(
  db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
) {
  const {
    org: organizationId,
    user: personId,
    workspace: workspaceId,
  } = await createRunAuthorityFixture(db, { configure: false });
  const cutover = createDEntryCutoverGateStore(db);
  const plan = {
    cutoverId: randomUUID(),
    generation: '41',
    fence: randomUUID(),
    plan: 'a'.repeat(64),
  };
  await cutover.freeze(plan);
  await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
  await db`insert into allrice_settings(scope_type,key,value)
      values ('system', ${dEntryReleasePolicyKey}, ${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
  const login = await createSession(personId);
  const authenticated = await authenticateSession(login.token, {
    organizationId,
    workspaceId,
  });
  if (!authenticated) throw Error('Fixture login missing');
  const context = authenticated;
  const employee = await createEmployeeInstance(context, {
    expectedOwnerId: personId,
    workspaceId,
    requestId: randomUUID(),
    profile: { name: '实时会话验收' },
  });
  const host: DEntryAccountHostKey = {
    organizationId,
    personId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const jobId = randomUUID();
  const nativeWorkspaceId = randomUUID();
  await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt,verified_web_slot_capacity)
      values (${personId},${host.vmId},${organizationId},'running','warm',true,
        ${host.instanceId},${host.leaseEpoch},'{}',20)`;
  await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${personId},${organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
  async function createRoot(
    name?: string,
    prepared?: DEntryIdentity,
  ): Promise<DEntryAccountWorkbenchRoot> {
    const target = name
      ? await createEmployeeInstance(context, {
          expectedOwnerId: personId,
          workspaceId,
          requestId: randomUUID(),
          profile: { name },
        })
      : employee;
    const selection = { workspaceId, employeeInstanceId: target.id };
    const identity =
      prepared ?? (await requireDEntryNativeIdentity(context, selection));
    const threadId =
      prepared?.threadId ??
      (
        await createChatSession(
          context,
          { ...selection, title: '新建对话' },
          { executionGeneration: '4.0' },
        )
      ).id;
    const root = {
      ...selection,
      organizationId,
      personId,
      vmId: host.vmId,
      nativeWorkspaceId,
      threadId,
      nativeSessionId: randomUUID(),
      cwd: '/work/employees/' + target.id,
    };
    const preset = {
      agentPreset: dEntryEmployeeAgentPresetId(
        target.id,
        identity.employeeRevision,
        identity.employeeVersionId,
      ),
      employeeRevision: identity.employeeRevision,
      employeeVersionId: identity.employeeVersionId,
    };
    await db.begin(async (tx) => {
      await claimDEntryEmployeeSessionRoot(tx, root, {
        ...preset,
        instructions: 'Fixture only',
      });
      await pinDEntryEmployeeSession(tx, {
        ...root,
        parentNativeSessionId: null,
        preset,
      });
    });
    return root;
  }
  return { context, login, host, jobId, createRoot };
}

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'shares workbench content authority within one exact login snapshot',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    try {
      const { context } = await accountResource(db);
      await db.begin('isolation level repeatable read read only', (tx) =>
        withContentPrincipalReadSnapshot(tx, context, async () => {
          const principal = await readContentPrincipal(context, tx);
          expect(principal?.writable).toBe(true);
          await expect(readContentPrincipal({ ...context }, tx)).resolves.toBe(
            principal,
          );
          await expect(
            readContentPrincipal(
              {
                ...context,
                sessionId: randomUUID(),
              },
              tx,
            ),
          ).resolves.toBeNull();
        }),
      );
    } finally {
      vi.restoreAllMocks();
      await fixture.close();
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'publishes account stop and archive receipts only for the admitted root and live login',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'test-profile',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const stop = new AbortController();
    const active = stop.signal;
    const cleanup: (() => Promise<unknown>)[] = [];
    let beforeRecheck: ((signal: AbortSignal) => Promise<void>) | undefined;
    const watch = authority.watchDEntryPrincipalAuthority;
    vi.spyOn(authority, 'watchDEntryPrincipalAuthority').mockImplementation(
      async (...args) => {
        const observed = await watch(...args);
        return {
          ...observed,
          async assertCurrent(signal) {
            await beforeRecheck?.(signal);
            return observed.assertCurrent(signal);
          },
        };
      },
    );
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const sibling = await createRoot();
      const member = await createRoot('委派成员');
      const acceptedMessage = randomUUID();
      await db`insert into allrice_d_entry_task_quotas(person_id,next_position)
        values (${host.personId},3)`;
      await db`insert into allrice_d_entry_task_queue
        (position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (1,1,${host.personId},${host.organizationId},${initial.workspaceId},
          ${initial.employeeInstanceId},${initial.threadId},${host.vmId},${initial.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}'),
         (2,2,${host.personId},${host.organizationId},${initial.workspaceId},
          ${initial.employeeInstanceId},${initial.threadId},${host.vmId},${initial.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}')`;
      const accept = (position: number, messageId: string) => {
        const claim = randomUUID();
        return db`update allrice_d_entry_task_queue set state='running',claim_id=${claim},
        claim_generation=${host.generation},claim_instance_id=${host.instanceId},claim_epoch=${host.leaseEpoch},
        native_attempt_id=${claim},native_operation='dispatch',native_instance_id=${host.instanceId},
        native_generation=${host.generation},native_epoch=${host.leaseEpoch},native_message_id=${messageId},
        native_receipt_id=${messageId},native_cursor=1,
        input=case when source='delegation' then jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${claim}::text)) else input end
        where person_id=${host.personId} and position=${position}`;
      };
      await accept(1, acceptedMessage);
      let guestOccurrence = acceptedMessage;
      let guestTurnStart = 0;
      let browserTurnStart = 0;
      const invokePage = vi.fn(async (call: DEntryPageNativeCall) => {
        if (
          call.args.allriceOccurrence !== guestOccurrence ||
          call.args.allriceTurnStart !== guestTurnStart
        )
          throw new RemoteError('session/not-found', 'Turn ended', {
            sessionId: SessionId(initial.nativeSessionId),
          });
        return { value: { accepted: true }, attachments: [] };
      });
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      let beforeOpen: (() => Promise<void>) | undefined;
      const native = {
        host,
        jobId,
        revoked: active,
        async assertCurrent(_context: unknown, signal: AbortSignal) {
          signal.throwIfAborted();
        },
        owner: {
          acquirePrincipal: () => ({
            async run() {
              await beforeOpen?.();
              return { revoked: active, invokePage };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      let guestArchived = false;
      const archive = vi.fn(
        async (
          id: string,
          next: boolean,
          _stop: boolean,
          _signal: AbortSignal,
          beforeWrite: () => Promise<void>,
        ) => {
          await beforeWrite();
          expect(id).toBe(initial.nativeSessionId);
          guestArchived = next;
          return { archived: guestArchived };
        },
      );
      type Runtime = Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'];
      const guest = {
        host,
        jobId,
        history: { archive, readArchived: async () => guestArchived },
      } as unknown as Awaited<ReturnType<Runtime['runningControl']>>;
      const readRoute = vi.fn<NonNullable<Runtime['checkWorkbenchRoute']>>(
        async (_route, _binding, signal, check, _observe, verifyBinding) => {
          await withDatabaseShortRead(
            signal,
            (tx, active) =>
              withContentPrincipalReadSnapshot(tx, context, async () => {
                await verifyBinding?.(tx, active);
              }),
            db,
            { repeatableRead: true },
          );
          await check(guest, signal);
        },
      );
      const roots = [initial, sibling, member];
      const owner = createStageAAccountWorkbenchOwner({
        lifetime: active,
        openCarrier: createProductionAccountCarrier(async () => native),
        runtime: {
          service: {
            resolve: async () => host,
            assertCurrentBinding: async () => {},
            assertCurrentBindingInTransaction: async () => () => {},
          },
          openWorkbenchRoot: async (
            _context: unknown,
            _binding: unknown,
            identity: DEntryIdentity,
          ) => {
            const existing = roots.find(
              (root) => root.threadId === identity.threadId,
            );
            if (existing) return existing;
            const created = await createRoot(undefined, identity);
            roots.push(created);
            return created;
          },
          runningControl: async () => guest,
          checkWorkbenchRoute: readRoute,
        } as unknown as Runtime,
      });
      cleanup.push(() => owner.close());
      const { accountId } = await owner.bootstrap(
        context,
        {
          workspaceId: initial.workspaceId,
          employeeInstanceId: initial.employeeInstanceId,
          threadId: initial.threadId,
        },
        active,
      );
      const handlers = createDEntryAccountWorkbenchHandlers(active, {
        owner: () => owner,
        authenticate: authenticateSession,
        assertOpen: async () => {},
      });
      cleanup.push(() => handlers.close());
      const server = createServer((request, response) => {
        void handlers.handle(request, response).then(
          (handled) => {
            if (!handled) response.writeHead(404).end();
          },
          (error: unknown) => {
            response.destroy(error as Error);
          },
        );
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const post = (
        endpoint: string,
        input: string | Record<string, unknown>,
        organizationId = host.organizationId,
        rpcId = randomUUID(),
        teamThreadId?: string,
      ) =>
        fetch(origin + '/internal/d-entry/account/rpc', {
          method: 'POST',
          signal: active,
          headers: {
            authorization: `Bearer ${login.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId,
            organizationId,
            endpoint,
            ...(teamThreadId && { teamThreadId }),
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId,
              method: endpoint,
              payload: {
                args:
                  typeof input === 'string'
                    ? {
                        request: { sessionId: input },
                        ...(endpoint === 'session/cancel' && {
                          allriceTurnStart: browserTurnStart,
                        }),
                      }
                    : input,
              },
            }),
          }),
        });
      const [{ handleDEntryBrowserHttp }, { bindBrowserReply }] =
        await Promise.all([
          vi.importActual<{
            handleDEntryBrowserHttp(
              request: IncomingMessage,
              response: ServerResponse,
              work: () => Promise<void>,
              publish: typeof publishDEntryAccountOutput,
            ): Promise<void>;
          }>('../../web/server.mjs'),
          vi.importActual<{
            bindBrowserReply(
              request: Request,
              upstream: Response,
              input: { context: RequestContext },
              selection: { accountId: string },
            ): unknown;
          }>('../../web/lib/d-entry/account-workbench-http.ts'),
        ]);
      async function sendThroughWeb(
        upstream: Response,
        beforePublish?: () => Promise<unknown>,
      ) {
        const web = createServer((request, response) => {
          void handleDEntryBrowserHttp(
            request,
            response,
            async () => {
              bindBrowserReply(
                new Request(`http://${request.headers.host}${request.url}`),
                upstream,
                { context },
                { accountId },
              );
              response.setHeader('content-type', 'application/json');
              response.end(Buffer.from(await upstream.clone().arrayBuffer()));
            },
            async (proof, token, signal, write) => {
              await beforePublish?.();
              await publishDEntryAccountOutput(proof, token, signal, write, db);
            },
          ).catch((error: unknown) => response.destroy(error as Error));
        });
        const address = await listen(web);
        try {
          const result = await fetch(address + '/api/v1/d-entry/account/rpc', {
            method: 'POST',
            signal: active,
            headers: { cookie: `allrice_session=${login.token}` },
          });
          return { status: result.status, bytes: await result.text() };
        } finally {
          await closeServer(web);
        }
      }
      const cancel = (sessionId = initial.nativeSessionId) =>
        post('session/cancel', sessionId);
      const wrongRoot = await cancel(sibling.nativeSessionId);
      expect(await wrongRoot.json()).toMatchObject({ result: { ok: false } });
      const wrongTenant = await post(
        'session/cancel',
        initial.nativeSessionId,
        randomUUID(),
      );
      expect(wrongTenant.ok).toBe(false);
      await wrongTenant.arrayBuffer();
      for (const value of ['interrupt', 'steer']) {
        const invalidSetting = await post('settings/mutate', {
          ns: 'ui-conversation',
          ops: [{ op: 'set', path: ['busyEnter'], value }],
        });
        expect(await invalidSetting.json()).toMatchObject({
          result: {
            ok: false,
            error: {
              code: 'gateway/arguments-invalid',
              message: 'Set busyEnter to queue.',
              details: { field: 'ops' },
            },
          },
        });
      }
      expect(invokePage).not.toHaveBeenCalled();

      const document = (await owner.lookup(accountId))!;
      const select = (root: DEntryAccountWorkbenchRoot) =>
        document.select(
          context,
          {
            accountId,
            selection: {
              workspaceId: root.workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
            },
          },
          active,
        );
      const operationId = randomUUID();
      const newSession = await document.select(
        context,
        {
          accountId,
          selection: {
            workspaceId: initial.workspaceId,
            employeeInstanceId: initial.employeeInstanceId,
          },
          operationId,
        },
        active,
      );
      expect(newSession.threadId).toBe(operationId);
      expect(newSession.directory.roots).toContainEqual(
        expect.objectContaining({
          threadId: operationId,
          nativeSessionId: roots.at(-1)?.nativeSessionId,
        }),
      );
      const switched = await select(initial);
      expect(switched.directory.revision).toBeGreaterThan(
        newSession.directory.revision,
      );
      expect(switched.directory.roots).toContainEqual(
        expect.objectContaining({
          threadId: initial.threadId,
          employeeInstanceId: initial.employeeInstanceId,
          vmId: initial.vmId,
          nativeSessionId: initial.nativeSessionId,
          nativeWorkspaceId: initial.nativeWorkspaceId,
        }),
      );
      expect(readRoute).toHaveBeenCalled();
      const opening = deferred<void>();
      const releaseOpening = deferred<void>();
      beforeOpen = async () => {
        opening.resolve();
        await releaseOpening.promise;
      };
      const overtaken = cancel();
      try {
        await opening.promise;
        await select(sibling);
      } finally {
        beforeOpen = undefined;
        releaseOpening.resolve();
      }
      expect((await (await overtaken).json()).result.ok).toBe(false);
      expect(invokePage).not.toHaveBeenCalled();
      await select(initial);

      const rpcId = randomUUID();
      const stopOnce = () =>
        post(
          'session/cancel',
          initial.nativeSessionId,
          host.organizationId,
          rpcId,
        );
      const stopped = await stopOnce();
      const stopBytes = await sendThroughWeb(stopped);
      expect(stopBytes.status).toBe(200);
      expect(JSON.parse(stopBytes.bytes), stopBytes.bytes).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(invokePage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: initial.nativeSessionId },
            allriceOccurrence: acceptedMessage,
            allriceTurnStart: 0,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue
        where person_id=${host.personId} and position=2`,
      ).toEqual([{ state: 'queued' }]);
      const readingFirst = deferred<void>();
      const releaseFirst = deferred<void>();
      beforeRecheck = async () => {
        readingFirst.resolve();
        await releaseFirst.promise;
      };
      const pendingId = randomUUID();
      const pendingStop = () =>
        post(
          'session/cancel',
          initial.nativeSessionId,
          host.organizationId,
          pendingId,
        );
      const firstPending = pendingStop();
      try {
        await readingFirst.promise;
        await db`update allrice_d_entry_task_queue set state='succeeded',
          claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null
          where person_id=${host.personId} and position=1`;
        guestOccurrence = randomUUID();
        await accept(2, guestOccurrence);
        const concurrent = await pendingStop();
        expect(await concurrent.json()).toMatchObject({
          result: { ok: false },
        });
        expect(invokePage).toHaveBeenCalledOnce();
      } finally {
        beforeRecheck = undefined;
        releaseFirst.resolve();
      }
      expect(await (await firstPending).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(invokePage).toHaveBeenCalledTimes(2);
      expect(
        invokePage.mock.calls.map(([call]) => call.args.allriceOccurrence),
      ).toEqual([acceptedMessage, acceptedMessage]);
      const replay = await stopOnce();
      expect(await replay.json()).toMatchObject({ result: { ok: false } });
      expect(invokePage).toHaveBeenCalledTimes(2);

      const rechecking = deferred<AbortSignal>();
      const releaseRecheck = deferred<void>();
      beforeRecheck = async (checking) => {
        rechecking.resolve(checking);
        await releaseRecheck.promise;
      };
      const changeAssignment = (enabled: boolean) =>
        db`update allrice_employee_assignments set active=${enabled}
          where id=(select assignment_id from allrice_employee_instances where id=${initial.employeeInstanceId})`;
      const withdrawing = cancel();
      try {
        const checking = await rechecking.promise;
        await changeAssignment(false);
        await expect.poll(() => checking.aborted).toBe(true);
        expect(invokePage).toHaveBeenCalledTimes(2);
      } finally {
        beforeRecheck = undefined;
        releaseRecheck.resolve();
      }
      expect(
        (await (await withdrawing).text()).includes('"accepted":true'),
      ).toBe(false);
      await changeAssignment(true);

      // The current selected employee is the only writable root. A delegated
      // turn additionally needs its issuing prompt and exact execution fence.
      const [lead] = await db`select id from allrice_d_entry_task_queue
        where person_id=${host.personId} and position=2`;
      const delegated = randomUUID();
      const memberMessage = randomUUID();
      const memberInput = {
        delegation: {
          runId: lead!.id as string,
          nativeSessionId: initial.nativeSessionId,
          callId: 'delegate-member',
        },
      };
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (${delegated},3,3,${host.personId},${host.organizationId},${member.workspaceId},
          ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
          'delegation',${'d'.repeat(64)},${login.id},${db.json(memberInput)})`;
      await accept(3, memberMessage);
      expect(await (await cancel(member.nativeSessionId)).json()).toMatchObject(
        {
          result: { ok: false },
        },
      );
      await select(member);
      const memberCancel = () => cancel(member.nativeSessionId);
      async function expectMissingMemberOccurrence() {
        expect(await (await memberCancel()).json()).toMatchObject({
          result: { ok: false, error: { code: 'session/not-found' } },
        });
        expect(invokePage).toHaveBeenCalledTimes(2);
      }
      await expectMissingMemberOccurrence();
      await db`insert into allrice_d_entry_account_execution_fences
        (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
        values (${host.personId},${host.organizationId},${delegated},${host.generation},
          ${host.vmId},${member.nativeSessionId},'streaming',${memberMessage},1)`;
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{teamReturnToLead}','true') where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input - 'teamReturnToLead','{delegation,nativeSessionId}',to_jsonb(${sibling.nativeSessionId}::text))
        where id=${delegated}`;
      await expectMissingMemberOccurrence();
      const otherLogin = await createSession(host.personId);
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{delegation,nativeSessionId}',to_jsonb(${initial.nativeSessionId}::text)),
        login_session_id=${otherLogin.id} where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set login_session_id=${login.id},
        native_receipt_id=${randomUUID()} where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set native_receipt_id=${memberMessage},
        input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${randomUUID()}::text))
        where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(native_attempt_id::text))
        where id=${delegated}`;
      guestOccurrence = memberMessage;
      const memberReply = await sendThroughWeb(await memberCancel());
      expect(memberReply.status).toBe(200);
      expect(JSON.parse(memberReply.bytes)).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: memberMessage,
            allriceTurnStart: 0,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${lead!.id}`,
      ).toEqual([{ state: 'running' }]);
      expect(invokePage).toHaveBeenCalledTimes(3);

      const beforeSample = deferred<void>();
      const releaseSample = deferred<void>();
      const successor = randomUUID();
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (${successor},4,4,${host.personId},${host.organizationId},${member.workspaceId},
          ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}')`;
      beforeOpen = async () => {
        beforeSample.resolve();
        await releaseSample.promise;
      };
      const lateStop = memberCancel();
      try {
        await beforeSample.promise;
        await db`update allrice_d_entry_task_queue set state='succeeded',
          claim_id=null,claim_generation=null,claim_instance_id=null,claim_epoch=null
          where id=${delegated}`;
        guestOccurrence = randomUUID();
        guestTurnStart = 9;
        await accept(4, guestOccurrence);
      } finally {
        beforeOpen = undefined;
        releaseSample.resolve();
      }
      expect(await (await lateStop).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: guestOccurrence,
            allriceTurnStart: 0,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${successor}`,
      ).toEqual([{ state: 'running' }]);
      browserTurnStart = guestTurnStart;
      expect(await (await memberCancel()).json()).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      await select(initial);

      // The team contract admits exactly the member named by the verified
      // board and the current delegated occurrence, with the lead still focused.
      const leadIdentity = await requireDEntryNativeIdentity(context, {
        workspaceId: initial.workspaceId,
        employeeInstanceId: initial.employeeInstanceId,
      });
      const installedTeam = await changeTeamTaskPlugin(
        context,
        leadIdentity,
        {
          operation: 'install',
          revision: 0,
          employeeIds: [initial.employeeInstanceId],
        },
        active,
        db,
      );
      await document.delegationTeam!(context, initial.threadId, active);
      const teamRequest = (root = member, teamThreadId = initial.threadId) =>
        post(
          'session/cancel',
          root.nativeSessionId,
          host.organizationId,
          randomUUID(),
          teamThreadId,
        );
      const beforeTeam = invokePage.mock.calls.length;
      expect(await (await teamRequest()).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(await (await teamRequest(sibling)).json()).toMatchObject({
        result: { ok: false },
      });
      expect(
        await (await teamRequest(member, sibling.threadId)).json(),
      ).toMatchObject({ result: { ok: false } });
      expect(invokePage).toHaveBeenCalledTimes(beforeTeam);
      await db`update allrice_d_entry_task_queue set state='succeeded',
        claim_id=null,claim_generation=null,claim_instance_id=null,claim_epoch=null
        where id=${successor}`;
      await accept(3, memberMessage);
      guestOccurrence = memberMessage;
      guestTurnStart = 21;
      browserTurnStart = 20;
      expect(await (await teamRequest()).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      browserTurnStart = 21;
      expect(
        JSON.parse((await sendThroughWeb(await teamRequest())).bytes),
      ).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: memberMessage,
            allriceTurnStart: 21,
          },
        }),
        expect.any(AbortSignal),
      );
      const teamMutation = await post(
        'settings/mutate',
        {
          ns: 'ui-chat',
          ops: [{ op: 'set', path: ['performanceUsage'], value: 'detailed' }],
        },
        host.organizationId,
        randomUUID(),
        initial.threadId,
      );
      expect(teamMutation.status).toBe(400);
      await teamMutation.arrayBuffer();
      await select(member);
      const stoppedByLead = invokePage.mock.calls.length;
      expect(
        await (await teamRequest(member, member.threadId)).json(),
      ).toMatchObject({
        result: { ok: false },
      });
      expect(invokePage).toHaveBeenCalledTimes(stoppedByLead);
      await select(initial);
      await document.delegationTeam!(context, initial.threadId, active);
      beforeRecheck = async () => {
        beforeRecheck = undefined;
        await changeTeamTaskPlugin(
          context,
          leadIdentity,
          { operation: 'uninstall', revision: installedTeam.revision },
          active,
          db,
        );
      };
      const teamRevoked = await teamRequest();
      const revokedBody = await teamRevoked.json();
      expect(teamRevoked.status, JSON.stringify(revokedBody)).toBe(404);
      expect(revokedBody).toMatchObject({
        error: { code: 'RESOURCE_NOT_FOUND' },
      });
      expect(beforeRecheck).toBeUndefined();
      expect(invokePage).toHaveBeenCalledTimes(stoppedByLead);

      const archived = await post(
        'workspace/archiveSession',
        initial.nativeSessionId,
      );
      const archiveBytes = await sendThroughWeb(archived);
      expect(archiveBytes.status).toBe(200);
      expect(JSON.parse(archiveBytes.bytes)).toMatchObject({
        result: {
          ok: true,
          value: { archivedSessionIds: [initial.nativeSessionId] },
        },
      });
      expect(archive).toHaveBeenCalledOnce();
      const [session] = await db`select archived_at from allrice_chat_sessions
        where id=${initial.threadId}`;
      expect(session?.archived_at).toBeInstanceOf(Date);
      const afterArchive = await cancel();
      expect((await afterArchive.text()).includes('"accepted":true')).toBe(
        false,
      );
      expect(invokePage).toHaveBeenCalledTimes(beforeTeam + 2);
      expect(await sendThroughWeb(stopped)).toMatchObject({ bytes: '' });
      const deniedArchive = await sendThroughWeb(archived, () =>
        changeAssignment(true),
      );
      expect(deniedArchive.status).toBe(403);
      expect(deniedArchive.bytes).toBe('');
      const revoked = await sendThroughWeb(
        archived,
        () =>
          db`update allrice_sessions set revoked_at=clock_timestamp() where id=${login.id}`,
      );
      expect(revoked.status).toBeGreaterThanOrEqual(400);
      expect(revoked.bytes).toBe('');
    } finally {
      stop.abort();
      try {
        for (const close of cleanup.reverse()) await close();
      } finally {
        try {
          await authority.closeDEntryAuthorityFeeds();
        } finally {
          vi.unstubAllEnvs();
          vi.restoreAllMocks();
          await fixture.close();
        }
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'publishes running status and persists the title for a new selection on the open account mux',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const stop = new AbortController();
    const firstPrompt = deferred<void>();
    const releaseList = deferred<void>();
    const revokedPrompt = deferred<void>();
    const releaseRevokedFrame = deferred<void>();
    const afterArchive = deferred<void>();
    const afterDirectory = deferred<void>();
    const openFocusedEvents = deferred<void>();
    const finish = deferred<void>();
    let closeCarrier: (() => Promise<void>) | undefined;
    let mux: Promise<void> | undefined;
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const nativeTitle = '整理本周交付清单';
      const foreignId = randomUUID();
      const hosts = createDEntryAccountHostStore(db);
      let selected = initial;
      let listRequested = false;
      let frameWaiting = false;
      let subscribedEvents = 0;
      let focusedEventsWatching = false;
      const event = (id: string, running: boolean) => ({
        type: 'emit',
        event: 'api-session/status',
        args: [id, running],
      });
      const title = (sessionId: string, seq: number) => ({
        type: 'projection',
        sessionId,
        key: 'title',
        seq,
        value: nativeTitle,
      });
      const workspace = {
        workspaceId: initial.nativeWorkspaceId,
        sessionIds: [initial.nativeSessionId],
      };
      const workspaceDelta = {
        type: 'upsert',
        workspace: { ...workspace, label: '仍获授权的工作区' },
      };
      const workspaceOrder = {
        type: 'order',
        workspaceIds: [workspace.workspaceId],
      };
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host,
        jobId,
        revoked: stop.signal,
        async assertCurrent(
          _context: unknown,
          signal: AbortSignal,
          tx?: BusinessTransaction,
        ) {
          const current = await hosts.read(host.personId, tx);
          if (
            !current ||
            current.phase !== 'running' ||
            current.jobId !== jobId ||
            !sameDEntryAccountHost(current.key, host)
          )
            throw Error('Fixture Host is unavailable');
          signal.throwIfAborted();
        },
        owner: {
          acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
            async run() {
              return {
                revoked: stop.signal,
                async *stream() {
                  const focusedEvents = ++subscribedEvents > 1;
                  yield {
                    scopeId,
                    value: {
                      type: 'ready',
                      clientId: 'fixture',
                      host: { home: '/work' },
                    },
                  };
                  if (focusedEvents) {
                    focusedEventsWatching = true;
                    await finish.promise;
                    return;
                  }
                  await firstPrompt.promise;
                  yield { scopeId, value: event(foreignId, true) };
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, true),
                  };
                  await revokedPrompt.promise;
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, false),
                  };
                },
                async *streamPage({ endpoint }: { endpoint: string }) {
                  if (endpoint === 'workspace/follow') {
                    yield {
                      scopeId,
                      value: {
                        type: 'baseline',
                        value: {
                          items: [workspace],
                          archivedSessionIds: [],
                          pinnedSessionIds: [],
                        },
                      },
                    };
                    await afterArchive.promise;
                    yield { scopeId, value: workspaceDelta };
                    yield { scopeId, value: workspaceOrder };
                    await finish.promise;
                    return;
                  }
                  yield {
                    scopeId,
                    value: { type: 'baseline', value: { projections: {} } },
                  };
                  await firstPrompt.promise;
                  yield {
                    scopeId,
                    value: title(selected.nativeSessionId, 1),
                  };
                  await afterArchive.promise;
                  yield { scopeId, value: title(initial.nativeSessionId, 2) };
                  await afterDirectory.promise;
                  yield { scopeId, value: title(selected.nativeSessionId, 3) };
                  yield { scopeId, value: title(initial.nativeSessionId, 3) };
                  await finish.promise;
                },
                async invokePage({
                  endpoint,
                  args,
                }: {
                  endpoint: string;
                  args: unknown;
                }) {
                  switch (endpoint) {
                    case 'session/list': {
                      expect(args).toEqual({ _request: {} });
                      const snapshot = {
                        value: {
                          items: [
                            summary(initial.nativeSessionId),
                            summary(selected.nativeSessionId),
                            summary(foreignId),
                          ],
                        },
                        attachments: [],
                      };
                      if (!listRequested) {
                        listRequested = true;
                        await releaseList.promise;
                      }
                      return snapshot;
                    }
                    case 'session/projections':
                      return {
                        value: {
                          kind: 'sequenced',
                          asOfSeq: 1,
                          values: { title: nativeTitle },
                        },
                        attachments: [],
                      };
                    default:
                      throw Error('Unexpected fixture RPC ' + endpoint);
                  }
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
        directory: 'test-profile',
      } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
      vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
        injections: [],
      } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
      const accountId = randomUUID();
      const carrier = await createProductionAccountCarrier(async () => native)({
        host,
        jobId,
        workspaceId: initial.workspaceId,
        context,
        signal: stop.signal,
        initial,
      });
      closeCarrier = carrier.close;
      const directory = () =>
        readDEntryAccountDirectory(context, selected, host.vmId, stop.signal, {
          allowArchivedAnchor: true,
        });
      const originalDirectory = await directory();
      carrier.didPublishDirectory?.({ revision: 1, ...originalDirectory });
      const frames: { type: string; streamId: string }[] = [];
      let denied: unknown;
      mux = carrier
        .mux({
          signal: stop.signal,
          publication: true,
          current: async (signal) => {
            signal.throwIfAborted();
            return context;
          },
          publish: async () => {},
          async send(serialized, _guard, signal, _publish, sources) {
            const frame = JSON.parse(serialized);
            if (frame.value?.type === 'order')
              expect(sources).toEqual([
                { employeeInstanceId: initial.employeeInstanceId },
              ]);
            const revokeDuringPublish =
              frame.value?.event === 'api-session/status' &&
              frame.value.args[1] === false;
            if (revokeDuringPublish) {
              frameWaiting = true;
              await releaseRevokedFrame.promise;
            }
            try {
              await publishDEntryAccountOutput(
                {
                  organizationId: initial.organizationId,
                  workspaceId: initial.workspaceId,
                  personId: initial.personId,
                  loginSessionId: login.id,
                  owner: {
                    accountId,
                    jobId,
                    vmId: host.vmId,
                    instanceId: host.instanceId,
                    generation: host.generation,
                    leaseEpoch: host.leaseEpoch,
                  },
                  sources: sources ?? [],
                },
                login.token,
                signal ?? stop.signal,
                () => frames.push(frame),
              );
            } catch (error) {
              if (revokeDuringPublish) denied = error;
              throw error;
            }
          },
          incoming: (async function* () {
            for (const endpoint of [
              '$events',
              'session/control',
              'workspace/follow',
            ])
              yield {
                type: 'open' as const,
                endpoint,
                streamId: endpoint,
                payload: { args: {} },
              };
            await openFocusedEvents.promise;
            yield {
              type: 'open' as const,
              endpoint: '$events',
              streamId: 'focused-events',
              payload: { args: {} },
            };
            await finish.promise;
          })(),
        })
        .catch((error) => {
          if (!stop.signal.aborted) throw error;
        });
      await expect
        .poll(() =>
          frames
            .slice(1)
            .map(({ streamId, type }) => ({ streamId, type }))
            .sort((a, b) => a.streamId.localeCompare(b.streamId)),
        )
        .toEqual([
          { type: 'item', streamId: '$events' },
          { type: 'item', streamId: 'session/control' },
          { type: 'item', streamId: 'workspace/follow' },
        ]);
      expect(frames[0]).toEqual({
        type: 'item',
        streamId: accountMuxSeatStream,
        value: { type: 'mux-seats', limit: accountMuxStreamLimit },
      });

      // The browser has selected its new admitted root while the last
      // published directory still contains just the original root.
      const queuedDirectory = { revision: 2, ...(await directory()) };
      selected = await createRoot();
      carrier.setSelection?.(selected, queuedDirectory.revision);
      carrier.didPublishDirectory?.(queuedDirectory);
      await expect.poll(() => listRequested).toBe(true);
      firstPrompt.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: event(selected.nativeSessionId, true),
        });
      releaseList.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: {
            type: 'emit',
            event: 'api-session/added',
            args: [
              {
                ...summary(selected.nativeSessionId),
                running: true,
                agentAvailable: true,
              },
            ],
          },
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(foreignId, true),
      });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(selected.nativeSessionId, 1),
        });
      await expect
        .poll(async () => {
          const [session] =
            await db`select title from allrice_chat_sessions where id=${selected.threadId}`;
          return {
            title: session?.title,
            streamErrors: frames.filter(({ type }) => type === 'error'),
          };
        })
        .toEqual({ title: nativeTitle, streamErrors: [] });
      const list = await carrier.rpc(
        context,
        {
          accountId,
          endpoint: 'session/list',
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'new-session-list',
            method: 'session/list',
            payload: { args: { _request: {} } },
          }),
        },
        stop.signal,
      );
      expect(
        (await list.json()).result.value.items.map(
          (item: { sessionId: string }) => item.sessionId,
        ),
      ).toEqual([initial.nativeSessionId, selected.nativeSessionId]);

      const bothRoots = await directory();
      carrier.didPublishDirectory?.({
        revision: 3,
        ...bothRoots,
        roots: bothRoots.roots.toSorted(
          (left, right) =>
            Number(right.nativeSessionId === selected.nativeSessionId) -
            Number(left.nativeSessionId === selected.nativeSessionId),
        ),
      });
      openFocusedEvents.resolve();
      await expect.poll(() => focusedEventsWatching).toBe(true);
      revokedPrompt.resolve();
      await expect.poll(() => frameWaiting).toBe(true);
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${selected.threadId}`;
      afterArchive.resolve();
      // The unrelated root can still publish while the directory is stale.
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 2),
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceDelta,
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceOrder,
        });
      carrier.didPublishDirectory?.({
        revision: 4,
        ...(await directory()),
        nextCursor: 'current',
      });
      // Neither an old response nor an out-of-order page may bring the
      // archived root back into the projection of the new directory.
      carrier.didPublishDirectory?.({ revision: 3, ...bothRoots }, 'current');
      carrier.didPublishDirectory?.({ revision: 4, ...bothRoots }, 'stale');
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'focused-events',
          value: { type: 'emit', event: 'schedule/changed', args: [] },
        });
      afterDirectory.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 3),
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'session/control',
        value: title(selected.nativeSessionId, 3),
      });
      releaseRevokedFrame.resolve();
      await expect
        .poll(() => denied)
        .toMatchObject({ code: 'authorization_denied' });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(selected.nativeSessionId, false),
      });
    } finally {
      stop.abort();
      firstPrompt.resolve();
      releaseList.resolve();
      revokedPrompt.resolve();
      releaseRevokedFrame.resolve();
      afterArchive.resolve();
      afterDirectory.resolve();
      openFocusedEvents.resolve();
      finish.resolve();
      try {
        try {
          await mux;
        } finally {
          await closeCarrier?.();
        }
      } finally {
        vi.restoreAllMocks();
        await fixture.close();
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'keeps other employees live through a follow claim timeout and publishes current direct-child activity through Web',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'test-profile',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const stopping = new AbortController();
    const signal = stopping.signal;
    const cleanup: (() => Promise<unknown> | void)[] = [];
    const showActivity = deferred<void>();
    const updateUsage = deferred<void>();
    const afterFollowFailure = deferred<void>();
    const publishWithdrawnChild = deferred<void>();
    const webReachedChild = deferred<void>();
    const releaseWeb = deferred<void>();
    const claimStarted = deferred<void>();
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const other = await createRoot('另一位员工');
      const { binding } = (await readDEntryEmployeeSessionOrigin(initial, db))!;
      const leaf: string = randomUUID();
      const branch: string = randomUUID();
      const grandchild = randomUUID();
      const foreign = randomUUID();
      await db.begin(async (tx) => {
        for (const [id, parent] of [
          [leaf, initial.nativeSessionId],
          [branch, initial.nativeSessionId],
          [grandchild, branch],
        ])
          await pinDEntryEmployeeSession(tx, {
            ...binding,
            nativeSessionId: id!,
            parentNativeSessionId: parent!,
          });
      });
      const tokenUsage = {
        uncachedInputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const subagentTiming = {
        settledMs: 1000,
        lastTurnCompleted: false,
        active: { since: 1000, through: 1300 },
      };
      let sequence = 4;
      const row = (id: string, parent: string) => ({
        ...summary(id, parent),
        running: true,
        agentAvailable: true,
        projections: {
          kind: 'sequenced',
          asOfSeq: sequence,
          values: {
            tokenUsage: {
              ...tokenUsage,
              outputTokens: sequence === 4 ? 20 : 32,
            },
            subagentTiming,
            subagentCatalog:
              id === branch
                ? [{ id: grandchild, mode: 'one-shot', createdAt: 1 }]
                : [],
          },
        },
      });
      const status = (id: string) => ({
        type: 'emit',
        event: 'api-session/status',
        args: [id, true],
      });
      const claims = new Map<
        string,
        {
          target: string;
          sequence: number;
          timeout: boolean;
          withdraw?: () => void;
        }
      >();
      let initialHistory = 0;
      let withdrawal: 'page-error' | 'follow-revoked' | undefined;
      let protectWithdrawnChild = false;
      const invokePage = vi.fn(
        async (call: DEntryPageNativeCall, caller: AbortSignal) => {
          switch (call.endpoint) {
            case 'allrice/follow-publication': {
              const offered = claims.get(String(call.args.frameId))!;
              expect(claims.delete(String(call.args.frameId))).toBe(true);
              if (offered.withdraw) {
                offered.withdraw();
                caller.throwIfAborted();
              }
              if (offered.timeout) {
                claimStarted.resolve();
                if (!caller.aborted) await once(caller, 'abort');
                throw caller.reason;
              }
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  validForMs: 750,
                  observedMs: 0,
                  value: { target: offered.target, sequence: offered.sequence },
                },
              };
            }
            case 'allrice/subagent-publication': {
              const targets = call.args.targets as [string, string][];
              expect(
                targets.every(
                  ([id, parent]) =>
                    [leaf, branch].includes(id) &&
                    parent === initial.nativeSessionId,
                ),
              ).toBe(true);
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  validForMs: 750,
                  observedMs: 0,
                  removed: [],
                  list: {
                    items: targets.map(([id, parent]) => row(id, parent)),
                  },
                },
              };
            }
            case 'session/list':
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  items: [
                    summary(initial.nativeSessionId),
                    summary(other.nativeSessionId),
                    row(leaf, initial.nativeSessionId),
                    row(branch, initial.nativeSessionId),
                    row(foreign, 'foreign-parent'),
                    row(grandchild, branch),
                  ],
                },
              };
            default:
              throw Error('Unexpected Guest RPC ' + call.endpoint);
          }
        },
      );
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host,
        jobId,
        revoked: signal,
        async assertCurrent(_context: unknown, active: AbortSignal) {
          active.throwIfAborted();
        },
        owner: {
          acquirePrincipal: ({
            scopeId,
            root,
          }: {
            scopeId: string;
            root: { nativeSessionId: string };
          }) => ({
            async run() {
              const target = root.nativeSessionId;
              function offer(
                sequence: number,
                timeout = false,
                withdraw?: () => void,
              ) {
                const id = randomUUID();
                claims.set(id, { target, sequence, timeout, withdraw });
                return { scopeId, value: { allriceFollowFrame: id } };
              }
              return {
                opened: { followWithdrawals: true },
                revoked: signal,
                invokePage,
                async *stream() {
                  yield {
                    scopeId,
                    value: {
                      type: 'ready',
                      clientId: 'fixture',
                      host: { home: '/work' },
                    },
                  };
                  await showActivity.promise;
                  yield { scopeId, value: status(leaf) }; // missed native added
                  yield { scopeId, value: status(branch) };
                  yield { scopeId, value: status(foreign) };
                  yield { scopeId, value: status(grandchild) };
                  await publishWithdrawnChild.promise;
                  yield { scopeId, value: status(leaf) };
                },
                streamPage(call: DEntryPageNativeCall) {
                  const failed = new AbortController();
                  const loss = withdrawal;
                  async function* frames() {
                    if (call.endpoint === 'session/control') {
                      yield {
                        scopeId,
                        value: { type: 'baseline', value: { projections: {} } },
                      };
                      await updateUsage.promise;
                      yield {
                        scopeId,
                        value: {
                          type: 'projection',
                          sessionId: leaf,
                          key: 'tokenUsage',
                          value: tokenUsage,
                          seq: sequence,
                        },
                      };
                      return;
                    }
                    expect(call.endpoint).toBe('session/follow');
                    expect(call.args.allriceFollowPublication).toBe(true);
                    yield offer(
                      1,
                      target === initial.nativeSessionId &&
                        ++initialHistory === 1,
                      loss &&
                        (() => {
                          const error = {
                            code: 'remote-access/denied' as const,
                            message: 'Native session follow unavailable',
                            details: {
                              action: 'session/follow',
                              reason: 'session-changed' as const,
                            },
                          };
                          failed.abort(
                            loss === 'page-error'
                              ? error
                              : new RemoteError(
                                  error.code,
                                  error.message,
                                  error.details,
                                ),
                          );
                        }),
                    );
                    if (target === other.nativeSessionId) {
                      await afterFollowFailure.promise;
                      yield offer(2);
                    }
                  }
                  return Object.assign(frames(), { failed: failed.signal });
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      const owner = createStageAAccountWorkbenchOwner({
        lifetime: signal,
        openCarrier: createProductionAccountCarrier(async () => native),
        runtime: {
          service: {
            resolve: async () => host,
            assertCurrentBinding: async () => {},
          },
          openWorkbenchRoot: async () => initial,
          runningControl: async () => ({ host, jobId }),
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime'],
      });
      cleanup.push(() => owner.close());
      const { accountId } = await owner.bootstrap(
        context,
        {
          workspaceId: initial.workspaceId,
          employeeInstanceId: initial.employeeInstanceId,
          threadId: initial.threadId,
        },
        signal,
      );
      const handlers = createDEntryAccountWorkbenchHandlers(signal, {
        owner: () => owner,
        authenticate: authenticateSession,
        assertOpen: async () => {},
      });
      cleanup.push(() => handlers.close());
      const worker = createServer((request, response) => {
        void handlers.handle(request, response).then(
          (handled) => {
            if (!handled) response.writeHead(404).end();
          },
          (error: unknown) => response.destroy(error as Error),
        );
      });
      worker.on('upgrade', (request, socket, head) => {
        void handlers.upgrade(request, socket, head);
      });
      const workerOrigin = await listen(worker);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', workerOrigin);
      cleanup.push(() => closeServer(worker));

      const web = createServer();
      const webOrigin = await listen(web);
      const port = Number(new URL(webOrigin).port);
      const gateway = createDEntryNativeGateway({
        port,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: async (
          proof: Parameters<typeof publishDEntryAccountOutput>[0],
          token: string,
          active: AbortSignal,
          write: () => void,
          sql?: typeof db,
          budget?: Parameters<typeof publishDEntryAccountOutput>[5],
          streamTerminal?: true,
        ) => {
          if (
            protectWithdrawnChild &&
            proof.sources.some(({ directSubagentIds }) =>
              directSubagentIds?.includes(leaf),
            )
          ) {
            webReachedChild.resolve();
            await releaseWeb.promise;
          }
          await publishDEntryAccountOutput(
            proof,
            token,
            active,
            write,
            sql ?? db,
            budget,
            streamTerminal,
          );
        },
      });
      web.on('upgrade', (request, socket, head) => {
        void gateway.upgrade(request, socket, head);
      });
      cleanup.push(async () => {
        await gateway.close();
        await closeServer(web);
      });
      const browser = new WebSocket(
        webOrigin.replace('http:', 'ws:') +
          '/api/v1/d-entry/account-mux?' +
          new URLSearchParams({
            accountId,
            organizationId: host.organizationId,
            workspaceId: initial.workspaceId,
          }),
        {
          headers: {
            origin: webOrigin,
            cookie: 'allrice_session=' + login.token,
          },
        },
      );
      cleanup.push(() => browser.terminate());
      const frames: unknown[] = [];
      browser.on('message', (data) => {
        const raw = String(data);
        if (!raw.startsWith('allrice-account-v1 '))
          frames.push(JSON.parse(raw));
      });
      await once(browser, 'open');
      const open = (streamId: string, endpoint: string, args = {}) =>
        browser.send(
          JSON.stringify({
            type: 'open',
            streamId,
            endpoint,
            payload: { args },
          }),
        );
      const follow = (sessionId: string) => ({
        request: { address: { kind: 'session', sessionId } },
      });
      open('events', '$events');
      open('control', 'session/control');
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            type: 'item',
            streamId: 'events',
            value: expect.objectContaining({ type: 'ready' }),
          }),
        );
      const coldList = await fetch(
        workerOrigin + '/internal/d-entry/account/rpc',
        {
          method: 'POST',
          signal,
          headers: {
            authorization: `Bearer ${login.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId,
            organizationId: host.organizationId,
            endpoint: 'session/list',
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: 'session/list',
              payload: { args: { _request: {} } },
            }),
          }),
        },
      );
      expect(coldList.status).toBe(200);
      expect(await coldList.json()).toMatchObject({ result: { ok: true } });
      open('history', 'session/follow', follow(initial.nativeSessionId));
      open('other', 'session/follow', follow(other.nativeSessionId));
      await claimStarted.promise;
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'other',
          value: { target: other.nativeSessionId, sequence: 1 },
        });
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            type: 'item',
            streamId: 'events',
            value: {
              type: 'emit',
              event: 'api-session/added',
              args: [
                expect.objectContaining({
                  sessionId: leaf,
                  parentSessionId: initial.nativeSessionId,
                  running: true,
                  agentAvailable: true,
                  projections: {
                    kind: 'sequenced',
                    asOfSeq: 4,
                    values: { tokenUsage, subagentTiming, subagentCatalog: [] },
                  },
                }),
              ],
            },
          }),
        );
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'events',
        value: status(leaf),
      });
      showActivity.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'events',
          value: status(leaf),
        });
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            streamId: 'events',
            value: {
              type: 'emit',
              event: 'api-session/added',
              args: [
                expect.objectContaining({
                  sessionId: branch,
                  projections: {
                    kind: 'sequenced',
                    asOfSeq: 4,
                    values: { tokenUsage, subagentTiming },
                  },
                }),
              ],
            },
          }),
        );
      sequence = 19;
      updateUsage.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'control',
          value: {
            type: 'projection',
            sessionId: leaf,
            key: 'tokenUsage',
            seq: 19,
            value: { ...tokenUsage, outputTokens: 32 },
          },
        });
      await expect
        .poll(() => frames, { timeout: accountPublicationClaimMaxMs + 2_000 })
        .toContainEqual({
          type: 'error',
          streamId: 'history',
          error: {
            code: 'gateway/unavailable',
            message: 'ENTRY_ACTION_UNAVAILABLE',
            details: {
              stage: 'follow-claim-timeout',
              claimTiming: {
                offerSendMs: expect.any(Number),
                webWaitMs: expect.any(Number),
                guestWaitMs: expect.any(Number),
              },
            },
          },
        });
      expect(browser.readyState).toBe(WebSocket.OPEN);
      const replayedHistory = frames.filter(
        (frame) => (frame as { streamId: string }).streamId === 'history',
      );
      expect(replayedHistory).toHaveLength(1);
      expect(
        invokePage.mock.calls.filter(
          ([call]) => call.endpoint === 'allrice/follow-publication',
        ),
      ).toHaveLength(2);
      open(
        'reopened-history',
        'session/follow',
        follow(initial.nativeSessionId),
      );
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'reopened-history',
          value: { target: initial.nativeSessionId, sequence: 1 },
        });
      for (const first of ['page-error', 'follow-revoked'] as const) {
        withdrawal = first;
        open(first, 'session/follow', follow(initial.nativeSessionId));
        await expect
          .poll(() => frames)
          .toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: first,
              error: expect.objectContaining({ code: 'remote-access/denied' }),
            }),
          );
        expect(browser.readyState).toBe(WebSocket.OPEN);
      }
      withdrawal = undefined;
      const previousEvents = frames.filter(
        (frame) => (frame as { streamId: string }).streamId === 'events',
      );
      protectWithdrawnChild = true;
      publishWithdrawnChild.resolve();
      await webReachedChild.promise;
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${initial.threadId}`;
      releaseWeb.resolve();
      afterFollowFailure.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'other',
          value: { target: other.nativeSessionId, sequence: 2 },
        });
      expect(
        frames.filter(
          (frame) =>
            (frame as { streamId: string; type: string }).streamId ===
              'events' && (frame as { type: string }).type !== 'end',
        ),
      ).toEqual(previousEvents);
      expect(JSON.stringify(frames)).not.toContain(foreign);
      expect(JSON.stringify(frames)).not.toContain(grandchild);
      expect(browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      stopping.abort();
      showActivity.resolve();
      updateUsage.resolve();
      publishWithdrawnChild.resolve();
      releaseWeb.resolve();
      afterFollowFailure.resolve();
      try {
        for (const close of cleanup.reverse()) await close();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await fixture.close();
      }
    }
  },
);
