import { residentPrefix } from './workspace/employee-memory-read.ts';
import { ownArchives, lastClear } from './workspace/memory-action.ts';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ApiErrorSchema,
  PolicySnapshotSchema,
  EmployeeMemoryListSchema,
  EmployeeMemoryDetailResponseSchema,
  EmployeeMemoryWriteResponseSchema,
  employeeMemoryPendingPageSize,
  makeObjectKey,
  type EmployeeMemoryRecord,
  type RequestContext,
} from '@allrice/contracts';
import * as client from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  getAdminEmployeeMemorySource,
  getPersonalEmployeeMemorySource,
} from './employee-memory-management.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { seedLegacy3xRolloutPolicy } from './d-entry-release-policy.fixture.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from './identity.ts';
import {
  ensureGeneralEmployeeInstance,
  createEmployeeInstance,
} from './employees/employee-instances.ts';
import { createRememberedMemoryCandidate } from './workspace/service.ts';
import { seedPersonalMemoryPair } from './workspace/employee-memory-pair.fixture.ts';
import {
  memoryContentDigest,
  memoryPairDigest,
} from './workspace/employee-memory.ts';

import { contextCheckpointChecksum } from './conversation/conversation-checkpoint.ts';

const ports = vi.hoisted(() => ({ context: vi.fn() }));
vi.mock('../../../apps/web/lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'memory management v2: real owner HTTP, atomic admission and administrator audit',
  () => {
    type ReadHandler = (request: Request) => Promise<Response>;
    type TargetHandler<T> = (
      request: Request,
      route: { params: Promise<T> },
    ) => Promise<Response>;
    type MemoryHandler = TargetHandler<{ id: string }>;
    let manage: ReadHandler, create: ReadHandler;
    let detail: MemoryHandler,
      edit: MemoryHandler,
      remove: MemoryHandler,
      promote: MemoryHandler;
    let adminList: TargetHandler<{ organizationId: string }>;
    let adminDetail: TargetHandler<{ organizationId: string; id: string }>;
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let admin: RequestContext;
    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase();
      await seedLegacy3xRolloutPolicy(fixture.db);
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      // Follow the existing cross-Web route integration seam: runtime-load real
      // handlers while Web's own bundler typecheck remains responsible for them.
      const managePath =
        '../../../apps/web/app/api/v1/memories/manage/route.ts';
      const createPath = '../../../apps/web/app/api/v1/memories/route.ts';
      const recordPath = '../../../apps/web/app/api/v1/memories/[id]/route.ts';
      const adminListPath =
        '../../../apps/web/app/api/v1/admin/organizations/[organizationId]/employee-memories/route.ts';
      const adminDetailPath =
        '../../../apps/web/app/api/v1/admin/organizations/[organizationId]/employee-memories/[id]/route.ts';
      ({ GET: manage } = (await import(managePath)) as { GET: ReadHandler });
      ({ POST: create } = (await import(createPath)) as {
        POST: ReadHandler;
        GET: ReadHandler;
      });
      ({
        GET: detail,
        PATCH: edit,
        DELETE: remove,
      } = (await import(recordPath)) as {
        GET: MemoryHandler;
        PATCH: MemoryHandler;
        DELETE: MemoryHandler;
      });
      // Legacy receipt and source tests still exercise the internal port.
      // No public POST /promote route is registered in V3.
      const portPath =
        '../../../apps/web/lib/memory/employee-memory-personal-source.ts';
      const errorsPath = '../../../apps/web/lib/storage/responses.ts';
      const { personalEmployeeMemory } = await import(portPath);
      const { storageErrorResponse } = await import(errorsPath);
      promote = async (request, route) => {
        try {
          return Response.json(
            await personalEmployeeMemory.confirm(
              await ports.context(request),
              {
                target: {
                  workspaceId: new URL(request.url).searchParams.get(
                    'workspaceId',
                  ),
                  memoryId: (await route.params).id,
                },
                body: await request.json(),
              },
              request.signal,
            ),
            { headers: { 'cache-control': 'private, no-store' } },
          );
        } catch (error) {
          const response = storageErrorResponse(error);
          response.headers.set('cache-control', 'private, no-store');
          return response;
        }
      };
      ({ GET: adminList } = (await import(adminListPath)) as {
        GET: typeof adminList;
      });
      ({ GET: adminDetail } = (await import(adminDetailPath)) as {
        GET: typeof adminDetail;
      });
      const principal = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'allrice-platform',
        organizationName: 'Platform',
        workspaceSlug: 'default',
        workspaceName: 'Default',
        email: 'memory-admin@example.test',
        displayName: 'Admin',
        role: 'member',
      });
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', principal.user.email);
      admin = (await authenticateSession(
        (await createSession(principal.user.id)).token,
      ))!;
    }, 120000);
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fixture?.close();
    }, 30000);
    async function setup(
      options: Parameters<typeof createRunAuthorityFixture>[1] = {},
    ) {
      const f = await createRunAuthorityFixture(fixture.db, options);
      await ensureGeneralEmployeeInstance(fixture.db, f.assignment);
      const { token } = await createSession(f.user);
      const context = (await authenticateSession(token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      }))!;
      return { ...f, context, token };
    }
    type Fixture = Awaited<ReturnType<typeof setup>>;
    function request(
      f: Fixture,
      method: string,
      path = '/api/v1/memories',
      body?: unknown,
      query: Record<string, string> = {},
    ) {
      ports.context.mockResolvedValue(f.context);
      const url = new URL(path, 'http://localhost');
      for (const [key, value] of Object.entries({
        workspaceId: f.workspace,
        instanceId: f.assignment,
        ...query,
      }))
        url.searchParams.set(key, value);
      return new Request(url, {
        method,
        headers: {
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    }
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const cas = (f: Fixture, row: EmployeeMemoryRecord) => ({
      instanceId: f.assignment,
      expectedRevision: row.revision,
      pairDigest: row.pairDigest,
      idempotencyKey: randomUUID(),
    });
    async function page(f: Fixture, query: Record<string, string> = {}) {
      const response = await manage(
        request(f, 'GET', '/api/v1/memories/manage', undefined, query),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      return EmployeeMemoryListSchema.parse(await response.json());
    }
    async function read(f: Fixture, id: string) {
      const response = await detail(
        request(f, 'GET', `/api/v1/memories/${id}`),
        params(id),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      return EmployeeMemoryDetailResponseSchema.parse(await response.json())
        .memory;
    }
    async function add(f: Fixture, overrides: Record<string, unknown> = {}) {
      const response = await create(
        request(f, 'POST', undefined, {
          workspaceId: f.workspace,
          instanceId: f.assignment,
          idempotencyKey: randomUUID(),
          summary: '本人新增记忆',
          details: '限定条件不得丢失',
          ...overrides,
        }),
      );
      expect(response.status).toBe(201);
      return EmployeeMemoryWriteResponseSchema.parse(await response.json());
    }
    async function snapshot(id: string) {
      const [row] = await fixture.db`select jsonb_build_object(
      'memory',(select to_jsonb(m) from allrice_memories m where id=${id}),
      'revisions',(select jsonb_agg(to_jsonb(r) order by revision) from allrice_memory_revisions r where memory_id=${id}),
      'receipts',(select jsonb_agg(to_jsonb(o) order by operation_key) from allrice_employee_memory_operations o where memory_id=${id}),
      'audit',(select jsonb_agg(to_jsonb(a) order by id) from allrice_audit_events a where resource_id=${id})) value`;
      return row!.value;
    }
    async function conflict(response: Response, reason: string) {
      expect(response.status).toBe(409);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const body = ApiErrorSchema.parse(await response.json());
      expect(body.error).toMatchObject({
        code: 'CONFLICT',
        retryable: false,
        details: { domain: 'employee_memory', reason },
      });
      return body.error.details!;
    }
    async function seed(
      f: Fixture,
      count: number,
      state: 'active' | 'pending' = 'active',
    ) {
      // Valid current pair fixtures are inserted directly, never downgraded into v1.
      const rows = await fixture.db<
        { id: string }[]
      >`insert into allrice_memories
      (organization_id,workspace_id,employee_id,owner_id,instance_id,content,summary,details,source_type,trust_level,lifecycle_state,captured_at,created_at,updated_at)
      select ${f.org},${f.workspace},${f.employee},${f.user},${f.assignment},'条目'||n,'条目'||n,'完整说明'||n,'user','user_confirmed',${state === 'active' ? 'durable' : 'candidate'},
        '2024-01-01T00:00:00Z'::timestamptz+n*interval '1 second','2025-01-01T00:00:00Z'::timestamptz+n*interval '1 second',
        '2026-01-01T00:00:00Z'::timestamptz+${state === 'active' ? 1 : -1}*n*interval '1 second'
      from generate_series(1,${count}) n returning id`;
      if (rows.length)
        await fixture.db`insert into allrice_memory_revisions
      (organization_id,workspace_id,memory_id,revision,content,summary,details,trust_level,lifecycle_state,memory_class,confidence,expires_at,reason,changed_by)
      select organization_id,workspace_id,id,revision,content,summary,details,trust_level,lifecycle_state,memory_class,confidence,expires_at,'synthetic current pair baseline',owner_id
      from allrice_memories where id=any(${rows.map((row) => row.id)}::uuid[])`;
      return rows.map((row) => row.id);
    }
    async function pending(
      f: Fixture,
      content = '待本人确认',
      sourceType:
        | 'user'
        | 'message'
        | 'checkpoint'
        | 'tool'
        | 'connector'
        | 'file' = 'user',
      sourceId: string | null = null,
    ) {
      const row = await seedPersonalMemoryPair(fixture.db, f.context, {
        workspaceId: f.workspace,
        instanceId: f.assignment,
        summary: Array.from(content).slice(0, 40).join(''),
        details: Array.from(content).length > 40 ? content : null,
        sourceType,
        sourceId,
      });
      return read(f, row.id);
    }

    it('reads the three stored source columns without leaking a source id, metadata or memory body', async () => {
      const f = await setup();
      for (const sourceType of [
        'user',
        'message',
        'checkpoint',
        'file',
        'tool',
        'connector',
      ] as const) {
        const sourceId = randomUUID();
        const row = await seedPersonalMemoryPair(fixture.db, f.context, {
          workspaceId: f.workspace,
          instanceId: f.assignment,
          summary: 'source summary sentinel',
          details: 'private source body sentinel',
          sourceType,
          sourceId,
        });
        const sourceLabel =
          sourceType === 'connector' ? '' : `stored ${sourceType} label`;
        await fixture.db`update allrice_memories set source_label=${sourceLabel},
          captured_at='2020-01-02T03:04:05Z'::timestamptz,created_at='2025-01-01T00:00:00Z'::timestamptz,
          metadata=${fixture.db.json({ privateSource: 'private metadata sentinel', sourceId })} where id=${row.id}`;
        const before = await snapshot(row.id);
        const source = await getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          row.id,
        );
        expect(source).toEqual({
          sourceType,
          sourceLabel,
          capturedAt: '2020-01-02T03:04:05.000Z',
        });
        expect(JSON.stringify(source)).not.toContain(sourceId);
        expect(JSON.stringify(source)).not.toContain('sentinel');
        expect(await snapshot(row.id)).toEqual(before);
      }
    });

    it('uses detail scope, ordinary-origin, archive and expiry rules for both source audiences', async () => {
      const f = await setup(),
        foreign = await setup();
      const row = (await add(f)).memory;
      const other = await createEmployeeInstance(f.context, {
        workspaceId: f.workspace,
        assignmentId: f.assignment,
        requestId: randomUUID(),
        profile: { name: 'Other source target' },
      });
      await expect(
        getPersonalEmployeeMemorySource(
          foreign.context,
          f.workspace,
          f.assignment,
          row.id,
        ),
      ).rejects.toBeInstanceOf(DataAccessError);
      await expect(
        getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          other.id,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        getAdminEmployeeMemorySource(
          admin,
          f.org,
          foreign.user,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        getAdminEmployeeMemorySource(
          admin,
          foreign.org,
          f.user,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await fixture.db`update allrice_memories set visibility='workspace' where id=${row.id}`;
      await expect(
        getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await fixture.db`update allrice_memories set visibility='private',archived_at=clock_timestamp() where id=${row.id}`;
      await expect(
        getAdminEmployeeMemorySource(
          admin,
          f.org,
          f.user,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await fixture.db`update allrice_memories set archived_at=null,captured_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' where id=${row.id}`;
      await expect(
        getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        getAdminEmployeeMemorySource(
          admin,
          f.org,
          f.user,
          f.assignment,
          row.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });

      const [origin] = await fixture.db<
        { user_message_id: string }[]
      >`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      const candidate = await seedPersonalMemoryPair(fixture.db, f.context, {
        workspaceId: f.workspace,
        instanceId: f.assignment,
        summary: 'ordinary source',
        details: null,
        sourceType: 'message',
        sourceId: origin!.user_message_id,
      });
      expect(
        (
          await getPersonalEmployeeMemorySource(
            f.context,
            f.workspace,
            f.assignment,
            candidate.id,
          )
        ).sourceType,
      ).toBe('message');
      await fixture.db`update allrice_employee_runs set method_authoring=true where run_id=${f.rootRunId}`;
      await expect(
        getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          candidate.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        getAdminEmployeeMemorySource(
          admin,
          f.org,
          f.user,
          f.assignment,
          candidate.id,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      const [audits] =
        await fixture.db`select count(*)::int n from allrice_audit_events where organization_id=${f.org} and action='employee_memory.admin_read'`;
      expect(audits!.n).toBe(0);
    });

    it('preserves source capture time and the real independent admin scope after owner access ends', async () => {
      const f = await setup(),
        row = (await add(f)).memory;
      const before = await getPersonalEmployeeMemorySource(
        f.context,
        f.workspace,
        f.assignment,
        row.id,
      );
      const edited = await edit(
        request(f, 'PATCH', undefined, {
          ...cas(f, row),
          summary: row.summary,
          details: row.details,
          reason: '本人编辑',
        }),
        params(row.id),
      );
      expect(edited.status).toBe(200);
      expect(
        await getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          row.id,
        ),
      ).toEqual({
        ...before,
        sourceLabel: '用户更正',
      });
      await fixture.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.assignment}`;
      await fixture.db`update allrice_employee_assignments set active=false where id=${f.assignment}`;
      await fixture.db`update allrice_memberships set active=false where id=${f.membership}`;
      await expect(
        getPersonalEmployeeMemorySource(
          f.context,
          f.workspace,
          f.assignment,
          row.id,
        ),
      ).rejects.toBeInstanceOf(DataAccessError);
      expect(
        await getAdminEmployeeMemorySource(
          admin,
          f.org,
          f.user,
          f.assignment,
          row.id,
        ),
      ).toEqual({ ...before, sourceLabel: '用户更正' });
      await expect(
        getAdminEmployeeMemorySource(
          f.context,
          f.org,
          f.user,
          f.assignment,
          row.id,
        ),
      ).rejects.toBeInstanceOf(DataAccessError);
      const [audit] =
        await fixture.db`select actor_id,metadata from allrice_audit_events where organization_id=${f.org} and action='employee_memory.admin_read'`;
      expect(audit!.actor_id).toBe(admin.actor.id);
      expect(audit!.metadata).toEqual({
        ownerId: f.user,
        instanceId: f.assignment,
        memoryId: row.id,
        schemaVersion: 2,
        returnedCount: 1,
      });
      expect(JSON.stringify(audit)).not.toContain(row.summary);
      expect(JSON.stringify(audit)).not.toContain(row.details!);
    });

    it('returns an empty full list; creates a complete Unicode pair with server-owned fields and real capturedAt', async () => {
      const f = await setup();
      expect(await page(f)).toEqual({
        schemaVersion: 2,
        workspaceId: f.workspace,
        instanceId: f.assignment,
        counts: { active: 0, pending: 0 },
        nextActiveCursor: null,
        nextPendingCursor: null,
        pageVersion: expect.stringMatching(/^sha256:/),
        collectionVersion: expect.stringMatching(/^sha256:/),
        active: [],
        pending: [],
      });
      const summary = '🧑'.repeat(40),
        details = '\t"\\\n' + '🧑'.repeat(1996);
      const result = await add(f, { summary, details });
      expect(result.counts).toEqual({ active: 1, pending: 0 });
      expect(result.memory).toMatchObject({
        summary,
        details,
        hasDetails: true,
        state: 'active',
        revision: 1,
        pairDigest: memoryPairDigest({ summary, details }),
      });
      const before = await snapshot(result.memory.id);
      expect(before.memory).toMatchObject({
        owner_id: f.user,
        employee_id: f.employee,
        visibility: 'private',
        source_type: 'user',
        source_id: null,
        lifecycle_state: 'durable',
        trust_level: 'user_confirmed',
        expires_at: null,
        content: `${summary}\n${details}`,
        summary,
        details,
      });
      expect(before.revisions).toHaveLength(1);
      expect(before.receipts).toHaveLength(1);
      expect(before.audit).toHaveLength(1);
      await fixture.db`update allrice_memories set captured_at='2024-02-03T00:00:00Z'::timestamptz,created_at='2025-04-05T00:00:00Z'::timestamptz where id=${result.memory.id}`;
      const current = await read(f, result.memory.id);
      expect(current.capturedAt).toBe('2024-02-03T00:00:00.000Z');
      const listed = await page(f);
      expect(listed.active[0]).toEqual({
        resident: true,
        sourceLabel: '我添加',
        ...Object.fromEntries(
          Object.entries(current).filter(([key]) => key !== 'details'),
        ),
      });
      expect(Object.keys(current).sort()).toEqual(
        [
          'id',
          'summary',
          'details',
          'hasDetails',
          'state',
          'revision',
          'pairDigest',
          'capturedAt',
          'updatedAt',
        ].sort(),
      );
      expect(JSON.stringify(listed)).not.toContain(details);
      const noDetail = await add(f, {
        summary: '新条目可以省略说明',
        details: undefined,
      });
      expect(noDetail.memory).toMatchObject({
        details: null,
        hasDetails: false,
      });
      const forbidden = await create(
        request(f, 'POST', undefined, {
          workspaceId: f.workspace,
          instanceId: f.assignment,
          summary: '不能指定来源',
          idempotencyKey: randomUUID(),
          sourceType: 'tool',
          ownerId: admin.actor.id,
        }),
      );
      expect(forbidden.status).toBe(400);
    });

    it('pages active rows and pages candidates across timestamp and UUID ties without exposing details', async () => {
      const f = await setup();
      await seed(f, 100);
      const pendingIds = await seed(f, 73, 'pending');
      const result = await page(f);
      expect(result.counts).toEqual({
        active: 100,
        pending: 73,
      });
      expect(result.active).toHaveLength(20);
      expect(result.pending).toHaveLength(employeeMemoryPendingPageSize);
      expect(result.nextPendingCursor).toBeTruthy();
      expect(result.active.map((row) => row.summary)).toEqual(
        Array.from({ length: 20 }, (_, n) => '条目' + (100 - n)),
      );
      expect(result.pending.map((row) => row.summary)).toEqual(
        Array.from(
          { length: employeeMemoryPendingPageSize },
          (_, n) => '条目' + (73 - n),
        ),
      );
      // Equal timestamps span several pages. Two adjacent PostgreSQL time
      // values also collapse to the same JavaScript millisecond.
      await fixture.db`update allrice_memories
        set captured_at='2024-02-01T00:00:00Z'::timestamptz
          + case when right(id::text,1) < '8' then interval '1 microsecond' else interval '2 microseconds' end
        where id=any(${pendingIds}::uuid[])`;
      const ordered = await fixture.db<{ id: string }[]>`select id
        from allrice_memories where id=any(${pendingIds}::uuid[])
        order by captured_at desc,id desc`;
      const received: string[] = [];
      let cursor: string | null | undefined;
      const { pageVersion } = await page(f);
      for (const size of [20, 20, 20, 13]) {
        const next = await page(
          f,
          cursor ? { pendingCursor: cursor, pageVersion } : {},
        );
        expect(next.pending).toHaveLength(size);
        expect(next.counts).toEqual(result.counts);
        received.push(...next.pending.map(({ id }) => id));
        cursor = next.nextPendingCursor;
        if (size === 20) expect(cursor).toBeTruthy();
      }
      expect(cursor).toBeNull();
      expect(received).toEqual(ordered.map(({ id }) => id));
      for (const row of [...result.active, ...result.pending]) {
        expect(Object.keys(row).sort()).toEqual(
          [
            'id',
            'summary',
            'resident',
            'sourceLabel',
            'hasDetails',
            'state',
            'revision',
            'pairDigest',
            'capturedAt',
            'updatedAt',
          ].sort(),
        );
        expect(row.capturedAt).not.toBe(row.updatedAt);
      }
      const retiredQueries: Record<string, string>[] = [
        { state: 'archived' },
        { after: result.active[0]!.id },

        { pin: 'true' },
        { preview: '1' },
        { pendingCursor: 'bad cursor' },
      ];
      for (const query of retiredQueries) {
        const response = await manage(
          request(f, 'GET', '/api/v1/memories/manage', undefined, query),
        );
        expect(response.status).toBe(400);
      }
      const expired = result.active[0]!;
      await fixture.db`update allrice_memories set captured_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' where id=${expired.id}`;
      expect((await page(f)).active.map((row) => row.id)).not.toContain(
        expired.id,
      );
      expect((await detail(request(f, 'GET'), params(expired.id))).status).toBe(
        404,
      );
    });

    it('binds a candidate continuation to the current owner, workspace and login', async () => {
      const owner = await setup();
      const outside = await setup();
      await seed(owner, employeeMemoryPendingPageSize + 1, 'pending');
      const first = await page(owner);
      const pendingCursor = first.nextPendingCursor!;
      expect(pendingCursor).toBeTruthy();
      const unauthorized = await manage(
        request(outside, 'GET', '/api/v1/memories/manage', undefined, {
          workspaceId: owner.workspace,
          instanceId: owner.assignment,
          pendingCursor,
        }),
      );
      expect([403, 404]).toContain(unauthorized.status);
      expect(await unauthorized.text()).not.toContain(
        first.pending[0]!.summary,
      );
      const wrongLogin = request(
        owner,
        'GET',
        '/api/v1/memories/manage',
        undefined,
        {
          pendingCursor,
        },
      );
      wrongLogin.headers.set('x-allrice-expected-session-id', randomUUID());
      expect((await manage(wrongLogin)).status).toBe(401);
      await fixture.db`update allrice_memberships set active=false
        where user_id=${owner.user} and organization_id=${owner.org}`;
      const withdrawn = await manage(
        request(owner, 'GET', '/api/v1/memories/manage', undefined, {
          pendingCursor,
        }),
      );
      expect([403, 404]).toContain(withdrawn.status);
      expect(await withdrawn.text()).not.toContain(first.pending[0]!.summary);
    });

    it('uses a fixed SQL budget and the matching candidate keyset index on small and large data', async () => {
      const owner = await setup();
      const other = await setup();
      const [location] = await fixture.db<
        { schema: string }[]
      >`select current_schema() as schema`;
      const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
      url.searchParams.set(
        'options',
        `-csearch_path=${location!.schema},public`,
      );
      const reads: {
        connection: number;
        query: string;
        parameters: Parameters<typeof fixture.db.unsafe>[1];
      }[] = [];
      const traced = postgres(url.toString(), {
        max: 10,
        debug(connection, query, parameters) {
          reads.push({ connection, query, parameters });
        },
      });
      const sessionPath = '../../../apps/web/lib/identity/session';
      const { bindRequestContext } = await vi.importActual<{
        bindRequestContext(
          request: Request,
        ): () => Promise<RequestContext | null>;
      }>(sessionPath);
      let pageVersion = '';
      const requestPage = async (pendingCursor?: string) => {
        const req = request(
          owner,
          'GET',
          '/api/v1/memories/manage',
          undefined,
          pendingCursor ? { pendingCursor, pageVersion } : {},
        );
        req.headers.set('host', 'allrice.bplabs.xyz');
        req.headers.set('cookie', 'allrice_session=' + owner.token);
        req.headers.set('x-allrice-organization-id', owner.org);
        req.headers.set('x-allrice-workspace-id', owner.workspace);
        req.headers.set('x-allrice-expected-viewer-id', owner.user);
        req.headers.set(
          'x-allrice-expected-session-id',
          owner.context.sessionId!,
        );
        ports.context.mockImplementation((request: Request) =>
          bindRequestContext(request)(),
        );
        return manage(req);
      };
      vi.mocked(client.getDatabase).mockReturnValue(traced);
      let previous = 0;
      try {
        await seed(other, 2048, 'pending');
        expect((await requestPage()).status).toBe(200); // Exclude initial driver setup.
        let continuation: string | undefined;
        for (const total of [0, 1, 8, 50, 101, 2048]) {
          await seed(owner, total - previous, 'pending');
          previous = total;
          reads.length = 0;
          const started = performance.now();
          const response = await requestPage();
          expect(response.status).toBe(200);
          const payload = await response.text();
          const result = EmployeeMemoryListSchema.parse(JSON.parse(payload));
          const connections = new Set(reads.map((read) => read.connection))
            .size;
          const locks = reads.filter(({ query }) =>
            /\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b|pg_\w*advisory/i.test(
              query,
            ),
          ).length;
          expect(reads.length).toBeLessThanOrEqual(27);
          expect(connections).toBeLessThanOrEqual(3);
          expect(locks).toBe(0);
          expect(result.counts.pending).toBe(total);
          expect(result.pending).toHaveLength(
            Math.min(total, employeeMemoryPendingPageSize),
          );
          pageVersion = result.pageVersion;
          continuation = result.nextPendingCursor ?? undefined;
          console.info(
            'MEMORY_MANAGE_PAGE',
            JSON.stringify({
              total,
              rows: result.pending.length,
              sql: reads.length,
              connections,
              locks,
              elapsedMs: Math.round((performance.now() - started) * 10) / 10,
              bytes: Buffer.byteLength(payload),
            }),
          );
        }
        expect(continuation).toBeTruthy();
        await fixture.db`analyze allrice_memories`;
        reads.length = 0;
        expect((await requestPage(continuation)).status).toBe(200);
        expect(reads.length).toBeLessThanOrEqual(27);
        const seek = reads.find(({ query }) =>
          query.includes('order by m.captured_at desc,m.id desc'),
        );
        expect(seek).toBeDefined();
        const plan = await fixture.db.unsafe(
          'explain (analyze, buffers, format json) ' + seek!.query,
          seek!.parameters,
        );
        expect(JSON.stringify(plan)).toContain(
          'allrice_employee_memory_pending_catalog',
        );
        console.info('MEMORY_MANAGE_SEEK_EXPLAIN', JSON.stringify(plan));
        const scope = {
          organizationId: owner.org,
          ownerId: owner.user,
          workspaceId: owner.workspace,
          employeeId: owner.employee,
          instanceId: owner.assignment,
        };
        const ids = await seed(owner, 4096);
        await fixture.db`insert into allrice_employee_memory_operations(organization_id,workspace_id,owner_id,instance_id,operation_key,operation,request_digest,memory_id,response)
 select organization_id,workspace_id,owner_id,instance_id,id::text,'archive','sha256:'||repeat('0',64),id,
 case when row_number() over(order by id)%100=0 then '{"kind":"clear"}'::jsonb else jsonb_build_object('rootContextRef',id::text,'archivedMemoryId',id::text) end from allrice_memories where id=any(${ids}::uuid[]) order by allrice_memories.id`;
        await fixture.db`analyze allrice_memories`;
        await fixture.db`analyze allrice_employee_memory_operations`;
        reads.length = 0;
        await residentPrefix(traced, scope);
        const [latest] = await lastClear(traced, scope);
        const root = 'run:' + randomUUID();
        const target = [...ids].sort()[0]!;
        await ownArchives(traced, scope, root, [
          {
            id: target,
            number: 1,
            revision: 1,
            pairDigest: 'sha256:' + '0'.repeat(64),
            hasDetails: false,
          },
        ]);
        // Exercise a positive lookup with the production parameters. Seed
        // only after tracing so synthetic rows never act as real receipts.
        await fixture.db`update allrice_employee_memory_operations set response=response ||
           jsonb_build_object('rootContextRef',${root}::text,'clearKey',${latest!.operation_key}::text)
           where operation_key=${target} and memory_id=${target}`;
        await fixture.db`analyze allrice_employee_memory_operations`;
        for (const [index, key] of [
          'allrice_memory_resident_recent',
          'allrice_memory_latest_clear',
          'allrice_memory_root_archive',
        ].entries()) {
          const q = reads[index]!;
          const result = await fixture.db.unsafe(
            'explain (analyze,buffers,format json) ' + q.query,
            q.parameters,
          );
          console.info('MEMORY_V3_EXPLAIN', key, JSON.stringify(result));
          expect(JSON.stringify(result)).toContain(key);
          expect(
            result[0]!['QUERY PLAN'][0].Plan['Actual Rows'],
          ).toBeGreaterThan(0);
        }
      } finally {
        vi.mocked(client.getDatabase).mockReturnValue(fixture.db);
        await traced.end();
      }
    }, 30_000);

    it('requires explicit details, changes the entire pair atomically and preserves capturedAt and old raw revisions', async () => {
      const f = await setup(),
        original = (await add(f)).memory;
      const input = {
        ...cas(f, original),
        summary: original.summary,
        reason: '本人编辑',
      };
      const before = await snapshot(original.id);
      const missing = await edit(
        request(f, 'PATCH', undefined, input),
        params(original.id),
      );
      expect(missing.status).toBe(400);
      expect(await snapshot(original.id)).toEqual(before);
      const changed = await edit(
        request(f, 'PATCH', undefined, {
          ...input,
          details: '新增范围，末尾不得外发',
        }),
        params(original.id),
      );
      expect(changed.status).toBe(200);
      const result = EmployeeMemoryWriteResponseSchema.parse(
        await changed.json(),
      );
      expect(result.memory).toMatchObject({
        summary: original.summary,
        details: '新增范围，末尾不得外发',
        revision: 2,
        capturedAt: original.capturedAt,
      });
      expect(result.memory.pairDigest).not.toBe(original.pairDigest);
      const after = await snapshot(original.id);
      expect(after.revisions[0]).toEqual(before.revisions[0]);
      const unseenDetails = {
        ...cas(f, result.memory),
        pairDigest: original.pairDigest,
      };
      await conflict(
        await remove(
          request(f, 'DELETE', undefined, unseenDetails),
          params(original.id),
        ),
        'cas_conflict',
      );
      await conflict(
        await promote(
          request(f, 'POST', undefined, {
            ...unseenDetails,
            idempotencyKey: randomUUID(),
          }),
          params(original.id),
        ),
        'cas_conflict',
      );
      await conflict(
        await edit(
          request(f, 'PATCH', undefined, {
            ...unseenDetails,
            idempotencyKey: randomUUID(),
            summary: original.summary,
            details: null,
            reason: '未读当前说明',
          }),
          params(original.id),
        ),
        'cas_conflict',
      );
      expect(await snapshot(original.id)).toEqual(after);
      const stale = await edit(
        request(f, 'PATCH', undefined, {
          ...input,
          idempotencyKey: randomUUID(),
          details: null,
        }),
        params(original.id),
      );
      await conflict(stale, 'cas_conflict');
      expect(await snapshot(original.id)).toEqual(after);
      const cleared = await edit(
        request(f, 'PATCH', undefined, {
          ...cas(f, result.memory),
          summary: result.memory.summary,
          details: null,
          reason: '本人清除说明',
        }),
        params(original.id),
      );
      const saved = EmployeeMemoryWriteResponseSchema.parse(
        await cleared.json(),
      );
      expect(saved.memory).toMatchObject({
        revision: 3,
        details: null,
        hasDetails: false,
      });
      const legacy = await edit(
        request(f, 'PATCH', undefined, {
          instanceId: f.assignment,
          expectedRevision: saved.memory.revision,
          contentDigest: memoryContentDigest(saved.memory.summary),
          idempotencyKey: randomUUID(),
          content: '旧编辑器不能清说明',
          reason: '本人编辑',
        }),
        params(original.id),
      );
      expect(legacy.status).toBe(400);
      expect(ApiErrorSchema.parse(await legacy.json()).error).toMatchObject({
        code: 'VALIDATION_FAILED',
        retryable: false,
      });
      expect((await snapshot(original.id)).memory).toMatchObject({
        revision: 3,
        details: null,
      });
    });

    it('confirms pending by full-pair save or promote, clears a real future expiry, and does not add capacity twice', async () => {
      const f = await setup();
      const a = await pending(f, '候选原文'.repeat(20));
      await fixture.db`update allrice_memories set expires_at=clock_timestamp()+interval '1 day' where id=${a.id}`;
      const input = {
        ...cas(f, a),
        summary: '本人修改候选并确认',
        details: '确认时保留全部限定条件',
        reason: '本人编辑',
      };
      const response = await edit(
        request(f, 'PATCH', undefined, input),
        params(a.id),
      );
      expect(response.status).toBe(200);
      const saved = EmployeeMemoryWriteResponseSchema.parse(
        await response.json(),
      );
      expect(saved.memory).toMatchObject({
        state: 'active',
        revision: 2,
        capturedAt: a.capturedAt,
        summary: input.summary,
        details: input.details,
      });
      expect(saved.counts).toEqual({ active: 1, pending: 0 });
      expect((await snapshot(a.id)).memory).toMatchObject({
        expires_at: null,
        lifecycle_state: 'durable',
        trust_level: 'user_confirmed',
      });
      const b = await pending(f, '不修改正文直接确认');
      const confirmation = cas(f, b);
      const promoted = await promote(
        request(f, 'POST', undefined, confirmation),
        params(b.id),
      );
      const active = EmployeeMemoryWriteResponseSchema.parse(
        await promoted.json(),
      );
      expect(active.memory).toMatchObject({
        state: 'active',
        summary: b.summary,
        details: b.details,
        revision: 2,
        capturedAt: b.capturedAt,
      });
      expect(active.counts.active).toBe(2);
      const before = await snapshot(b.id);
      const replay = await promote(
        request(f, 'POST', undefined, confirmation),
        params(b.id),
      );
      expect(await replay.json()).toEqual(active);
      expect(await snapshot(b.id)).toEqual(before);
      const currentConfirmation = await promote(
        request(f, 'POST', undefined, cas(f, active.memory)),
        params(b.id),
      );
      expect(
        EmployeeMemoryWriteResponseSchema.parse(
          await currentConfirmation.json(),
        ).memory.revision,
      ).toBe(2);
      expect((await page(f)).counts).toEqual({
        active: 2,
        pending: 0,
      });
    });

    it.each([
      ['create', 'promote'],
      ['promote', 'patch'],
      ['create', 'patch'],
    ] as const)('admits both %s/%s at 99 active', async (first, second) => {
      const f = await setup();
      await seed(f, 99);
      const a = await pending(f, '待确认甲'),
        b = await pending(f, '待确认乙');
      async function increment(action: string, row: EmployeeMemoryRecord) {
        if (action === 'create')
          return create(
            request(f, 'POST', undefined, {
              workspaceId: f.workspace,
              instanceId: f.assignment,
              summary: '第100个名额',
              details: null,
              idempotencyKey: randomUUID(),
            }),
          );
        if (action === 'promote')
          return promote(
            request(f, 'POST', undefined, cas(f, row)),
            params(row.id),
          );
        return edit(
          request(f, 'PATCH', undefined, {
            ...cas(f, row),
            summary: row.summary,
            details: row.details,
            reason: '本人保存候选',
          }),
          params(row.id),
        );
      }
      const results = await Promise.all([
        increment(first, a),
        increment(second, b),
      ]);
      expect(
        results.filter((r) => r.status === 200 || r.status === 201),
      ).toHaveLength(2);
      expect((await page(f)).counts.active).toBe(101);
    });

    it('accepts draft save beyond 100 while allowing active edit and exact replay', async () => {
      const f = await setup();
      const ids = await seed(f, 100);
      const candidate = await pending(f);
      const saved = await edit(
        request(f, 'PATCH', undefined, {
          ...cas(f, candidate),
          summary: '本人保存',
          details: '完整说明',
          reason: '本人编辑',
        }),
        params(candidate.id),
      );
      expect(saved.status).toBe(200);
      const before = await snapshot(candidate.id);
      const legacyKey = randomUUID();
      const legacy = await create(
        request(f, 'POST', undefined, {
          workspaceId: f.workspace,
          instanceId: f.assignment,
          sourceType: 'user',
          content: '旧创建不能绕过名额',
          idempotencyKey: legacyKey,
        }),
      );
      expect(legacy.status).toBe(400);
      expect(ApiErrorSchema.parse(await legacy.json()).error).toMatchObject({
        code: 'VALIDATION_FAILED',
        retryable: false,
      });
      expect(
        await fixture.db`select operation_key from allrice_employee_memory_operations where operation_key=${legacyKey}`,
      ).toHaveLength(0);
      expect(await snapshot(candidate.id)).toEqual(before);
      const active = await read(f, ids[0]!);
      const input = {
        ...cas(f, active),
        summary: active.summary,
        details: '满额仍可修改完整详情',
        reason: '本人编辑',
      };
      const response = await edit(
        request(f, 'PATCH', undefined, input),
        params(active.id),
      );
      const result = EmployeeMemoryWriteResponseSchema.parse(
        await response.json(),
      );
      expect(result.counts).toEqual({
        active: 101,
        pending: 0,
      });
      const confirmation = await promote(
        request(f, 'POST', undefined, cas(f, result.memory)),
        params(active.id),
      );
      expect(
        EmployeeMemoryWriteResponseSchema.parse(await confirmation.json())
          .memory.revision,
      ).toBe(result.memory.revision);
      const after = await snapshot(active.id);
      const replay = await edit(
        request(f, 'PATCH', undefined, input),
        params(active.id),
      );
      expect(await replay.json()).toEqual(result);
      expect(await snapshot(active.id)).toEqual(after);
      await conflict(
        await edit(
          request(f, 'PATCH', undefined, { ...input, details: '同key换内容' }),
          params(active.id),
        ),
        'idempotency_conflict',
      );
      await conflict(
        await promote(
          request(f, 'POST', undefined, {
            ...cas(f, result.memory),
            idempotencyKey: input.idempotencyKey,
          }),
          params(active.id),
        ),
        'idempotency_conflict',
      );
      const newer = await edit(
        request(f, 'PATCH', undefined, {
          ...cas(f, result.memory),
          summary: active.summary,
          details: null,
          reason: '再次修改',
        }),
        params(active.id),
      );
      expect(newer.status).toBe(200);
      await conflict(
        await edit(request(f, 'PATCH', undefined, input), params(active.id)),
        'idempotency_conflict',
      );
    });

    it('hides deleted v2 detail and history over HTTP while retaining stored revisions and audit', async () => {
      const f = await setup();
      const row = (
        await add(f, {
          summary: '本人删除后不再展示',
          details: '删除后不得从历史入口找回的完整说明',
        })
      ).memory;
      expect(await read(f, row.id)).toEqual(row);
      const before = await snapshot(row.id);
      const input = cas(f, row);
      const deletion = request(
        f,
        'DELETE',
        `/api/v1/memories/${row.id}`,
        input,
      );
      deletion.headers.set('accept', 'application/json');
      const deleted = await remove(deletion, params(row.id));
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({
        status: 'recorded',
        operationKey: input.idempotencyKey,
      });
      const saved = await snapshot(row.id);
      expect(saved.memory).toMatchObject({
        archived_at: expect.any(String),
        revision: 2,
      });
      expect(saved.revisions).toHaveLength(before.revisions.length + 1);
      expect(saved.revisions.slice(0, -1)).toEqual(before.revisions);
      expect(saved.revisions[1]).toMatchObject({
        content: `${row.summary}\n${row.details}`,
        summary: row.summary,
        details: row.details,
        revision: 2,
        reason: 'archived by owner',
      });
      expect(saved.audit).toHaveLength(before.audit.length + 1);
      expect(saved.audit).toEqual(expect.arrayContaining(before.audit));
      expect(
        saved.audit.filter(
          (event: { action: string }) => event.action === 'memory.delete',
        ),
      ).toHaveLength(1);
      for (const [handler, path] of [
        [detail, `/api/v1/memories/${row.id}`],
      ] as const) {
        const response = await handler(request(f, 'GET', path), params(row.id));
        expect(response.status).toBe(404);
        const body = await response.json();
        expect(ApiErrorSchema.parse(body).error.code).toBe('NOT_FOUND');
        expect(JSON.stringify(body)).not.toContain(row.summary);
        expect(JSON.stringify(body)).not.toContain(row.details!);
      }
      expect(await snapshot(row.id)).toEqual(saved);
    });

    it('serializes deletion against confirmation at 100 and only releases the deleted identity', async () => {
      const f = await setup();
      const ids = await seed(f, 100);
      const current = await read(f, ids[0]!),
        candidate = await pending(f);
      const input = cas(f, current);
      const [deleted, confirmed] = await Promise.all([
        remove(request(f, 'DELETE', undefined, input), params(current.id)),
        promote(
          request(f, 'POST', undefined, cas(f, candidate)),
          params(candidate.id),
        ),
      ]);
      expect(deleted.status).toBe(204);
      expect(await deleted.text()).toBe('');
      expect([200, 409]).toContain(confirmed.status);
      const result = await page(f);
      expect(result.counts.active).toBe(confirmed.status === 200 ? 100 : 99);
      expect(result.active.map((row) => row.id)).not.toContain(current.id);
      expect((await detail(request(f, 'GET'), params(current.id))).status).toBe(
        404,
      );
      const before = await snapshot(current.id);
      expect(
        (
          await remove(
            request(f, 'DELETE', undefined, input),
            params(current.id),
          )
        ).status,
      ).toBe(204);
      expect(await snapshot(current.id)).toEqual(before);
      await conflict(
        await remove(
          request(f, 'DELETE', undefined, {
            ...input,
            pairDigest: memoryPairDigest({
              summary: current.summary,
              details: null,
            }),
          }),
          params(current.id),
        ),
        'idempotency_conflict',
      );
      const revived = await promote(
        request(f, 'POST', undefined, cas(f, current)),
        params(current.id),
      );
      expect(revived.status).toBe(404);
      expect((await snapshot(current.id)).memory).toMatchObject({
        revision: 2,
        archived_at: expect.any(String),
      });
    });

    it('preserves current creation replay at capacity and lets background candidates bypass the foreground quota lock', async () => {
      const f = await setup();
      const input = {
        workspaceId: f.workspace,
        instanceId: f.assignment,
        summary: '先前成功创建',
        details: '仍是当前修订',
        idempotencyKey: randomUUID(),
      };
      const created = await create(request(f, 'POST', undefined, input));
      const result = EmployeeMemoryWriteResponseSchema.parse(
        await created.json(),
      );
      await seed(f, 99);
      const before = await snapshot(result.memory.id);
      const replay = await create(request(f, 'POST', undefined, input));
      expect(await replay.json()).toEqual(result);
      expect(await snapshot(result.memory.id)).toEqual(before);
      const [origin] =
        await fixture.db`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      const [policy] =
        await fixture.db`select * from allrice_policy_snapshots where id=${f.policy}`;
      const policySnapshot = PolicySnapshotSchema.parse({
        id: policy!.id,
        organizationId: f.org,
        subjectId: f.user,
        version: policy!.version,
        issuedAt: policy!.issued_at.toISOString(),
        expiresAt: policy!.expires_at.toISOString(),
        ...policy!.payload,
      });
      let release!: () => void, acquired!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const blocker = fixture.db.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`memory-order:${f.org}:${f.user}:${f.assignment}`},0))`;
        acquired();
        await held;
      });

      let candidateWrite:
        ReturnType<typeof createRememberedMemoryCandidate> | undefined;
      try {
        await ready;
        candidateWrite = createRememberedMemoryCandidate(
          f.context,
          {
            workspaceId: f.workspace,
            employeeId: f.employee,
            sourceId: origin!.user_message_id,
            summary: '后台仅产候选',
            details: null,
          },
          {
            executionId: randomUUID(),
            runId: f.rootRunId,
            jobId: f.worker.jobId,
            worker: { type: 'worker', id: f.worker.workerId },
            delegatedBy: { type: 'user', id: f.user },
            organizationId: f.org,
            workspaceId: f.workspace,
            policySnapshot,
            startedAt: new Date().toISOString(),
          },
          { nativeSessionId: f.session, callId: randomUUID() },
        );
        await expect
          .poll(async () => {
            const [row] =
              await fixture.db`select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())`;
            return row?.n;
          })
          .toBeGreaterThan(0);
        release();
        expect((await candidateWrite).lifecycleState).toBe('candidate');
      } finally {
        release();
        await blocker;
        await candidateWrite?.catch(() => undefined);
      }
      expect((await page(f)).counts).toEqual({
        active: 100,
        pending: 1,
      });
    });

    it.each(['pending', 'active'] as const)(
      'deleting same-source %s A never hides or disables B or its full-capacity active edits',
      async (state) => {
        const f = await setup();
        const [origin] = await fixture.db<
          { user_message_id: string }[]
        >`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
        let a = await pending(
          f,
          '同源候选A',
          'message',
          origin!.user_message_id,
        );
        if (state === 'active')
          a = EmployeeMemoryWriteResponseSchema.parse(
            await (
              await promote(
                request(f, 'POST', undefined, cas(f, a)),
                params(a.id),
              )
            ).json(),
          ).memory;
        const b = await pending(
          f,
          '同源候选B',
          'message',
          origin!.user_message_id,
        );
        expect(
          (
            await remove(
              request(f, 'DELETE', undefined, cas(f, a)),
              params(a.id),
            )
          ).status,
        ).toBe(204);
        const afterDeletion = await page(f);
        expect(afterDeletion.counts).toEqual({
          active: 0,
          pending: 1,
        });
        expect(afterDeletion.pending.map((row) => row.id)).toContain(b.id);
        const confirmation = await promote(
          request(f, 'POST', undefined, cas(f, b)),
          params(b.id),
        );
        const active = EmployeeMemoryWriteResponseSchema.parse(
          await confirmation.json(),
        ).memory;
        await seed(f, 99);
        const edited = await edit(
          request(f, 'PATCH', undefined, {
            ...cas(f, active),
            summary: active.summary,
            details: '独立确认的B仍可用',
            reason: '本人编辑',
          }),
          params(b.id),
        );
        expect(
          EmployeeMemoryWriteResponseSchema.parse(await edited.json()).counts
            .active,
        ).toBe(100);
        expect((await detail(request(f, 'GET'), params(a.id))).status).toBe(
          404,
        );
        expect((await read(f, b.id)).details).toBe('独立确认的B仍可用');
      },
    );

    it('keeps opaque ordinary tool/connector owner confirmation without inventing external resource authority', async () => {
      const f = await setup();
      for (const kind of ['tool', 'connector'] as const) {
        // Historical/internal DB contract only: no real producer or C receipt is fabricated.
        const row = await pending(f, `${kind}既有普通候选`, kind, randomUUID());
        const response = await promote(
          request(f, 'POST', undefined, cas(f, row)),
          params(row.id),
        );
        expect(
          EmployeeMemoryWriteResponseSchema.parse(await response.json()).memory
            .state,
        ).toBe('active');
      }
    });

    it('rechecks real message/checkpoint withdrawal for pending confirmation but does not rejudge an active edit', async () => {
      const f = await setup();
      const [origin] = await fixture.db<
        { user_message_id: string }[]
      >`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      const activePending = await pending(
        f,
        '先合法确认的记忆',
        'message',
        origin!.user_message_id,
      );
      const confirmed = await promote(
        request(f, 'POST', undefined, cas(f, activePending)),
        params(activePending.id),
      );
      const active = EmployeeMemoryWriteResponseSchema.parse(
        await confirmed.json(),
      ).memory;
      const message = await pending(
        f,
        '尚未确认的消息候选',
        'message',
        origin!.user_message_id,
      );
      const checkpointId = randomUUID(),
        incompleteLineageCheckpointId = randomUUID();
      for (const [id, summary] of [
        [checkpointId, '待撤回的真实checkpoint摘要'],
        [incompleteLineageCheckpointId, '无完整lineage也不新增门槛'],
      ] as const) {
        const checksum = contextCheckpointChecksum({
          sessionId: f.session,
          harness: 'dsh',
          threadId: null,
          generation: 1,
          coveredThroughMessageId: origin!.user_message_id,
          summaryVersion: 'extractive-v1',
          summary,
          configChecksum: 'sha256:' + 'b'.repeat(64),
          estimatedTokens: 1,
          messageCount: 1,
        });
        await fixture.db`insert into allrice_context_checkpoints(id,organization_id,workspace_id,session_id,owner_id,harness,thread_generation,covered_through_message_id,summary_version,summary,checksum,config_checksum,estimated_tokens,message_count)
      values(${id},${f.org},${f.workspace},${f.session},${f.user},'dsh',1,${origin!.user_message_id},'extractive-v1',${summary},${checksum},${'sha256:' + 'b'.repeat(64)},1,1)`;
      }
      const cp = await pending(
        f,
        '真实checkpoint候选',
        'checkpoint',
        checkpointId,
      );
      const incompleteLineage = await pending(
        f,
        '无完整lineage仍可本人确认',
        'checkpoint',
        incompleteLineageCheckpointId,
      );
      const ordinaryConfirmation = await promote(
        request(f, 'POST', undefined, cas(f, incompleteLineage)),
        params(incompleteLineage.id),
      );
      expect(
        EmployeeMemoryWriteResponseSchema.parse(
          await ordinaryConfirmation.json(),
        ).memory.state,
      ).toBe('active');
      const snapshotMessage = await snapshot(message.id),
        snapshotCp = await snapshot(cp.id);
      await fixture.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.session}`;
      for (const row of [message, cp]) {
        const response = await promote(
          request(f, 'POST', undefined, cas(f, row)),
          params(row.id),
        );
        expect(response.status).toBe(403);
      }
      expect(await snapshot(message.id)).toEqual(snapshotMessage);
      expect(await snapshot(cp.id)).toEqual(snapshotCp);
      const response = await edit(
        request(f, 'PATCH', undefined, {
          ...cas(f, active),
          summary: active.summary,
          details: '已独立确认仍可编辑',
          reason: '本人编辑',
        }),
        params(active.id),
      );
      expect(response.status).toBe(200);
    });

    it('does not promote a file candidate after its exact stored resource is withdrawn', async () => {
      const f = await setup(),
        objectId = randomUUID(),
        objectKey = makeObjectKey({
          organizationId: f.org,
          workspaceId: f.workspace,
          ownerId: f.user,
          category: 'uploads',
          objectId,
        });
      await fixture.db`insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,state)
      values(${objectId},${f.org},${f.workspace},${f.user},${objectKey},'uploads','text/plain',1,${'sha256:' + 'c'.repeat(64)},'ready')`;
      const row = await pending(f, '文件资料入口', 'file', objectId);
      const before = await snapshot(row.id);
      await fixture.db`update allrice_storage_objects set state='deleted',deleted_at=clock_timestamp() where id=${objectId}`;
      const response = await promote(
        request(f, 'POST', undefined, cas(f, row)),
        params(row.id),
      );
      expect(response.status).toBe(404);
      expect(await snapshot(row.id)).toEqual(before);
    });

    it('checks owner, tenant, instance, membership, viewer writes and current browser session before mutation or replay', async () => {
      const f = await setup(),
        foreign = await setup();
      const row = (await add(f)).memory;
      const input = {
        ...cas(f, row),
        summary: row.summary,
        details: row.details,
        reason: '本人编辑',
      };
      const before = await snapshot(row.id);
      const other = await createEmployeeInstance(f.context, {
        workspaceId: f.workspace,
        assignmentId: f.assignment,
        requestId: randomUUID(),
        profile: { name: 'Other' },
      });
      expect(
        (
          await detail(
            request(f, 'GET', undefined, undefined, { instanceId: other.id }),
            params(row.id),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await edit(
            request(f, 'PATCH', undefined, { ...input, instanceId: other.id }),
            params(row.id),
          )
        ).status,
      ).toBe(404);
      const cross = await detail(
        request(foreign, 'GET', undefined, undefined, {
          workspaceId: f.workspace,
          instanceId: f.assignment,
        }),
        params(row.id),
      );
      expect([403, 404]).toContain(cross.status);
      expect(JSON.stringify(await cross.json())).not.toContain(row.summary);
      expect(
        (
          await edit(
            request(foreign, 'PATCH', undefined, {
              ...input,
              instanceId: foreign.assignment,
            }),
            params(row.id),
          )
        ).status,
      ).toBe(404);
      await fixture.db`update allrice_memberships set role='viewer' where id=${f.membership}`;
      expect((await read(f, row.id)).id).toBe(row.id);
      expect(
        (await edit(request(f, 'PATCH', undefined, input), params(row.id)))
          .status,
      ).toBe(403);
      await fixture.db`update allrice_memberships set role='admin',active=false where id=${f.membership}`;
      expect(
        (await manage(request(f, 'GET', '/api/v1/memories/manage'))).status,
      ).toBe(403);
      expect(
        (await edit(request(f, 'PATCH', undefined, input), params(row.id)))
          .status,
      ).toBe(403);
      await fixture.db`update allrice_memberships set active=true where id=${f.membership}`;
      expect(await snapshot(row.id)).toEqual(before);
      const success = await edit(
        request(f, 'PATCH', undefined, input),
        params(row.id),
      );
      expect(success.status).toBe(200);
      const saved = await snapshot(row.id);
      await fixture.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.context.sessionId}`;
      expect(
        (await edit(request(f, 'PATCH', undefined, input), params(row.id)))
          .status,
      ).toBe(403);
      expect(await snapshot(row.id)).toEqual(saved);
    });

    it('rejects malformed JSON, origin spoofing, invalid Unicode/length and omitted CAS without writing anything', async () => {
      const f = await setup(),
        row = (await add(f)).memory;
      const before = await snapshot(row.id);
      for (const body of [
        {
          ...cas(f, row),
          summary: row.summary,
          details: '🧑'.repeat(2001),
          reason: '本人编辑',
        },
        {
          ...cas(f, row),
          summary: '🧑'.repeat(41),
          details: null,
          reason: '本人编辑',
        },
        {
          ...cas(f, row),
          summary: '\u0000',
          details: null,
          reason: '本人编辑',
        },
        {
          instanceId: f.assignment,
          summary: row.summary,
          details: null,
          reason: '本人编辑',
        },
      ])
        expect(
          (await edit(request(f, 'PATCH', undefined, body), params(row.id)))
            .status,
        ).toBe(400);
      const malformed = request(f, 'PATCH');
      expect(
        (
          await edit(
            new Request(malformed.url, {
              method: 'PATCH',
              headers: malformed.headers,
              body: '{',
            }),
            params(row.id),
          )
        ).status,
      ).toBe(400);
      const spoof = request(f, 'PATCH', undefined, {
        ...cas(f, row),
        summary: row.summary,
        details: null,
        reason: '本人编辑',
      });
      spoof.headers.set('origin', 'https://foreign.test');
      expect((await edit(spoof, params(row.id))).status).toBe(403);
      expect(await snapshot(row.id)).toEqual(before);
      ports.context.mockResolvedValueOnce(null);
      expect(
        (await manage(new Request('http://localhost/api/v1/memories/manage')))
          .status,
      ).toBe(401);
    });

    it('admin list and UUID detail retain the real actor, minimal projection and one body-free audit per successful read', async () => {
      const f = await setup(),
        row = (
          await add(f, {
            summary: '管理员可读的摘要',
            details: '不得进入审计正文',
          })
        ).memory;
      const make = (
        context: RequestContext,
        query: Record<string, string> = {},
      ) => {
        ports.context.mockResolvedValue(context);
        return new Request(
          'http://localhost/api/v1/admin/organizations/' +
            f.org +
            '/employee-memories?' +
            new URLSearchParams({
              ownerId: f.user,
              instanceId: f.assignment,
              ...query,
            }),
        );
      };
      const listResponse = await adminList(make(admin), {
        params: Promise.resolve({ organizationId: f.org }),
      });
      expect(listResponse.status).toBe(200);
      expect(listResponse.headers.get('cache-control')).toBe(
        'private, no-store',
      );
      const result = EmployeeMemoryListSchema.parse(await listResponse.json());
      expect(result.active.map((r) => r.id)).toEqual([row.id]);
      expect(JSON.stringify(result)).not.toContain(row.details!);
      const detailResponse = await adminDetail(make(admin), {
        params: Promise.resolve({ organizationId: f.org, id: row.id }),
      });
      expect(detailResponse.status).toBe(200);
      expect(detailResponse.headers.get('cache-control')).toBe(
        'private, no-store',
      );
      expect(
        EmployeeMemoryDetailResponseSchema.parse(await detailResponse.json())
          .memory,
      ).toEqual(row);
      const audits =
        await fixture.db`select actor_id,resource_id,metadata from allrice_audit_events where organization_id=${f.org} and action='employee_memory.admin_read' order by metadata->>'returnedCount',resource_id`;
      expect(audits).toHaveLength(2);
      expect(audits.every((event) => event.actor_id === admin.actor.id)).toBe(
        true,
      );
      for (const event of audits) {
        expect(event.metadata).toMatchObject({
          ownerId: f.user,
          instanceId: f.assignment,
          schemaVersion: 2,
          returnedCount: 1,
        });
        expect(Object.keys(event.metadata).sort()).toEqual(
          (event.resource_id === row.id
            ? [
                'ownerId',
                'instanceId',
                'schemaVersion',
                'returnedCount',
                'memoryId',
              ]
            : ['ownerId', 'instanceId', 'schemaVersion', 'returnedCount']
          ).sort(),
        );
      }
      expect(JSON.stringify(audits)).not.toContain(row.summary);
      expect(JSON.stringify(audits)).not.toContain(row.details!);
      expect(
        (
          await adminList(make(f.context), {
            params: Promise.resolve({ organizationId: f.org }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await adminList(make(admin, { ownerId: randomUUID() }), {
            params: Promise.resolve({ organizationId: f.org }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await adminList(make(admin), {
            params: Promise.resolve({ organizationId: randomUUID() }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await adminDetail(make(admin, { ownerId: randomUUID() }), {
            params: Promise.resolve({ organizationId: f.org, id: row.id }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await adminList(make({ ...admin, sessionId: randomUUID() }), {
            params: Promise.resolve({ organizationId: f.org }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await adminList(make(admin, { state: 'archived' }), {
            params: Promise.resolve({ organizationId: f.org }),
          })
        ).status,
      ).toBe(400);
      expect(
        await fixture.db`select id from allrice_audit_events where organization_id=${f.org} and action='employee_memory.admin_read'`,
      ).toHaveLength(2);
      const beforeAdminWrite = await snapshot(row.id);
      const writeAsAdmin = await edit(
        request({ ...f, context: admin }, 'PATCH', undefined, {
          ...cas(f, row),
          summary: row.summary,
          details: null,
          reason: '管理员不能代本人编辑',
        }),
        params(row.id),
      );
      expect([403, 404]).toContain(writeAsAdmin.status);
      expect(await snapshot(row.id)).toEqual(beforeAdminWrite);
      expect((await snapshot(row.id)).memory.revision).toBe(1);
    });

    it('preserves the existing independent admin target scope when owner access or instance availability has ended', async () => {
      const f = await setup(),
        row = (
          await add(f, { summary: '历史只读目标', details: '不伪造本人权限' })
        ).memory;
      await fixture.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.assignment}`;
      await fixture.db`update allrice_employee_assignments set active=false where id=${f.assignment}`;
      await fixture.db`update allrice_memberships set active=false where id=${f.membership}`;
      expect((await detail(request(f, 'GET'), params(row.id))).status).toBe(
        403,
      );
      const make = () => {
        ports.context.mockResolvedValue(admin);
        return new Request(
          'http://localhost/api/v1/admin/organizations/' +
            f.org +
            '/employee-memories?' +
            new URLSearchParams({ ownerId: f.user, instanceId: f.assignment }),
        );
      };
      const listed = await adminList(make(), {
        params: Promise.resolve({ organizationId: f.org }),
      });
      expect(listed.status).toBe(200);
      expect(
        EmployeeMemoryListSchema.parse(await listed.json()).active.map(
          (item) => item.id,
        ),
      ).toEqual([row.id]);
      const read = await adminDetail(make(), {
        params: Promise.resolve({ organizationId: f.org, id: row.id }),
      });
      expect(read.status).toBe(200);
      expect(
        EmployeeMemoryDetailResponseSchema.parse(await read.json()).memory,
      ).toEqual(row);
      const audits =
        await fixture.db`select actor_id,metadata from allrice_audit_events where organization_id=${f.org} and action='employee_memory.admin_read'`;
      expect(audits).toHaveLength(2);
      expect(audits.every((event) => event.actor_id === admin.actor.id)).toBe(
        true,
      );
      expect(JSON.stringify(audits)).not.toContain(row.details!);
      expect((await snapshot(row.id)).memory.revision).toBe(1);
    });

    it('rolls back pair/state/count admission, revision, audit and success receipt when the first audit fails', async () => {
      const f = await setup(),
        row = await pending(f);
      const before = await snapshot(row.id);
      await fixture.db
        .unsafe(`create function fail_managed_memory_audit() returns trigger language plpgsql as $$ begin
      if new.action='memory.correct' then raise exception 'synthetic management audit failure'; end if; return new; end $$;
      create trigger fail_managed_memory_audit before insert on allrice_audit_events for each row execute function fail_managed_memory_audit()`);
      try {
        const response = await edit(
          request(f, 'PATCH', undefined, {
            ...cas(f, row),
            summary: '本人保存并确认',
            details: '不可部分提交',
            reason: '本人编辑',
          }),
          params(row.id),
        );
        expect(response.status).toBe(500);
      } finally {
        await fixture.db.unsafe(
          'drop trigger fail_managed_memory_audit on allrice_audit_events; drop function fail_managed_memory_audit()',
        );
      }
      expect(await snapshot(row.id)).toEqual(before);
      expect((await page(f)).counts).toEqual({
        active: 0,
        pending: 1,
      });
    });
  },
);
