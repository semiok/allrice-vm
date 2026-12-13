/** Real cookie auth, v2 memory HTTP routes and isolated PG; only the page/server
 * transport is synthetic. The separate Worker matrix covers model production. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EmployeeMemoryDetailResponseSchema,
  EmployeeMemoryListSchema,
  EmployeeMemoryWriteResponseSchema,
  type EmployeeMemoryRecord,
  type RequestContext,
} from '@allrice/contracts';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { seedLegacy3xRolloutPolicy } from '../../../../packages/database/src/d-entry-release-policy.fixture.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { getPersonalEmployeeMemory } from '../../../../packages/database/src/employee-memory-management.ts';
import {
  createSession,
  authenticateSession,
} from '../../../../packages/database/src/identity.ts';
import {
  listWorkspaceMemories,
  ensureDefaultEmployee,
} from '../../../../packages/database/src/workspace/service.ts';
import { GET as adminMemories } from '../api/v1/admin/organizations/[organizationId]/employee-memories/route';
import { GET as adminMemoryDetail } from '../api/v1/admin/organizations/[organizationId]/employee-memories/[id]/route';
import { GET as adminMemorySource } from '../api/v1/admin/organizations/[organizationId]/employee-memories/[id]/source/route';
import { GET as personalMemorySource } from '../api/v1/memories/[id]/source/route';
import { GET as manage } from '../api/v1/memories/manage/route';
import { POST as clearMemories } from '../api/v1/memories/clear/route';
import { POST as create } from '../api/v1/memories/route';
import { GET as instanceContent } from '../api/v1/employee-instances/[id]/content/route';
import {
  createEmployeeInstance,
  ensureGeneralEmployeeInstance,
} from '../../../../packages/database/src/employees/employee-instances.ts';
import { existsSync } from 'node:fs';
import {
  DELETE as discard,
  PATCH as correct,
  GET as getMemory,
} from '../api/v1/memories/[id]/route';

const ports = vi.hoisted(() => ({ cookies: vi.fn() }));
vi.mock('next/headers', () => ({ cookies: ports.cookies }));
const requests = new AsyncLocalStorage<Request>();
type WorkspaceMemory = EmployeeMemoryRecord;
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('candidate memory: real auth/API/PG + both product hosts', () => {
  let f: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let identity: Awaited<ReturnType<typeof createRunAuthorityFixture>>;
  let foreign: Awaited<ReturnType<typeof createRunAuthorityFixture>>;
  let owner: RequestContext, reader: RequestContext;
  let ownerToken: string, readerToken: string, foreignToken: string;
  let otherInstance: string;
  let otherWorkspace: string, browser: Browser, server: Server, origin: string;
  let candidate: WorkspaceMemory, shared: WorkspaceMemory;
  const failures: string[] = [],
    mutations: string[] = [];
  const screenshots = resolve('.local/quality/candidate-memory-entry');

  beforeAll(async () => {
    f = await createRuntimeFixtureDatabase();
    await seedLegacy3xRolloutPolicy(f.db);
    vi.spyOn(client, 'getDatabase').mockReturnValue(f.db);
    identity = await createRunAuthorityFixture(f.db);
    foreign = await createRunAuthorityFixture(f.db);
    await ensureGeneralEmployeeInstance(f.db, identity.assignment);
    await ensureGeneralEmployeeInstance(f.db, foreign.assignment);
    ownerToken = (await createSession(identity.user)).token;
    foreignToken = (await createSession(foreign.user)).token;
    owner = (await authenticateSession(ownerToken, {
      organizationId: identity.org,
      workspaceId: identity.workspace,
    }))!;
    const readerId = randomUUID();
    await f.db`insert into allrice_users(id,email,display_name,password_hash) values(${readerId},${readerId + '@example.test'},'Reader','not-login')`;
    await f.db`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role) values(${randomUUID()},${identity.org},${identity.workspace},${readerId},'member')`;
    readerToken = (await createSession(readerId)).token;
    reader = (await authenticateSession(readerToken, {
      organizationId: identity.org,
      workspaceId: identity.workspace,
    }))!;
    otherWorkspace = randomUUID();
    await f.db`insert into allrice_workspaces(id,organization_id,slug,name) values(${otherWorkspace},${identity.org},'other','Other')`;
    await f.db`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role) values(${randomUUID()},${identity.org},${otherWorkspace},${identity.user},'admin')`;
    const otherOwner = (await authenticateSession(ownerToken, {
      organizationId: identity.org,
      workspaceId: otherWorkspace,
    }))!;
    otherInstance = (await ensureDefaultEmployee(otherOwner, otherWorkspace))!
      .id;
    await ensureGeneralEmployeeInstance(f.db, otherInstance);
    candidate = await remember('真实候选：看数据时先看表格，再看文字说明。');
    const readerAssignment = await ensureDefaultEmployee(
      reader,
      identity.workspace,
    );
    await ensureGeneralEmployeeInstance(f.db, readerAssignment!.id);
    shared = await seedPending(reader, {
      workspaceId: identity.workspace,
      instanceId: readerAssignment!.id,
      summary: '他人的工作区可见候选',
    });
    await f.db`update allrice_memories set visibility='workspace' where id=${shared.id}`;
    // Only Next's per-request cookie accessor is adapted to the fixture server.
    // getRequestContext, authenticateSession and scope validation stay real.
    ports.cookies.mockImplementation(async () => ({
      get(name: string) {
        const cookie = requests.getStore()?.headers.get('cookie') ?? '';
        const value = cookie
          .split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith(name + '='))
          ?.slice(name.length + 1);
        return value ? { value } : undefined;
      },
    }));
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const built = await build({
      absWorkingDir: process.cwd(),
      entryPoints: ['apps/web/test/candidate-memory-page.tsx'],
      bundle: true,
      format: 'esm',
      splitting: true,
      platform: 'browser',
      write: false,
      outdir: '/unused-candidate-memory',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    });
    const assets = new Map<string, Uint8Array>(
      built.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, origin);
        if (url.pathname === '/fixture') {
          const [run] =
            await f.db`select user_message_id,assistant_message_id from allrice_employee_runs where run_id=${identity.rootRunId}`;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              ownerId: identity.user,
              loginSessionId: owner.sessionId,
              organizationId: identity.org,
              workspaceId: identity.workspace,
              otherWorkspaceId: otherWorkspace,
              otherInstanceId: otherInstance,
              runId: identity.rootRunId,
              userMessageId: run!.user_message_id,
              assistantMessageId: run!.assistant_message_id,
              sessionId: identity.session,
              assignmentId: identity.assignment,
              versionId: identity.version,
            }),
          );
          return;
        }
        if (url.pathname.startsWith('/api/')) {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers))
            if (typeof value === 'string') headers.set(key, value);
          const request = new Request(url, {
            method: req.method,
            headers,
            ...(chunks.length
              ? { body: Buffer.concat(chunks).toString('utf8') }
              : {}),
          });
          const parts = url.pathname.split('/'),
            id = parts[4] ?? '';
          const result = await requests.run(request, async () => {
            // Exercise the real restoreHistory/loadRunTrace client with a
            // disconnected partial SSE view and a complete immutable trace.
            if (
              parts[3] === 'runs' &&
              parts[4] === identity.rootRunId &&
              parts[5] === 'events' &&
              req.method === 'GET'
            ) {
              const event = (
                sequence: number,
                type: 'harness.native' | 'tool.completed',
                payload: Record<string, unknown>,
              ) => ({
                schemaVersion: 3,
                eventId: sequence === 1 ? identity.employee : identity.version,
                organizationId: identity.org,
                workspaceId: identity.workspace,
                conversationId: identity.session,
                runId: identity.rootRunId,
                generation: 1,
                sequence,
                cursor: `${identity.rootRunId}:${sequence}`,
                harness: 'dsh',
                occurredAt: new Date().toISOString(),
                sourceEvent: null,
                type,
                payload,
              });
              const early = event(1, 'harness.native', {
                sourceEventType: 'synthetic-early',
              });
              return url.searchParams.get('format') === 'json'
                ? Response.json({
                    events: [
                      early,
                      event(2, 'tool.completed', {
                        name: 'workspace_memory_remember',
                        toolCallId: 'recovered-remember',
                      }),
                    ],
                  })
                : new Response('data: ' + JSON.stringify(early) + '\n\n', {
                    headers: { 'content-type': 'text/event-stream' },
                  });
            }
            // Unrelated existing transcript host dependency, no operations.
            if (
              url.pathname === '/api/v1/runtime/cloud-operations' &&
              req.method === 'GET'
            )
              return Response.json({ operations: [] });
            if (parts[3] === 'employee-instances' && parts[5] === 'content')
              return instanceContent(request, {
                params: Promise.resolve({ id }),
              });
            if (parts[3] === 'admin' && parts[6] === 'employee-memories')
              return request.method === 'GET'
                ? parts[7]
                  ? (parts[8] === 'source'
                      ? adminMemorySource
                      : adminMemoryDetail)(request, {
                      params: Promise.resolve({
                        organizationId: parts[5]!,
                        id: parts[7],
                      }),
                    })
                  : adminMemories(request, {
                      params: Promise.resolve({ organizationId: parts[5]! }),
                    })
                : new Response(null, { status: 405 });
            if (parts[3] !== 'memories') {
              failures.push(
                'Unexpected API/model request: ' +
                  request.method +
                  ' ' +
                  url.pathname,
              );
              return new Response(null, { status: 404 });
            }
            if (parts[5] === 'source')
              return req.method === 'GET'
                ? personalMemorySource(request, {
                    params: Promise.resolve({ id }),
                  })
                : new Response(null, { status: 405 });
            if (parts[5]) return new Response(null, { status: 404 });
            if (req.method !== 'GET') {
              mutations.push(request.method + ' ' + url.pathname);
            }
            const params = { params: Promise.resolve({ id }) };
            return id === 'clear'
              ? await clearMemories(request)
              : id === 'manage'
                ? await manage(request)
                : !id
                  ? req.method === 'POST'
                    ? await create(request)
                    : new Response(null, { status: 405 })
                  : req.method === 'DELETE'
                    ? await discard(request, params)
                    : req.method === 'PATCH'
                      ? await correct(request, params)
                      : req.method === 'GET'
                        ? await getMemory(request, params)
                        : new Response(null, { status: 405 });
          });
          res.writeHead(result.status, Object.fromEntries(result.headers));
          res.end(Buffer.from(await result.arrayBuffer()));
          return;
        }
        const asset = assets.get(url.pathname);
        res.writeHead(200, {
          'content-type': url.pathname.endsWith('.js')
            ? 'application/javascript'
            : url.pathname.endsWith('.css')
              ? 'text/css'
              : 'text/html',
        });
        res.end(
          asset ??
            '<html data-theme="light" data-ds-theme="light" style="color-scheme:light"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/candidate-memory-page.css"></head><body style="margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)"><div id="root"></div><script type="module" src="/candidate-memory-page.js"></script></body></html>',
        );
      } catch (error) {
        failures.push(String(error));
        res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    origin = 'http://127.0.0.1:' + address.port;
    const { chromium } = createRequire(
      resolve(process.cwd(), 'apps/worker/package.json'),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
    await mkdir(screenshots, { recursive: true });
  }, 120000);

  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    vi.restoreAllMocks();
    await f?.close();
    expect(failures).toEqual([]);
  }, 30000);

  /** Synthetic current V2 pair only; model production is covered by Worker tests. */
  async function seedPending(
    context: RequestContext,
    input: {
      workspaceId: string;
      instanceId: string;
      summary: string;
      details?: string | null;
      sourceId?: string;
    },
  ): Promise<EmployeeMemoryRecord> {
    const id = randomUUID();
    const details = input.details ?? null;
    const complete =
      details === null ? input.summary : `${input.summary}\n${details}`;
    await f.db.begin(async (tx) => {
      const [instance] =
        await tx`select a.employee_id from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
        where i.id=${input.instanceId}`;
      await tx`insert into allrice_memories(id,organization_id,workspace_id,owner_id,employee_id,instance_id,
          content,summary,details,visibility,source_type,source_id,source_label,lifecycle_state,memory_class,trust_level)
        values(${id},${context.organizationId},${input.workspaceId},${context.actor.id},${instance!.employee_id},${input.instanceId},
          ${complete},${input.summary},${details},'private',${input.sourceId ? 'message' : 'user'},${input.sourceId ?? null},
          'current V2 UI fixture','candidate','user_preference','derived')`;
      await tx`insert into allrice_memory_revisions(organization_id,workspace_id,memory_id,revision,content,summary,details,
          trust_level,lifecycle_state,memory_class,confidence,reason,changed_by)
        values(${context.organizationId},${input.workspaceId},${id},1,${complete},${input.summary},${details},
          'derived','candidate','user_preference',1,'current V2 UI fixture',${context.actor.id})`;
    });
    return (
      await getPersonalEmployeeMemory(
        context,
        input.workspaceId,
        input.instanceId,
        id,
      )
    ).memory;
  }
  async function remember(content: string) {
    const [run] =
      await f.db`select user_message_id from allrice_employee_runs where run_id=${identity.rootRunId}`;
    let sourceId = run!.user_message_id as string;
    if (candidate) {
      // Later independent proposals have fresh human input with a persisted
      // native adoption receipt, so the real Run-scoped card read can see them.
      sourceId = randomUUID();
      const followup = randomUUID(),
        reply = randomUUID(),
        inputId = randomUUID();
      const turn = 'ui-fixture-' + randomUUID();
      await f.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
        values(${followup},${identity.org},${identity.workspace},${identity.user},'succeeded','{}','{}')`;
      await f.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
        values(${sourceId},${identity.org},${identity.workspace},${identity.session},${identity.user},'user',${f.db.json({ text: content, citations: [] })}),
          (${reply},${identity.org},${identity.workspace},${identity.session},${identity.user},'assistant','{"text":"","citations":[]}')`;
      await f.db`insert into allrice_conversation_followups(run_id,organization_id,workspace_id,session_id,owner_id,user_message_id,assistant_message_id,client_user_message_id,mode,state)
        values(${followup},${identity.org},${identity.workspace},${identity.session},${identity.user},${sourceId},${reply},${inputId},'follow_up','consumed')`;
      await f.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
        select ${identity.org},${identity.workspace},${identity.rootRunId},coalesce(max(sequence),0)+1,'turn.started',${f.db.json({ turnId: turn, generation: 1 })}
        from allrice_run_events where run_id=${identity.rootRunId}`;
      const proof = {
        status: 'adopted',
        inputId,
        messageId: 'native-input',
        sequence: 9,
        turnId: turn,
        runId: identity.rootRunId,
        checkpoint: 'step_user_message',
      };
      await f.db`insert into allrice_conversation_commands(organization_id,workspace_id,session_id,owner_id,followup_run_id,command_type,client_user_message_id,expected_generation,expected_turn_id,message,input_kind,state,native_proof)
        values(${identity.org},${identity.workspace},${identity.session},${identity.user},${followup},'steer',${inputId},1,${turn},${content},'steer_current','consumed',${f.db.json(proof)})`;
    }
    return seedPending(owner, {
      workspaceId: identity.workspace,
      instanceId: identity.assignment,
      summary: content,
      sourceId,
    });
  }

  function api(
    path: string,
    init: RequestInit = {},
    token = ownerToken,
    workspace: string = identity.workspace,
    instance: string = token === foreignToken
      ? foreign.assignment
      : identity.assignment,
  ) {
    return fetch(
      origin +
        '/api/v1/memories' +
        path +
        (path.includes('?') ? '&' : '?') +
        'workspaceId=' +
        workspace +
        '&instanceId=' +
        instance,
      {
        ...init,
        headers: {
          cookie: 'allrice_session=' + token,
          origin,
          'x-allrice-organization-id':
            token === foreignToken ? foreign.org : identity.org,
          'x-allrice-workspace-id': workspace,
          ...Object.fromEntries(new Headers(init.headers)),
        },
      },
    );
  }
  async function open(
    host = 'chat',
    theme = 'light',
    width = 1280,
    instance?: string,
    token = ownerToken,
  ) {
    const context = await browser.newContext({
      viewport: { width, height: width < 600 ? 844 : 1000 },
      colorScheme: theme === 'dark' ? 'dark' : 'light',
    });
    await context.addCookies([
      { name: 'allrice_session', value: token, url: origin },
    ]);
    const page = await context.newPage();
    page.on('pageerror', (error) => failures.push(error.message));
    await page.goto(
      origin +
        '/?host=' +
        host +
        '&forged-memory=' +
        shared.id +
        (instance ? '&instance=' + instance : ''),
    );
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
      document.documentElement.dataset.appearance = value;
      document.documentElement.dataset.dsTheme = value;
      document.documentElement.style.colorScheme = value;
      if (value === 'dark')
        document.body.setAttribute('data-ds-dark-theme', '');
      else document.body.removeAttribute('data-ds-dark-theme');
    }, theme);
    return { page, close: () => context.close() };
  }
  it('run binding includes only real adopted steering sources, never unknown or mismatched proof', async () => {
    const followup = randomUUID(),
      message = randomUUID(),
      reply = randomUUID(),
      inputId = randomUUID();
    const turn = 'synthetic-bound-turn';
    await f.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
      values(${followup},${identity.org},${identity.workspace},${identity.user},'succeeded','{}','{}')`;
    await f.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
      values(${message},${identity.org},${identity.workspace},${identity.session},${identity.user},'user','{"text":"追加偏好","citations":[]}'),
        (${reply},${identity.org},${identity.workspace},${identity.session},${identity.user},'assistant','{"text":"","citations":[]}')`;
    await f.db`insert into allrice_conversation_followups(run_id,organization_id,workspace_id,session_id,owner_id,user_message_id,assistant_message_id,client_user_message_id,mode,state)
      values(${followup},${identity.org},${identity.workspace},${identity.session},${identity.user},${message},${reply},${inputId},'follow_up','consumed')`;
    await f.db`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
      select ${identity.org},${identity.workspace},${identity.rootRunId},coalesce(max(sequence),0)+1,'turn.started',${f.db.json({ turnId: turn, generation: 1 })}
      from allrice_run_events where run_id=${identity.rootRunId}`;
    const [command] =
      await f.db`insert into allrice_conversation_commands(organization_id,workspace_id,session_id,owner_id,followup_run_id,command_type,client_user_message_id,expected_generation,expected_turn_id,message,input_kind,state)
      values(${identity.org},${identity.workspace},${identity.session},${identity.user},${followup},'steer',${inputId},1,${turn},'追加偏好','steer_current','consumed') returning id`;
    const added = await seedPending(owner, {
      workspaceId: identity.workspace,
      instanceId: identity.assignment,
      summary: '已有追加来源的候选',
      sourceId: message,
    });
    const read = () =>
      listWorkspaceMemories(owner, identity.workspace, undefined, {
        runId: identity.rootRunId,
      });
    expect((await read()).some((m) => m.id === added.id)).toBe(false);
    const proof = {
      status: 'adopted',
      inputId,
      messageId: 'native-input',
      sequence: 9,
      turnId: turn,
      runId: identity.rootRunId,
      checkpoint: 'step_user_message',
    };
    await f.db`update allrice_conversation_commands set native_proof=${f.db.json(proof)} where id=${command!.id}`;
    expect((await read()).some((m) => m.id === added.id)).toBe(true);
    await f.db`update allrice_conversation_commands set native_proof=${f.db.json({ ...proof, runId: foreign.rootRunId })} where id=${command!.id}`;
    expect((await read()).some((m) => m.id === added.id)).toBe(false);
  });

  const write = (body: unknown, method = 'POST') => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const exact = (
    row: Pick<EmployeeMemoryRecord, 'revision' | 'pairDigest'>,
    instanceId: string = identity.assignment,
  ) => ({
    instanceId,
    expectedRevision: row.revision,
    pairDigest: row.pairDigest,
    idempotencyKey: randomUUID(),
  });
  async function detail(id: string, instanceId: string = identity.assignment) {
    const response = await api(
      '/' + id,
      {},
      ownerToken,
      identity.workspace,
      instanceId,
    );
    expect(response.status).toBe(200);
    return EmployeeMemoryDetailResponseSchema.parse(await response.json())
      .memory;
  }
  async function collection(instanceId: string = identity.assignment) {
    const response = await api(
      '/manage',
      {},
      ownerToken,
      identity.workspace,
      instanceId,
    );
    expect(response.status).toBe(200);
    return EmployeeMemoryListSchema.parse(await response.json());
  }
  async function createPair(
    instanceId: string,
    summary: string,
    details: string | null = null,
  ) {
    const response = await api(
      '',
      write({
        workspaceId: identity.workspace,
        instanceId,
        summary,
        details,
        idempotencyKey: randomUUID(),
      }),
      ownerToken,
      identity.workspace,
      instanceId,
    );
    expect(response.status).toBe(201);
    return EmployeeMemoryWriteResponseSchema.parse(await response.json())
      .memory;
  }
  async function isolatedInstance() {
    return (
      await createEmployeeInstance(owner, {
        workspaceId: identity.workspace,
        assignmentId: identity.assignment,
        requestId: randomUUID(),
        profile: { name: 'Rice' },
      })
    ).id;
  }
  async function pendingFor(instanceId: string, summary: string) {
    return seedPending(owner, {
      workspaceId: identity.workspace,
      instanceId,
      summary,
    });
  }
  it('keeps management scoped to an explicitly selected workspace the person belongs to', async () => {
    const separate = await createEmployeeInstance(
      { ...owner, workspaceId: otherWorkspace },
      {
        workspaceId: otherWorkspace,
        assignmentId: otherInstance,
        requestId: randomUUID(),
        profile: { name: 'Other scope' },
      },
    );
    const created = await api(
      '',
      write({
        workspaceId: otherWorkspace,
        instanceId: separate.id,
        summary: '第二工作区的本人记忆',
        idempotencyKey: randomUUID(),
      }),
      ownerToken,
      otherWorkspace,
      separate.id,
    );
    expect(created.status).toBe(201);
    const { memory } = EmployeeMemoryWriteResponseSchema.parse(
      await created.json(),
    );
    const request = {
      headers: { 'x-allrice-workspace-id': identity.workspace },
    };
    for (const path of ['/manage', '/' + memory.id]) {
      const response = await api(
        path,
        request,
        ownerToken,
        otherWorkspace,
        separate.id,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(memory.id);
    }
    const source = await api(
      '/' + memory.id + '/source',
      request,
      ownerToken,
      otherWorkspace,
      separate.id,
    );
    expect(source.status).toBe(403);
  });

  it('denies personal memory management and source after the employee instance is archived', async () => {
    const instance = await isolatedInstance();
    const pending = await pendingFor(instance, '归档后不再开放的候选');
    const active = await createPair(
      instance,
      '归档后不再开放的记忆',
      '本人正文',
    );
    const activePath = '/' + active.id;
    const requests = [
      ['/manage', {}, 200],
      [activePath, {}, 200],
      [activePath + '/source', {}, 200],
      [
        '',
        write({
          workspaceId: identity.workspace,
          instanceId: instance,
          summary: '不应建立的记忆',
          details: null,
          idempotencyKey: randomUUID(),
        }),
        null,
      ],
      [
        activePath,
        write(
          {
            ...exact(active, instance),
            summary: '不应写入的更正',
            details: '不应写入的正文',
            reason: '归档时拒绝编辑',
          },
          'PATCH',
        ),
        null,
      ],
      [activePath, write(exact(active, instance), 'DELETE'), null],
      [
        '/' + pending.id,
        write(
          {
            ...exact(pending, instance),
            summary: pending.summary,
            details: pending.details,
            reason: '本人另存',
          },
          'PATCH',
        ),
        null,
      ],
    ] as const;
    for (const [path, init, status] of requests) {
      if (status === null) continue;
      expect(
        (await api(path, init, ownerToken, identity.workspace, instance))
          .status,
      ).toBe(status);
    }
    const snapshot =
      () => f.db`select id,revision,summary,details,lifecycle_state,archived_at
      from allrice_memories where instance_id=${instance} order by id`;
    const before = await snapshot();
    await f.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${instance}`;
    for (const [path, init] of requests) {
      const denied = await api(
        path,
        init,
        ownerToken,
        identity.workspace,
        instance,
      );
      const isSource = path.endsWith('/source');
      expect(denied.status, path).toBe(isSource ? 403 : 409);
      expect(denied.headers.get('cache-control')).toBe('private, no-store');
      const problem = await denied.json();
      expect(problem.error.code).toBe(
        isSource ? 'AUTHORIZATION_DENIED' : 'EMPLOYEE_INSTANCE_ARCHIVED',
      );
      expect(JSON.stringify(problem)).not.toContain('本人正文');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('keeps real cookie/same-origin/owner scope gates and replays one complete-pair draft edit', async () => {
    const row = await detail(candidate.id),
      path = '/' + candidate.id;
    expect(
      existsSync(
        new URL('../api/v1/memories/[id]/promote/route.ts', import.meta.url),
      ),
    ).toBe(false);
    expect((await api(path + '/promote', write(exact(row)))).status).toBe(404);
    expect((await detail(candidate.id)).state).toBe('pending');
    const request = write(
      {
        ...exact(row),
        summary: row.summary,
        details: row.details,
        reason: '本人另存',
      },
      'PATCH',
    );
    expect(
      (
        await api(path, {
          ...request,
          headers: { cookie: '', authorization: 'Bearer ' + ownerToken },
        })
      ).status,
    ).toBe(401);
    for (const headers of [
      { origin: '' },
      { origin: 'https://other.invalid' },
      { 'sec-fetch-site': 'cross-site' },
    ] as Record<string, string>[])
      expect((await api(path, { ...request, headers })).status).toBe(403);
    for (const [suffix, method] of [
      ['', 'POST'],
      ['/' + candidate.id, 'PATCH'],
      ['/' + candidate.id, 'DELETE'],
    ])
      expect(
        (await api(suffix!, { method, headers: { origin: '' } })).status,
      ).toBe(403);
    expect((await api(path, request, readerToken)).status).toBe(404);
    expect(
      (await api(path, request, foreignToken, foreign.workspace)).status,
    ).toBe(404);
    expect(
      (await api('/' + shared.id, write(exact(row), 'DELETE'))).status,
    ).toBe(404);
    const responses = await Promise.all([
      api(path, request),
      api(path, request),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const receipts = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(receipts.map((receipt) => receipt.memory.revision)).toEqual([2, 2]);
    expect(receipts[0]).toMatchObject({
      schemaVersion: 2,
      memory: { id: candidate.id, state: 'active', pairDigest: row.pairDigest },
    });
    expect(receipts[0].memory).not.toHaveProperty('ownedByMe');
    expect(
      await f.db.unsafe(
        'select revision from allrice_memory_revisions where memory_id=$1 order by revision',
        [candidate.id],
      ),
    ).toEqual([{ revision: 1 }, { revision: 2 }]);
    expect(
      await f.db.unsafe(
        "select action from allrice_audit_events where resource_id=$1 and action='memory.correct'",
        [candidate.id],
      ),
    ).toHaveLength(1);
  });

  it('rejects retired full-content and lifecycle parameters through the current owner HTTP entry', async () => {
    const row = await detail(candidate.id);
    const snapshot =
      () => f.db`select revision,summary,details,lifecycle_state,archived_at
      from allrice_memories where id=${row.id}`;
    const before = await snapshot();
    const legacy = [
      { content: '不能用旧全文参数保存' },
      { lifecycleState: 'durable' },
      { durable: true },
      { expiresAt: '2099-01-01T00:00:00.000Z' },
      { contentDigest: 'sha256:' + 'a'.repeat(64) },
    ];
    for (const field of legacy) {
      const created = await api(
        '',
        write({
          workspaceId: identity.workspace,
          instanceId: identity.assignment,
          idempotencyKey: randomUUID(),
          summary: '仅当前 pair 合同可以保存',
          details: null,
          ...field,
        }),
      );
      expect(created.status).toBe(400);
      const corrected = await api(
        '/' + row.id,
        write(
          {
            ...exact(row),
            summary: row.summary,
            details: row.details,
            reason: '本人核对当前 pair',
            ...field,
          },
          'PATCH',
        ),
      );
      expect(corrected.status).toBe(400);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('keeps administrator list/detail on the independently audited scope without owner mutations', async () => {
    const raw = '  管理员读取的详细说明\n原文末尾空白  ';
    const memory = await createPair(
      identity.assignment,
      '管理员查看的一句话',
      raw,
    );
    const denied = await open('admin');
    try {
      await denied.page.getByRole('alert').waitFor();
      expect(
        await denied.page.getByText(memory.summary, { exact: true }).count(),
      ).toBe(0);
    } finally {
      await denied.close();
    }
    const user = (
      await f.db.unsafe('select email from allrice_users where id=$1', [
        identity.user,
      ])
    )[0]!;
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user.email);
    const ui = await open('admin', 'dark', 390);
    try {
      const article = ui.page
        .locator('article')
        .filter({ hasText: memory.summary });
      await article.waitFor();
      await f.db.unsafe(
        'update allrice_employee_assignments set active=false where id=$1',
        [identity.assignment],
      );
      expect((await api('/' + memory.id)).status).not.toBe(200);
      await article.getByRole('button', { name: '查看', exact: true }).click();
      await expect
        .poll(() =>
          ui.page.getByRole('dialog').locator('p').last().textContent(),
        )
        .toBe(raw);
      expect(
        await ui.page
          .getByRole('button', { name: /^(修改|确认|删除|保存|新增)$/ })
          .count(),
      ).toBe(0);
      expect(await ui.page.locator('a[href]').count()).toBe(0);
      const audits = await f.db.unsafe(
        "select resource_type,resource_id,metadata from allrice_audit_events where action='employee_memory.admin_read' and organization_id=$1 and workspace_id=$2 and actor_id=$3 and resource_id in ($4,$5) order by resource_type,resource_id",
        [
          identity.org,
          identity.workspace,
          identity.user,
          identity.assignment,
          memory.id,
        ],
      );
      const auditScope = {
        ownerId: identity.user,
        instanceId: identity.assignment,
        schemaVersion: 2,
      };
      expect(audits).toEqual([
        {
          resource_type: 'employee_instance',
          resource_id: identity.assignment,
          metadata: {
            ...auditScope,
            returnedCount: await ui.page.locator('article').count(),
          },
        },
        {
          resource_type: 'memory',
          resource_id: memory.id,
          metadata: { ...auditScope, returnedCount: 1, memoryId: memory.id },
        },
      ]);
      expect(JSON.stringify(audits)).not.toContain(raw);
      const sourcePath = `/api/v1/admin/organizations/${identity.org}/employee-memories/${memory.id}/source`;
      const sourceResponse = ui.page.waitForResponse(
        (response) => new URL(response.url()).pathname === sourcePath,
      );
      await ui.page.getByRole('button', { name: '来源', exact: true }).click();
      const receipt = await sourceResponse;
      expect(receipt.status()).toBe(200);
      expect(Object.keys(await receipt.json()).sort()).toEqual([
        'capturedAt',
        'sourceLabel',
        'sourceType',
      ]);
      const source = ui.page.getByRole('region', {
        name: '记忆来源',
        exact: true,
      });
      await source.getByText('手动添加', { exact: true }).first().waitFor();
      const sourceAudits = await f.db.unsafe(
        "select actor_id,metadata from allrice_audit_events where action='employee_memory.admin_read' and organization_id=$1 and resource_id=$2",
        [identity.org, memory.id],
      );
      expect(sourceAudits).toHaveLength(2); // Detail plus explicit source read.
      expect(
        sourceAudits.every((audit) => audit.actor_id === identity.user),
      ).toBe(true);
      expect(
        sourceAudits.every(
          (audit) =>
            audit.metadata.ownerId === identity.user &&
            audit.metadata.instanceId === identity.assignment,
        ),
      ).toBe(true);
      expect(JSON.stringify(sourceAudits)).not.toContain(raw);
      expect(
        await ui.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await ui.page.screenshot({
        path: resolve(screenshots, 'admin-read-only.png'),
        fullPage: true,
      });
    } finally {
      await f.db.unsafe(
        'update allrice_employee_assignments set active=true where id=$1',
        [identity.assignment],
      );
      await ui.close();
      vi.unstubAllEnvs();
    }
  });

  it.each([401, 403, 404, 503])(
    'clears all administrator private memory after source %s, retaining detail only for a read-only 5xx retry',
    async (status) => {
      const raw = '来源读取失权时必须一起清掉的完整说明';
      const memory = await createPair(
        identity.assignment,
        '后台来源读取边界 ' + status,
        raw,
      );
      const [user] = await f.db.unsafe(
        'select email from allrice_users where id=$1',
        [identity.user],
      );
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
      const ui = await open('admin');
      const sourcePath = `/api/v1/admin/organizations/${identity.org}/employee-memories/${memory.id}/source`;
      const matcher = (url: URL) => url.pathname === sourcePath;
      try {
        const article = ui.page
          .locator('article')
          .filter({ hasText: memory.summary });
        await article
          .getByRole('button', { name: '查看', exact: true })
          .click();
        await ui.page
          .getByRole('dialog')
          .getByText(raw, { exact: true })
          .waitFor();
        if (status === 401) await ui.page.context().clearCookies();
        else if (status === 403)
          vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', '');
        else if (status === 404)
          expect(
            (await api('/' + memory.id, write(exact(memory), 'DELETE'))).status,
          ).toBe(204);
        else
          await ui.page.route(matcher, (route) =>
            route.fulfill({ status: 503, body: '{}' }),
          );
        const before = mutations.length;
        const response = ui.page.waitForResponse((value) =>
          matcher(new URL(value.url())),
        );
        await ui.page
          .getByRole('button', { name: '来源', exact: true })
          .click();
        expect((await response).status()).toBe(status);
        await ui.page.getByRole('alert').waitFor();
        if (status === 503) {
          expect(await article.count()).toBe(1);
          expect(
            await ui.page
              .getByRole('dialog')
              .getByText(raw, { exact: true })
              .count(),
          ).toBe(1);
          await ui.page.unroute(matcher);
          const source = ui.page.getByRole('region', {
            name: '记忆来源',
            exact: true,
          });
          await source
            .getByRole('button', { name: '重试', exact: true })
            .click();
          await source.locator('dl').waitFor();
        } else {
          expect(await ui.page.locator('article').count()).toBe(0);
          expect(await ui.page.getByRole('dialog').count()).toBe(0);
          expect(
            await ui.page.getByText(memory.summary, { exact: true }).count(),
          ).toBe(0);
          expect(await ui.page.getByText(raw, { exact: true }).count()).toBe(0);
        }
        expect(mutations.length).toBe(before);
      } finally {
        await ui.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([401, 403, 404, 503])(
    'clears cached administrator scope after detail %s and retains lawful context for 5xx',
    async (status) => {
      const raw = '管理员读取后仍须按真实失权边界清理的说明';
      const memory = await createPair(
        identity.assignment,
        '管理员详情读取边界 ' + status,
        raw,
      );
      const user = (
        await f.db.unsafe('select email from allrice_users where id=$1', [
          identity.user,
        ])
      )[0]!;
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user.email);
      const ui = await open('admin');
      const detailPath = `/api/v1/admin/organizations/${identity.org}/employee-memories/${memory.id}`;
      const detailMatcher = (url: URL) => url.pathname === detailPath;
      try {
        const article = ui.page
          .locator('article')
          .filter({ hasText: memory.summary });
        await article.waitFor();
        if (status === 401) await ui.page.context().clearCookies();
        else if (status === 403)
          vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', '');
        else if (status === 404)
          expect(
            (await api('/' + memory.id, write(exact(memory), 'DELETE'))).status,
          ).toBe(204);
        else {
          await article
            .getByRole('button', { name: '查看', exact: true })
            .click();
          await ui.page
            .getByRole('dialog')
            .getByText(raw, { exact: true })
            .waitFor();
          await ui.page
            .getByRole('dialog')
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          // Transport failure injection only; all successful reads use real routes.
          await ui.page.route(detailMatcher, (route) =>
            route.fulfill({ status: 503, body: '{}' }),
          );
        }
        const before = mutations.length;
        const response = ui.page.waitForResponse(
          (value) => new URL(value.url()).pathname === detailPath,
        );
        await article
          .getByRole('button', { name: '查看', exact: true })
          .click();
        expect((await response).status()).toBe(status);
        await ui.page.getByRole('alert').waitFor();
        if (status === 503) {
          expect(await article.count()).toBe(1);
          expect(await ui.page.getByRole('dialog').count()).toBe(1);
          await ui.page.unroute(detailMatcher);
          await ui.page
            .getByRole('dialog')
            .getByRole('button', { name: '重新读取', exact: true })
            .click();
          await ui.page
            .getByRole('dialog')
            .getByText(raw, { exact: true })
            .waitFor();
        } else {
          expect(await ui.page.locator('article').count()).toBe(0);
          expect(await ui.page.getByRole('dialog').count()).toBe(0);
          expect(
            await ui.page.getByText(memory.summary, { exact: true }).count(),
          ).toBe(0);
          expect(await ui.page.getByText(raw, { exact: true }).count()).toBe(0);
        }
        expect(mutations.length).toBe(before);
      } finally {
        await ui.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it('returns to a fresh admin first page on a real version conflict without recycling the stale cursor', async () => {
    const [user] =
      await f.db`select email from allrice_users where id=${identity.user}`;
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
    const [scope] =
      await f.db`select employee_id from allrice_employee_assignments where id=${identity.assignment}`;
    await f.db`insert into allrice_memories(organization_id,workspace_id,owner_id,instance_id,employee_id,content,summary,visibility,source_type,lifecycle_state,trust_level)
      select ${identity.org},${identity.workspace},${identity.user},${identity.assignment},${scope!.employee_id},'归档前'||i,'归档前'||i,'private','user','durable','user_confirmed' from generate_series(1,21)i`;
    const ui = await open('admin');
    try {
      const next = ui.page.getByRole('button', { name: '下一页' });
      await next.waitFor();
      const fresh = await createPair(
        identity.assignment,
        '冲突后首页新条目',
        null,
      );
      const requests: string[] = [];
      ui.page.on('response', (r) => {
        const url = new URL(r.url());
        if (url.pathname.endsWith('/employee-memories'))
          requests.push(
            [
              r.status(),
              url.searchParams.has('pageVersion'),
              url.searchParams.has('activeCursor'),
            ].join('/'),
          );
      });
      await next.click();
      await ui.page.getByText(fresh.summary, { exact: true }).waitFor();
      expect(requests).toEqual(['409/true/true', '200/false/false']);
      expect(
        await ui.page.getByRole('button', { name: '返回首页' }).count(),
      ).toBe(0);
    } finally {
      await ui.close();
      vi.unstubAllEnvs();
    }
  });
  it('keeps historical cards and receipts out of the transcript', async () => {
    const ui = await open('chat');
    try {
      await ui.page.locator('main').waitFor();
      expect(
        await ui.page.getByText(/待确认记忆|这次记忆请求已处理/).count(),
      ).toBe(0);
      expect(
        await ui.page.evaluate(() =>
          performance
            .getEntriesByType('resource')
            .some((e) => e.name.includes('/api/v1/memories')),
        ),
      ).toBe(false);
    } finally {
      await ui.close();
    }
  });
  it('manages a different employee through real HTTP, including revocation, both cursors and a stale clear', async () => {
    const instance = await isolatedInstance();
    const otherBefore = await collection();
    const keep = await createPair(instance, '周报先列风险', '例外：财务周报');
    for (let i = 0; i < 21; i++) await createPair(instance, '记录' + i);
    for (let i = 0; i < 21; i++) await pendingFor(instance, '历史' + i);
    const ui = await open('management', 'light', 390, instance);
    const { page } = ui;
    page.setDefaultTimeout(6000);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    try {
      await button('员工记忆').click();
      await button('加载更多').click();
      const original = page.getByRole('button', { name: /^周报先列风险，/ });
      await original.waitFor();
      expect(await page.locator('article').count()).toBe(43);
      await original.click();
      await page.getByText('例外：财务周报').waitFor();
      await button('来源').click();
      await page.getByText('手动添加', { exact: true }).first().waitFor();
      await button('修改').click();
      await page.getByLabel('一句话', { exact: true }).fill('周报先列进度');
      await button('保存').click();
      const updated = page.getByRole('button', { name: /^周报先列进度，/ });
      await updated.click();
      await button('删除').click();
      expect((await detail(keep.id, instance)).details).toBe('例外：财务周报');
      await button('取消').click();
      await button('删除').click();
      await button('确认删除').click();
      await button('清空员工记忆').waitFor();
      expect(await updated.count()).toBe(0);
      await page.getByPlaceholder('搜索记忆').fill('记录');
      await page
        .getByText('历史0', { exact: true })
        .waitFor({ state: 'hidden' });
      await button('清空员工记忆').click();
      await createPair(instance, '并发添加');
      await button('确认清空').click();
      await page
        .getByText(/记忆已变化/)
        .first()
        .waitFor();
      expect((await collection(instance)).counts.active).toBe(22);
      await button('清空员工记忆').click();
      await button('确认清空').click();
      await page.getByText('没有找到相关记忆').waitFor();
      expect((await collection(instance)).counts).toEqual({
        active: 0,
        pending: 0,
      });
      expect((await collection()).collectionVersion).toBe(
        otherBefore.collectionVersion,
      );
    } finally {
      await ui.close();
    }
  }, 60000);
});
