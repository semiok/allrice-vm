import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import {
  DEntryDelegationToolInputSchema,
  DEntryDelegationToolName,
  employeeSkillAuthorRef,
  employeeSkillAuthorTool,
} from '@allrice/contracts';
import { createScope } from '@deepseek-ai/dsh-scope';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, {
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt, {
  joinContextSections,
} from '@deepseek-ai/dsh-system-prompt';
import {
  GatewayLlmAdapter,
  type GatewayModelInput,
} from '@allrice/model-gateway';
import ToolRuntime, {
  defineTool,
  type ToolDefinition,
} from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import Storage from '@deepseek-ai/dsh-storage';
import * as domainPlugin from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  createAccountAntCollab,
  createAccountAntCollabPreferenceStore,
  isAccountAntCollabTool,
  openAccountAntCollabPreferences,
  type AntCollabPreference,
  type AntCollabStore,
} from './account-ant-collab.js';
import {
  createAccountSubagentAuthority,
  installAccountEmployeeToolGuard,
} from './account-employee-tool-guard.js';
import {
  createAccountVocationalTools,
  nativeDelegationIssuer,
  setAccountAntCollabStatus,
} from './account-guest-control.js';
import { teamReturnPreferenceMatches } from './account-team-return-authority.js';
import { vocationalTools } from '../person-vm/production-vocational-tools.js';
import { AsyncLocalStorage } from 'node:async_hooks';

