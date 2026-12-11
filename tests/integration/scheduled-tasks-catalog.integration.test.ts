import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AutomationCatalogSchema } from '@allrice/contracts';
import {
  authenticateSession,
  changeRecurringTask,
  createChatSession,
  createEmployeeInstance,
  createOnceTask,
  createRecurringTask,
  createSession,
  initializeNativeOncePartition,
  initializeNativeRecurringPartition,
} from '@allrice/database';
import * as database from '../../packages/database/src/core/client.ts';
import { approveSyntheticCurrentEmployeeExecution } from '../../packages/database/src/current-execution.fixture.ts';
import { createRunAuthorityFixture } from '../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../packages/database/src/runtime.fixture.ts';
import { withLegacy3xRolloutPolicy } from '../../packages/database/src/d-entry-release-policy.fixture.ts';
import { GET as detail } from '../../apps/web/app/api/v1/scheduled-tasks/[taskId]/route';
import { GET as list } from '../../apps/web/app/api/v1/scheduled-tasks/route';

const credentials = vi.hoisted(() => ({ token: '' }));
// Resolve the same Next module as the route; the fixture uses real PG login.
vi.mock('../../apps/web/node_modules/next/headers.js', () => ({
  async cookies() {
    return {
      get(name: string) {
        if (name === 'allrice_session') return { value: credentials.token };
      },
    };
  },
}));

