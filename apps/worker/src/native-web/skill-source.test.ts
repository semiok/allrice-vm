import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type * as DatabaseModule from '@allrice/database';
import type { DEntryScopeIssue } from '@allrice/d-entry-principal/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SkillFence from './skill-dispatch-fence.js';

const mocks = vi.hoisted(() => ({
  packEnabled: false,
  snapshotError: undefined as Error | undefined,
  readSnapshot: vi.fn<typeof SkillFence.readSkillDispatchSnapshot>(),
  readActiveOfficialSkills:
    vi.fn<typeof DatabaseModule.readActiveOfficialToolSkills>(),
  readOfficialSkillBody: vi.fn<typeof DatabaseModule.readOfficialSkillBody>(),
  requireDEntryNativeIdentity: vi.fn(),
  subscribeDEntrySkillChanges: vi.fn(),
  observePersonalPackages: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(
    async () => [],
  ),
  platformRows: [] as unknown[],
  readFence: vi.fn(async () => 'fence'),
}));

vi.mock('./skill-dispatch-fence.js', async (original) => ({
  ...(await original<typeof SkillFence>()),
  readSkillDispatchFence: mocks.readFence,
  readSkillDispatchSnapshot: mocks.readSnapshot,
}));

vi.mock('@allrice/database', async (original) => {
  const actual = await original<typeof DatabaseModule>();
  const fakeSql = Object.assign(
    () => {
      const promise = Promise.resolve(mocks.platformRows) as Promise<
        unknown[]
      > & { cancel: () => void };
      promise.cancel = () => {};
      return promise;
    },
    {
      begin: async (_isolation: string, read: (tx: unknown) => unknown) =>
        read(fakeSql),
    },
  );
  return {
    ...actual,
    getDatabase: () => fakeSql,
    withDatabaseShortRead: async (
      signal: AbortSignal,
      read: (tx: unknown, active: AbortSignal) => unknown,
    ) => read(fakeSql, signal),
    readCurrentPersonalSkillCatalog: mocks.observePersonalPackages,
    readActiveOfficialToolSkills: mocks.readActiveOfficialSkills,
    readOfficialSkillBody: mocks.readOfficialSkillBody,
    requireDEntryNativeIdentity: mocks.requireDEntryNativeIdentity,
    subscribeDEntrySkillChanges: mocks.subscribeDEntrySkillChanges,
  };
});

import { nativeWebSkillSource } from './skill-source.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';
const EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444';
const VERSION_ID = '55555555-5555-4555-8555-555555555555';

const identity = {
  organizationId: ORG_ID,
  workspaceId: WORKSPACE_ID,
  personId: PERSON_ID,
  employeeInstanceId: EMPLOYEE_ID,
  employeeVersionId: VERSION_ID,
  employeeRevision: 1,
  threadId: null,
};

function makeContext(): RequestContext {
  return {
    requestId: randomUUID(),
    organizationId: ORG_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: randomUUID(),
    actor: { type: 'user', id: PERSON_ID },
    memberships: [],
    authenticatedAt: '2026-12-12T00:00:00.000Z',
  };
}

const binding = {
  organizationId: ORG_ID,
  personId: PERSON_ID,
  vmId: 'vm-unit-skill-source',
  instanceId: 'inst-unit-skill-source',
  leaseEpoch: 1,
};

const issue: DEntryScopeIssue = {
  scopeId: randomUUID(),
  identity,
  access: 'page',
};

const vm = {
  assertCurrentBinding: vi.fn(async () => {}),
};

beforeEach(() => {
  mocks.packEnabled = false;
  mocks.snapshotError = undefined;
  mocks.readSnapshot.mockReset().mockImplementation(async () => {
    if (mocks.snapshotError) throw mocks.snapshotError;
    return { fence: 'fence', packEnabled: mocks.packEnabled };
  });
  mocks.readActiveOfficialSkills.mockReset().mockResolvedValue({
    skills: [],
    managedNames: new Set<string>(),
    read: vi.fn(),
  });
  mocks.readOfficialSkillBody.mockReset();
  mocks.observePersonalPackages.mockReset().mockResolvedValue([]);
  mocks.requireDEntryNativeIdentity.mockReset().mockResolvedValue(identity);
  mocks.readFence.mockReset().mockResolvedValue('fence');
  vm.assertCurrentBinding.mockReset().mockResolvedValue(undefined);
});