it('imports rc.2 session preferences once using employee workspace membership and grant epochs', async () => {
  const composition = createRequire(
    new URL(
      '../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const dsh = createRequire(
    composition.resolve('@deepseek-ai/dsh/package.json'),
  );
  const jsonPlugin = await import(
    pathToFileURL(dsh.resolve('@deepseek-ai/dsh-storage-json')).href
  );
  const root = await mkdtemp(join(tmpdir(), 'allrice-account-team-store-'));
  const ctx = new Context();
  try {
    await ctx.plugin(Storage);
    await ctx.plugin(jsonPlugin, { root });
    await ctx.plugin(domainPlugin, { backend: 'json' });
    const epoch = randomUUID();
    const conflict = randomUUID();
    const unmapped = randomUUID();
    const workspaces = [
      {
        id: 'a',
        sessionIds: ['a-old', 'a-equal', 'a-with-history', 'a-untouched'],
      },
      { id: 'b', sessionIds: ['b-old', 'b-off'] },
      { id: 'c', sessionIds: ['c-off'] },
      { id: 'd', sessionIds: ['d-new'] },
    ];
    ctx.provide('workspaceRegistry', { list: () => workspaces });
    ctx.provide('agents', { get: () => undefined });
    const first = await ctx.storageDomain.open({
      name: 'allrice_ant_collab',
      version: 1,
      tables: {
        sessions: {
          valueSchema: z.strictObject({
            enabled: z.boolean(),
            revision: z.int().nonnegative(),
            grantEpoch: z.uuid().optional(),
          }),
        },
      },
    });
    const legacy = first.table('sessions');
    await legacy.put('a-old', {
      enabled: true,
      revision: 8,
      grantEpoch: epoch,
    });
    await legacy.put('a-equal', {
      enabled: true,
      revision: 8,
      grantEpoch: epoch,
    });
    await legacy.put('a-with-history', {
      enabled: true,
      revision: 6,
      grantEpoch: epoch,
    });
    await legacy.put('c-off', { enabled: false, revision: 9 });
    await legacy.put('b-old', {
      enabled: true,
      revision: 2,
      grantEpoch: conflict,
    });
    await legacy.put('b-off', { enabled: false, revision: 4 });
    await legacy.put('a-untouched', { enabled: true, revision: 1 });
    await legacy.put('missing', {
      enabled: true,
      revision: 2,
      grantEpoch: unmapped,
    });
    await first.close();

    const imported = createAccountAntCollabPreferenceStore(ctx, z);
    const startup = vi
      .spyOn(ctx.storageDomain, 'open')
      .mockRejectedValueOnce(Error('startup unavailable'));
    const signal = new AbortController().signal;
    const ant = createAccountAntCollab(ctx, () => undefined, imported, {
      signal,
      readGrant: async () => epoch,
    });
    try {
      await expect(imported.ensureAvailable()).rejects.toThrow(
        'startup unavailable',
      );
      expect(imported.available()).toBe(false);
      const a = await ant.readReturnPreference('a-old', epoch, signal);
      const sibling = await ant.readReturnPreference(
        'a-with-history',
        epoch,
        signal,
      );
      expect(a).toEqual({ enabled: true, revision: 10, legacyRevision: 8 });
      expect(sibling).toEqual({
        enabled: true,
        revision: 10,
        legacyRevision: 6,
      });
      expect(teamReturnPreferenceMatches(a, 8)).toBe(true);
      expect(teamReturnPreferenceMatches(sibling, 6)).toBe(true);
      expect(teamReturnPreferenceMatches(sibling, 8)).toBe(false);
      expect(teamReturnPreferenceMatches(a, 6)).toBe(false);
      expect(ant.read('a-old', epoch, true)).toEqual({
        enabled: true,
        revision: 10,
      });
    } finally {
      startup.mockRestore();
    }
    expect(imported.get(epoch)).toMatchObject({ enabled: true, revision: 10 });
    expect(imported.get(conflict)).toMatchObject({
      enabled: false,
      revision: 10,
    });
    const conflicted = await ant.readReturnPreference(
      'b-old',
      conflict,
      signal,
    );
    expect(teamReturnPreferenceMatches(conflicted, 2)).toBe(true);
    expect(teamReturnPreferenceMatches(conflicted, 10)).toBe(false);
    expect(
      teamReturnPreferenceMatches(
        await ant.readReturnPreference('b-off', conflict, signal),
        2,
      ),
    ).toBe(false);
    expect(
      teamReturnPreferenceMatches(
        await ant.readReturnPreference('b-old', unmapped, signal),
        2,
      ),
    ).toBe(false);
    expect(imported.get(unmapped)).toEqual({ enabled: false, revision: 9 });
    expect(imported.hasEnabled('a-equal')).toBe(true);
    expect(imported.hasEnabled('c-off')).toBe(false);
    expect(imported.hasEnabled('a-old', epoch)).toBe(false);
    const closedOnly = randomUUID();
    expect(imported.get(closedOnly)).toEqual({ enabled: false, revision: 9 });
    await expect(
      imported.compareAndSet('c-off', closedOnly, 0, {
        enabled: true,
        revision: 1,
      }),
    ).rejects.toThrow('ANT_COLLAB_REVISION_CHANGED');
    await imported.compareAndSet('c-off', closedOnly, 9, {
      enabled: true,
      revision: 10,
    });
    function loseWriteAfterRename() {
      const table = ctx.storageDomain
        .get('allrice_ant_collab')!
        .table('employees');
      return vi
        .spyOn(table, 'put')
        .mockImplementationOnce(async (key, value) => {
          // Exercise the real native JSON backend for the following write. The
          // disk holds the replacement while its current handler still has the
          // old in-memory document, as after a directory fsync fault in rc.2.
          const file = join(root, 'allrice_ant_collab.json');
          const document = JSON.parse(await readFile(file, 'utf8'));
          document.tables.employees[key] = value;
          await writeFile(file, JSON.stringify(document));
          throw Error('write acknowledgement lost');
        });
    }
    const closed = loseWriteAfterRename();
    try {
      await expect(
        imported.compareAndSet('a-old', epoch, 10, {
          enabled: false,
          revision: 11,
        }),
      ).rejects.toThrow('write acknowledgement lost');
    } finally {
      closed.mockRestore();
    }
    const open = vi
      .spyOn(ctx.storageDomain, 'open')
      .mockRejectedValueOnce(Error('temporary storage fault'));
    try {
      expect(imported.isUnconfirmed(epoch)).toBe(true);
      await expect(imported.reconcile(epoch)).rejects.toThrow(
        'temporary storage fault',
      );
      expect(imported.get(closedOnly)).toMatchObject({
        enabled: true,
        revision: 10,
      });
      // A different employee queues a write before A has reconciled.
      await imported.compareAndSet('c-off', closedOnly, 10, {
        enabled: false,
        revision: 11,
      });
      await imported.reconcile(epoch);
      expect(imported.get(epoch)).toMatchObject({
        enabled: false,
        revision: 11,
      });
      await imported.compareAndSet('a-old', epoch, 11, {
        enabled: true,
        revision: 12,
      });
      const reopenedA = await ant.readReturnPreference('a-old', epoch, signal);
      expect(reopenedA).toEqual({ enabled: true, revision: 12 });
      expect(teamReturnPreferenceMatches(reopenedA, 8)).toBe(false);
      expect(imported.isUnconfirmed(epoch)).toBe(false);
    } finally {
      open.mockRestore();
    }

    const newGrant = randomUUID();
    expect(imported.hasEnabled('d-new')).toBe(false);
    const opening = loseWriteAfterRename();
    try {
      await expect(
        imported.compareAndSet('d-new', newGrant, 9, {
          enabled: true,
          revision: 10,
        }),
      ).rejects.toThrow('write acknowledgement lost');
      expect(imported.get(newGrant)).toBeUndefined();
      expect(imported.hasEnabled('d-new')).toBe(true);
      await imported.reconcile(newGrant);
      expect(imported.get(newGrant)).toMatchObject({
        enabled: true,
        revision: 10,
      });
    } finally {
      opening.mockRestore();
      await ant.close();
      await imported.close();
    }
    workspaces[1] = { id: 'b', sessionIds: ['b-old'] };
    const reopened = createAccountAntCollabPreferenceStore(ctx, z);
    await reopened.ensureAvailable();
    expect(reopened.get(conflict)).toMatchObject({
      enabled: false,
      revision: 10,
    });
    expect(reopened.legacyRevision('b-old', conflict)).toBe(2);
    await reopened.compareAndSet('b-old', conflict, 10, {
      enabled: true,
      revision: 11,
    });
    expect(reopened.legacyRevision('b-old', conflict)).toBeUndefined();
    expect(reopened.get(epoch)).toMatchObject({ enabled: true, revision: 12 });
    expect(reopened.legacyRevision('a-old', epoch)).toBeUndefined();
    await reopened.close();
    const preserved = await openAccountAntCollabPreferences(ctx, z);
    expect(preserved.table('sessions').get('a-old')).toEqual({
      enabled: true,
      revision: 8,
      grantEpoch: epoch,
    });
    await preserved.close();
  } finally {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

type Teams = Context['agentTeams'];

function fixture() {
  const { ctx, control } = teamFixture();
  return control(ctx);
}

function teamFixture() {
  const ctx = new Context();
  const a = { id: 'lead-a' } as Agent;
  const b = { id: 'lead-b' } as Agent;
  const sibling = { id: 'lead-a-sibling' } as Agent;
  const live = new Set([a, b, sibling]);
  const views: Teams[] = [];
  const scopes: Context[] = [];
  ctx.provide('agents', { list: () => [...live] });
  const byAgent = new Map<Agent, object>();
  ctx.provide('tools', {
    get: (name: string, agent: Agent) =>
      name === 'spawn_teammate' ? byAgent.get(agent) : undefined,
  });
  const finish = vi.fn(async () => {});
  const assertExecution = vi.fn(
    async (_agent: Agent, _lead: Agent, signal: AbortSignal) => ({
      signal,
      finish,
    }),
  );
  const spawnTeammate = vi.fn(async () => ({ member: 'spawned' }));
  const sendMessage = vi.fn(async () => ({ messageId: 'native-receipt' }));
  const tryMembership = vi.fn((agent: Agent) =>
    live.has(agent) ? { root: agent, role: 'lead' } : undefined,
  );
  ctx.provide('agentTeams', {
    tryMembership,
    spawnTeammate,
    sendMessage,
    listMembers: () => [{ id: 'child', name: 'child' }],
    waitForChange(_agent: Agent, _timeout: number, signal: AbortSignal) {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    },
  });
  function control(owner: Context) {
    const records = new Map<
      string,
      NonNullable<ReturnType<AntCollabStore['get']>>
    >();
    const compareAndSet = vi.fn(
      async (
        _root: string,
        id: string,
        expected: number,
        value: AntCollabPreference,
      ) => {
        if ((records.get(id)?.revision ?? 0) !== expected) throw Error('CAS');
        records.set(id, value);
      },
    );
    const reconcile = vi.fn<(id: string) => Promise<void>>(async () => {});
    const ensureAvailable = vi.fn(async () => {});
    const generation = new AbortController();
    const epoch = randomUUID();
    const otherEpoch = randomUUID();
    const readGrant = vi.fn<
      (id: string, signal: AbortSignal) => Promise<string | null>
    >(async (id) => (id === b.id ? otherEpoch : epoch));
    const service = createAccountAntCollab(
      owner,
      {
        inject: ['agentTeams'],
        apply(scope: Context) {
          views.push(scope.agentTeams);
          scopes.push(scope);
          const registered = new Map<Agent, object>();
          for (const agent of live) {
            if (!scope.agentTeams.tryMembership(agent)) continue;
            const definition = {};
            registered.set(agent, definition);
            byAgent.set(agent, definition);
          }
          return () => {
            for (const [agent, definition] of registered) {
              if (byAgent.get(agent) === definition) byAgent.delete(agent);
            }
          };
        },
      },
      {
        get: (id) => records.get(id),
        hasEnabled: (_root, except) =>
          [...records].some(
            ([epoch, value]) => epoch !== except && value.enabled,
          ),
        available: () => true,
        ensureAvailable,
        isUnconfirmed: () => false,
        compareAndSet,
        reconcile,
      },
      { assertExecution, readGrant, signal: generation.signal },
    );
    const signals = {
      spawn: {
        name: 'child',
        description: 'Fixture',
        prompt: [],
        provider: 'spawn',
        context: 'fresh' as const,
        signal: new AbortController().signal,
      },
      relay: {
        target: 'child',
        content: [],
        signal: new AbortController().signal,
      },
    };
    return {
      a,
      b,
      sibling,
      assertExecution,
      readGrant,
      epoch,
      otherEpoch,
      finish,
      byAgent,
      compareAndSet,
      reconcile,
      ensureAvailable,
      records,
      generation,
      service,
      sendMessage,
      spawnTeammate,
      tryMembership,
      views,
      scopes,
      signals,
      live,
    };
  }
  return { ctx, control };
}

describe('scoped native Ant Collaboration composition', () => {
  it('keeps required Host services intact while independent team mounts are removed', async () => {
    const { ctx, control } = teamFixture();
    const originalTeams = ctx.agentTeams;
    let owner!: Context;
    await ctx.plugin({
      inject: ['agentTeams', 'agents', 'tools'],
      apply(scope) {
        owner = scope;
      },
    });
    const f = control(owner);
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      await f.service.set(f.b.id, { enabled: true, revision: 0 }, f.otherEpoch);
      expect(f.views).toHaveLength(2);
      expect(f.views[0]!.tryMembership(f.b)).toBeUndefined();
      expect(f.views[1]!.tryMembership(f.a)).toBeUndefined();
      const toolsA = f.scopes[0]!.fiber;
      const toolsB = f.scopes[1]!.fiber;
      const providerA = toolsA.parent.fiber;
      const providerB = toolsB.parent.fiber;

      await f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch);
      expect(owner.agentTeams.tryMembership(f.a)?.root.id).toBe(f.a.id);
      expect(owner.tools.get).toBeTypeOf('function');
      expect(toolsA.uid).toBeNull();
      expect(providerA.uid).toBeNull();
      expect(toolsB.uid).not.toBeNull();
      expect(providerB.uid).not.toBeNull();
      expect(f.byAgent.has(f.a)).toBe(false);
      expect(f.service.definition(f.b, 'spawn_teammate')).toBeDefined();

      await f.service.set(
        f.b.id,
        { enabled: false, revision: 1 },
        f.otherEpoch,
      );
      expect(owner.agentTeams.listMembers(f.b)).toEqual(
        originalTeams.listMembers(f.b),
      );
      await f.service.set(f.a.id, { enabled: true, revision: 2 }, f.epoch);
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeDefined();
    } finally {
      await f.service.close();
      await ctx.fiber.dispose();
    }
  });

  it('withdraws tools from the old root and starts disabled in the new grant', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const restored = await f.service.liveDefinitions(
        f.a,
        f.generation.signal,
      );
      expect(restored?.has('spawn_teammate')).toBe(true);

      // A pending native wait joins as soon as the model-side permission check
      // sees withdrawal. A missing grant must not affect another employee.
      await f.service.set(f.b.id, { enabled: true, revision: 0 }, f.otherEpoch);
      const wait = f.views[0]!.waitForChange(f.a, 60_000, f.generation.signal);
      const outcome = expect(wait).rejects.toMatchObject({
        name: 'AbortError',
      });
      f.readGrant.mockImplementation(async (id) =>
        id === f.a.id ? null : f.otherEpoch,
      );
      await expect(
        f.service.liveDefinitions(f.a, f.generation.signal),
      ).resolves.toBeUndefined();
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
      expect(f.service.definition(f.b, 'spawn_teammate')).toBeDefined();
      await outcome;

      const fresh = randomUUID();
      f.readGrant.mockResolvedValue(fresh);
      await f.service.restore(f.a.id);
      expect(f.service.read(f.a.id, fresh, true)).toEqual({
        enabled: false,
        revision: 0,
      });
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 1 }, f.epoch),
      ).rejects.toThrow();
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, fresh);
      expect(f.service.read(f.a.id)).toEqual({ enabled: true, revision: 1 });
    } finally {
      await f.service.close();
    }
  });

  it('leaves the normal prompt usable after a manual enable during cold-restore recovery', async () => {
    const f = fixture();
    try {
      f.records.set(f.epoch, { enabled: true, revision: 1 });
      expect(f.service.read(f.a.id, f.epoch)).toEqual({
        enabled: false,
        revision: 1,
      });
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: true,
        revision: 1,
      });
      expect(f.service.read(f.a.id, randomUUID(), true)).toEqual({
        enabled: false,
        revision: 0,
      });
      f.readGrant.mockRejectedValueOnce(Error('Authority unavailable'));
      await f.service.restore(f.a.id);
      await f.service.set(f.a.id, { enabled: true, revision: 1 }, f.epoch);
      f.readGrant.mockRejectedValue(Error('Authority unavailable'));
      await expect(
        f.service.restoreAfterReadFailure(f.a, f.generation.signal),
      ).resolves.toBe(false);
      await expect(
        f.service.liveDefinitions(f.a, f.generation.signal),
      ).resolves.toBeUndefined();
    } finally {
      await f.service.close();
    }
  });

  it('defaults off, delegates only the exact enabled root and restores ordinary composition on close', async () => {
    const f = fixture();
    try {
      expect(f.service.read(f.a.id)).toEqual({ enabled: false, revision: 0 });
      expect(f.views).toHaveLength(0);
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
      ).resolves.toEqual({ enabled: true, revision: 1 });
      const [scope] = f.views;
      expect(scope!.tryMembership(f.a)?.root).toBe(f.a);
      expect(scope!.tryMembership(f.b)).toBeUndefined();
      await expect(
        scope!.spawnTeammate(f.b, f.signals.spawn),
      ).rejects.toThrow();
      await expect(
        f.service.executeTool(
          f.b,
          'spawn_teammate',
          f.signals.spawn.signal,
          async () => {},
        ),
      ).rejects.toThrow();
      expect(f.assertExecution).not.toHaveBeenCalled();
      await f.service.executeTool(
        f.a,
        'spawn_teammate',
        f.signals.spawn.signal,
        async () => {},
      );
      await expect(
        scope!.spawnTeammate(f.a, f.signals.spawn),
      ).resolves.toMatchObject({ member: 'spawned' });
      expect(f.assertExecution).toHaveBeenCalledWith(
        f.a,
        f.a,
        expect.any(AbortSignal),
        'spawn_teammate',
        f.epoch,
      );
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      await expect(scope!.sendMessage(f.a, f.signals.relay)).rejects.toThrow();
      expect(f.sendMessage).not.toHaveBeenCalled();
      expect(f.service.read(f.b.id)).toEqual({ enabled: false, revision: 0 });
    } finally {
      await f.service.close();
    }
  });

  it('shares one revision across sibling roots and retires every sibling mount on opt-out', async () => {
    const f = fixture();
    const live = new AbortController().signal;
    try {
      await f.service.set(f.b.id, { enabled: true, revision: 0 }, f.otherEpoch);
      // This root was open before the employee enabled Team in another root.
      await f.service.restore(f.sibling.id);
      expect(f.service.definition(f.sibling, 'spawn_teammate')).toBeUndefined();
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
      ).resolves.toEqual({ enabled: true, revision: 1 });
      expect(f.service.read(f.sibling.id, f.epoch, true)).toEqual({
        enabled: true,
        revision: 1,
      });
      await expect(
        f.service.restoreAfterReadFailure(f.sibling, live),
      ).resolves.toBe(true);
      const first = f.service.mountSignal(f.a)!;
      const second = f.service.mountSignal(f.sibling)!;
      await expect(
        f.service.set(f.sibling.id, { enabled: false, revision: 0 }, f.epoch),
      ).rejects.toThrow();
      await expect(
        f.service.set(f.sibling.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      expect(first.aborted && second.aborted).toBe(true);
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
      expect(f.service.definition(f.sibling, 'spawn_teammate')).toBeUndefined();
      expect(f.service.definition(f.b, 'spawn_teammate')).toBeDefined();
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: false,
        revision: 2,
      });
      expect(f.service.read(f.b.id, f.otherEpoch, true)).toEqual({
        enabled: true,
        revision: 1,
      });
    } finally {
      await f.service.close();
    }
  });

  it('replaces a sibling mount on the first prompt after a new grant opted in', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const previous = f.service.mountSignal(f.a)!;
      const renewed = randomUUID();
      f.readGrant.mockImplementation(async (id) =>
        id === f.b.id ? f.otherEpoch : renewed,
      );
      await f.service.set(
        f.sibling.id,
        { enabled: true, revision: 0 },
        renewed,
      );
      await expect(
        f.service.restoreAfterReadFailure(f.a, f.generation.signal),
      ).resolves.toBe(true);
      expect(previous.aborted).toBe(true);
      expect(f.service.mountGrant(f.a)?.epoch).toBe(renewed);
      await expect(
        f.service.liveDefinitions(f.a, f.generation.signal),
      ).resolves.toHaveProperty('size', 1);
    } finally {
      await f.service.close();
    }
  });

  it('uses the exact live root grant before accepting the Guest preference command', async () => {
    const f = fixture();
    const state = { enabled: true, revision: 0 };
    const set = (id: string) =>
      setAccountAntCollabStatus(
        { id, grantEpoch: f.epoch, state },
        f.generation.signal,
        f.service,
        z,
      );
    try {
      await expect(set(f.b.id)).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.readGrant).toHaveBeenLastCalledWith(
        f.b.id,
        expect.any(AbortSignal),
        undefined,
      );
      f.readGrant.mockResolvedValueOnce(null);
      await expect(set(f.a.id)).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.compareAndSet).not.toHaveBeenCalled();
      await expect(set(f.a.id)).resolves.toEqual({
        enabled: true,
        revision: 1,
      });
      expect(f.compareAndSet).toHaveBeenCalledOnce();
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeDefined();
    } finally {
      await f.service.close();
    }
  });

  it('rejects a stale revision, fork and a stale Agent or generation before native dispatch', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const [scope] = f.views;
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 0 }, f.epoch),
      ).rejects.toThrow();
      await expect(
        scope!.spawnTeammate(f.a, { ...f.signals.spawn, context: 'fork' }),
      ).rejects.toThrow();
      f.byAgent.set(f.a, {});
      await expect(
        f.service.executeTool(
          f.a,
          'spawn_teammate',
          f.signals.spawn.signal,
          async () => {},
        ),
      ).rejects.toThrow();
      f.live.delete(f.a);
      await expect(scope!.sendMessage(f.a, f.signals.relay)).rejects.toThrow();
      f.live.add(f.a);
      f.generation.abort();
      await expect(scope!.sendMessage(f.a, f.signals.relay)).rejects.toThrow();
      expect(f.spawnTeammate).not.toHaveBeenCalled();
      expect(f.sendMessage).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  });

  it('does not mount a second tool scope on concurrent enables, and joins a native write on disable', async () => {
    const f = fixture();
    try {
      const results = await Promise.allSettled([
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
        f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch),
      ]);
      expect(results.map(({ status }) => status)).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(f.views).toHaveLength(1);
      let resolve!: (value: { messageId: string }) => void;
      f.sendMessage.mockImplementationOnce(
        () =>
          new Promise((settle) => {
            resolve = settle;
          }),
      );
      const inFlight = f.views[0]!.sendMessage(f.a, f.signals.relay);
      await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(1));
      const off = f.service.set(
        f.a.id,
        { enabled: false, revision: 1 },
        f.epoch,
      );
      const joined = vi.fn();
      void off.then(joined);
      await vi.waitFor(() =>
        expect(f.service.read(f.a.id).enabled).toBe(false),
      );
      expect(joined).not.toHaveBeenCalled();
      await expect(
        f.views[0]!.sendMessage(f.a, f.signals.relay),
      ).rejects.toThrow();
      resolve({ messageId: 'same-native-receipt' });
      await inFlight;
      await expect(off).resolves.toEqual({ enabled: false, revision: 2 });
    } finally {
      await f.service.close();
    }
  });
  it('reads native membership once to obtain the authoritatively mounted tool definitions', async () => {
    const f = fixture();
    try {
      expect(f.service.definitions(f.a)).toBeUndefined();
      expect(f.tryMembership).not.toHaveBeenCalled();
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      f.tryMembership.mockClear();
      expect(f.service.definitions(f.a)?.get('spawn_teammate')).toBe(
        f.byAgent.get(f.a),
      );
      expect(f.tryMembership).toHaveBeenCalledExactlyOnceWith(f.a);
      f.tryMembership.mockClear();
      expect(f.service.definitions(f.b)).toBeUndefined();
      expect(f.tryMembership).toHaveBeenCalledExactlyOnceWith(f.b);
      f.live.delete(f.a);
      expect(f.service.definitions(f.a)).toBeUndefined();
    } finally {
      await f.service.close();
    }
  });
  it('cancels the native team wait before joining a disabled scope', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      const wait = f.views[0]!.waitForChange(
        f.a,
        60_000,
        f.signals.spawn.signal,
      );
      const outcome = expect(wait).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      await outcome;
    } finally {
      await f.service.close();
    }
  });
  it('fences a lost disable acknowledgement until durable readback of the native preference', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      f.compareAndSet.mockRejectedValueOnce(Error('commit was not confirmed'));
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).rejects.toThrow();
      expect(() => f.service.read(f.a.id, f.epoch, true)).toThrow();
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
      f.records.set(f.otherEpoch, { enabled: true, revision: 1 });
      f.ensureAvailable.mockRejectedValueOnce(Error('shared storage offline'));
      await expect(
        f.service.restoreAfterReadFailure(f.b, f.generation.signal),
      ).resolves.toBe(true);
      expect(f.service.definition(f.b, 'spawn_teammate')).toBeDefined();
      await expect(
        f.service.executeTool(
          f.a,
          'spawn_teammate',
          f.signals.spawn.signal,
          async () => {},
        ),
      ).rejects.toThrow();
      f.reconcile.mockImplementationOnce(async (id) => {
        f.records.set(id, { enabled: false, revision: 2 });
      });
      await f.service.restore(f.a.id);
      expect(f.service.read(f.a.id, f.epoch, true)).toEqual({
        enabled: false,
        revision: 2,
      });
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
    } finally {
      await f.service.close();
    }
  });

  it('refuses a stored receipt until a disconnected write finishes committing', async () => {
    const f = fixture();
    const started = deferred();
    const release = deferred();
    const caller = new AbortController();
    f.compareAndSet.mockImplementationOnce(async (_root, epoch, _, value) => {
      started.resolve();
      await release.promise;
      f.records.set(epoch, value);
    });
    const write = expect(
      f.service.set(
        f.a.id,
        { enabled: true, revision: 0 },
        f.epoch,
        caller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const receipt = () =>
      f.service.readReturnPreference(f.a.id, f.epoch, f.generation.signal);
    try {
      await started.promise;
      caller.abort();
      await expect(receipt()).rejects.toThrow('ANT_COLLAB_UNAVAILABLE');
      expect(f.records.get(f.epoch)).toBeUndefined();
      release.resolve();
      await write;
      await expect(receipt()).resolves.toEqual({ enabled: true, revision: 1 });
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }, f.epoch),
      ).resolves.toEqual({ enabled: false, revision: 2 });
    } finally {
      release.resolve();
      await write.catch(() => {});
      await f.service.close();
    }
  });

  it('holds disable until the admitted tool and its original write receipt are joined', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 }, f.epoch);
      let release!: () => void;
      f.finish.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const invoked = vi.fn(async () => {});
      const tool = f.service.executeTool(
        f.a,
        'spawn_teammate',
        f.signals.spawn.signal,
        invoked,
      );
      await vi.waitFor(() => expect(f.finish).toHaveBeenCalledOnce());
      const completed = vi.fn();
      const off = f.service
        .set(f.a.id, { enabled: false, revision: 1 }, f.epoch)
        .then(completed);
      await vi.waitFor(() =>
        expect(f.service.read(f.a.id).enabled).toBe(false),
      );
      expect(completed).not.toHaveBeenCalled();
      expect(invoked).toHaveBeenCalledOnce();
      release();
      await tool;
      await off;
      expect(completed).toHaveBeenCalledOnce();
    } finally {
      await f.service.close();
    }
  });
});

