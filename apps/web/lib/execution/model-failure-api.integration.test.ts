/** Real HTTP handlers and isolated PostgreSQL; provider failures are synthetic. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { handleDEntryLoginHttp } from '../../server/login-publication.mjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  withheldWriteReceiptHeader,
  type RequestContext,
} from '@allrice/contracts';
import {
  bindDEntryLoginHttpPublication,
  DataAccessError,
} from '@allrice/database';
import {
  createSession,
  authenticateSession,
} from '../../../../packages/database/src/identity.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runFixture,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { createCompletedRunFixture } from '../../../../packages/database/src/completed-run.fixture.ts';
import {
  readTerminalModelFailure,
  readRootModelFailures,
  terminalModelFailureCategorySql,
} from '../../../../packages/database/src/execution/model-failures.ts';
import { failJob } from '../../../../packages/database/src/execution/queue.ts';
import { nativeEventView } from '../../../../apps/worker/src/harness/dsh/event-projector.ts';
const auth = vi.hoisted(() => ({ context: null as RequestContext | null }));
vi.mock('../identity/session', () => ({
  bindRequestContext: () => async () => auth.context,
  getRequestContext: async () => auth.context,
}));
vi.mock('./platform-technical-health', () => ({
  platformTechnicalHealth: async () => undefined,
}));
import { GET as runGet } from '../../app/api/v1/runs/[id]/route';
import { POST as runPost } from '../../app/api/v1/runs/route';
import { POST as cancelPost } from '../../app/api/v1/runs/[id]/cancel/route';
import { GET as eventsGet } from '../../app/api/v1/runs/[id]/events/route';
import { GET as sessionGet } from '../../app/api/v1/sessions/[id]/route';
import { GET as taskGet } from '../../app/api/v1/scheduled-tasks/[taskId]/route';
import {
  GET as adminGet,
  POST as adminPost,
} from '../../app/api/v1/admin/technical-assistant/route';
import { GET as adminIssueGet } from '../../app/api/v1/admin/technical-assistant/issues/[id]/route';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite('real model-failure API boundaries, isolated database / no model', () => {
  let db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  type Fixture = Awaited<ReturnType<typeof createCompletedRunFixture>> & {
    idempotencyKey: string;
  };
  let legacy: Fixture;
  let unknown: Fixture;
  let unproven: Fixture;
  let recovered: Fixture;
  let redactionFailed: Fixture;
  let sensitiveRecord: Fixture;
  const sensitive = [
    'https://private.test/path?q=secret',
    'Authorization: Basic cHJpdmF0ZTpwYXNz',
    'person@example.test',
    '/Users/private/file.txt',
    'C:\\private\\file.txt',
    '12345678-1234-4123-8123-123456789abc',
    'request_id=private',
  ];
  const json = (value: unknown) =>
    db.db.json(JSON.parse(JSON.stringify(value)));
  const platformAdmin = () => {
    vi.stubEnv(
      'ALLRICE_PLATFORM_ADMIN_EMAILS',
      `${legacy.reviewer.actor.id}@example.test`,
    );
    auth.context = legacy.reviewer;
  };
  const raw = 'Your authentication token has expired';
  const unknownRaw = 'Unfamiliar synthetic provider error';
  const secret = 'sk-synthetic-private';
  const overload = 'Our servers are currently overloaded';
  async function seed(code: string | null, message: string, receipt = false) {
    const f = await createCompletedRunFixture(db.db, { authenticated: true });
    const idempotencyKey = randomUUID();
    await db.db`insert into allrice_jobs(id,organization_id,workspace_id,owner_id,run_id,status,idempotency_key,timeout_at,payload,last_error_code,last_error_message)
      values(${randomUUID()},${f.org},${f.workspace},${f.user},${f.run},${code ? 'failed' : 'succeeded'},${idempotencyKey},now()+interval '1 hour',
        '{"schemaVersion":1,"type":"synthetic.model.failure","input":{}}',${code},${code ? message + ' ' + secret : null})`;
    await db.db`update allrice_runs set state=${code ? 'failed' : 'succeeded'},error_code=${code},error_message=${code ? message + ' ' + secret : null},completed_at=now(),updated_at=now() where id=${f.run}`;
    if (receipt) {
      const projected = nativeEventView({
        seq: 12,
        type: 'assistant/attempt',
        data: {
          stream: [
            {
              type: 'chunk',
              chunk: {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: code?.slice(4) ?? 'SERVER',
                    message: message + ' ' + secret,
                  },
                },
              },
            },
          ],
        },
      })!;
      await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${f.org},${f.workspace},${f.run},1,'harness.native',${json({ source: 'dsh', conversationId: f.session.id, messageId: f.assistant, sourceEventId: projected.sourceEventId, sourceEventType: projected.sourceEventType, sourceOccurredAt: projected.sourceOccurredAt, nativePayload: projected.sourcePayload, attempt: 0, summary: 'summary' in projected ? projected.summary : undefined })})`;
    }
    if (code) {
      const receiptPayload = receipt
        ? nativeEventView({
            seq: 12,
            type: 'assistant/attempt',
            data: {
              stream: [
                {
                  type: 'chunk',
                  chunk: {
                    type: 'finish',
                    reason: {
                      kind: 'error',
                      failure: {
                        code: code.slice(4),
                        message: message + ' ' + secret,
                      },
                    },
                  },
                },
              ],
            },
          })!.sourcePayload
        : {};
      await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${f.org},${f.workspace},${f.run},2,'run.failed',${json({ code, message: message + ' ' + secret, ...receiptPayload, metadata: { deeper: [{ modelFailure: { category: 'unknown', upstreamMessage: message + ' ' + secret, nested: { raw: secret } } }] } })})`;
      await db.db`update allrice_employee_runs set status='failed',error_code=${code},error_message=${message + ' ' + secret} where run_id=${f.run}`;
      await db.db`update allrice_messages set status='failed',error_code=${code},content=${json({ text: 'Retained complete answer', citations: [], ...(receipt ? { modelFailureCategory: 'unknown' } : {}) })} where id=${f.assistant}`;
    }
    return { ...f, idempotencyKey };
  }
  beforeAll(async () => {
    db = await createRuntimeFixtureDatabase();
    vi.spyOn(client, 'getDatabase').mockReturnValue(db.db);
    vi.spyOn(client, 'getDiagnosticsDatabase').mockReturnValue(db.db);
    legacy = await seed('DSH_PI_AI_ERROR', raw);
    sensitiveRecord = await seed(
      'DSH_PI_AI_ERROR',
      raw + '\n' + sensitive.join('\n'),
    );
    vi.stubEnv(
      'ALLRICE_PLATFORM_ADMIN_EMAILS',
      `${legacy.reviewer.actor.id}@example.test`,
    );
    unknown = await seed('DSH_SYNTHETIC_NEW_CODE', unknownRaw, true);
    unproven = await seed(
      'DSH_SYNTHETIC_NO_FINISH',
      'Private unproven iterator failure',
    );
    recovered = await seed(null, overload, true);
    redactionFailed = await seed('DSH_PI_AI_ERROR', raw + '\u200b');
  }, 120000);
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db?.close();
  });
  const request = (f: Fixture, suffix = '', init?: RequestInit) =>
    new Request(
      `http://localhost/api/v1/runs/${f.run}${suffix}?workspaceId=${f.workspace}`,
      init,
    );
  const route = (f: Fixture) => ({ params: Promise.resolve({ id: f.run }) });
  async function publicBody(response: Response, status = 200) {
    expect(response.status).toBe(status);
    const body = await response.text();
    expect(body).not.toContain(raw);
    expect(body).not.toContain(unknownRaw);
    expect(body).not.toContain(secret);
    expect(body).not.toContain('upstreamMessage');
    for (const item of sensitive) expect(body).not.toContain(item);
    return body;
  }
  it('drops staged protected SSE bytes when the account freeze commits before publication', async () => {
    const f = await seed(null, 'fixture');
    const login = await createSession(f.user);
    const context = (await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    }))!;
    auth.context = context;
    await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
    values(${f.org},${f.workspace},${f.run},100,'run.succeeded',
      ${json({ text: 'protected-queued-sse-marker' })})`;
    let locked!: () => void;
    let publishObserved!: () => void;
    let commit!: () => void;
    const writerReady = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const atPublication = new Promise<void>((resolve) => {
      publishObserved = resolve;
    });
    const allowCommit = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const debug = db.db.options.debug;
    const request = new AbortController();
    const writer = db.db.begin(async (tx) => {
      await tx`select id from allrice_users where id=${f.user} for update`;
      locked();
      await allowCommit;
      await tx`update allrice_sessions set revoked_at=clock_timestamp(),
      revocation_reason='account_disabled' where id=${login.id}`;
      await tx`update allrice_users set status='disabled' where id=${f.user}`;
    });
    void writer.catch(() => {});
    try {
      await Promise.race([writerReady, writer]);
      db.db.options.debug = (_, sql) => {
        if (sql.includes('principal(session_id,user_id)')) publishObserved();
      };
      const response = await eventsGet(
        new Request(
          `http://localhost/api/v1/runs/${f.run}/events?workspaceId=${f.workspace}`,
          {
            headers: {
              accept: 'text/event-stream',
              'last-event-id': `${f.run}:99`,
            },
            signal: request.signal,
          },
        ),
        { params: Promise.resolve({ id: f.run }) },
      );
      expect(response.status).toBe(200);
      const body = response.text();
      void body.catch(() => {});
      await Promise.race([
        atPublication,
        body.then(() => {
          throw Error('The stream finished before hitting its login gate');
        }),
      ]);
      commit();
      await writer;
      const result = await body;
      expect(result).toContain('event: account-disabled');
      expect(result).toContain('ACCOUNT_DISABLED');
      expect(result).not.toContain('protected-queued-sse-marker');
    } finally {
      commit();
      request.abort();
      db.db.options.debug = debug;
      await writer.catch(() => {});
    }
  });

  it.each(['json', 'sse', 'sse already open', 'json workspace revoked'])(
    'suppresses %s events staged behind backpressure after authority changes',
    async (format) => {
      const f = await seed(null, 'fixture');
      const membershipRevoked = format === 'json workspace revoked';
      const jsonReply = format.startsWith('json');
      const login = await createSession(f.user);
      auth.context = (await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      }))!;
      await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${f.org},${f.workspace},${f.run},100,'run.succeeded',
          ${json({ text: 'protected-final-sink-marker' })})`;
      let noteQueued!: () => void;
      let setupFailed!: (cause: unknown) => void;
      let allowWrite!: () => void;
      const queued = new Promise<void>((resolve, reject) => {
        noteQueued = resolve;
        setupFailed = reject;
      });
      const release = new Promise<void>((resolve) => {
        allowWrite = resolve;
      });
      const aborted = new AbortController();
      const server = createServer((incoming, response) => {
        void handleDEntryLoginHttp(incoming, response, async () => {
          const reply = await eventsGet(
            new Request(new URL(incoming.url!, 'http://127.0.0.1'), {
              headers: { 'last-event-id': `${f.run}:99` },
              signal: aborted.signal,
            }),
            { params: Promise.resolve({ id: f.run }) },
          );
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          if (format === 'sse already open') {
            const drain = once(response, 'drain');
            response.write(': stream opened\n\n');
            await drain;
          }
          let blocked = true;
          Object.defineProperty(response, 'writableNeedDrain', {
            configurable: true,
            get() {
              if (blocked) noteQueued();
              return blocked;
            },
          });
          const reader = reply.body!.getReader();
          try {
            const chunk = await reader.read();
            expect(chunk.done).toBe(false);
            response.once(
              'close',
              () => void reply.body?.cancel().catch(() => {}),
            );
            if (jsonReply) response.end(chunk.value);
            else response.write(chunk.value);
            void release.then(() => {
              blocked = false;
              response.emit('drain');
            });
          } finally {
            reader.releaseLock();
          }
        }).catch((error: unknown) => {
          setupFailed(error);
          response.destroy();
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('fixture_address');
      const url = new URL(
        `http://127.0.0.1:${address.port}/api/v1/runs/${f.run}/events`,
      );
      url.searchParams.set('workspaceId', f.workspace);
      if (jsonReply) url.searchParams.set('format', 'json');
      const pending = fetch(url, { signal: aborted.signal });
      void pending.catch(() => {});
      try {
        await queued;
        if (membershipRevoked) {
          await db.db`update allrice_memberships set active=false
            where user_id=${f.user} and organization_id=${f.org}`;
        } else {
          await db.db.begin(async (tx) => {
            await tx`update allrice_users set status='disabled' where id=${f.user}`;
            await tx`update allrice_sessions set revoked_at=clock_timestamp(),
              revocation_reason='account_disabled' where id=${login.id}`;
          });
        }
        allowWrite();
        const reply = await pending;
        const body = await reply.text();
        expect(body).not.toContain('protected-final-sink-marker');
        if (membershipRevoked) {
          expect(reply.status).toBe(403);
          expect(body).toContain('AUTHORIZATION_DENIED');
          expect(body).not.toContain('ACCOUNT_DISABLED');
          expect(
            await db.db`select revoked_at from allrice_sessions where id=${login.id}`,
          ).toEqual([{ revoked_at: null }]);
          return;
        }
        expect(body).toContain('ACCOUNT_DISABLED');
        if (format === 'sse already open') {
          expect(reply.status).toBe(200);
          expect(body).toContain(': stream opened');
          expect(body).toContain('event: account-disabled');
        } else {
          expect(reply.status).toBe(403);
          expect(reply.headers.get('x-allrice-session-revocation-reason')).toBe(
            'ACCOUNT_DISABLED',
          );
        }
      } finally {
        allowWrite();
        aborted.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('withholds a whole committed JSON receipt and reports that its mutation was committed', async () => {
    const server = createServer((incoming, response) => {
      void handleDEntryLoginHttp(incoming, response, async () => {
        bindDEntryLoginHttpPublication({
          personId: randomUUID(),
          loginSessionId: randomUUID(),
          committedWrite: true,
          async publish() {
            throw new DataAccessError('authentication_required');
          },
        });
        response.writeHead(201, { 'content-type': 'application/json' });
        response.write('{"instance":');
        response.end('"protected-receipt"}');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('fixture_address');
    try {
      const reply = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/employee-instances`,
        { method: 'POST' },
      );
      expect(reply.status).toBe(401);
      expect(reply.headers.get(withheldWriteReceiptHeader)).toBe('1');
      const body = await reply.text();
      expect(body).toContain('AUTHENTICATION_REQUIRED');
      expect(body).not.toContain('protected-receipt');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  for (const kind of ['legacy', 'unknown', 'unproven'] as const) {
    const fixture = () => ({ legacy, unknown, unproven })[kind];
    it(`${kind}: public Run GET returns safe advice with the unchanged code`, async () => {
      const f = fixture();
      auth.context = f.owner;
      const body = await publicBody(await runGet(request(f), route(f)));
      expect(body).toContain(f.run);
      expect(body).toContain('管理员');
      if (kind === 'unknown')
        expect(body).toContain('模型服务返回了未归类的错误');
      if (kind === 'unproven') {
        expect(body).not.toContain('Private unproven iterator failure');
        expect(body).not.toContain('模型服务返回');
        expect(body).toContain('结果尚待确认');
      }
    });
    for (const accept of ['application/json', 'text/event-stream']) {
      it(`${kind}: public events ${accept} cannot leak raw through envelope or nested metadata`, async () => {
        const f = fixture();
        auth.context = f.owner;
        const body = await publicBody(
          await eventsGet(
            request(f, '/events', { headers: { accept } }),
            route(f),
          ),
        );
        expect(body).toContain('管理员');
        if (kind === 'unproven')
          expect(body).not.toContain('Private unproven iterator failure');
      });
    }
  }
  it('POST replay returns a safe snapshot and terminal cancellation keeps its conflict contract', async () => {
    for (const f of [legacy, unknown, unproven]) {
      auth.context = f.owner;
      const replay = await publicBody(
        await runPost(
          new Request('http://localhost/api/v1/runs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              workspaceId: f.workspace,
              idempotencyKey: f.idempotencyKey,
              type: 'synthetic.model.failure',
              input: {},
            }),
          }),
        ),
      );
      expect(JSON.parse(replay)).toMatchObject({
        idempotentReplay: true,
        run: { status: 'failed' },
      });
      const cancelled = await publicBody(
        await cancelPost(
          request(f, '/cancel', {
            method: 'POST',
            headers: {
              origin: 'http://localhost',
              'content-type': 'application/json',
            },
            body: '{}',
          }),
          route(f),
        ),
        409,
      );
      expect(JSON.parse(cancelled).error.code).toBe('CONFLICT');
      const unchanged = JSON.parse(
        await publicBody(await runGet(request(f), route(f))),
      );
      expect(unchanged.run.status).toBe('failed');
    }
  });
  it('message reread retains the complete reply and only exposes the server-derived category', async () => {
    for (const f of [legacy, unknown]) {
      auth.context = f.owner;
      const body = await publicBody(
        await sessionGet(
          new Request(
            `http://localhost/api/v1/sessions/${f.session.id}?workspaceId=${f.workspace}`,
          ),
          { params: Promise.resolve({ id: f.session.id }) },
        ),
      );
      const message = JSON.parse(body).history.messages.find(
        (m: { id: string }) => m.id === f.assistant,
      );
      expect(message.content).toMatchObject({
        text: 'Retained complete answer',
        modelFailureCategory: f === legacy ? 'auth' : 'unknown',
      });
    }
  });
  it('the real terminal write stores the safe receipt and retains an already completed reply', async () => {
    const f = await seed(null, 'Synthetic only');
    const workerId = randomUUID(),
      leaseToken = randomUUID();
    const [job] =
      await db.db`update allrice_jobs set status='running',attempt=1,worker_id=${workerId},lease_token=${leaseToken},claimed_at=now(),heartbeat_at=now(),lease_expires_at=now()+interval '10 minutes',completed_at=null where run_id=${f.run} returning id`;
    await db.db`update allrice_runs set state='running',completed_at=null where id=${f.run}`;
    await db.db`update allrice_employee_runs set status='running',completed_at=null where run_id=${f.run}`;
    await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${f.org},${f.workspace},${f.run},1,'assistant.text.completed',${json({ messageId: f.assistant, attempt: 1, text: 'Completed answer survives', sourceEventType: 'assistant/message', nativePayload: { contentTypes: ['text'] } })}),
      (${f.org},${f.workspace},${f.run},2,'harness.native',${json({ source: 'dsh', conversationId: f.session.id, messageId: f.assistant, sourceEventId: 'dsh:14', sourceEventType: 'assistant/attempt', attempt: 1, nativePayload: { modelFailure: { category: 'unknown', code: 'FUTURE_TERMINAL', upstreamMessage: unknownRaw + ' ' + secret } } })})`;
    expect(
      await failJob({
        workerId,
        jobId: job!.id,
        leaseToken,
        code: 'DSH_FUTURE_TERMINAL',
        message: unknownRaw + ' ' + secret,
        retryable: false,
      }),
    ).toEqual({ retrying: false });
    const [stored] =
      await db.db`select error_code,error_message,state from allrice_runs where id=${f.run}`;
    expect(stored).toMatchObject({
      state: 'failed',
      error_code: 'DSH_FUTURE_TERMINAL',
    });
    expect(stored!.error_message).toContain(unknownRaw);
    expect(stored!.error_message).not.toContain(secret);
    auth.context = f.owner;
    const result = JSON.parse(
      await publicBody(await runGet(request(f), route(f))),
    );
    expect(result.run.error.message).toContain('模型服务返回了未归类的错误');
    const history = JSON.parse(
      await publicBody(
        await sessionGet(
          new Request(
            `http://localhost/api/v1/sessions/${f.session.id}?workspaceId=${f.workspace}`,
          ),
          { params: Promise.resolve({ id: f.session.id }) },
        ),
      ),
    );
    expect(
      history.history.messages.find((m: { id: string }) => m.id === f.assistant)
        .content,
    ).toMatchObject({
      text: 'Completed answer survives',
      modelFailureCategory: 'unknown',
    });
  });
  it('unproven historical DSH_UNKNOWN and platform TURN_FAILED remain safe without a model claim', async () => {
    auth.context = unproven.owner;
    for (const code of ['DSH_UNKNOWN', 'DSH_TURN_FAILED']) {
      await db.db`update allrice_runs set error_code=${code} where id=${unproven.run}`;
      const result = JSON.parse(
        await publicBody(await runGet(request(unproven), route(unproven))),
      );
      expect(result.run.error.code).toBe(code);
      expect(result.run.error.message).not.toContain(
        'Private unproven iterator failure',
      );
      expect(result.run.error.message).not.toContain('模型服务返回');
    }
    await db.db`update allrice_runs set error_code='DSH_SYNTHETIC_NO_FINISH' where id=${unproven.run}`;
  });
  it('the public scheduled-task history reads the same proven category without selecting the original', async () => {
    const f = unknown,
      taskId = randomUUID();
    const [session] =
      await db.db`select employee_assignment_id from allrice_chat_sessions where id=${f.session.id}`;
    await db.db`insert into allrice_automations(id,organization_id,workspace_id,owner_id,name,prompt,trigger_type,schedule,status,conversation_mode,employee_assignment_id,session_id,next_run_at)
      values(${taskId},${f.org},${f.workspace},${f.user},'Synthetic historical task','Synthetic only','schedule',${json({ frequency: 'daily', time: '09:00', timezone: 'UTC' })},'enabled','reuse',${session!.employee_assignment_id},${f.session.id},'2099-01-01T09:00:00Z')`;
    await db.db`insert into allrice_automation_runs(id,organization_id,workspace_id,automation_id,scheduled_for,status,run_id,session_id,error_code,error_message)
      values(${randomUUID()},${f.org},${f.workspace},${taskId},'2026-11-03T09:00:00Z','failed',${f.run},${f.session.id},'DSH_SYNTHETIC_NEW_CODE',${unknownRaw + ' ' + secret})`;
    const login = await createSession(f.user);
    auth.context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    expect(auth.context).not.toBeNull();
    const body = await publicBody(
      await taskGet(
        new Request(
          `http://localhost/api/v1/scheduled-tasks/${taskId}?workspaceId=${f.workspace}`,
        ),
        { params: Promise.resolve({ taskId }) },
      ),
    );
    expect(JSON.parse(body).occurrences[0].errorMessage).toContain(
      '模型服务返回了未归类的错误',
    );
    const [selected] =
      await db.db`select ${terminalModelFailureCategorySql(db.db)} category from allrice_runs r where r.id=${f.run} and r.organization_id=${f.org} and r.workspace_id=${f.workspace}`;
    expect(selected!.category).toBe('unknown');
  });
  it('rejects a member and tenant admin at the actual platform-admin API', async () => {
    for (const role of ['member', 'admin'] as const) {
      await db.db`update allrice_memberships set role=${role} where user_id=${legacy.owner.actor.id} and workspace_id=${legacy.workspace}`;
      auth.context = {
        ...legacy.owner,
        memberships: legacy.owner.memberships.map((m) => ({ ...m, role })),
      };
      const response = await adminGet(
        new Request('http://localhost/api/v1/admin/technical-assistant'),
      );
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(raw);
    }
    await db.db`update allrice_memberships set role='member' where user_id=${legacy.owner.actor.id} and workspace_id=${legacy.workspace}`;
  });
  it('the existing platform admin API safely displays legacy, new-code and recovered root attempt receipts', async () => {
    platformAdmin();
    const response = await adminGet(
      new Request('http://localhost/api/v1/admin/technical-assistant'),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(raw);
    expect(body).toContain(unknownRaw);
    expect(body).toContain(overload);
    expect(body).not.toContain(secret);
    for (const item of sensitive) expect(body).not.toContain(item);
    expect(body).not.toContain('Private unproven iterator failure');
    const rows = JSON.parse(body).diagnostics.runs.value;
    expect(
      rows.find((row: { runId: string }) => row.runId === sensitiveRecord.run),
    ).toMatchObject({
      modelFailures: [{ upstreamMessage: '原文无法安全展示' }],
    });
    expect(
      rows.find((row: { runId: string }) => row.runId === redactionFailed.run),
    ).toMatchObject({
      modelFailures: [{ upstreamMessage: '原文无法安全展示' }],
    });
    expect(
      rows.find((row: { runId: string }) => row.runId === recovered.run),
    ).toMatchObject({
      status: 'succeeded',
      modelFailures: [{ category: 'service' }],
    });
    vi.stubEnv(
      'ALLRICE_PLATFORM_ADMIN_EMAILS',
      `${legacy.owner.actor.id}@example.test`,
    );
    auth.context = legacy.owner;
    auth.context = sensitiveRecord.owner;
    await publicBody(
      await runGet(request(sensitiveRecord), route(sensitiveRecord)),
    );
    auth.context = legacy.owner;
    // Public APIs retain the same restricted surface even for a platform admin.
    expect(
      await publicBody(
        await eventsGet(
          request(legacy, '/events', {
            headers: { accept: 'application/json' },
          }),
          route(legacy),
        ),
      ),
    ).not.toContain(raw);
  });
  it('review regression: natural API key credentials are absent from the actual administrator response', async () => {
    await seed('DSH_PI_AI_ERROR', 'Invalid API key: P4ssW0rdQWER123');
    platformAdmin();
    const response = await adminGet(
      new Request('http://localhost/api/v1/admin/technical-assistant'),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('P4ssW0rdQWER123');
  });
  it.each([
    'API key\n:\nP4ssW0rdQWER123',
    'Authorization\n: Bearer\nP4ssW0rdQWER123',
  ])(
    'second review regression: multiline credentials stay private in actual administrator and public APIs: %s',
    async (message) => {
      const f = await seed('DSH_PI_AI_ERROR', message);
      auth.context = f.owner;
      const publicResponses = [
        await runGet(request(f), route(f)),
        ...(await Promise.all(
          ['application/json', 'text/event-stream'].map((accept) =>
            eventsGet(request(f, '/events', { headers: { accept } }), route(f)),
          ),
        )),
      ];
      for (const response of publicResponses) {
        expect(await publicBody(response)).not.toContain('P4ssW0rdQWER123');
      }
      platformAdmin();
      const response = await adminGet(
        new Request('http://localhost/api/v1/admin/technical-assistant'),
      );
      expect(response.status).toBe(200);
      const row = (await response.json()).diagnostics.runs.value.find(
        (item: { runId: string }) => item.runId === f.run,
      );
      expect(row.modelFailures[0].upstreamMessage).toBe('原文无法安全展示');
    },
  );
  it('natural credential boundary regression: folded natural key fails closed in the actual administrator API', async () => {
    const f = await seed(
      'DSH_PI_AI_ERROR',
      'Incorrect API\nkey provided: P4ssW0rdQWER123',
    );
    auth.context = f.owner;
    for (const response of [
      await runGet(request(f), route(f)),
      ...(await Promise.all(
        ['application/json', 'text/event-stream'].map((accept) =>
          eventsGet(request(f, '/events', { headers: { accept } }), route(f)),
        ),
      )),
    ]) {
      expect(await publicBody(response)).not.toContain('P4ssW0rdQWER123');
    }
    platformAdmin();
    const response = await adminGet(
      new Request('http://localhost/api/v1/admin/technical-assistant'),
    );
    expect(response.status).toBe(200);
    const row = (await response.json()).diagnostics.runs.value.find(
      (item: { runId: string }) => item.runId === f.run,
    );
    expect(row.modelFailures[0].upstreamMessage).toBe('原文无法安全展示');
  });
  it.each(['DSH_QUOTA', 'DSH_ACCOUNT_QUOTA'])(
    'review regression: historical native quota code %s without receipt retains quota advice and admin safe original',
    async (code) => {
      const f = await seed(code, 'Usage window reached');
      auth.context = f.owner;
      const body = await publicBody(await runGet(request(f), route(f)));
      expect(body).toContain('模型服务额度已用完');
      platformAdmin();
      const response = await adminGet(
        new Request('http://localhost/api/v1/admin/technical-assistant'),
      );
      expect(response.status).toBe(200);
      const rows = (await response.json()).diagnostics.runs.value;
      expect(
        rows.find((row: { runId: string }) => row.runId === f.run),
      ).toMatchObject({
        modelFailures: [
          {
            category: 'quota',
            upstreamMessage: expect.stringContaining('Usage window reached'),
          },
        ],
      });
    },
  );
  it('review regression: JSON/SSE preserve business result objects named modelFailure consistently with Run GET', async () => {
    const f = recovered,
      result = {
        modelFailure: {
          category: 'service',
          upstreamMessage: 'Business transport field',
          details: { modelFailure: { business: true } },
        },
        output: { modelFailure: { business: true } },
      };
    await db.db`update allrice_runs set result=${json(result)} where id=${f.run}`;
    await db.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload) values(${f.org},${f.workspace},${f.run},2,'run.succeeded',${json({ result })})`;
    auth.context = f.owner;
    expect(
      (await (await runGet(request(f), route(f))).json()).run.result,
    ).toEqual(result);
    for (const accept of ['application/json', 'text/event-stream']) {
      const response = await eventsGet(
        request(f, '/events', { headers: { accept } }),
        route(f),
      );
      expect(response.status).toBe(200);
      const events =
        accept === 'application/json'
          ? (await response.json()).events
          : (await response.text())
              .split('\n')
              .filter((line) => line.startsWith('data: '))
              .map((line) => JSON.parse(line.slice(6)));
      expect(
        events.find((event: { type: string }) => event.type === 'run.succeeded')
          .payload.result,
      ).toEqual(result);
    }
  });
  it('review regression: internal task events never become main-chat model receipts', async () => {
    const f = await seed(null, 'Synthetic internal original', true);
    // Historical internal event remains read-only and must never enter ordinary chat receipts.
    await db.db`update allrice_run_events set payload=payload||${json({ internalTask: { kind: 'experience_consolidation', occurrenceId: randomUUID() }, conversationId: null, messageId: null })} where run_id=${f.run}`;
    expect(
      await readRootModelFailures(db.db, {
        organizationId: f.org,
        workspaceId: f.workspace,
        runId: f.run,
      }),
    ).toEqual({ failures: [], truncated: false });
    // Diagnostics end at a JS millisecond timestamp. Keep this just-written
    // synthetic row inside that window without relying on PostgreSQL microseconds.
    await db.db`update allrice_runs set updated_at=date_trunc('milliseconds',clock_timestamp()) where id=${f.run}`;
    platformAdmin();
    const response = await adminGet(
      new Request('http://localhost/api/v1/admin/technical-assistant'),
    );
    expect(response.status).toBe(200);
    const row = (await response.json()).diagnostics.runs.value.find(
      (row: { runId: string }) => row.runId === f.run,
    );
    expect(row).toBeDefined();
    expect(row.modelFailures).toBeUndefined();
  });
  it('review regression: non-chat Runs cannot use the legacy administrator raw-message fallback', async () => {
    const f = await runFixture(db.db);
    await db.db`update allrice_runs set state='failed',error_code='DSH_PI_AI_ERROR',error_message='Internal-only model original',completed_at=now() where id=${f.task.runId}`;
    await db.db`update allrice_jobs set status='failed',worker_id=null,lease_token=null,claimed_at=null,heartbeat_at=null,lease_expires_at=null,completed_at=now() where id=${f.worker.jobId}`;
    expect(
      await readTerminalModelFailure(
        db.db,
        { ...f.task.scope, runId: f.task.runId },
        'DSH_PI_AI_ERROR',
        'Internal-only model original',
      ),
    ).toBeNull();
    platformAdmin();
    const response = await adminGet(
      new Request('http://localhost/api/v1/admin/technical-assistant'),
    );
    expect(response.status).toBe(200);
    const row = (await response.json()).diagnostics.runs.value.find(
      (row: { runId: string }) => row.runId === f.task.runId,
    );
    expect(row.modelFailures).toBeUndefined();
  });
  it('counts only distinct confirmed root attempts in the existing display JSONB, with no raw selected', async () => {
    const counts = await db.db`
      with attempts as (
        select distinct on (run_id,coalesce(payload->>'attempt',''),payload->>'sourceEventId')
          run_id,occurred_at,payload#>>'{nativePayload,modelFailure,category}' category
        from allrice_run_events e
        where event_type='harness.native' and payload->>'source'='dsh'
          and payload->>'sourceEventType'='assistant/attempt'
          and coalesce(payload->'internalTask','null'::jsonb)='null'::jsonb
          and exists(select 1 from allrice_employee_runs er where er.run_id=e.run_id
            and er.organization_id=e.organization_id and er.workspace_id=e.workspace_id
            and er.session_id::text=payload->>'conversationId' and er.assistant_message_id::text=payload->>'messageId')
          and payload->>'sourceEventId' ~ '^dsh:[0-9]+$'
          and payload#>>'{nativePayload,modelFailure,category}' in ('auth','quota','rate_limit','service','transport','context','unknown')
        order by run_id,coalesce(payload->>'attempt',''),payload->>'sourceEventId',sequence
      ) select category,count(*)::int as attempts from attempts group by category order by category`;
    expect([...counts]).toEqual([
      { category: 'service', attempts: 1 },
      { category: 'unknown', attempts: 2 },
    ]);
  });
  it.each([
    'client_secret',
    'AUTH_TOKEN',
    'providerIdToken',
    'tls-private-key',
    'AWSIDToken',
  ])(
    'keeps compound %s credentials private in the actual root receipt, administrator and public APIs',
    async (label) => {
      const sensitiveValue = 'SyntheticCredentialValueQWER';
      const f = await seed(
        'DSH_AUTH',
        `Provider authentication failed. ${label}=${sensitiveValue}`,
        true,
      );
      const [event] =
        await db.db`select payload from allrice_run_events where run_id=${f.run} and event_type='harness.native'`;
      expect(JSON.stringify(event!.payload)).not.toContain(sensitiveValue);
      auth.context = f.owner;
      for (const response of [
        await runGet(request(f), route(f)),
        ...(await Promise.all(
          ['application/json', 'text/event-stream'].map((accept) =>
            eventsGet(request(f, '/events', { headers: { accept } }), route(f)),
          ),
        )),
      ])
        expect(await publicBody(response)).not.toContain(sensitiveValue);
      platformAdmin();
      const response = await adminGet(
        new Request('http://localhost/api/v1/admin/technical-assistant'),
      );
      expect(response.status).toBe(200);
      const row = (await response.json()).diagnostics.runs.value.find(
        (item: { runId: string }) => item.runId === f.run,
      );
      expect(row.modelFailures[0]).toMatchObject({
        category: 'auth',
        code: 'AUTH',
      });
      expect(row.modelFailures[0].upstreamMessage).toContain('[已隐藏]');
      expect(JSON.stringify(row)).not.toContain(sensitiveValue);
    },
  );
  it('re-redacts an old administrator evidence snapshot at the real detail API without rewriting stored category, status or raw record', async () => {
    const f = await seed('DSH_PI_AI_ERROR', 'Synthetic provider receipt');
    platformAdmin();
    const capture = await adminPost(
      new Request('http://localhost/api/v1/admin/technical-assistant', {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ kind: 'run', id: f.run }),
      }),
    );
    expect(capture.status).toBe(200);
    const issueId = (await capture.json()).detail.issue.id;
    const sensitiveValue = 'SyntheticStoredCredentialQWER';
    const oldReceipt = {
      category: 'unknown',
      code: 'AUTH',
      status: 401,
      upstreamMessage: `Provider receipt. client_secret=${sensitiveValue}`,
    };
    await db.db`update allrice_platform_technical_evidence set record=jsonb_set(record,'{modelFailures}',${json([oldReceipt])}) where issue_id=${issueId}`;
    const detailRequest = () =>
      new Request(
        `http://localhost/api/v1/admin/technical-assistant/issues/${issueId}`,
      );
    const detailRoute = { params: Promise.resolve({ id: issueId }) };
    for (const context of [f.owner, await f.member('admin')]) {
      auth.context = context;
      const denied = await adminIssueGet(detailRequest(), detailRoute);
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(sensitiveValue);
    }
    platformAdmin();
    const response = await adminIssueGet(detailRequest(), detailRoute);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const detail = await response.json();
    expect(detail.records[0].modelFailures[0]).toEqual({
      ...oldReceipt,
      upstreamMessage: 'Provider receipt. [已隐藏]',
    });
    expect(JSON.stringify(detail)).not.toContain(sensitiveValue);
    const [stored] =
      await db.db`select record from allrice_platform_technical_evidence where issue_id=${issueId}`;
    expect(stored!.record.modelFailures).toEqual([oldReceipt]);
  });
});
