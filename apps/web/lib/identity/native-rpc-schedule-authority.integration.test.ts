import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DEntrySelectionInput, RequestContext } from '@allrice/contracts';
import {
  authenticateSession,
  createChatSession,
  createSession,
  ensureDEntryNativeRoot,
  getDEntryNativeRootPin,
  readPersonAutomationRoster,
  requireCurrentWorkspaceWriteAuthority,
  requireDEntryNativeIdentity,
  resolveDEntryIdentity,
  updateDEntryReleasePolicy,
} from '@allrice/database';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { nativeEntryFixture } from '../../../worker/src/d-entry/native-entry.fixture.ts';
import { createDEntryPageRpc } from '../../../worker/src/d-entry/principal-page-rpc.ts';
import { createDEntryScheduleReader } from '../../../worker/src/d-entry/schedules.ts';
import { projectNativeScheduleSnapshot } from '../../../worker/src/d-entry/schedule-snapshot.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createEmployeeAdministrationFixture } from '../../../../packages/database/src/employee-administration.fixture.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import { authorizeFixturePlatformAdministrator } from '../../../../packages/database/src/platform-authority.fixture.ts';
import { buildEmployeeRuntimePackage } from '../../../../packages/database/src/platform-employees/runtime-package.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { POST } from '../../app/api/v1/d-entry/native-rpc/route';