it('serves the bundled web-research skill only while it is in the current session catalog', async () => {
  const { readOfficialSkillSources, readOfficialSkillBody } =
    await vi.importActual<typeof DatabaseModule>('@allrice/database');
  const signal = new AbortController().signal;
  const { skills, read } = await readOfficialSkillSources(signal);
  const source = skills.find(({ name }) => name === 'web-research')!;
  expect(source.tier).toBe('builtin');

  const context = makeContext();
  const catalog = nativeWebSkillSource(context, issue, binding, vm, true)!;
  const lookup = {
    kind: 'body',
    name: source.name,
    revision: 'granted',
  } as const;
  expect(await catalog.read({ kind: 'list' }, signal)).toEqual({
    kind: 'catalog',
    entries: [],
  });
  expect(mocks.requireDEntryNativeIdentity).toHaveBeenCalledTimes(1);
  expect(mocks.readActiveOfficialSkills).toHaveBeenCalledTimes(1);
  expect(mocks.observePersonalPackages).toHaveBeenCalledTimes(1);
  expect(mocks.readSnapshot).toHaveBeenCalledExactlyOnceWith(
    identity,
    signal,
    expect.any(Function),
  );
  expect(mocks.readFence).toHaveBeenCalledExactlyOnceWith(
    identity,
    signal,
    expect.any(Function),
    undefined,
    context.sessionId,
  );
  expect(await catalog.read(lookup, signal)).toEqual({ kind: 'unavailable' });
  expect(mocks.readOfficialSkillBody).not.toHaveBeenCalled();

  mocks.readActiveOfficialSkills.mockResolvedValue({
    skills: [{ source, revision: 'granted' }],
    managedNames: new Set([source.name]),
    read,
  });
  mocks.readOfficialSkillBody.mockImplementation(readOfficialSkillBody);
  expect(await catalog.read({ kind: 'list' }, signal)).toMatchObject({
    kind: 'catalog',
    entries: [{ name: source.name, revision: 'granted', modelInvocable: true }],
  });
  mocks.readSnapshot.mockClear();
  mocks.readFence.mockClear();
  expect(await catalog.read(lookup, signal)).toEqual({
    kind: 'body',
    content: expect.stringContaining('子会话自身的工具和技能目录'),
  });
  expect(mocks.readSnapshot).toHaveBeenCalledExactlyOnceWith(
    identity,
    signal,
    expect.any(Function),
  );
  expect(mocks.readFence).toHaveBeenCalledExactlyOnceWith(
    identity,
    signal,
    expect.any(Function),
    undefined,
    context.sessionId,
  );
  expect(mocks.readActiveOfficialSkills.mock.lastCall?.[4]).toMatchObject({
    name: source.name,
  });
  expect(mocks.observePersonalPackages.mock.lastCall?.[3]).toBe(source.name);
  expect(mocks.readOfficialSkillBody).toHaveBeenCalledTimes(1);
  mocks.readSnapshot.mockResolvedValueOnce({
    fence: 'old',
    packEnabled: false,
  });
  mocks.readFence.mockResolvedValueOnce('new');
  await expect(catalog.read(lookup, signal)).rejects.toMatchObject({
    reason: 'revision_changed',
  });
});