type PgPlan = {
  'Node Type': string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Shared Hit Blocks'?: number;
  Plans?: PgPlan[];
};
function planSummary(plan: PgPlan): unknown[] {
  return [
    [
      plan['Node Type'],
      plan['Index Name'],
      plan['Actual Rows'],
      plan['Actual Loops'],
      plan['Shared Hit Blocks'],
    ],
    ...(plan.Plans ?? []).flatMap(planSummary),
  ];
}

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'scheduled-tasks HTTP catalog on PostgreSQL',
  () => {
    async function setupAccount(db: typeof fixture.db) {
      const { org, workspace, user, assignment } =
        await createRunAuthorityFixture(db, { configure: false });
      const { token } = await createSession(user);
      const context = await authenticateSession(token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!context) throw Error('Unable to authenticate the fixture account');
      const employee = await withLegacy3xRolloutPolicy(db, () =>
        createEmployeeInstance(context, {
          assignmentId: assignment,
          workspaceId: workspace,
          requestId: randomUUID(),
          profile: { name: '定时任务夹具员工' },
        }),
      );
      credentials.token = token;
      return {
        db,
        context,
        employee,
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        assignmentId: assignment,
      };
    }
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let f: Awaited<ReturnType<typeof setupAccount>>;
    let root: string;
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_NATIVE_ONCE_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_RECURRING_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_CALENDAR_ENABLED', '1');
      vi.stubEnv('ALLRICE_EXPERIENCE_REVIEW_ENABLED', '0');
      approveSyntheticCurrentEmployeeExecution();
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
      f = await setupAccount(fixture.db);
      root = await realpath(await mkdtemp(join(tmpdir(), 'schedule-http-')));
      const once = {
        artifactId: 'sha256:' + 'a'.repeat(64),
        profileId: 'allrice-once-control-v1',
        stateRoot: root,
        storageId: 'schedule-http-fixture',
      };
      const recurring = {
        ...once,
        artifactId: 'sha256:' + 'b'.repeat(64),
        profileId: 'allrice-recurring-control-v1',
      };
      vi.stubEnv('ALLRICE_NATIVE_ONCE_REFERENCE', JSON.stringify(once));
      vi.stubEnv(
        'ALLRICE_NATIVE_RECURRING_REFERENCE',
        JSON.stringify(recurring),
      );
      await initializeNativeOncePartition(once);
      await initializeNativeRecurringPartition(recurring);
      await readList('warm-up', { query: 'T4 unseeded' });
    }, 120_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      try {
        await fixture?.close();
      } finally {
        if (root) await rm(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    }, 30_000);

    function request(query: Record<string, string>, taskId?: string) {
      const url = new URL('http://localhost/api/v1/scheduled-tasks');
      if (taskId) url.pathname += '/' + taskId;
      url.search = new URLSearchParams({
        workspaceId: f.workspaceId,
        ...query,
      }).toString();
      return new Request(url, {
        headers: {
          'x-allrice-organization-id': f.organizationId,
          'x-allrice-workspace-id': f.workspaceId,
        },
      });
    }

    async function measure<T>(
      label: string,
      call: () => Promise<T>,
      explain = false,
    ) {
      const debug = f.db.options.debug;
      const sql: string[] = [];
      const connections = new Set<number>();
      let getPlan:
        (() => Promise<{ 'QUERY PLAN': { Plan: PgPlan }[] }[]>) | undefined;
      f.db.options.debug = (connection, query, parameters) => {
        if (query.includes('pg_catalog.pg_type')) return;
        sql.push(query.replaceAll(/\s+/g, ' ').trim());
        connections.add(connection);
        if (explain && query.trimStart().startsWith('select a.*')) {
          // postgres.js serializes the original parameter array in place.
          const bind = [...parameters];
          getPlan = async () =>
            f.db.unsafe(
              'explain (analyze, buffers, format json) ' + query,
              bind,
            );
        }
      };
      let value: T;
      try {
        value = await call();
      } finally {
        f.db.options.debug = debug;
      }
      console.info(
        'T4_HTTP_SQL',
        JSON.stringify({
          label,
          sql: sql.length,
          connections: connections.size,
        }),
      );
      expect(sql.length).toBeGreaterThan(0);
      if (getPlan) {
        const [row] = await getPlan();
        console.info(
          'T4_HTTP_PLAN',
          JSON.stringify({
            label,
            nodes: planSummary(row!['QUERY PLAN'][0]!.Plan),
          }),
        );
      }
      return { value, sql };
    }

    async function readList(
      label: string,
      query: Record<string, string>,
      explain = false,
    ) {
      return measure(
        label,
        async () => {
          const response = await list(request(query));
          expect(response.status).toBe(200);
          return AutomationCatalogSchema.parse(await response.json());
        },
        explain,
      );
    }

    async function chat(title: string) {
      return createChatSession(f.context, {
        workspaceId: f.workspaceId,
        employeeAssignmentId: f.assignmentId,
        employeeInstanceId: f.employee.id,
        title,
      });
    }

    async function once(threadId: string, name: string) {
      return createOnceTask(f.context, threadId, {
        clientRequestId: randomUUID(),
        name,
        prompt: '提醒我核对今日记录',
        runAt: new Date(Date.now() + 86_400_000).toISOString(),
        timezone: 'Asia/Shanghai',
      });
    }

    it.each(['once', 'fixed', 'monthly'] as const)(
      'bounds SQL from an empty %s catalog through page two',
      { timeout: 60_000 },
      async (kind) => {
        const name = 'T4 catalog ' + kind;
        const thread = await chat(name);
        const query = { query: name };
        const ids: string[] = [];
        const counts: number[] = [];
        for (const size of [0, 1, 8, 50, 52]) {
          while (ids.length < size) {
            const task =
              kind === 'once'
                ? await once(thread.id, name)
                : await createRecurringTask(f.context, thread.id, {
                    clientRequestId: randomUUID(),
                    name,
                    prompt: '定期提醒我核对记录',
                    rule:
                      kind === 'fixed'
                        ? { kind: 'every', seconds: 600 }
                        : {
                            kind: 'monthly',
                            monthDay: 14,
                            time: '09:00:00',
                            timezone: 'Asia/Shanghai',
                          },
                  });
            ids.push(task.id);
            await f.db`update allrice_automations set created_at='2026-10-20T01:00:00Z'::timestamptz
              + ${ids.length} * interval '1 microsecond' where id=${task.id}`;
          }
          const { value: page, sql } = await readList(
            kind + '.' + size,
            query,
            size === 50,
          );
          counts.push(sql.length);
          expect(page.tasks.map(({ id }) => id)).toEqual(
            ids.toReversed().slice(0, 50),
          );
          expect(
            page.tasks.map(({ definition }) =>
              definition.kind === 'legacy'
                ? definition.status
                : definition.task.status,
            ),
          ).toEqual(Array(Math.min(size, 50)).fill('preparing'));
          if (size === 52) {
            expect(page.nextCursor).toBeTruthy();
            const second = await readList(
              kind + '.page2',
              { ...query, cursor: page.nextCursor! },
              true,
            );
            counts.push(second.sql.length);
            expect(second.value.tasks.map(({ id }) => id)).toEqual(
              ids.slice(0, 2).reverse(),
            );
            expect(second.value.nextCursor).toBeNull();
          } else expect(page.nextCursor).toBeNull();
        }
        expect(Math.max(...counts)).toBeLessThanOrEqual(12);
        expect(new Set(counts.slice(1)).size).toBe(1);
      },
    );

    it('filters active tasks in PostgreSQL before applying the cursor limit', async () => {
      const name = 'T4 active only';
      const thread = await chat(name);
      const live = await once(thread.id, name);
      await f.db`insert into allrice_automations
        (organization_id, workspace_id, owner_id, employee_assignment_id, session_id, name, prompt, schedule, status, created_at)
        select ${f.organizationId}, ${f.workspaceId}, ${f.ownerId}, ${f.assignmentId}, ${thread.id},
          ${name}, '已暂停的旧定时任务',
          '{"frequency":"daily","time":"09:00","timezone":"Asia/Shanghai"}'::jsonb,
          'paused', clock_timestamp() + n * interval '1 second'
        from generate_series(1, 52) n`;
      const first = await readList('active.unfiltered', { query: name });
      expect(first.value.tasks.some(({ id }) => id === live.id)).toBe(false);
      const filtered = await readList(
        'active.filtered',
        { query: name, status: 'active' },
        true,
      );
      expect(filtered.value.tasks.map(({ id }) => id)).toEqual([live.id]);
      expect(filtered.value.nextCursor).toBeNull();
      const inactive = await readList('active.inactive', {
        query: name,
        status: 'inactive',
      });
      expect(inactive.value.tasks).toHaveLength(50);
      expect(inactive.value.nextCursor).toBeTruthy();
    });

    it('paginates the entire owner catalog with thousands of retained rows', async () => {
      await f.db`insert into allrice_automations
        (organization_id, workspace_id, owner_id, name, prompt, schedule, created_at)
        select ${f.organizationId}, ${f.workspaceId}, ${f.ownerId}, 'T4 retained schedule', 'Historical schedule',
          '{"frequency":"daily","time":"09:00","timezone":"Asia/Shanghai"}'::jsonb,
          '2026-11-01'::timestamptz - n * interval '1 second'
        from generate_series(1, 4000) n`;
      await f.db`analyze allrice_automations`;
      const first = await readList('owner.large', {}, true);
      const second = await readList(
        'owner.large.page2',
        { cursor: first.value.nextCursor! },
        true,
      );
      const ids = new Set(
        [...first.value.tasks, ...second.value.tasks].map(({ id }) => id),
      );
      expect(ids.size).toBe(100);
      expect(first.sql.length).toBe(second.sql.length);
    });

    it('resolves an exact operation on an archived source without reading history', async () => {
      const thread = await chat('T4 exact operation');
      const task = await createRecurringTask(f.context, thread.id, {
        clientRequestId: randomUUID(),
        name: 'T4 exact operation',
        prompt: '每十分钟核对待办',
        rule: { kind: 'every', seconds: 600 },
      });
      const change = {
        operationId: randomUUID(),
        action: 'pause',
        expectedRevision: task.revision,
      };
      const operation = await changeRecurringTask(
        f.context,
        thread.id,
        task.id,
        change,
      );
      await f.db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
      const params = { params: Promise.resolve({ taskId: task.id }) };
      const reply = await measure('operation.exact', async () => {
        const response = await detail(
          request({ operationId: change.operationId }, task.id),
          params,
        );
        expect(response.status).toBe(200);
        return response.json();
      });
      expect(reply.value).toEqual({ operation });
      expect(
        reply.sql.some((sql) =>
          /manual_request_id is not null|limit 51/i.test(sql),
        ),
      ).toBe(false);
      const missing = await detail(
        request({ operationId: randomUUID() }, task.id),
        params,
      );
      expect(await missing.json()).toEqual({ operation: null });
    });
  },
);