it('revokes Team from a continuing rc.2 agent loop at the actual model request boundary', async () => {
  const composition = createRequire(
    new URL(
      '../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const dsh = createRequire(
    composition.resolve('@deepseek-ai/dsh/package.json'),
  );
  const teamTools = await import(
    pathToFileURL(dsh.resolve('@deepseek-ai/dsh-experimental-tool-agent-team'))
      .href
  );
  const ctx = new Context();
  const path = await mkdtemp(join(tmpdir(), 'allrice-account-team-loop-'));
  const lifetime = new AbortController();
  try {
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(jsonl, { root: path, compression: 'none' });
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {});
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    const memberId = SessionId(randomUUID());
    const listTasks = vi.fn(() => []);
    ctx.provide('agentTeams', {
      listTasks,
      tryMembership: (agent: Agent) =>
        agent.id === memberId
          ? { root: agent, role: 'lead', name: 'lead' }
          : undefined,
    } as unknown as Context['agentTeams']);
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const epoch = randomUUID();
    let grant: string | null = epoch;
    let failRead = false;
    const team = createAccountAntCollab(
      ctx,
      teamTools,
      {
        get: (id) => records.get(id),
        hasEnabled: (_root, except) =>
          [...records].some(
            ([epoch, value]) => epoch !== except && value?.enabled,
          ),
        available: () => true,
        async ensureAvailable() {},
        isUnconfirmed: () => false,
        async reconcile() {},
        async compareAndSet(_root, id, revision, state) {
          expect(records.get(id)?.revision ?? 0).toBe(revision);
          records.set(id, state);
        },
      },
      {
        signal: lifetime.signal,
        async readGrant() {
          if (failRead) {
            failRead = false;
            throw Error('Authority unavailable');
          }
          return grant;
        },
        assertExecution: async (_member, _lead, signal) => ({
          signal,
          async finish() {},
        }),
      },
    );
    const employeeInstanceId = randomUUID();
    const binding = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      threadId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId,
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: memberId,
      parentNativeSessionId: null,
      cwd: '/work/employees/' + employeeInstanceId,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture-preset',
      },
    };
    const readCurrent = vi.fn(async () => ({
      binding,
      revoked: lifetime.signal,
    }));
    let goalRound = false;
    const goalTool = 'get_goal';
    const ordinary = new Map<string, ToolDefinition>();
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => ordinary,
      goalDefinition: (agent, name) =>
        goalRound && name === goalTool
          ? ctx.tools.get(goalTool, agent)
          : undefined,
      delegationDepthOf: () => 0,
      antCollab: team,
      joinContextSections,
      readCurrent,
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    if (!prepareTeamModelRequest) throw Error('Missing Team model projection');
    let startReference!: () => void;
    const referenceStarted = new Promise<void>((resolve) => {
      startReference = resolve;
    });
    let releaseReference!: () => void;
    const heldReference = new Promise<void>((resolve) => {
      releaseReference = resolve;
    });
    let holdReference = false;
    let onModelDispatch: (() => Promise<void>) | undefined;
    let teamCompaction = false;
    const epochs: (string | undefined)[] = [];
    const calls: GatewayModelInput[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        const onDispatch = onModelDispatch;
        onModelDispatch = undefined;
        await onDispatch?.();
        const blocks = [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: '本轮完成。' },
          {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: '本轮完成。' },
          },
          { type: 'finish', reason: { kind: 'stop' } },
        ];
        return new Response(
          blocks.map((item) => JSON.stringify(item)).join('\n') + '\n',
        );
      }),
    );
    const adapter = new GatewayLlmAdapter(
      'http://fixture.invalid/v1/stream',
      'test',
      {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        },
        prepareTeamModelRequest: (request) =>
          prepareTeamModelRequest(request, async () => teamCompaction),
        async resolveCallReference(wanted) {
          epochs.push(wanted.teamGrantEpoch);
          if (holdReference) {
            startReference();
            await heldReference;
          }
          return 'a'.repeat(43);
        },
      },
    );
    ctx.llm.registerAdapter(['fixture'], adapter);
    const handle = await ctx.agents.create({
      sessionId: memberId,
      agentOptions: { provider: 'fixture', model: 'model' },
      setup(agentCtx) {
        agentCtx.systemPrompt.context({
          name: 'fixture:context',
          order: 0,
          text: '这段普通上下文需要继续提供给模型。',
        });
      },
    });
    const { agent } = handle;
    function send(text: string) {
      agent.send(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }),
        'next-turn',
        true,
      );
      return agent.whenIdle();
    }
    try {
      records.set(epoch, { enabled: true, revision: 1 });
      failRead = true;
      await team.restore(memberId);
      expect(team.read(memberId).enabled).toBe(false);
      await send('请团队帮我整理调研材料。');
      expect(calls).toHaveLength(1);
      expect(
        calls[0]?.tools?.filter(({ name }) => isAccountAntCollabTool(name)),
      ).toHaveLength(9);
      expect(epochs).toEqual([epoch]);
      expect(JSON.stringify(calls[0]?.messages)).toContain(
        'You are the Team Lead',
      );
      const prior = agent.session.requestHeader()!;
      const oldTools = [...prior.tools!];
      expect(oldTools).toHaveLength(9);
      async function compact() {
        for await (const chunk of ctx.llm.stream({
          ...prior.config,
          messages: [...agent.session.deriveMessages()],
          tools: oldTools,
          toolHistory: agent.session.toolHistory(),
          sessionId: memberId,
          signal: lifetime.signal,
          purpose: 'compaction',
        })) {
          if (chunk.type === 'finish') expect(chunk.reason.kind).toBe('stop');
        }
        const summary = calls.pop()!;
        expect(summary.purpose).toBe('compaction');
        expect(summary.tools).toEqual([]);
        expect(JSON.stringify(summary.messages)).not.toContain(
          'You are the Team Lead',
        );
        return epochs.pop();
      }
      const renewed = randomUUID();
      grant = renewed;
      failRead = true;
      await team.restore(memberId);
      expect(team.read(memberId, renewed)).toEqual({
        enabled: false,
        revision: 0,
      });
      // A plain summary can still run while the revoked mount is resident.
      expect(await compact()).toBeUndefined();
      grant = epoch;
      teamCompaction = true;
      expect(await compact()).toBe(epoch);

      failRead = true;
      await send('继续说明材料的来源。');
      expect(calls).toHaveLength(2);
      expect(
        calls[1]?.tools?.filter(({ name }) => isAccountAntCollabTool(name)) ??
          [],
      ).toEqual([]);
      expect(JSON.stringify(calls[1]?.messages)).not.toContain(
        'You are the Team Lead',
      );
      await send('再核对一次。');
      expect(
        calls[2]?.tools?.filter(({ name }) => isAccountAntCollabTool(name)),
      ).toHaveLength(9);

      const oldStep = new AbortController().signal;
      await ctx.systemPrompt.assemble({ scope: agent, agent, signal: oldStep });
      holdReference = true;
      const pending = send('请继续同样的工作。');
      await referenceStarted;
      await team.set(memberId, { enabled: false, revision: 1 }, epoch);
      await team.set(memberId, { enabled: true, revision: 2 }, epoch);
      releaseReference();
      await pending;
      expect(calls).toHaveLength(3);
      holdReference = false;

      const list = (signal: AbortSignal) =>
        ctx.tools.execute({
          agent,
          signal,
          name: 'team_task_list',
          callId: ToolCallId(randomUUID()),
          arguments: {},
        });
      await expect(list(oldStep)).resolves.toMatchObject({ isError: true });
      expect(readCurrent).not.toHaveBeenCalled();
      const freshStep = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        scope: agent,
        agent,
        signal: freshStep,
      });
      await expect(list(freshStep)).resolves.not.toMatchObject({
        isError: true,
      });
      expect(listTasks).toHaveBeenCalledExactlyOnceWith(agent);
      expect(readCurrent).toHaveBeenCalledTimes(2);

      grant = null;
      await send('现在只总结已经收到的材料。');
      expect(calls).toHaveLength(4);
      const last = calls[3]!;
      expect(epochs.at(-1)).toBeUndefined();
      expect(
        last.tools?.filter(({ name }) => isAccountAntCollabTool(name)) ?? [],
      ).toEqual([]);
      expect(JSON.stringify(last.toolHistory)).not.toContain('spawn_teammate');
      expect(JSON.stringify(last.messages)).not.toContain(
        'You are the Team Lead',
      );
      expect(JSON.stringify(last.messages)).not.toContain(
        'Agent Teams is available',
      );
      expect(JSON.stringify(last.messages)).not.toContain('spawn_teammate');
      expect(JSON.stringify(last.messages)).toContain(
        '请团队帮我整理调研材料。',
      );
      expect(JSON.stringify(last.messages)).toContain(
        '这段普通上下文需要继续提供给模型。',
      );
      expect(JSON.stringify(agent.session.deriveMessages())).toContain(
        'You are the Team Lead',
      );

      grant = epoch;
      await team.restore(memberId);
      expect(team.read(memberId, epoch).enabled).toBe(true);
      const removeGoal = ctx.tools.register(
        defineTool({
          name: goalTool,
          description: 'Read the current Goal.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, text) => [{ type: 'text', text }],
          },
          execute: async () => 'active goal',
        }),
      );
      try {
        goalRound = true;
        onModelDispatch = async () => {
          const { revision } = team.read(memberId, epoch);
          await team.set(memberId, { enabled: false, revision }, epoch);
        };
        await send('继续当前目标。');
        expect(team.read(memberId, epoch).enabled).toBe(false);
        expect(agent.session.deriveMessages().at(-1)).toMatchObject({
          role: 'assistant',
          content: [{ type: 'text', text: '本轮完成。' }],
        });
        expect(epochs.at(-1)).toBeUndefined();
        const goal = calls.at(-1)!;
        expect(goal.tools?.map(({ name }) => name)).toEqual([goalTool]);
        expect(JSON.stringify(goal.messages)).not.toContain(
          'You are the Team Lead',
        );
        expect(JSON.stringify(goal.messages)).not.toContain(
          'Agent Teams is available',
        );
        await expect(list(new AbortController().signal)).resolves.toMatchObject(
          { isError: true },
        );
      } finally {
        goalRound = false;
        removeGoal();
      }
      const { revision } = team.read(memberId, epoch);
      await team.set(memberId, { enabled: true, revision }, epoch);
      const webSearch = defineTool({
        name: 'web_search',
        description: 'Search public sources.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, text) => [{ type: 'text', text }],
        },
        execute: async () => 'fixture sources',
      });
      const removeSearch = ctx.tools.register(webSearch);
      ordinary.set(webSearch.name, webSearch);
      try {
        await send('请团队继续整理已经核对过的资料。');
        expect(epochs.at(-1)).toBe(epoch);
        const tools = calls.at(-1)?.tools ?? [];
        expect(
          tools.filter(({ name }) => isAccountAntCollabTool(name)),
        ).toHaveLength(9);
        expect(tools.find(({ name }) => name === 'web_search')).toBeDefined();

        grant = null;
        await send('请独立查证公开来源。');
        expect(epochs.at(-1)).toBeUndefined();
        const afterRevocation = calls.at(-1)?.tools ?? [];
        expect(
          afterRevocation.filter(({ name }) => isAccountAntCollabTool(name)),
        ).toEqual([]);
        expect(
          afterRevocation.find(({ name }) => name === 'web_search'),
        ).toBeDefined();
        expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(
          'You are the Team Lead',
        );
      } finally {
        ordinary.delete(webSearch.name);
        removeSearch();
      }
    } finally {
      releaseReference();
      await team.close();
      await handle.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
});

