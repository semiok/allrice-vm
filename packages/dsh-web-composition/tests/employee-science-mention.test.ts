import type { Context } from '@deepseek-ai/cordis';
import type {
  InputTriggerCandidate,
  InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots';
import {
  MATERIALS_SCIENCE_PACK_ID,
  decodeScienceMention,
  materialsSciencePackRelease,
  type IndustryPackVolumeHealth,
  type MeIndustryPacksResponse,
} from '@allrice/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from '../src/employee-account-workbench';
import {
  bindEmployeeScienceMention,
  scienceMentionFolder,
  scienceMentionPath,
  scienceMentionSourceName,
} from '../src/employee-science-mention';
import {
  invalidateIndustryPackCache,
  readScopedIndustryPacks,
  switchIndustryPackScope,
} from '../src/employee-science-pack-http';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WS_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const LOGIN_ID = '44444444-4444-4444-8444-444444444444';
const EMP_A = '55555555-5555-4555-8555-555555555555';
const EMP_B = '66666666-6666-4666-8666-666666666666';
const SESSION_A = 'native-session-a' as SessionIdOf;
const SESSION_B = 'native-session-b' as SessionIdOf;

function makeResponse(
  options: {
    enabledA?: boolean;
    enabledB?: boolean;
    volumeHealth?: IndustryPackVolumeHealth;
    orgEnabled?: boolean;
  } = {},
): MeIndustryPacksResponse {
  const {
    enabledA = true,
    enabledB = false,
    volumeHealth = 'mounted',
    orgEnabled = true,
  } = options;
  return {
    organizationId: ORG_ID,
    workspaceId: WS_ID,
    viewerId: USER_ID,
    packs: orgEnabled
      ? [
          {
            packId: MATERIALS_SCIENCE_PACK_ID,
            displayName: materialsSciencePackRelease.displayName,
            shortName: materialsSciencePackRelease.shortName,
            description: materialsSciencePackRelease.description,
            contentVersion: materialsSciencePackRelease.contentVersion,
            contractVersion: materialsSciencePackRelease.contractVersion,
            releaseDigest: materialsSciencePackRelease.releaseDigest,
            memoryTierMiB: 4096,
            revision: 1,
            volumeHealth,
            volumes: [...materialsSciencePackRelease.volumes],
            catalog: materialsSciencePackRelease.catalog,
            employees: [
              {
                instanceId: EMP_A,
                enabled: enabledA,
                optedOut: !enabledA,
                bindingRevision: enabledA ? null : 1,
                revokedAt: enabledA ? null : '2026-12-11T00:00:00.000Z',
              },
              {
                instanceId: EMP_B,
                enabled: enabledB,
                optedOut: !enabledB,
                bindingRevision: enabledB ? null : 1,
                revokedAt: enabledB ? null : '2026-12-11T00:00:00.000Z',
              },
            ],
            canManage: true,
          },
        ]
      : [],
  };
}

function makeView(
  employeeInstanceId: string,
  nativeSessionId: string,
): EmployeeAccountActiveRoot {
  return {
    signal: new AbortController().signal,
    root: {
      signal: new AbortController().signal,
      target: {
        organizationId: ORG_ID,
        workspaceId: WS_ID,
        personId: USER_ID,
        employeeInstanceId,
        threadId: '77777777-7777-4777-8777-777777777777',
        nativeSessionId,
      },
    } as EmployeeAccountActiveRoot['root'],
  };
}

function setupMentionFixture(
  fetchImpl: typeof globalThis.fetch,
  initialView: EmployeeAccountActiveRoot,
) {
  let currentView: EmployeeAccountActiveRoot | null = initialView;
  let mountedSession: SessionIdOf = initialView.root.target
    .nativeSessionId as SessionIdOf;
  const selectionListeners = new Set<() => void>();
  const directoryListeners = new Set<() => void>();
  const cleanups: Array<() => void> = [];
  let registered: InputTriggerSource | undefined;
  let userTextRule:
    | {
        id: string;
        match(
          text: string,
          from: number,
        ):
          | {
              id: string;
              start: number;
              end: number;
              data: { text: string; display: string };
            }
          | undefined;
      }
    | undefined;
  const notifications: Array<{
    sessionId: string;
    level: 'info' | 'error';
    text: string;
  }> = [];

  vi.stubGlobal('fetch', fetchImpl);

  const selection: EmployeeAccountSelection = {
    getSnapshot: () => currentView,
    subscribe: (listener) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
  };

  const readAuthority = new AbortController().signal;
  const workbench = {
    principal: { organizationId: ORG_ID, personId: USER_ID },
    signal: new AbortController().signal,
    loginSessionId: LOGIN_ID,
    subscribeDirectory: (listener: () => void) => {
      directoryListeners.add(listener);
      return () => directoryListeners.delete(listener);
    },
    queryReadAuthority: () => readAuthority,
  } as unknown as EmployeeAccountWorkbenchPort;

  const native = {
    sessions: {
      binding(sessionId: string) {
        return { ctx: sessionId };
      },
    },
    conversation: {
      input: {
        for(sessionId: string) {
          return {
            notify(level: 'info' | 'error', text: string) {
              notifications.push({ sessionId, level, text });
            },
          };
        },
      },
    },
    uiConversation: {
      userText: {
        register(rule: NonNullable<typeof userTextRule>) {
          userTextRule = rule;
          return () => {
            if (userTextRule === rule) userTextRule = undefined;
          };
        },
      },
    },
    inputTriggers: {
      registerSource(source: InputTriggerSource) {
        registered = source;
        return () => {
          registered = undefined;
        };
      },
    },
    sidebarRight: {
      mounted: {
        getSnapshot: () => mountedSession,
      },
    },
    effect(fn: () => () => void) {
      cleanups.push(fn());
    },
  };

  const ctx = {
    inject(_deps: string[], fn: (scope: typeof native) => void) {
      fn(native);
    },
  } as unknown as Context;

  bindEmployeeScienceMention(ctx, workbench, selection);

  return {
    source: () => registered!,
    userTextRule: () => userTextRule,
    notifications,
    switchView(next: EmployeeAccountActiveRoot | null) {
      currentView = next;
      if (next)
        mountedSession = next.root.target.nativeSessionId as SessionIdOf;
      for (const listener of selectionListeners) listener();
    },
    dispose() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

beforeEach(() => {
  switchIndustryPackScope(null);
  invalidateIndustryPackCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  switchIndustryPackScope(null);
  invalidateIndustryPackCache();
});

describe('employee-science-mention & readScopedIndustryPacks', () => {
  it('exposes @材料科研 at peer level, drills down, and fuzzy-searches @LAMMPS/@pymatgen/@MACE at 0ms without extra fetches', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify(makeResponse())),
    );
    const viewA = makeView(EMP_A, SESSION_A);
    const fx = setupMentionFixture(fetchMock, viewA);
    const source = fx.source();
    expect(source.name).toBe(scienceMentionSourceName);
    expect(source.order).toBe(0.5);

    const signal = new AbortController().signal;
    const root = await source.candidates(
      { sessionId: SESSION_A },
      { query: '', position: 'inline', drilled: false, signal },
    );
    expect(root).toHaveLength(1);
    expect(root[0]).toMatchObject({
      name: scienceMentionFolder,
      drill: true,
      icon: 'folder',
    });

    // Picking the folder drills into @材料科研/ without submitting.
    const drillPick = source.onPick({
      candidate: root[0]!,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, text: '@' },
    });
    expect(drillPick).toEqual({
      text: `@${scienceMentionPath}`,
      continue: true,
    });

    const fetchesAfterWarm = fetchMock.mock.calls.length;

    // Drilling into @材料科研/ returns 4 categories with 0 additional fetches.
    const categories = await source.candidates(
      { sessionId: SESSION_A },
      {
        query: scienceMentionPath,
        position: 'inline',
        drilled: true,
        signal,
      },
    );
    expect(categories.map((c) => c.name)).toEqual([
      '软件与环境',
      '参考数据集',
      '机器学习势模型',
      '专用技能与示例任务',
    ]);
    expect(
      source.header?.(
        { sessionId: SESSION_A },
        { query: scienceMentionPath, drilled: true },
      ),
    ).toEqual([
      expect.objectContaining({ label: '全部' }),
      expect.objectContaining({ label: '材料科研', current: true }),
    ]);

    // Root-level 0ms fuzzy searches: @LAMMPS, @pymatgen, @MACE.
    for (const term of ['LAMMPS', 'pymatgen', 'MACE']) {
      const hits = await source.candidates(
        { sessionId: SESSION_A },
        { query: term, position: 'inline', drilled: false, signal },
      );
      expect(hits.length).toBeGreaterThan(0);
      expect(
        hits.some((h) => h.name.toLowerCase().includes(term.toLowerCase())),
      ).toBe(true);
    }
    // Zero extra network calls during all local fuzzy searches!
    expect(fetchMock.mock.calls.length).toBe(fetchesAfterWarm);

    // Picking a software item inserts a structured reference chip with codec serialization.
    const lammpsHits = await source.candidates(
      { sessionId: SESSION_A },
      { query: 'LAMMPS', position: 'inline', drilled: false, signal },
    );
    const lammpsSoftware = lammpsHits.find((item) =>
      item.name.startsWith('LAMMPS'),
    )!;
    const chipPick = source.onPick({
      candidate: lammpsSoftware,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, text: '@LAMMPS' },
    });
    expect(chipPick).toMatchObject({
      insert: {
        source: scienceMentionSourceName,
        appearance: 'file',
        label: '材料科研:LAMMPS@stable_22Jul2025',
      },
    });
    const insertedRef = (chipPick as { insert: { ref: string } }).insert.ref;
    const serialized = await source.codec!.serialize(insertedRef, signal);
    const decoded = decodeScienceMention(serialized.trim());
    expect(decoded).toMatchObject({
      packId: MATERIALS_SCIENCE_PACK_ID,
      itemKind: 'software',
      itemId: 'lammps',
    });

    // Picking an example fills draft text ONLY (no submit flag, no continue).
    const lammpsExample = lammpsHits.find((item) =>
      item.name.includes('MAT05'),
    )!;
    const draftPick = source.onPick({
      candidate: lammpsExample,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, text: '@LAMMPS' },
    }) as { text?: string; continue?: boolean };
    expect(draftPick.text).toContain('LAMMPS');
    expect(draftPick.continue).toBeUndefined();

    fx.dispose();
  });

  it('fills preparation drafts only for pending examples and keeps skills and models as references', async () => {
    const fx = setupMentionFixture(
      vi.fn(async () => new Response(JSON.stringify(makeResponse()))),
      makeView(EMP_A, SESSION_A),
    );
    const source = fx.source();
    const signal = new AbortController().signal;
    const { catalog, releaseDigest } = materialsSciencePackRelease;
    async function pick(item: { id: string; summary: string }) {
      const entries = await source.candidates(
        { sessionId: SESSION_A },
        { query: item.id, position: 'inline', drilled: false, signal },
      );
      const candidate = entries.find(
        (entry) => entry.description === item.summary,
      );
      expect(candidate).toBeDefined();
      return source.onPick({
        candidate: candidate!,
        session: { sessionId: SESSION_A },
        position: 'inline',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 1, text: '@' },
      });
    }
    async function checkReference(
      item: { id: string; summary: string },
      itemKind: 'skill' | 'model',
    ) {
      const selection = await pick(item);
      expect(selection).toHaveProperty('insert');
      const ref = (selection as { insert: { ref: string } }).insert.ref;
      const text = await source.codec!.serialize(ref, signal);
      expect(decodeScienceMention(text.trim())).toMatchObject({
        itemId: item.id,
        itemKind,
        releaseDigest,
      });
    }
    try {
      for (const id of [
        'example-mat01-qe',
        'example-mat05-lammps',
        'example-mat08-mlip',
      ]) {
        const example = catalog.examples.find((item) => item.id === id)!;
        const skill = catalog.skills.find(
          (item) => item.id === example.skillId,
        )!;
        expect(await pick(example)).toEqual({ text: skill.exampleTask });
        await checkReference(skill, 'skill');
      }
      for (const id of ['chgnet', 'mattersim-1m']) {
        await checkReference(
          catalog.models.find((item) => item.id === id)!,
          'model',
        );
      }
    } finally {
      fx.dispose();
    }
  });

  it('uses one fresh grant for the concurrent references in a send and reads again after revocation', async () => {
    const fetch = vi.fn(async () =>
      Response.json(makeResponse({ enabledA: true })),
    );
    const fixture = setupMentionFixture(fetch, makeView(EMP_A, SESSION_A));
    try {
      const source = fixture.source();
      const querySignal = new AbortController().signal;
      const refs = [];
      for (const query of ['LAMMPS', 'pymatgen']) {
        const candidates = await source.candidates(
          { sessionId: SESSION_A },
          {
            query,
            position: 'inline',
            drilled: false,
            signal: querySignal,
          },
        );
        const selected = source.onPick({
          candidate: candidates.find((item) =>
            item.name.toLowerCase().includes(query.toLowerCase()),
          )!,
          session: { sessionId: SESSION_A },
          position: 'inline',
          via: 'menu',
          action: 'pick',
          span: { start: 0, end: 1, text: '@' },
        }) as { insert: { ref: string } };
        refs.push(selected.insert.ref);
      }
      fetch.mockClear();
      const send = (signal: AbortSignal) =>
        Promise.all(refs.map((ref) => source.codec!.serialize(ref, signal)));
      const serialized = await send(new AbortController().signal);
      expect(
        serialized.map(
          (fragment) => decodeScienceMention(fragment.trim())?.itemKind,
        ),
      ).toEqual(['software', 'software']);
      expect(fetch).toHaveBeenCalledTimes(1);
      const separateSends = await Promise.all([
        send(new AbortController().signal),
        send(new AbortController().signal),
      ]);
      expect(separateSends).toEqual([serialized, serialized]);
      expect(fetch).toHaveBeenCalledTimes(3);

      const staleA = Promise.withResolvers<Response>();
      const delayedC = Promise.withResolvers<Response>();
      fetch
        .mockReturnValueOnce(staleA.promise)
        .mockResolvedValueOnce(Response.json(makeResponse({ enabledA: false })))
        .mockReturnValueOnce(delayedC.promise);
      const first = send(new AbortController().signal);
      const revoked = send(new AbortController().signal);
      const last = send(new AbortController().signal);
      const outcomes = Promise.allSettled([first, revoked, last]);
      await expect(revoked).rejects.toThrow('当前员工已停用材料科研行业包');
      staleA.resolve(Response.json(makeResponse({ enabledA: true })));
      delayedC.resolve(Response.json(makeResponse({ enabledA: true })));
      expect((await outcomes).map(({ status }) => status)).toEqual([
        'rejected',
        'rejected',
        'rejected',
      ]);
      expect(fetch).toHaveBeenCalledTimes(6);
      await expect(send(new AbortController().signal)).resolves.toEqual(
        serialized,
      );
      expect(fetch).toHaveBeenCalledTimes(7);
    } finally {
      fixture.dispose();
    }
  });

  it('hides @材料科研 completely for opted-out employee B and rejects late serialize after opt-out', async () => {
    let payload = makeResponse({ enabledA: true, enabledB: false });
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify(payload)),
    );
    const viewA = makeView(EMP_A, SESSION_A);
    const viewB = makeView(EMP_B, SESSION_B);
    const fx = setupMentionFixture(fetchMock, viewA);
    const source = fx.source();
    const signal = new AbortController().signal;

    // Employee A picks LAMMPS chip while enabled.
    const hitsA = await source.candidates(
      { sessionId: SESSION_A },
      { query: 'LAMMPS', position: 'inline', drilled: false, signal },
    );
    const chipRef = (
      source.onPick({
        candidate: hitsA[0]!,
        session: { sessionId: SESSION_A },
        position: 'inline',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 7, text: '@LAMMPS' },
      }) as { insert: { ref: string } }
    ).insert.ref;

    // Switch to opted-out Employee B -> @ menu returns [].
    fx.switchView(viewB);
    const hitsB = await source.candidates(
      { sessionId: SESSION_B },
      { query: '', position: 'inline', drilled: false, signal },
    );
    expect(hitsB).toEqual([]);

    // Switch back to Employee A, who was just opted out server-side -> serialize rejects fail-closed!
    payload = makeResponse({ enabledA: false, enabledB: false });
    fx.switchView(viewA);
    await expect(source.codec!.serialize(chipRef, signal)).rejects.toThrow();

    fx.dispose();
  });

  it('fails closed on degraded_missing_disk for local-volume items while keeping host-proxy usable', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify(
            makeResponse({
              enabledA: true,
              volumeHealth: 'degraded_missing_disk',
            }),
          ),
        ),
    );
    const fx = setupMentionFixture(fetchMock, makeView(EMP_A, SESSION_A));
    const source = fx.source();
    const signal = new AbortController().signal;

    const lammps = await source.candidates(
      { sessionId: SESSION_A },
      { query: 'LAMMPS', position: 'inline', drilled: false, signal },
    );
    expect(lammps[0]?.hint).toBe('环境盘未就绪');
    const refused = source.onPick({
      candidate: lammps[0]!,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, text: '@LAMMPS' },
    });
    expect(refused).toBeUndefined();

    // Host-proxy dataset (Materials Project API) does not depend on local disk.
    const mp = await source.candidates(
      { sessionId: SESSION_A },
      {
        query: 'Materials Project',
        position: 'inline',
        drilled: false,
        signal,
      },
    );
    const mpCandidate: InputTriggerCandidate | undefined = mp.find((item) =>
      item.name.includes('Materials Project'),
    );
    expect(mpCandidate).toBeDefined();
    expect(mpCandidate?.hint).not.toBe('环境盘未就绪');
    const allowed = source.onPick({
      candidate: mpCandidate!,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 18, text: '@Materials Project' },
    });
    expect(allowed).toMatchObject({
      insert: { source: scienceMentionSourceName },
    });

    fx.dispose();
  });

  it('immediately clears readScopedIndustryPacks cache on 401/403/404 and scope switch', async () => {
    const scopeA = {
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      personId: USER_ID,
      employeeInstanceId: EMP_A,
      loginSessionId: LOGIN_ID,
    };
    const scopeB = { ...scopeA, employeeInstanceId: EMP_B };
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(makeResponse())))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(makeResponse())));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    await readScopedIndustryPacks(scopeA, signal);
    // Second read in same scope hits cache (still 1 fetch).
    await readScopedIndustryPacks(scopeA, signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switching employee clears cache and fetches fresh (which returns 403 -> clears domain).
    await expect(readScopedIndustryPacks(scopeB, signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Re-reading scopeA must NOT return stale cached data after 403 cleared scope!
    await readScopedIndustryPacks(scopeA, signal);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('starts a fresh fetch when an in-flight read is aborted and immediately remounted (StrictMode race)', async () => {
    const scopeA = {
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      personId: USER_ID,
      employeeInstanceId: EMP_A,
      loginSessionId: LOGIN_ID,
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>((_url, init) => {
      const fetchSignal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        if (fetchSignal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        fetchSignal?.addEventListener('abort', onAbort, { once: true });
        queueMicrotask(() => {
          if (!fetchSignal?.aborted) {
            fetchSignal?.removeEventListener('abort', onAbort);
            resolve(new Response(JSON.stringify(makeResponse())));
          }
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const mount1 = new AbortController();
    const firstRead = readScopedIndustryPacks(scopeA, mount1.signal);
    // Synchronously abort mount 1 and immediately start mount 2 before microtasks flush.
    mount1.abort();
    const mount2 = new AbortController();
    const secondRead = readScopedIndustryPacks(scopeA, mount2.signal);

    await expect(firstRead).rejects.toThrow();
    const result = await secondRead;
    expect(result.packs).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('registers uiConversation.userText, guards header() on opt-out, notifies on degraded pick, and rejects in-place opt-out serialization', async () => {
    let payload = makeResponse({
      enabledA: true,
      enabledB: false,
      volumeHealth: 'mounted',
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(JSON.stringify(payload), { status: 200 });
    });
    const fx = setupMentionFixture(fetchMock, makeView(EMP_A, SESSION_A));
    const source = fx.source();
    const signal = new AbortController().signal;

    // Warm Employee A & verify header() returns crumbs when authorized.
    const lammpsList = await source.candidates(
      { sessionId: SESSION_A },
      { query: 'LAMMPS', position: 'inline', drilled: false, signal },
    );
    const lammps = lammpsList.find((item) => item.name.includes('LAMMPS'));
    expect(lammps).toBeDefined();
    const authorizedHeader = source.header?.(
      { sessionId: SESSION_A },
      { query: scienceMentionPath, quoted: false },
    );
    expect(authorizedHeader?.map((c) => c.label)).toEqual(['全部', '材料科研']);

    // Pick LAMMPS & verify codec.serialize + userText.match render clean @label.
    const picked = source.onPick({
      candidate: lammps!,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, text: '@LAMMPS' },
    }) as { insert: { ref: string; label: string } };
    const serialized = await source.codec!.serialize(picked.insert.ref, signal);
    const rule = fx.userTextRule();
    expect(rule).toBeDefined();
    const matched = rule!.match(`请运行 ${serialized.trim()} 计算`, 0);
    expect(matched?.data.display).toBe(`@${picked.insert.label}`);

    // In-place opt-out (NO switchView!) must fail closed on serialize.
    payload = makeResponse({
      enabledA: false,
      enabledB: false,
      volumeHealth: 'mounted',
    });
    await expect(
      source.codec!.serialize(picked.insert.ref, signal),
    ).rejects.toThrow();

    // After switching to opted-out Employee B, header() returns undefined (no stray crumbs).
    fx.switchView(makeView(EMP_B, SESSION_B));
    await source.candidates(
      { sessionId: SESSION_B },
      { query: '', position: 'inline', drilled: false, signal },
    );
    expect(
      source.header?.(
        { sessionId: SESSION_B },
        { query: scienceMentionPath, quoted: false },
      ),
    ).toBeUndefined();

    // Degraded disk pick notifies user via uiConversation.input.for(sessionId).notify('error', ...).
    payload = makeResponse({
      enabledA: true,
      enabledB: false,
      volumeHealth: 'degraded_missing_disk',
    });
    fx.switchView(makeView(EMP_A, SESSION_A));
    const degradedList = await source.candidates(
      { sessionId: SESSION_A },
      { query: 'LAMMPS', position: 'inline', drilled: false, signal },
    );
    const degradedLammps = degradedList.find((item) =>
      item.name.includes('LAMMPS'),
    );
    expect(degradedLammps).toBeDefined();
    const blockedResult = source.onPick({
      candidate: degradedLammps!,
      session: { sessionId: SESSION_A },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, text: '@LAMMPS' },
    });
    expect(blockedResult).toBeUndefined();
    expect(fx.notifications).toHaveLength(1);
    expect(fx.notifications[0]).toMatchObject({
      sessionId: SESSION_A,
      level: 'error',
    });

    // Tampered documentId payload is refused in BOTH onPick and codec.serialize.
    const tamperedRef = JSON.stringify({
      ...JSON.parse(picked.insert.ref),
      documentId: 'other-document-id',
    });
    expect(
      source.onPick({
        candidate: { ...lammps!, value: tamperedRef },
        session: { sessionId: SESSION_A },
        position: 'inline',
        via: 'menu',
        action: 'pick',
        span: { start: 0, end: 7, text: '@LAMMPS' },
      }),
    ).toBeUndefined();
    await expect(
      source.codec!.serialize(tamperedRef, signal),
    ).rejects.toThrow();

    fx.dispose();
  });

  it('lets concurrent bypassCache and normal reads both resolve without aborting while keeping newest cache value (R2-P1-1)', async () => {
    const scopeA = {
      organizationId: ORG_ID,
      workspaceId: WS_ID,
      personId: USER_ID,
      employeeInstanceId: EMP_A,
      loginSessionId: LOGIN_ID,
    };
    let resolveFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;
    const firstPromise = new Promise<Response>((r) => {
      resolveFirst = r;
    });
    const secondPromise = new Promise<Response>((r) => {
      resolveSecond = r;
    });
    const olderResp = makeResponse({ enabledA: true, enabledB: false });
    const newerResp = makeResponse({ enabledA: true, enabledB: true });

    let call = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => {
      call += 1;
      if (call === 1) return firstPromise;
      if (call === 2) return secondPromise;
      return Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 401,
          headers: { 'x-allrice-panel-access-loss': 'login' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    // Launch non-bypass read (e.g. warm/candidates), then concurrent bypassCache read (e.g. Vocational/serialize).
    const read1 = readScopedIndustryPacks(scopeA, signal);
    const read2 = readScopedIndustryPacks(scopeA, signal, {
      bypassCache: true,
    });

    // Newer read settles FIRST, older read settles SECOND: neither aborts, and cache retains newerResp.
    resolveSecond(new Response(JSON.stringify(newerResp)));
    const result2 = await read2;
    resolveFirst(new Response(JSON.stringify(olderResp)));
    const result1 = await read1;

    expect(
      result2.packs[0]!.employees.find((e) => e.instanceId === EMP_B)?.enabled,
    ).toBe(true);
    expect(
      result1.packs[0]!.employees.find((e) => e.instanceId === EMP_B)?.enabled,
    ).toBe(false);

    // Cached read must return newerResp (NOT overwritten by slower olderResp) without extra fetch!
    const cached = await readScopedIndustryPacks(scopeA, signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      cached.packs[0]!.employees.find((e) => e.instanceId === EMP_B)?.enabled,
    ).toBe(true);

    // 401 + x-allrice-panel-access-loss immediately clears cache on bypassCache refresh.
    await expect(
      readScopedIndustryPacks(scopeA, signal, { bypassCache: true }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
