import { randomUUID } from 'node:crypto';
import {
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createEmployeeInstance,
  createSession,
  revokeSession,
} from '@allrice/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { openAccountStreamAuthority } from './account-stream-authority.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('account stream authority on committed PostgreSQL changes', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
  }, 120_000);

  afterAll(async () => {
    try {
      await closeDEntryAuthorityFeeds();
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it.each(['employee archive', 'session archive', 'logout'] as const)(
    'stops sending within one second of %s',
    async (action) => {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const scope = { organizationId: f.org, workspaceId: f.workspace };
      const context = await authenticateSession(login.token, scope);
      if (!context?.sessionId) throw Error('missing fixture login');
      await db`update allrice_sessions set last_seen_at='2000-01-01T00:00:00Z'
        where id=${context.sessionId}`;
      const employee = await createEmployeeInstance(context, {
        assignmentId: f.assignment,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: 'Stream authority fixture' },
      });
      const caller = new AbortController();
      const withdrawn = Error(action);
      const authority = await openAccountStreamAuthority(
        {
          ...scope,
          personId: f.user,
          employeeInstanceId: employee.id,
          employeeVersionId: f.version,
          employeeRevision: 1,
          threadId: f.session,
        },
        context.sessionId,
        caller.signal,
        async (signal) => {
          const [person, [row]] = await Promise.all([
            authenticateSession(login.token, scope, undefined, {
              recordActivity: false,
            }),
            db<{ allowed: boolean }[]>`select exists (
              select 1 from allrice_employee_instances i
              join allrice_chat_sessions c on c.owner_id=i.owner_id
              where i.id=${employee.id} and c.id=${f.session}
                and i.archived_at is null and c.archived_at is null
            ) allowed`,
          ]);
          signal.throwIfAborted();
          if (!person || !row?.allowed) throw withdrawn;
        },
        undefined,
        { modelDelivery: true },
      );
      let writes = 0;
      const writer = setInterval(() => {
        try {
          authority.assertCurrent();
          writes++;
        } catch {
          // The delivery gate must stay closed even if the producer is active.
        }
      }, 5);
      try {
        await vi.waitFor(() => expect(writes).toBeGreaterThan(0));
        const started = performance.now();
        if (action === 'employee archive')
          await db`update allrice_employee_instances set archived_at=now() where id=${employee.id}`;
        else if (action === 'session archive')
          await db`update allrice_chat_sessions set archived_at=now() where id=${f.session}`;
        else await revokeSession(login.token);

        await vi.waitFor(
          () => expect(authority.signal.reason).toBe(withdrawn),
          {
            timeout: 1000,
            interval: 5,
          },
        );
        expect(performance.now() - started).toBeLessThan(1000);
        const atWithdrawal = writes;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(writes).toBe(atWithdrawal);
        const [activity] = await db<{ unchanged: boolean }[]>`
          select last_seen_at='2000-01-01T00:00:00Z' as unchanged
          from allrice_sessions where id=${context.sessionId}
        `;
        expect(activity?.unchanged).toBe(true);
      } finally {
        clearInterval(writer);
        caller.abort();
        await authority.close();
      }
    },
  );
});