it('publishes native delegation and Skill authoring together and withdraws each grant independently', async () => {
  const ctx = new Context();
  const path = await mkdtemp(
    join(tmpdir(), 'allrice-account-delegation-loop-'),
  );
  const lifetime = new AbortController();
  try {
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(jsonl, { root: path, compression: 'none' });
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {});
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    const epoch = randomUUID();
    let grant: string | null = null;
    let receivingDelegation = false;
    const records = new Map<string, ReturnType<AntCollabStore['get']>>();
    const called = vi.fn();
    const nativeCall = ToolCallId('delegate-native-list');
    let nextTool:
      { id: ToolCallId; name: string; arguments: string } | undefined;
    let nativeIssuer: string | null = null;
    let toolContext: Context | undefined;
    const releaseToolContext = ctx.inject(['tools', 'agents'], (scope) => {
      toolContext = scope;
    });
    await releaseToolContext;
    if (!toolContext) throw Error('Missing native scope for delegation tools');
    const ant = createAccountAntCollab(
      toolContext,
      {
        createScope,
        delegationTool: (installedEpoch, revision) => ({
          name: DEntryDelegationToolName,
          description: 'List colleagues before delegating.',
          parameters: { type: 'object', additionalProperties: true },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [
              { type: 'text', text: JSON.stringify(value) },
            ],
          },
          async execute(args, { agent, callId }) {
            if (agent && callId === nativeCall)
              nativeIssuer = nativeDelegationIssuer(
                {
                  inheritedEventCount: agent.session.inheritedEventCount,
                  events: agent.session.snapshotEvents(),
                },
                callId,
              );
            called({
              installedEpoch,
              revision,
              request: DEntryDelegationToolInputSchema.parse(args),
            });
            return { colleagues: [] };
          },
        }),
      },
      {
        get: (id) => records.get(id),
        hasEnabled: (_root, except) =>
          [...records].some(
            ([epoch, value]) => epoch !== except && value?.enabled,
          ),
        available: () => true,
        async ensureAvailable() {},
        isUnconfirmed: () => false,
        async reconcile() {},
        async compareAndSet(_root, id, expected, value) {
          expect(records.get(id)?.revision ?? 0).toBe(expected);
          records.set(id, value);
        },
      },
      {
        signal: lifetime.signal,
        async readGrant(rootId, _signal, forExecution) {
          if (rootId !== id) return null;
          return forExecution && receivingDelegation ? undefined : grant;
        },
      },
    );
    const id = SessionId(randomUUID());
    const composition = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    let authorAllowed = true;
    const authored = vi.fn();
    const vocational = createAccountVocationalTools(
      toolContext,
      composition.resolve('@deepseek-ai/dsh/package.json'),
      lifetime.signal,
      async (agent) =>
        authorAllowed && agent.id === id ? [employeeSkillAuthorRef] : [],
    );
    const releaseVocational = await vocational.tools.setVocationalTools(
      vocationalTools.filter(({ ref }) => ref === employeeSkillAuthorRef),
      (definition) => ({
        ...definition,
        async execute(args, { agent, callId }) {
          authored({ args, sessionId: agent?.id, callId });
          return '{"kind":"fixture-skill-preview"}';
        },
      }),
    );
    let lastNativeRequest:
      | Parameters<typeof vocational.tools.prepareVocationalModelRequest>[0]
      | undefined;
    const employeeInstanceId = randomUUID();
    const draftBinding = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      threadId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId,
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: id,
      parentNativeSessionId: null,
      cwd: '/work/employees/' + employeeInstanceId,
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'fixture',
      },
    };
    const subagentEpoch = randomUUID();
    let subagentGrant: string | null = null;
    const nativeList = defineTool({
      name: 'list_agents',
      description: 'List ordinary native subagents.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, text) => [{ type: 'text', text }],
      },
      execute: async () => 'No active subagents.',
    });
    const removeNativeList = ctx.tools.register(nativeList);
    const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
      admitted: () => new Map(),
      delegationDepthOf: () => 0,
      antCollab: ant,
      joinContextSections,
      vocational: vocational.registration,
      subagents: {
        authority: createAccountSubagentAuthority(ctx, async (sessionId) =>
          sessionId === id ? subagentGrant : null,
        ),
        definitions: new Map([[nativeList.name, nativeList]]),
      },
      readCurrent: async () => ({
        binding: draftBinding,
        revoked: lifetime.signal,
      }),
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
    });
    const calls: GatewayModelInput[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        if (nextTool) {
          const call = { type: 'tool-call', ...nextTool };
          nextTool = undefined;
          return new Response(
            [
              { type: 'block-start', index: 0, blockType: 'tool-call' },
              {
                type: 'tool-call-delta',
                index: 0,
                id: call.id,
                name: call.name,
                argumentsDelta: call.arguments,
              },
              { type: 'block-end', index: 0, block: call },
              { type: 'finish', reason: { kind: 'tool-calls' } },
            ]
              .map((item) => JSON.stringify(item))
              .join('\n') + '\n',
          );
        }
        return new Response(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: 'done' },
            {
              type: 'block-end',
              index: 0,
              block: { type: 'text', text: 'done' },
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((item) => JSON.stringify(item))
            .join('\n') + '\n',
        );
      }),
    );
    ctx.llm.registerAdapter(
      ['fixture'],
      new GatewayLlmAdapter('http://fixture.invalid/v1/stream', 'test', {
        provider: 'fixture',
        model: 'model',
        modelInfo: {
          provider: 'fixture',
          id: 'model',
          name: 'Fixture',
          toolUpdate: 'in-history',
        },
        async prepareTeamModelRequest(request) {
          lastNativeRequest = request;
          const projected =
            await vocational.tools.prepareVocationalModelRequest(request, true);
          return (
            (await prepareTeamModelRequest?.(projected, undefined, {
              tools: true,
            })) ?? {
              request: projected,
            }
          );
        },
        resolveCallReference: async () => 'a'.repeat(43),
      }),
    );
    const owner = await ctx.agents.create({
      sessionId: id,
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    const colleague = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: 'fixture', model: 'model' },
    });
    async function send(ownerAgent: Agent, expected: string[]) {
      const prior = calls.length;
      ownerAgent.send(
        createUserMessage({
          content: [{ type: 'text', text: '继续处理资料。' }],
          source: { kind: 'user' },
        }),
        'next-turn',
        true,
      );
      await ownerAgent.whenIdle();
      expect(calls.length).toBeGreaterThan(prior);
      expect(
        (calls.at(-1)?.tools ?? []).map(({ name }) => name).sort(),
      ).toEqual(
        [
          ...expected,
          ...(ownerAgent.id === id && subagentGrant ? [nativeList.name] : []),
        ].sort(),
      );
      expect(JSON.stringify(calls.at(-1)?.toolHistory)).not.toContain(
        'spawn_teammate',
      );
    }
    try {
      await expect(
        ant.set(id, { enabled: true, revision: 0 }, epoch),
      ).rejects.toThrow();
      await send(owner.agent, [employeeSkillAuthorTool]);
      grant = epoch;
      await send(owner.agent, [employeeSkillAuthorTool]);
      subagentGrant = subagentEpoch;
      await ant.set(id, { enabled: true, revision: 0 }, epoch);
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      const human = createUserMessage({
        content: [{ type: 'text', text: '先查看我有哪些同事。' }],
        source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
      });
      nextTool = {
        id: nativeCall,
        name: DEntryDelegationToolName,
        arguments: JSON.stringify({
          operation: 'list',
          employeeInstanceId: null,
        }),
      };
      owner.agent.send(human, 'next-turn', true);
      await owner.agent.whenIdle();
      expect(nativeIssuer).toBe(human.id);
      expect(called).toHaveBeenCalledOnce();
      called.mockClear();
      const authorCall = ToolCallId(randomUUID());
      const args = { operation: 'create', skillMd: 'fixture skill' };
      nextTool = {
        id: authorCall,
        name: employeeSkillAuthorTool,
        arguments: JSON.stringify(args),
      };
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      expect(authored).toHaveBeenCalledExactlyOnceWith({
        args,
        sessionId: id,
        callId: authorCall,
      });
      receivingDelegation = true;
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(ant.read(id)).toEqual({ enabled: true, revision: 1 });
      receivingDelegation = false;
      await send(owner.agent, [
        DEntryDelegationToolName,
        employeeSkillAuthorTool,
      ]);
      if (!lastNativeRequest) throw Error('Missing native tool snapshot');
      expect(lastNativeRequest.tools?.map(({ name }) => name)).toEqual(
        expect.arrayContaining([DEntryDelegationToolName, nativeList.name]),
      );
      const priorCalls = calls.length;
      const stale = Object.freeze({
        ...lastNativeRequest,
        signal: new AbortController().signal,
      });
      await expect(
        ctx.llm.stream(stale)[Symbol.asyncIterator]().next(),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
      expect(calls).toHaveLength(priorCalls);
      authorAllowed = false;
      if (!lastNativeRequest) throw Error('Missing native tool snapshot');
      expect(lastNativeRequest.tools?.map(({ name }) => name)).toContain(
        employeeSkillAuthorTool,
      );
      await expect(
        vocational.tools.prepareVocationalModelRequest(
          { ...lastNativeRequest, signal: lifetime.signal },
          true,
        ),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      expect(
        ctx.tools.get(employeeSkillAuthorTool, owner.agent),
      ).toBeUndefined();
      await send(colleague.agent, []);
      expect(
        ctx.tools.get(DEntryDelegationToolName, colleague.agent),
      ).toBeUndefined();

      const step = new AbortController().signal;
      await ctx.systemPrompt.assemble({
        scope: owner.agent,
        agent: owner.agent,
        signal: step,
      });
      const execute = (signal: AbortSignal) =>
        ctx.tools.execute({
          agent: owner.agent,
          signal,
          name: DEntryDelegationToolName,
          callId: ToolCallId(randomUUID()),
          arguments: {
            operation: 'list',
            employeeInstanceId: null,
            instructions: null,
          },
        });
      await expect(execute(step)).resolves.not.toMatchObject({ isError: true });
      expect(called).toHaveBeenCalledExactlyOnceWith({
        installedEpoch: epoch,
        revision: 1,
        request: {
          operation: 'list',
          employeeInstanceId: undefined,
          instructions: undefined,
        },
      });
      await ant.set(id, { enabled: false, revision: 1 }, epoch);
      await expect(execute(step)).resolves.toMatchObject({ isError: true });
      authorAllowed = true;
      await vocational.registration.refresh(owner.agent, lifetime.signal);
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(JSON.stringify(calls.at(-1)?.toolHistory)).not.toContain(
        DEntryDelegationToolName,
      );
      await ant.set(id, { enabled: true, revision: 2 }, epoch);
      await expect(execute(step)).resolves.toMatchObject({ isError: true });
      grant = null;
      await send(owner.agent, [employeeSkillAuthorTool]);
      expect(
        ctx.tools.get(DEntryDelegationToolName, owner.agent),
      ).toBeUndefined();
      expect(called).toHaveBeenCalledOnce();
    } finally {
      removeNativeList();
      await ant.close();
      await releaseVocational();
      await colleague.dispose();
      await owner.dispose();
      await releaseToolContext.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    lifetime.abort();
    await ctx.fiber.dispose();
    await rm(path, { recursive: true, force: true });
  }
});
