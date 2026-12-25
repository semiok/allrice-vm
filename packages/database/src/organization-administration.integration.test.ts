import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import * as client from './core/client.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  login,
  readAccountDisabledLogin,
  revokeSession,
  changePassword,
} from './identity.ts';
import {
  createManagedOrganization,
  getManagedOrganization,
  listManagedOrganizations,
  updateManagedOrganization,
  importOrganizationPeople,
  listOrganizationPeople,
  updateOrganizationPerson,
  resetOrganizationPassword,
  setOrganizationAccountStatus,
} from './organization-administration.ts';
import type { RequestContext } from '@allrice/contracts';

import { publishCurrentDEntryLogins } from './d-entry-authority.ts';
import {
  readOrganizationFeishuApp,
  updateOrganizationFeishuApp,
} from './mcp-services/organization-app-administration.ts';
import {
  lockFeishuApp,
  organizationFeishuSecretAAD,
  readOrganizationFeishuSettings,
} from './mcp-services/organization-apps.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';
import { encryptionKey, unseal } from './mcp-credentials.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
integration('MET-161 company and employee account administration', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>,
    admin: RequestContext;
  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    const p = await ensureBootstrapPortalPrincipal({
      organizationSlug: 'allrice-platform',
      organizationName: 'Platform',
      workspaceSlug: 'default',
      workspaceName: 'Default',
      email: 'fixture-admin@example.test',
      displayName: 'Admin',
      role: 'member',
    });
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', p.user.email);
    admin = (await authenticateSession(
      (await createSession(p.user.id)).token,
    ))!;
  }, 120000);
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) await fixture.close();
  });
  async function company() {
    return createManagedOrganization(admin, {
      name: `公司-${randomUUID()}`,
      businessContext: '文创行业',
    });
  }
  async function employee(organizationId: string) {
    const username = `employee-${randomUUID()}`;
    const result = await importOrganizationPeople(admin, organizationId, {
      people: [
        {
          username,
          displayName: '小雪',
          jobTitle: '财务',
          responsibilities: '对账',
        },
      ],
    });
    return { ...result.created[0]!, username };
  }
  it('creates a company with a default workspace and regular accounts without email or per-person domains', async () => {
    const c = await company(),
      e = await employee(c.organizationId);
    const view = await getManagedOrganization(admin, c.organizationId);
    expect(view.organization).toMatchObject({
      defaultWorkspaceId: c.defaultWorkspaceId,
      peopleCount: 1,
      businessContext: '文创行业',
    });
    expect(view.organization.workspaces).toHaveLength(1);
    const [p] = (await listOrganizationPeople(admin, c.organizationId)).people;
    expect(p).toMatchObject({
      email: null,
      displayName: '小雪',
      jobTitle: '财务',
      status: 'active',
    });
    const signed = await login({
      username: e.username,
      password: `${e.username}@123`,
    });
    const context = (await authenticateSession(signed.session.token))!;
    expect(context.organizationId).toBe(c.organizationId);
    expect(context.memberships).toEqual([
      expect.objectContaining({ role: 'member', workspaceId: null }),
    ]);
    expect(
      (await listManagedOrganizations(admin)).organizations.some(
        (o) => o.slug === 'allrice-platform',
      ),
    ).toBe(false);
    await updateManagedOrganization(admin, c.organizationId, {
      name: '新公司名称',
      businessContext: '新背景',
      expectedRevision: 1,
    });
    await expect(
      updateManagedOrganization(admin, c.organizationId, {
        name: '过期名称',
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject({ code: 'organization_conflict' });
    expect(
      (await getManagedOrganization(admin, c.organizationId)).organization
        .revision,
    ).toBe(2);
  });
  it('imports atomically, rejects duplicate case-insensitive names, and never resets an existing password', async () => {
    const c = await company(),
      e = await employee(c.organizationId),
      another = `employee-${randomUUID()}`;
    await resetOrganizationPassword(admin, c.organizationId, e.userId, {
      password: 'private-password',
    });
    await expect(
      importOrganizationPeople(admin, c.organizationId, {
        people: [
          { username: another, displayName: '新增员工' },
          { username: e.username.toUpperCase(), displayName: '冲突员工' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'username_taken' });
    expect(
      await fixture.db`select id from allrice_users where username=${another}`,
    ).toHaveLength(0);
    expect(
      (await login({ username: e.username, password: 'private-password' })).user
        .id,
    ).toBe(e.userId);
    await expect(
      importOrganizationPeople(admin, c.organizationId, {
        people: [{ username: 'admin', displayName: '管理员' }],
      }),
    ).rejects.toMatchObject({ code: 'reserved_username' });
    await expect(
      importOrganizationPeople(admin, c.organizationId, {
        people: [{ username: another, displayName: '管理员', role: 'admin' }],
      }),
    ).rejects.toThrow();
  });
  it('stores names, jobs and responsibilities per company and detects stale profile edits without changing password or user ID', async () => {
    const a = await company(),
      b = await company(),
      e = await employee(a.organizationId);
    await fixture.db`insert into allrice_memberships(organization_id,user_id,role,active) values(${b.organizationId},${e.userId},'member',true)`;
    const p = (await listOrganizationPeople(admin, a.organizationId))
      .people[0]!;
    await updateOrganizationPerson(admin, a.organizationId, e.userId, {
      username: e.username,
      displayName: '李财务',
      jobTitle: '财务经理',
      responsibilities: '预算管理',
      expectedVersion: p.version,
    });
    const other = (await listOrganizationPeople(admin, b.organizationId))
      .people[0]!;
    expect(other).toMatchObject({
      displayName: '小雪',
      jobTitle: '',
      responsibilities: '',
    });
    await expect(
      updateOrganizationPerson(admin, a.organizationId, e.userId, {
        username: e.username,
        displayName: '旧编辑',
        expectedVersion: p.version,
      }),
    ).rejects.toMatchObject({ code: 'account_conflict' });
    expect(
      (
        await listOrganizationPeople(admin, a.organizationId, {
          search: '财务经理',
        })
      ).people[0]?.userId,
    ).toBe(e.userId);
    expect(
      (await login({ username: e.username, password: `${e.username}@123` }))
        .user.id,
    ).toBe(e.userId);
  });
  it('resets and disables accounts without deleting history or reviving old sessions on re-enable', async () => {
    const c = await company(),
      e = await employee(c.organizationId);
    const old = await login({
      username: e.username,
      password: `${e.username}@123`,
    });
    await resetOrganizationPassword(admin, c.organizationId, e.userId, {
      password: 'changed-password',
    });
    expect(await authenticateSession(old.session.token)).toBeNull();
    await expect(
      login({ username: e.username, password: `${e.username}@123` }),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    const active = await login({
      username: e.username,
      password: 'changed-password',
    });
    const loggedOut = await createSession(e.userId);
    await revokeSession(loggedOut.token);
    const expired = await createSession(e.userId);
    await fixture.db`update allrice_sessions
      set created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day'
      where id=${expired.id}`;
    const before = (await listOrganizationPeople(admin, c.organizationId))
      .people[0]!;
    const disabled = await setOrganizationAccountStatus(
      admin,
      c.organizationId,
      e.userId,
      { active: false, expectedVersion: before.version },
    );
    expect(await authenticateSession(active.session.token)).toBeNull();
    expect(
      await readAccountDisabledLogin({ token: active.session.token }),
    ).toBe(active.session.id);
    for (const token of [old.session.token, loggedOut.token, expired.token])
      expect(await readAccountDisabledLogin({ token })).toBeUndefined();
    await expect(
      login({ username: e.username, password: 'changed-password' }),
    ).rejects.toMatchObject({ code: 'account_disabled' });
    for (const username of [e.username, 'missing-employee']) {
      await expect(
        login({ username, password: 'wrong-password' }),
      ).rejects.toMatchObject({ code: 'authentication_failed' });
    }
    await setOrganizationAccountStatus(admin, c.organizationId, e.userId, {
      active: true,
      expectedVersion: disabled.person.version,
    });
    expect(await authenticateSession(active.session.token)).toBeNull();
    expect(
      (await login({ username: e.username, password: 'changed-password' })).user
        .id,
    ).toBe(e.userId);
    const events =
      await fixture.db`select metadata from allrice_audit_events where resource_id=${e.userId}`;
    expect(events.length).toBeGreaterThan(2);
    expect(JSON.stringify(events)).not.toMatch(/@123|changed-password|scrypt/);
  });
  it.each([false, true])(
    'drains an account across organizations and retains coverage after a timeout (%s)',
    async (timeout) => {
      const a = await company(),
        b = await company();
      const e = await employee(a.organizationId),
        other = await employee(b.organizationId);
      const login = await createSession(e.userId);
      const otherLogin = await createSession(other.userId);
      const unfinished = randomUUID();
      await fixture.db`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
       vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
      values(${unfinished},${b.organizationId},${b.defaultWorkspaceId},${e.userId},
        ${randomUUID()},${randomUUID()},${randomUUID()},${randomUUID()},1,${randomUUID()},'job','session')`;
      const [before] = (await listOrganizationPeople(admin, a.organizationId))
        .people;
      const answer = setOrganizationAccountStatus(
        admin,
        a.organizationId,
        e.userId,
        {
          active: false,
          expectedVersion: before!.version,
        },
      );
      const prematureCommit = answer.then(() => {
        throw Error('Account status committed before its writer joined');
      });
      void prematureCommit.catch(() => {});
      try {
        await Promise.race([
          prematureCommit,
          vi.waitFor(
            async () => {
              const scopes =
                await fixture.db`select organization_id from allrice_d_entry_a2_revocation_freezes
            where scope_kind='member' and subject_id=${e.userId} order by organization_id`;
              expect(
                scopes.map(({ organization_id }) => organization_id),
              ).toEqual([a.organizationId, b.organizationId].sort());
            },
            { timeout: 1_500, interval: 20 },
          ),
        ]);
        expect(await authenticateSession(login.token)).not.toBeNull();
        if (timeout)
          await expect(answer).rejects.toBeInstanceOf(EmployeeAccessBusyError);
        await fixture.db`update allrice_d_entry_a2_write_operations
        set finished_at=clock_timestamp(),completion_kind='guest-joined' where operation_id=${unfinished}`;
        const result = timeout
          ? setOrganizationAccountStatus(admin, a.organizationId, e.userId, {
              active: false,
              expectedVersion: before!.version,
            })
          : answer;
        await expect(result).resolves.toMatchObject({
          person: { status: 'disabled' },
        });
        const delivered: string[] = [];
        await publishCurrentDEntryLogins(
          [
            { personId: e.userId, loginSessionId: login.id },
            { personId: other.userId, loginSessionId: otherLogin.id },
          ],
          AbortSignal.timeout(1_500),
          (current) => delivered.push(...current),
        );
        expect(delivered).toEqual([otherLogin.id]);
        expect(
          await fixture.db`select * from allrice_d_entry_a2_revocation_freezes where subject_id=${e.userId}`,
        ).toHaveLength(0);
      } finally {
        await answer.catch(() => {});
      }
    },
  );

  it('rechecks the issuer after acquiring the account lock before freezing any sessions', async () => {
    const c = await company();
    const e = await employee(c.organizationId);
    const login = await createSession(e.userId);
    const issuer = await createSession(admin.actor.id);
    const stale = (await authenticateSession(issuer.token))!;
    const before = (
      await listOrganizationPeople(admin, c.organizationId)
    ).people.find((person) => person.userId === e.userId)!;
    let writerReady!: () => void;
    let readReached!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      writerReady = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      readReached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const db = fixture.db;
    const targetLock = db.begin(async (tx) => {
      await tx`select id from allrice_users where id=${e.userId} for update`;
      writerReady();
      await released;
    });
    void targetLock.catch(() => {});
    const debug = db.options.debug;
    let update: ReturnType<typeof setOrganizationAccountStatus> | undefined;
    try {
      await Promise.race([locked, targetLock]);
      db.options.debug = (_, query) => {
        if (query === 'select id from allrice_users where id=$1 for update')
          readReached();
      };
      update = setOrganizationAccountStatus(stale, c.organizationId, e.userId, {
        active: false,
        expectedVersion: before.version,
      });
      void update.catch(() => {});
      await Promise.race([reached, update]);
      await revokeSession(issuer.token);
      releaseLock();
      await expect(update).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await authenticateSession(login.token)).not.toBeNull();
      await expect(
        readAccountDisabledLogin({ token: login.token }),
      ).resolves.toBeUndefined();
    } finally {
      db.options.debug = debug;
      releaseLock();
      await targetLock.catch(() => {});
      await update?.catch(() => {});
    }
  });

  it('uses one PG connection and a fixed account freeze budget across 0/1/8/50 sessions and memberships', async () => {
    const companyId = (await company()).organizationId;
    const db = fixture.db;
    await db`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
       vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
      select gen_random_uuid(),${companyId},gen_random_uuid(),gen_random_uuid(),
        gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid(),
        'budget-job','budget-session' from generate_series(1,4096)`;
    await db`analyze allrice_d_entry_a2_write_operations`;
    await db`insert into allrice_d_entry_a2_revocation_freezes
      (organization_id,scope_kind,subject_id,cutoff,retry_until)
      select ${companyId},'member',gen_random_uuid(),1,clock_timestamp() from generate_series(1,4096)`;
    await db`analyze allrice_d_entry_a2_revocation_freezes`;
    await db`insert into allrice_sessions(user_id,token_hash,expires_at)
      select ${admin.actor.id},replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''),
        now()+interval '1 day' from generate_series(1,4096)`;
    await db`analyze allrice_sessions`;
    const counts: number[] = [];
    const elapsedMs: number[] = [];
    let productionQuery!: {
      query: string;
      params: Parameters<typeof db.unsafe>[1];
    };
    let sessionPlan: unknown;
    for (const size of [0, 1, 8, 50]) {
      const target = await employee(companyId);
      await db`with extra as (
        insert into allrice_organizations (slug,name)
        select 'ops-budget-'||gen_random_uuid()::text,'Scope fixture' from generate_series(1,${size}::int)
        returning id
      )
      insert into allrice_memberships(organization_id,user_id,role,active)
      select id,${target.userId},'member',true from extra`;
      await db`insert into allrice_sessions(user_id,token_hash,expires_at)
        select ${target.userId},replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''), now()+interval '1 day'
        from generate_series(1,${size}::int)`;
      const before = (
        await listOrganizationPeople(admin, companyId)
      ).people.find((person) => person.userId === target.userId)!;
      if (size === 50) {
        await db`analyze allrice_sessions`;
        sessionPlan = await db`explain (analyze,buffers,format json)
          select id from allrice_sessions where user_id=${target.userId} and revoked_at is null
          order by id for no key update`;
      }
      const debug = db.options.debug;
      const connections = new Set<number>();
      let count = 0;
      const started = performance.now();
      db.options.debug = (connection, query, params) => {
        count++;
        connections.add(connection);
        if (
          query.includes(
            'union select organization_id from allrice_d_entry_a2_write_operations',
          )
        )
          productionQuery = { query, params };
      };
      try {
        await setOrganizationAccountStatus(admin, companyId, target.userId, {
          active: false,
          expectedVersion: before.version,
        });
      } finally {
        db.options.debug = debug;
      }
      counts.push(count);
      elapsedMs.push(Math.round(performance.now() - started));
      expect(connections.size).toBe(1);
      const [marked] = await db<
        { marked: number }[]
      >`select count(*)::int as marked from allrice_sessions
        where user_id=${target.userId} and revocation_reason='account_disabled'`;
      expect(marked?.marked).toBe(size);
    }
    expect(counts).toEqual(Array(4).fill(counts[0]));
    expect(JSON.stringify(sessionPlan)).toContain(
      'allrice_sessions_user_unrevoked',
    );
    const plan = await db.unsafe<[{ 'QUERY PLAN': unknown }]>(
      'explain (analyze,buffers,format json) ' + productionQuery.query,
      productionQuery.params,
    );
    expect(JSON.stringify(plan)).toContain(
      'allrice_d_entry_a2_write_account_open',
    );
    expect(JSON.stringify(plan)).toContain(
      'allrice_d_entry_a2_account_freeze_subject',
    );
    console.info('[account-freeze] PostgreSQL sample', {
      sizes: [0, 1, 8, 50],
      counts,
      elapsedMs,
      openWriteRows: 4096,
      unrevokedSessionRows: 4096,
      accountFreezeRows: 4096,
    });
  });

  it('stores a scoped Feishu envelope and invalidates earlier OAuth bindings on rotation and toggles', async () => {
    const a = await company(),
      b = await company(),
      e = await employee(a.organizationId);
    const credentialsKey = '29'.repeat(32);
    const adminOptions = {
      credentialsKey,
      signal: AbortSignal.timeout(8_000),
      verifyCredentials: vi.fn(async () => undefined),
    };
    const save = (
      expectedRevision: number,
      appSecret: string,
      verifyCredentials = adminOptions.verifyCredentials,
    ) =>
      updateOrganizationFeishuApp(
        admin,
        a.organizationId.toUpperCase(),
        {
          action: 'credentials',
          expectedRevision,
          appId: 'cli_opscompany',
          appSecret,
        },
        { ...adminOptions, verifyCredentials },
      );
    const toggle = (
      expectedRevision: number,
      enabled: boolean,
      key = credentialsKey,
    ) =>
      updateOrganizationFeishuApp(
        admin,
        a.organizationId,
        {
          action: 'enabled',
          expectedRevision,
          enabled,
        },
        { ...adminOptions, credentialsKey: key },
      );
    const member = (await authenticateSession(
      (await createSession(e.userId)).token,
    ))!;
    await expect(
      readOrganizationFeishuApp(member, b.organizationId),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      updateOrganizationFeishuApp(
        member,
        a.organizationId,
        {
          action: 'credentials',
          appId: 'cli_opscompany',
          appSecret: 'fixture-first-secret',
          expectedRevision: 0,
        },
        adminOptions,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(adminOptions.verifyCredentials).not.toHaveBeenCalled();
    await expect(save(0, 'fixture-first-secret')).resolves.toEqual({
      appId: 'cli_opscompany',
      enabled: false,
      revision: 1,
    });
    await expect(toggle(1, true)).resolves.toMatchObject({
      enabled: true,
      revision: 2,
    });
    const binding = { appId: 'cli_opscompany', revision: 2 };
    await fixture.db.begin(async (tx) =>
      lockFeishuApp(tx, a.organizationId, binding),
    );
    const raw = (
      await readOrganizationFeishuSettings(fixture.db, a.organizationId)
    ).app!;
    expect(JSON.stringify(raw)).not.toContain('fixture-first-secret');
    expect(
      unseal(
        raw.encrypted_app_secret,
        encryptionKey(credentialsKey),
        organizationFeishuSecretAAD(
          a.organizationId,
          binding.appId,
          raw.revision,
        ),
        true,
      ),
    ).toBe('fixture-first-secret');
    await expect(
      readOrganizationFeishuApp(admin, b.organizationId),
    ).resolves.toEqual({ appId: null, enabled: false, revision: 0 });
    let validationStarted!: () => void;
    let finishVerification!: () => void;
    const validating = new Promise<void>((resolve) => {
      validationStarted = resolve;
    });
    const verified = new Promise<void>((resolve) => {
      finishVerification = resolve;
    });
    const rotation = save(
      2,
      'old-rotation-secret',
      vi.fn(async () => {
        validationStarted();
        await verified;
      }),
    );
    void rotation.catch(() => {});
    await validating;
    try {
      await expect(toggle(2, false, '')).resolves.toMatchObject({
        enabled: false,
        revision: 3,
      });
      await expect(
        fixture.db.begin(async (tx) =>
          lockFeishuApp(tx, a.organizationId, binding),
        ),
      ).rejects.toMatchObject({ code: 'MCP_PROVIDER_NOT_CONFIGURED' });
      await expect(toggle(2, true)).rejects.toMatchObject({
        code: 'FEISHU_APP_CHANGED',
      });
    } finally {
      finishVerification();
    }
    await expect(rotation).rejects.toMatchObject({
      code: 'FEISHU_APP_CHANGED',
    });
    await expect(
      fixture.db.begin(async (tx) =>
        lockFeishuApp(tx, a.organizationId, binding),
      ),
    ).rejects.toMatchObject({ code: 'MCP_PROVIDER_NOT_CONFIGURED' });
    await expect(toggle(3, true)).resolves.toMatchObject({
      enabled: true,
      revision: 4,
    });
    await expect(save(4, 'fixture-rotated-secret')).resolves.toEqual({
      appId: 'cli_opscompany',
      enabled: true,
      revision: 5,
    });
    expect(
      JSON.stringify(
        await fixture.db`select metadata from allrice_audit_events where organization_id=${a.organizationId}`,
      ),
    ).not.toMatch(
      /fixture-first-secret|fixture-rotated-secret|old-rotation-secret/,
    );
  });
  it('creates per-account defaults, changes short credentials, and resets using the current account name', async () => {
    const c = await company();
    await importOrganizationPeople(admin, c.organizationId, {
      people: [
        { username: ' LI ', displayName: '小李' },
        { username: 'Snow', displayName: '小雪' },
        {
          username: 'custom',
          displayName: '自定义',
          password: 'custom-password',
        },
      ],
    });
    const li = (
      await listOrganizationPeople(admin, c.organizationId)
    ).people.find((p) => p.username === 'li')!;
    const signed = await login({ username: 'LI', password: 'li@123' });
    expect(signed.user.id).toBe(li.userId);
    expect(
      (await login({ username: 'snow', password: 'snow@123' })).user.username,
    ).toBe('snow');
    expect(
      (await login({ username: 'custom', password: 'custom-password' })).user
        .username,
    ).toBe('custom');
    await expect(
      login({ username: 'snow', password: 'admin@321' }),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    await changePassword((await authenticateSession(signed.session.token))!, {
      currentPassword: 'li@123',
      newPassword: 'employee-changed-password',
    });
    const changed = await login({
      username: 'li',
      password: 'employee-changed-password',
    });
    await resetOrganizationPassword(admin, c.organizationId, li.userId, {});
    expect(await authenticateSession(changed.session.token)).toBeNull();
    await expect(
      login({ username: 'li', password: 'employee-changed-password' }),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    expect((await login({ username: 'li', password: 'li@123' })).user.id).toBe(
      li.userId,
    );
    const current = (
      await listOrganizationPeople(admin, c.organizationId)
    ).people.find((p) => p.userId === li.userId)!;
    await updateOrganizationPerson(admin, c.organizationId, li.userId, {
      username: 'Lu',
      displayName: '小卢',
      expectedVersion: current.version,
    });
    // Editing the account alone preserves its credential; resetting then uses its new name.
    const renamed = await login({ username: 'lu', password: 'li@123' });
    await resetOrganizationPassword(admin, c.organizationId, li.userId, {});
    expect(await authenticateSession(renamed.session.token)).toBeNull();
    await expect(
      login({ username: 'lu', password: 'li@123' }),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    expect((await login({ username: 'lu', password: 'lu@123' })).user.id).toBe(
      li.userId,
    );
    const events =
      await fixture.db`select metadata from allrice_audit_events where resource_id=${li.userId}`;
    expect(JSON.stringify(events)).not.toMatch(
      /@123|employee-changed-password|scrypt/,
    );
  });
  it('requires current platform authority for all management and protects the platform account', async () => {
    const c = await company(),
      e = await employee(c.organizationId);
    const user = (await authenticateSession(
      (await login({ username: e.username, password: `${e.username}@123` }))
        .session.token,
    ))!;
    await expect(
      createManagedOrganization(user, { name: '越权公司' }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      importOrganizationPeople(user, c.organizationId, {
        people: [{ username: 'new-user', displayName: '越权员工' }],
      }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      resetOrganizationPassword(user, c.organizationId, e.userId, {}),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await fixture.db`insert into allrice_memberships(organization_id,user_id,role,active) values(${c.organizationId},${admin.actor.id},'member',true)`;
    await expect(
      resetOrganizationPassword(admin, c.organizationId, admin.actor.id, {}),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const b = await company();
    await expect(
      resetOrganizationPassword(admin, b.organizationId, e.userId, {}),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
