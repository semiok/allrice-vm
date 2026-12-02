import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import Storage from '@deepseek-ai/dsh-storage';
import * as domainPlugin from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  createAccountAntCollab,
  openAccountAntCollabPreferences,
  type AntCollabPreference,
} from './account-ant-collab.js';

it('opens and persists team preferences in the released DSH JSON storage domain', async () => {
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

    const first = await openAccountAntCollabPreferences(ctx, z);
    expect(first.table('sessions').get('lead-a')).toBeUndefined();
    await first.table('sessions').put('lead-a', { enabled: true, revision: 1 });
    await first.close();

    const reopened = await openAccountAntCollabPreferences(ctx, z);
    expect(reopened.table('sessions').get('lead-a')).toEqual({
      enabled: true,
      revision: 1,
    });
    expect(reopened.table('sessions').get('lead-b')).toBeUndefined();
    await reopened.close();
  } finally {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

type Teams = Context['agentTeams'];

function fixture() {
  const ctx = new Context();
  const a = { id: 'lead-a' } as Agent;
  const b = { id: 'lead-b' } as Agent;
  const live = new Set([a, b]);
  const views: Teams[] = [];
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
  const records = new Map<string, AntCollabPreference>();
  const compareAndSet = vi.fn(
    async (id: string, expected: number, value: AntCollabPreference) => {
      if ((records.get(id)?.revision ?? 0) !== expected) throw Error('CAS');
      records.set(id, value);
    },
  );
  const reconcile = vi.fn<(id: string) => Promise<void>>(async () => {});
  const generation = new AbortController();
  const service = createAccountAntCollab(
    ctx,
    {
      inject: ['agentTeams'],
      apply(scope: Context) {
        views.push(scope.agentTeams);
        for (const agent of live) {
          if (scope.agentTeams.tryMembership(agent)) byAgent.set(agent, {});
        }
      },
    },
    { get: (id) => records.get(id), compareAndSet, reconcile },
    { assertExecution, signal: generation.signal },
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
    assertExecution,
    finish,
    byAgent,
    compareAndSet,
    reconcile,
    records,
    generation,
    service,
    sendMessage,
    spawnTeammate,
    tryMembership,
    views,
    signals,
    live,
  };
}

describe('scoped native Ant Collaboration composition', () => {
  it('defaults off, delegates only the exact enabled root and restores ordinary composition on close', async () => {
    const f = fixture();
    try {
      expect(f.service.read(f.a.id)).toEqual({ enabled: false, revision: 0 });
      expect(f.views).toHaveLength(0);
      await expect(
        f.service.set(f.a.id, { enabled: true, revision: 0 }),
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
      );
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      await expect(scope!.sendMessage(f.a, f.signals.relay)).rejects.toThrow();
      expect(f.sendMessage).not.toHaveBeenCalled();
      expect(f.service.read(f.b.id)).toEqual({ enabled: false, revision: 0 });
    } finally {
      await f.service.close();
    }
  });

  it('rejects a stale revision, fork and a stale Agent or generation before native dispatch', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 });
      const [scope] = f.views;
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 0 }),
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
        f.service.set(f.a.id, { enabled: true, revision: 0 }),
        f.service.set(f.a.id, { enabled: true, revision: 0 }),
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
      const off = f.service.set(f.a.id, { enabled: false, revision: 1 });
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
      await f.service.set(f.a.id, { enabled: true, revision: 0 });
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
      await f.service.set(f.a.id, { enabled: true, revision: 0 });
      const wait = f.views[0]!.waitForChange(
        f.a,
        60_000,
        f.signals.spawn.signal,
      );
      const outcome = expect(wait).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }),
      ).resolves.toEqual({ enabled: false, revision: 2 });
      await outcome;
    } finally {
      await f.service.close();
    }
  });
  it('fences a lost disable acknowledgement until durable readback of the native preference', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 });
      f.compareAndSet.mockRejectedValueOnce(Error('commit was not confirmed'));
      await expect(
        f.service.set(f.a.id, { enabled: false, revision: 1 }),
      ).rejects.toThrow();
      expect(() => f.service.read(f.a.id)).toThrow();
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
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
      expect(f.service.read(f.a.id)).toEqual({ enabled: false, revision: 2 });
      expect(f.service.definition(f.a, 'spawn_teammate')).toBeUndefined();
    } finally {
      await f.service.close();
    }
  });

  it('holds disable until the admitted tool and its original write receipt are joined', async () => {
    const f = fixture();
    try {
      await f.service.set(f.a.id, { enabled: true, revision: 0 });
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
        .set(f.a.id, { enabled: false, revision: 1 })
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
