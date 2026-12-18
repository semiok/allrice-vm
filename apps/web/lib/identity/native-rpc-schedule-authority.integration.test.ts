import { randomUUID } from 'node:crypto';
import { createSession, readPersonAutomationRoster } from '@allrice/database';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as client from '../../../../packages/database/src/core/client.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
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
  let browserSessionId: string;
  const targetWorkspace = randomUUID();
  const targetMembership = randomUUID();
  const targetEmployee = randomUUID();

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
    vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', 'http://127.0.0.1:39139');
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    f = await createRunAuthorityFixture(fixture.db, { configure: false });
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
    const browserSession = await createSession(f.user);
    login.token = browserSession.token;
    browserSessionId = browserSession.id;
  }, 120_000);
  afterEach(async () => {
    vi.unstubAllGlobals();
    if (f)
      await f.db`update allrice_memberships set active=true where id=${targetMembership}`;
  });
  afterAll(async () => {
    login.token = '';
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fixture?.close();
  });

  it.each(['catalog', 'history', 'update', 'delete'])(
    'publishes %s only while the actual target workspace is authorized',
    async (method) => {
      const origin = 'https://allrice.test';
      const rpcId = randomUUID();
      const marker = `schedule-private-${randomUUID()}`;
      const id = `allrice-schedule:${targetEmployee}:task`;
      const sessionId = `allrice-schedule:${targetEmployee}:session`;
      const protectedReply = {
        type: 'server-response',
        rpcId,
        result: { ok: true, value: [{ id, sessionId, prompt: marker }] },
        ...(method === 'catalog' && {
          scheduleDirectory: {
            employees: [{ id: targetEmployee, workspaceId: targetWorkspace }],
            tasks: [{ id, sessionId, employeeId: targetEmployee }],
          },
        }),
      };
      const bytes = new TextEncoder().encode(JSON.stringify(protectedReply));
      let revokeDuringRelay = false;
      const upstream = vi.fn(async (url: URL) => {
        expect(url.pathname + url.search).toBe(
          '/internal/d-entry/native-rpc?carrier=page',
        );
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                // The Worker has returned its successful response. Commit the
                // revocation while Web receives its body and before it can send.
                if (revokeDuringRelay)
                  await f.db`update allrice_memberships set active=false where id=${targetMembership}`;
                controller.enqueue(bytes);
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      vi.stubGlobal('fetch', upstream);
      const read = () =>
        POST(
          new Request(`${origin}/api/v1/d-entry/native-rpc?carrier=page`, {
            method: 'POST',
            headers: {
              origin,
              'x-allrice-organization-id': f.org,
              'x-allrice-workspace-id': f.workspace,
            },
            body: JSON.stringify({
              selection: {
                workspaceId: f.workspace,
                employeeInstanceId: f.assignment,
              },
              scopeId: randomUUID(),
              rpcId,
              endpoint: `schedule/${method}`,
              payload: {
                args:
                  method === 'catalog' ? {} : { request: { id, sessionId } },
              },
            }),
          }),
        );
      const positive = await read();
      expect(positive.status).toBe(200);
      expect(await positive.json()).toEqual(protectedReply);
      revokeDuringRelay = true;
      const revoked = await read();
      expect(revoked.status).toBe(403);
      expect(revoked.headers.get('cache-control')).toBe('private, no-store');
      const body = await revoked.text();
      for (const value of [
        marker,
        targetEmployee,
        'scheduleDirectory',
        'server-response',
      ])
        expect(body).not.toContain(value);
      expect(upstream).toHaveBeenCalledTimes(2);
      const current = await readPersonAutomationRoster(
        { ...f.context, sessionId: browserSessionId },
        new AbortController().signal,
      );
      expect(current.map((employee) => employee.id)).toContain(f.assignment);
      expect(current.map((employee) => employee.id)).not.toContain(
        targetEmployee,
      );
    },
  );
});
