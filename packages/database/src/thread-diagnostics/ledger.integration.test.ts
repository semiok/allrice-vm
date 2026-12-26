import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../identity.ts';
import * as database from '../core/client.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import {
  createThreadDiagnosticCollector,
  insertThreadDiagnostics,
  recordThreadDiagnostic,
} from './collector.ts';
import {
  listThreadDiagnostics,
  publishThreadTrajectory,
  readThreadDiagnosticTarget,
  threadDiagnosticsPageQuery,
} from './index.ts';

type Row = Parameters<typeof insertThreadDiagnostics>[0][number];
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
suite('thread diagnostics on isolated PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let diagnostics: ReturnType<typeof database.createDedicatedDatabase>;
  let admin: NonNullable<Awaited<ReturnType<typeof authenticateSession>>>;
  let member: typeof admin;
  let workspaceId: string;
  const sample: Row = {
    id: 'a'.repeat(64),
    organization_id: null,
    workspace_id: null,
    person_id: null,
    thread_id: null,
    vm_id: null,
    source: 'entry',
    occurred_at: '2026-12-24T16:00:00.000Z',
    category: 'authorization',
    status: 'failed',
    code: 'AUTHENTICATION_REQUIRED',
    stage: null,
    duration_ms: null,
    phases: {},
  };
  const date = { from: '2026-12-25', through: '2026-12-25' };
  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    diagnostics = database.createDedicatedDatabase(fixture.db, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1_500,
    });
    vi.spyOn(database, 'getDiagnosticsDatabase').mockReturnValue(diagnostics);
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', 'thread-admin@example.test');
    async function principal(email: string, name: string) {
      const result = await ensureBootstrapPortalPrincipal({
        organizationSlug: `diagnostic-${name}`,
        organizationName: name,
        workspaceSlug: 'default',
        workspaceName: 'workspace',
        email,
        displayName: name,
        role: 'member',
      });
      if (name === 'admin') workspaceId = result.workspaceId;
      return (await authenticateSession(
        (await createSession(result.user.id)).token,
      ))!;
    }
    admin = await principal('thread-admin@example.test', 'admin');
    member = await principal('thread-member@example.test', 'member');
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await diagnostics?.end({ timeout: 0 });
    await fixture?.close();
  });

  it('defers one bounded PG write and joins deterministic competing duplicate inserts', async () => {
    let firstWritten!: () => void;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      firstWritten = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let batch!: readonly Row[];
    let write: Promise<unknown> | undefined;
    const record = createThreadDiagnosticCollector((rows) => {
      batch = rows.map((row) => ({
        ...row,
        occurred_at: '2026-07-01T00:00:00.000Z',
      }));
      return (write = fixture.db.begin(async (tx) => {
        await insertThreadDiagnostics(batch, tx);
        firstWritten();
        await barrier;
      }));
    }, 0);
    const point = {
      key: randomUUID(),
      scope: { organizationId: null },
      source: 'entry',
      status: 'failed',
      code: 'AUTHENTICATION_REQUIRED',
    } as const;
    record(point);
    record(point);
    expect(write).toBeUndefined();
    await Promise.race([
      first,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Error('first insert did not settle')),
          5_000,
        ).unref(),
      ),
    ]);
    expect(batch).toHaveLength(1);
    let secondStarted!: (pid: number) => void;
    const secondStart = new Promise<number>((resolve) => {
      secondStarted = resolve;
    });
    const competing = fixture.db.begin(async (tx) => {
      const [backend] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      secondStarted(backend!.pid);
      await insertThreadDiagnostics(batch, tx);
    });
    const pid = await secondStart;
    try {
      await vi.waitFor(async () => {
        const [blocked] = await fixture.db<{ waiting: boolean }[]>`
          select cardinality(pg_blocking_pids(${pid})) > 0 as waiting
        `;
        expect(blocked?.waiting).toBe(true);
      });
    } finally {
      releaseFirst();
    }
    await Promise.all([write, competing]);
    const [stored] =
      await fixture.db`select count(*)::int as n from allrice_thread_diagnostics where id=${batch[0]!.id}`;
    expect(stored?.n).toBe(1);
  });

  it('orders publication after a user writer without taking the login lock first', async () => {
    const login = await createSession(admin.actor.id);
    const context = (await authenticateSession(login.token))!;
    let unlockUser!: () => void;
    let writerReady!: (pid: number) => void;
    const release = new Promise<void>((resolve) => {
      unlockUser = resolve;
    });
    const locked = new Promise<number>((resolve) => {
      writerReady = resolve;
    });
    const change = fixture.db.begin(async (tx) => {
      const [writer] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid
        from allrice_users where id=${context.actor.id} for update`;
      writerReady(writer!.pid);
      await release;
      await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${context.sessionId}`;
    });
    void change.catch(() => {});
    const pid = await locked;
    const deliver = vi.fn();
    const publishing = publishThreadTrajectory(
      context,
      'd'.repeat(64),
      null,
      undefined,
      AbortSignal.timeout(5_000),
      deliver,
    ).catch((error: unknown) => error);
    try {
      await vi.waitFor(
        async () => {
          const [blocked] = await fixture.db`select exists (
          select 1 from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))
        ) as blocked`;
          expect(blocked?.blocked).toBe(true);
        },
        { interval: 10, timeout: 2_000 },
      );
      await expect(fixture.db`select id from allrice_sessions
        where id=${context.sessionId} for update nowait`).resolves.toHaveLength(
        1,
      );
    } finally {
      unlockUser();
      await change;
    }
    expect(await publishing).toMatchObject({ code: 'authorization_denied' });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('uses Beijing day bounds, tenant and status constraints, and a deterministic keyset', async () => {
    const thread = randomUUID();
    const inScope = {
      ...sample,
      organization_id: admin.organizationId,
      workspace_id: workspaceId,
      person_id: admin.actor.id,
      thread_id: thread,
      code: 'PROVIDER_FAILED',
      category: 'external' as const,
    };
    await insertThreadDiagnostics(
      [
        sample,
        {
          ...inScope,
          id: 'b'.repeat(64),
          occurred_at: '2026-12-24T16:01:00.000Z',
        },
        {
          ...inScope,
          id: 'c'.repeat(64),
          occurred_at: '2026-12-24T16:02:00.000Z',
        },
        {
          ...sample,
          id: 'd'.repeat(64),
          occurred_at: '2026-12-25T16:00:00.000Z',
        },
        ...Array.from({ length: 44 }, (_, n) => ({
          ...sample,
          id: n.toString(16).padStart(64, '0'),
          organization_id: member.organizationId,
          code: 'WS_RECONNECTED',
          source: 'ws' as const,
          category: 'latency' as const,
          status: 'recovered' as const,
        })),
      ],
      fixture.db,
    );
    const overview = await listThreadDiagnostics(admin, {
      ...date,
      summary: true,
    });
    expect(overview.count).toBe(46);
    expect(overview.rows[0]?.id).toBe('c'.repeat(64));
    expect(overview.totals).toEqual(
      expect.arrayContaining([
        { category: 'authorization', count: 1 },
        { category: 'external', count: 1 },
        { category: 'latency', count: 44 },
      ]),
    );
    const next = await listThreadDiagnostics(admin, {
      ...date,
      cursor: overview.next!,
    });
    expect(next.rows).toHaveLength(6);
    expect(
      new Set([...overview.rows, ...next.rows].map((row) => row.id)).size,
    ).toBe(46);
    expect(
      (
        await listThreadDiagnostics(admin, {
          ...date,
          organizationId: admin.organizationId,
          status: 'recovered',
        })
      ).rows,
    ).toEqual([]);
    const detail = await readThreadDiagnosticTarget(admin, 'c'.repeat(64));
    expect(detail.observations.map((row) => row.id)).toEqual([
      'b'.repeat(64),
      'c'.repeat(64),
    ]);
    await expect(listThreadDiagnostics(member, date)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(
      readThreadDiagnosticTarget(member, 'c'.repeat(64)),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });

  it('uses the tenant/category/date index on a representative analyzed population', async () => {
    await fixture.db`
      insert into allrice_thread_diagnostics(
        id, organization_id, source, occurred_at, category, status, code
      )
      select lpad(i::text, 64, 'f'),
        case when i % 5 = 0 then ${admin.organizationId}::uuid else ${member.organizationId}::uuid end,
        'model', '2026-06-01T00:00:00Z'::timestamptz + (i * interval '2 minutes'),
        case when i % 2 = 0 then 'external' else 'platform' end, 'failed', 'PROVIDER_FAILED'
      from generate_series(1, 30000) i
    `;
    await fixture.db`analyze allrice_thread_diagnostics`;
    const [explain] = await fixture.db`
      explain (analyze, buffers, format json)
      ${threadDiagnosticsPageQuery(fixture.db, {
        from: '2026-06-02',
        through: '2026-06-02',
        organizationId: admin.organizationId,
        category: 'external',
        status: 'failed',
        cursor: { at: '2026-06-02T03:00:00.000Z', id: 'f'.repeat(64) },
      })}
    `;
    const plan = JSON.stringify(explain);
    expect(plan).toContain(
      'allrice_thread_diagnostics_problems_org_category_time',
    );
    console.info(
      'Thread diagnostics EXPLAIN ANALYZE/BUFFERS, 30,000 generated rows',
      plan,
    );
  });
});

suite('process diagnostics on disposable PostgreSQL databases', () => {
  it('releases the isolated database and can record in the next fixture', async () => {
    const point = {
      key: randomUUID(),
      scope: { organizationId: null },
      source: 'entry',
      status: 'failed',
      code: 'AUTHENTICATION_REQUIRED',
    } as const;
    const pending = await createRuntimeFixtureDatabase({ ownDatabase: true });
    try {
      if (!pending.databaseUrl) throw Error('Isolated database required');
      vi.stubEnv('DATABASE_URL', pending.databaseUrl);
      recordThreadDiagnostic({ ...point, code: 'ENTRY_FAILED' });
    } finally {
      vi.unstubAllEnvs();
      expect(await pending.close()).toMatchObject({
        isolatedDatabaseRemoved: true,
      });
    }
    for (let fixtureIndex = 0; fixtureIndex < 2; fixtureIndex++) {
      const fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
      try {
        if (!fixture.databaseUrl) throw Error('Isolated database required');
        vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
        recordThreadDiagnostic(point);
        await vi.waitFor(
          async () => {
            const [row] = await fixture.db`
              select array_agg(code order by code) as codes
              from allrice_thread_diagnostics
            `;
            expect(row?.codes).toEqual(['AUTHENTICATION_REQUIRED']);
          },
          { timeout: 5_000 },
        );
      } finally {
        try {
          // The second fixture restores the binding before cleanup.
          if (fixtureIndex === 1) vi.unstubAllEnvs();
          expect(await fixture.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
          if (fixtureIndex === 0) {
            recordThreadDiagnostic({ ...point, code: 'ENTRY_FAILED' });
            expect(() => database.getDiagnosticsDatabase()).toThrow(
              'DATABASE_DIAGNOSTICS_CLOSED',
            );
          }
        } finally {
          vi.unstubAllEnvs();
        }
      }
    }
  }, 120_000);
});