describe('nativeWebSkillSource materials-science pack gating', () => {
  it('exposes zero mat-* skills when pack is disabled or on non-account sessions, exposes all 10 when enabled, and fails closed on transient DB read errors', async () => {
    const signal = new AbortController().signal;
    const context = makeContext();

    // 1. Disabled -> zero mat-* skills leaked.
    const accountSource = nativeWebSkillSource(
      context,
      issue,
      binding,
      vm,
      true,
    )!;
    const disabledCatalog = await accountSource.read({ kind: 'list' }, signal);
    expect(disabledCatalog).toEqual({ kind: 'catalog', entries: [] });

    // 2. Enabled on account -> all 10 mat-* skills exposed and readable with scripts/benchmark.py.
    mocks.packEnabled = true;
    const enabledCatalog = await accountSource.read({ kind: 'list' }, signal);
    expect(enabledCatalog.kind).toBe('catalog');
    if (enabledCatalog.kind !== 'catalog') throw Error('Expected catalog');
    expect(enabledCatalog.entries).toHaveLength(10);
    expect(enabledCatalog.entries.every((e) => e.name.startsWith('mat-'))).toBe(
      true,
    );

    const ase = enabledCatalog.entries.find(
      (e) => e.name === 'mat-ase-structures',
    )!;
    const body = await accountSource.read(
      { kind: 'body', name: ase.name, revision: ase.revision },
      signal,
    );
    expect(body.kind).toBe('body');
    if (body.kind !== 'body') throw Error('Expected body');
    expect(body.content).toContain(
      '/opt/science/materials-crystal/crystal/bin/python',
    );
    expect(body.content).toContain(
      '<skill-resource path="scripts/benchmark.py">',
    );

    // 3. Non-account session -> zero mat-* skills even when packState.enabled === true.
    const nonAccount = nativeWebSkillSource(context, issue, binding, vm)!;
    expect(await nonAccount.read({ kind: 'list' }, signal)).toEqual({
      kind: 'catalog',
      entries: [],
    });

    // 4. Colliding personal skill named "mat-ase-structures" must NOT erase enabled industry skills.
    mocks.observePersonalPackages.mockResolvedValue([
      {
        pin: { id: 'pin-collision' },
        definition: {
          name: 'mat-ase-structures',
          description: 'User personal colliding skill',
          content: '# user colliding body',
          invocation: { userInvocable: true, modelInvocable: true },
        },
        manifest: null,
        employeeAuthored: false,
      },
    ]);
    const collisionCatalog = await accountSource.read({ kind: 'list' }, signal);
    expect(collisionCatalog.kind).toBe('catalog');
    if (collisionCatalog.kind !== 'catalog') throw Error('Expected catalog');
    expect(collisionCatalog.entries).toHaveLength(10);
    expect(
      collisionCatalog.entries.find((e) => e.name === 'mat-ase-structures')
        ?.revision,
    ).toBe(ase.revision);
    expect(mocks.readSnapshot).toHaveBeenCalledTimes(5);
    for (const call of mocks.readSnapshot.mock.calls) {
      expect(call).toEqual([identity, signal, expect.any(Function)]);
    }
    expect(mocks.readFence).toHaveBeenCalledTimes(5);
    for (const call of mocks.readFence.mock.calls) {
      expect(call).toEqual([
        identity,
        signal,
        expect.any(Function),
        undefined,
        context.sessionId,
      ]);
    }

    // When pack is disabled, the personal skill with the same name is NOT blocked.
    mocks.packEnabled = false;
    const disabledWithPersonal = await accountSource.read(
      { kind: 'list' },
      signal,
    );
    expect(disabledWithPersonal.kind).toBe('catalog');
    if (disabledWithPersonal.kind === 'catalog') {
      expect(disabledWithPersonal.entries.map((e) => e.name)).toEqual([
        'mat-ase-structures',
      ]);
    }
    mocks.observePersonalPackages.mockResolvedValue([]);

    // 5. Transient PG error MUST reject (fail closed) rather than silently returning an empty catalog!
    mocks.packEnabled = true;
    mocks.snapshotError = new Error('transient pg read timeout');
    await expect(accountSource.read({ kind: 'list' }, signal)).rejects.toThrow(
      'transient pg read timeout',
    );
  });
});