const login = vi.hoisted(() => ({ token: '' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'allrice_session' ? { value: login.token } : undefined,
  }),
}));

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('browser Schedule publication with real workspace authority', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let f: Awaited<ReturnType<typeof createRunAuthorityFixture>>;
  let sourceContext: RequestContext;
  let selection: DEntrySelectionInput;
  let targetThread: string;
  let server: ReturnType<typeof createServer> | undefined;
  let pageRpc: ReturnType<typeof createDEntryPageRpc> | undefined;
  const stop = new AbortController();
  const scopeId = randomUUID();
  const targetWorkspace = randomUUID();
  const targetMembership = randomUUID();
  const targetEmployee = randomUUID();
  const nativeTarget = 'fixture-target-root';
  const marker = `schedule-private-${randomUUID()}`;
  const schedule = {
    id: 'scoped-schedule',
    title: 'Private target workspace schedule',
    prompt: marker,
    kind: 'every',
    everySeconds: 60,
    scheduledAt: '2090-01-01T00:00:00.000Z',
    target: { kind: 'session', sessionId: nativeTarget },
    involvedSessionIds: [nativeTarget],
    updatedAt: '2089-12-31T00:00:00.000Z',
    status: 'active',
  };

  const { target, involvedSessionIds, updatedAt, status, ...attributes } =
    schedule;
  const [record] = projectNativeScheduleSnapshot({
    unit: { name: 'schedule', version: 2 },
    global: null,
    tables: {
      tasks: {
        [schedule.id]: {
          record: attributes,
          target,
          involvedSessionIds,
          updatedAt,
          status,
        },
      },
    },
  });
  if (!record) throw Error('Missing fixture schedule');

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', '');
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', `sha256:${'a'.repeat(64)}`);
    vi.stubEnv('ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID', `sha256:${'a'.repeat(64)}`);
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    const employeeFixture = await createEmployeeAdministrationFixture(
      fixture.db,
    );
    const runtimePackage = buildEmployeeRuntimePackage({
      revision: 1,
      definition: {
        ...employeeFixture.definition,
        capabilities: {
          ...employeeFixture.definition.capabilities,
          nativeSkillIds: [],
        },
      },
      skills: [],
    });
    f = await createRunAuthorityFixture(fixture.db, {
      configure: false,
      runtimePackage,
      toolNames: runtimePackage.runtimeManifest.toolNames,
      allowedTools: runtimePackage.runtimeManifest.toolNames,
    });
    await ensureGeneralEmployeeInstance(f.db, f.assignment);
    const employee = randomUUID(),
      version = randomUUID();
    await f.db.begin(async (tx) => {
      await tx`insert into allrice_workspaces (id,organization_id,slug,name)
        values(${targetWorkspace},${f.org},'schedule-target','Schedule target')`;
      await tx`insert into allrice_memberships (id,organization_id,workspace_id,user_id,role)
        values(${targetMembership},${f.org},${targetWorkspace},${f.user},'member')`;
      await tx`insert into allrice_employees (id,organization_id,workspace_id,employee_key,name)
        values(${employee},${f.org},${targetWorkspace},'schedule-target','Schedule target')`;
      await tx`insert into allrice_employee_versions
        (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
        select ${version},organization_id,${targetWorkspace},${employee},1,'Schedule target',model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
        from allrice_employee_versions where id=${f.version}`;
      await tx`insert into allrice_employee_assignments
        (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
        values(${targetEmployee},${f.org},${targetWorkspace},${employee},${version},${f.user},false)`;
      await ensureGeneralEmployeeInstance(tx, targetEmployee);
    });
    login.token = (await createSession(f.user)).token;
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('missing source login');
    sourceContext = context;
    await authorizeFixturePlatformAdministrator(f.db, f.user);
    await updateDEntryReleasePolicy(context, {
      revision: 'schedule-publication-fixture',
      defaultGeneration: '3.x',
      selections: [{ organizationId: f.org, personId: f.user }],
    });
    async function createThread(
      context: RequestContext,
      employeeInstanceId: string,
      title: string,
    ) {
      const workspaceId = context.workspaceId!;
      const thread = await createChatSession(
        context,
        { workspaceId, employeeInstanceId, title },
        { executionGeneration: '4.0' },
      );
      return { workspaceId, employeeInstanceId, threadId: thread.id };
    }
    selection = await createThread(
      context,
      f.assignment,
      'Source schedule page',
    );
    const targetContext = { ...context, workspaceId: targetWorkspace };
    const targetSelection = await createThread(
      targetContext,
      targetEmployee,
      'Private schedule target thread',
    );
    targetThread = targetSelection.threadId;
    const identity = await requireDEntryNativeIdentity(context, selection);
    const source = nativeEntryFixture({ context, identity });
    const host = {
      binding: source.binding,
      bindingRef: source.owner.bindingRef,
      rosterDigest: source.owner.receipt.rosterDigest,
    };
    for (const [scope, selected, nativeSessionId] of [
      [context, selection, 'fixture-source-root'],
      [targetContext, targetSelection, nativeTarget],
    ] as const) {
      await ensureDEntryNativeRoot(
        scope,
        selected,
        await requireDEntryNativeIdentity(scope, selected),
        {
          operationId: randomUUID(),
          host,
          signal: stop.signal,
          create: async () => ({ nativeSessionId, host }),
        },
      );
    }
    const root = await getDEntryNativeRootPin(context, selection);
    const assertSource = () =>
      requireCurrentWorkspaceWriteAuthority(context, f.workspace);
    const targetEndpoint = {
      ...source.owner.endpoint,
      workspaceId: targetWorkspace,
      employeeInstanceId: targetEmployee,
      employeeVersionId: version,
      employeeRevision: 1,
    };
    const readSchedule = createDEntryScheduleReader(
      {
        identity: (scope, selected) =>
          resolveDEntryIdentity(scope, selected, 'execute'),
        owners: {
          async resolve(_scope, selected) {
            if (selected.employeeInstanceId === f.assignment)
              return {
                ...source.owner,
                assertCurrent: assertSource,
                runSchedule: async () => ({ ok: true, value: [] }),
              };
            expect(selected.employeeInstanceId).toBe(targetEmployee);
            return {
              ...source.owner,
              endpoint: targetEndpoint,
              receipt: { ...source.owner.receipt, endpoints: [targetEndpoint] },
              assertCurrent: (scope) =>
                requireCurrentWorkspaceWriteAuthority(scope, targetWorkspace),
              async readScheduleTask(id) {
                expect(id).toBe(record.id);
                return record;
              },
              async runSchedule(method, args) {
                if (method === 'schedule/catalog')
                  return {
                    ok: true,
                    value: [record],
                  };
                expect(args).toMatchObject({
                  request: { id: record.id },
                  boundSessionId: nativeTarget,
                });
                if (
                  method === 'schedule/edit' &&
                  (args.request as { action?: string }).action === 'update'
                ) {
                  expect(args).toMatchObject({
                    request: {
                      expectedUpdatedAt: record.updatedAt,
                      patch: { title: 'Authorized update' },
                    },
                  });
                  return {
                    ok: true,
                    value: { ...record, title: 'Authorized update' },
                  };
                }
                if (method === 'schedule/history')
                  return {
                    ok: true,
                    value: {
                      id: record.id,
                      records: [
                        {
                          prompt: marker,
                          scheduledAt: record.scheduledAt,
                          deliveredAt: record.scheduledAt,
                          messageId: 'fixture-receipt',
                          targetSessionId: nativeTarget,
                        },
                      ],
                      earlierRecordsUnavailable: false,
                      earlierRecordsPruned: false,
                      retention: { days: 30, records: 100 },
                    },
                  };
                expect(method).toBe('schedule/edit');
                expect(args).toMatchObject({
                  request: {
                    action: 'delete',
                    expectedUpdatedAt: record.updatedAt,
                  },
                });
                return { ok: true, value: { id: record.id, deleted: true } };
              },
            };
          },
        },
      },
      {
        context,
        identity,
        binding: source.binding,
        assertCurrent: assertSource,
      },
    );
    pageRpc = createDEntryPageRpc(
      {
        async borrow(_token, input, scope, signal, run, rejected) {
          expect(scope).toBe(scopeId);
          expect(input.selection).toEqual(selection);
          try {
            type Page = Parameters<typeof run>[0];
            const page = {
              root,
              assertCurrent: assertSource,
              schedule: readSchedule,
              runThreadWrite: (invoke) => invoke(),
            } satisfies Pick<
              Page,
              'root' | 'assertCurrent' | 'schedule' | 'runThreadWrite'
            >;
            await run(page as unknown as Page, signal);
          } catch (error) {
            if (!rejected) throw error;
            await rejected(error, signal);
          }
        },
      } as Parameters<typeof createDEntryPageRpc>[0],
      (token) =>
        authenticateSession(token, {
          organizationId: f.org,
          workspaceId: f.workspace,
        }),
      stop.signal,
    );
    server = createServer((request, response) => {
      void pageRpc!
        .handle(request, response)
        .catch((error) => response.destroy(error));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    vi.stubEnv(
      'ALLRICE_WORKER_INTERNAL_URL',
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
  }, 120_000);
  afterEach(async () => {
    vi.unstubAllGlobals();
    if (fixture) vi.mocked(client.getDatabase).mockReturnValue(fixture.db);
    if (f)
      await f.db`update allrice_memberships set active=true where id=${targetMembership}`;
  });
  afterAll(async () => {
    login.token = '';
    stop.abort();
    try {
      await pageRpc?.close();
    } finally {
      try {
        if (server?.listening)
          await new Promise<void>((resolve, reject) =>
            server!.close((error) => (error ? reject(error) : resolve())),
          );
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await fixture?.close();
      }
    }
  });

  it.each(['catalog', 'history', 'update', 'delete'])(
    'publishes %s only while the actual target workspace is authorized',
    async (method) => {
      const origin = 'https://allrice.test';
      const rpcId = randomUUID();
      const id = `allrice-schedule:${targetEmployee}:${record.id}`;
      const endpoint =
        method === 'catalog' || method === 'history'
          ? `schedule/${method}`
          : 'schedule/edit';
      const args =
        method === 'catalog'
          ? {}
          : {
              request: {
                id,
                ...(method === 'history'
                  ? { limit: 10 }
                  : {
                      action: method,
                      expectedUpdatedAt: record.updatedAt,
                      ...(method === 'update' && {
                        patch: { title: 'Authorized update' },
                      }),
                    }),
              },
            };
      const revoke = async () =>
        f.db`update allrice_memberships set active=false where id=${targetMembership}`;
      let revokeAtQuery = false;
      const sent: string[] = [];
      const checkPublication = vi.fn(async () => {
        if (!revokeAtQuery) return;
        // Demonstrate the old roster snapshot still contains the grant after
        // revocation, immediately before the actual publication statement.
        await f.db.begin(
          'isolation level repeatable read read only',
          async (stale) => {
            const membership = () =>
              stale`select active from allrice_memberships where id=${targetMembership}`;
            expect(await membership()).toEqual([{ active: true }]);
            await revoke();
            expect(await membership()).toEqual([{ active: true }]);
          },
        );
      });
      const publicationSql = new Proxy(f.db, {
        apply(sql, self, args) {
          const query = Reflect.apply(sql, self, args);
          if (
            !Array.isArray(args[0]) ||
            !args[0][0]?.includes('as authorized_targets')
          )
            return query;
          return checkPublication().then(() => query);
        },
        get(sql, property, receiver) {
          if (property === 'begin')
            throw Error('Publication authority opened a read transaction');
          return Reflect.get(sql, property, receiver);
        },
      });
      const fetchWorker = globalThis.fetch;
      const upstream = vi.fn(async (url: URL, init: RequestInit) => {
        expect(url.pathname + url.search).toBe(
          '/internal/d-entry/native-rpc?carrier=page',
        );
        const response = await fetchWorker(url, init);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(JSON.parse(body)).toMatchObject({
          type: 'server-response',
          rpcId,
          result: { ok: true },
        });
        expect(body).toContain(id);
        if (method !== 'delete') expect(body).toContain(marker);
        if (method === 'catalog')
          expect(JSON.parse(body).scheduleDirectory.tasks).toEqual([
            expect.objectContaining({
              id,
              employeeId: targetEmployee,
              threadId: targetThread,
            }),
          ]);
        sent.push(body);
        vi.mocked(client.getDatabase).mockReturnValue(publicationSql);
        return new Response(body, { status: 200, headers: response.headers });
      });
      vi.stubGlobal('fetch', upstream);
      const read = async () => {
        try {
          return await POST(
            new Request(`${origin}/api/v1/d-entry/native-rpc?carrier=page`, {
              method: 'POST',
              headers: {
                origin,
                'x-allrice-organization-id': f.org,
                'x-allrice-workspace-id': f.workspace,
              },
              body: JSON.stringify({
                selection,
                scopeId,
                rpcId,
                endpoint,
                payload: { args },
              }),
            }),
          );
        } finally {
          vi.mocked(client.getDatabase).mockReturnValue(f.db);
        }
      };
      const positive = await read();
      expect(positive.status).toBe(200);
      expect(await positive.text()).toBe(sent[0]);
      expect(checkPublication).toHaveBeenCalledTimes(1);
      revokeAtQuery = true;
      const revoked = await read();
      expect(revoked.status).toBe(403);
      expect(revoked.headers.get('cache-control')).toBe('private, no-store');
      const body = await revoked.text();
      for (const value of [
        marker,
        targetEmployee,
        targetThread,
        'scheduleDirectory',
        'server-response',
      ])
        expect(body).not.toContain(value);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(checkPublication).toHaveBeenCalledTimes(2);
      const current = await readPersonAutomationRoster(
        sourceContext,
        stop.signal,
      );
      expect(current.map((employee) => employee.id)).toContain(f.assignment);
      expect(current.map((employee) => employee.id)).not.toContain(
        targetEmployee,
      );
    },
  );
});
