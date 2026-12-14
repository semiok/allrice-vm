import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import {
  installPrincipalSkillProvider,
  PrincipalSkillClient,
} from '../src/skill-provider.js';
import { deferred, issue } from './host-fixture.js';

it('assembles the bounded frames of one authorized body without a second read', async () => {
  const send = vi.fn();
  const active = new AbortController().signal;
  const client = new PrincipalSkillClient('test-scope', active, send, vi.fn());
  const reading = client.readBody('office', 'revision', active);
  const coalesced = client.readBody('office', 'revision', active);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const [notice] = send.mock.lastCall!;
  expect(notice).toMatchObject({
    type: 'skill-read',
    read: { kind: 'body', name: 'office', revision: 'revision' },
  });
  const first = '一'.repeat(36_000);
  const second = '二'.repeat(36_000);
  client.receive({
    type: 'skill-result',
    id: notice.id,
    result: {
      kind: 'body',
      content: first,
      next: first.length,
    },
  });
  client.receive({
    type: 'skill-result',
    id: notice.id,
    result: {
      kind: 'body',
      content: second,
    },
  });
  await expect(reading).resolves.toBe(first + second);
  await expect(coalesced).resolves.toBe(first + second);
  expect(send).toHaveBeenCalledOnce();
});

it.each(['tools/execute', 'tools/post-execute'] as const)(
  'blocks a loaded body when revocation arrives during %s',
  async (stage) => {
    const ctx = new Context();
    await ctx.plugin(SkillRegistry, {});
    const registry = ctx.skills;
    const selected = issue('execute');
    const agent = {
      id: selected.root.nativeSessionId,
      session: { header: {}, snapshotEvents: () => [], surface: { nodes: [] } },
    } as unknown as Agent;
    ctx.provide('agents', { get: () => agent } as unknown as typeof ctx.agents);
    ctx.provide('tools', {} as typeof ctx.tools);
    const scopes = new Map<
      string,
      NonNullable<
        Parameters<ReturnType<typeof installPrincipalSkillProvider>['run']>[0]
      >
    >();
    const provider = installPrincipalSkillProvider(ctx, scopes);
    const abort = new AbortController();
    const signal = abort.signal;
    const content = 'protected text from approved skill';
    const skills = new PrincipalSkillClient(
      selected.scopeId,
      signal,
      (notice) => {
        if (notice.type !== 'skill-read') return;
        skills.receive({
          type: 'skill-result',
          id: notice.id,
          result:
            notice.read.kind === 'body'
              ? { kind: 'body', content }
              : {
                  kind: 'catalog',
                  fence: 'fixture-fence',
                  entries: [
                    {
                      name: 'office',
                      description: 'Authorized guide',
                      revision: 'revision',
                      userInvocable: true,
                      modelInvocable: true,
                    },
                  ],
                },
        });
      },
      provider.invalidate,
    );
    scopes.set(selected.scopeId, {
      abort,
      issue: selected,
      skills,
      current: (read) => read(),
    });
    const reached = deferred();
    const resume = deferred();
    const approval = async () => {
      reached.resolve();
      await resume.promise;
    };
    const exec = { name: 'skill', agent, signal } as ToolExecution;
    try {
      await expect(
        provider.run(scopes.get(selected.scopeId), signal, () =>
          registry.snapshot({ scope: agent, signal }),
        ),
      ).resolves.toMatchObject({
        complete: true,
        skills: [expect.objectContaining({ name: 'office' })],
      });
      await ctx.waterfall(
        'agent/pre-step',
        {
          agent,
          signal,
          turn: 1,
          messages: [
            {
              source: {
                kind: 'user',
                rpcId: 'fixture-call',
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId: selected.scopeId,
                },
              },
            },
          ],
        } as never,
        async () => ({ kind: 'accept', messages: [] }) as never,
      );
      await expect(provider.readCurrent(agent, signal)).resolves.toMatchObject({
        fence: 'fixture-fence',
      });
      const loading = ctx.waterfall('tools/execute', exec, async () => {
        const value = await registry.get('office', { scope: agent, signal });
        expect(value?.content).toBe(content);
        if (stage === 'tools/execute') await approval();
        return { isError: false, content: [], value };
      });
      const result =
        stage === 'tools/execute'
          ? loading
          : loading.then(async (loaded) =>
              expect(
                await ctx.waterfall(
                  'tools/post-execute',
                  exec,
                  loaded,
                  async () => {
                    await approval();
                    return { kind: 'accept' };
                  },
                ),
              ).toMatchObject({ kind: 'block' }),
            );
      const observedResult = result.catch((error: unknown) => error);
      await Promise.race([
        reached.promise,
        observedResult.then((value) => {
          throw Error('Body load did not reach the paused approval', {
            cause: value,
          });
        }),
      ]);
      skills.receive({ type: 'skills-pending' });
      skills.receive({ type: 'skills-changed' });
      resume.resolve();
      if (stage === 'tools/execute')
        await expect(observedResult).resolves.toHaveProperty(
          'message',
          '暂时无法核对技能授权，请稍后继续对话。',
        );
      else await result;
      expect(provider.takeToolLoad(exec)).toBeUndefined();
    } finally {
      resume.resolve();
      abort.abort();
      await ctx.fiber.dispose();
    }
  },
);

it.each(['skills-changed', 'skills-stable'] as const)(
  'holds body bytes during authority recheck and observes %s before releasing',
  async (status) => {
    const signal = new AbortController().signal;
    const send = vi.fn();
    const invalidate = vi.fn();
    const client = new PrincipalSkillClient(
      'test-scope',
      signal,
      send,
      invalidate,
    );
    const revision = client.revisionSignal();
    const completed = vi.fn();
    const reading = client
      .readBody('office', 'revision', signal)
      .then(completed);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    client.receive({ type: 'skills-pending' });
    client.receive({
      type: 'skill-result',
      id: send.mock.lastCall![0].id,
      result: { kind: 'body', content: 'verified guide' },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(completed).not.toHaveBeenCalled();
    expect(revision.aborted).toBe(false);
    client.receive({ type: status });
    await reading;
    expect(completed).toHaveBeenCalledExactlyOnceWith(
      status === 'skills-stable' ? 'verified guide' : undefined,
    );
    expect(revision.aborted).toBe(status === 'skills-changed');
    expect(invalidate).toHaveBeenCalledTimes(
      status === 'skills-changed' ? 1 : 0,
    );
  },
);

it('keeps one native registry revision while distinct Agents enter and exit discovery', async () => {
  const ctx = new Context();
  await ctx.plugin(SkillRegistry, {});
  const registry = ctx.skills;
  ctx.provide('agents', {} as typeof ctx.agents);
  ctx.provide('tools', {} as typeof ctx.tools);
  const scopes = new Map<
    string,
    NonNullable<
      Parameters<ReturnType<typeof installPrincipalSkillProvider>['run']>[0]
    >
  >();
  const provider = installPrincipalSkillProvider(ctx, scopes);
  const firstRequested = deferred();
  const finishFirst = deferred();
  const viewer = (name: string, wait?: Promise<void>) => {
    const selected = issue('execute');
    const abort = new AbortController();
    const send = vi.fn((notice) => {
      if (notice.type !== 'skill-read') return;
      void (async () => {
        if (wait) {
          firstRequested.resolve();
          await wait;
        }
        skills.receive({
          type: 'skill-result',
          id: notice.id,
          result: {
            kind: 'catalog',
            entries: [
              {
                name,
                description: 'Isolated fixture',
                revision: 'sha256:' + 'c'.repeat(64),
                userInvocable: true,
                modelInvocable: true,
              },
            ],
          },
        });
      })();
    });
    const skills = new PrincipalSkillClient(
      selected.scopeId,
      abort.signal,
      send,
      provider.invalidate,
    );
    const agent = {} as Agent;
    const scope = {
      issue: selected,
      current: <T>(read: () => Promise<T>) => read(),
      abort,
      skills,
    };
    scopes.set(selected.scopeId, scope);
    return {
      send,
      read: () =>
        provider.run(
          scope,
          abort.signal,
          () =>
            registry.snapshot({
              scope: agent,
              cwd: '/work',
              signal: abort.signal,
            }),
          false,
          agent,
        ),
    };
  };
  try {
    const first = viewer('first-view', finishFirst.promise);
    const second = viewer('second-view');
    const a = first.read();
    await firstRequested.promise;
    await expect(second.read()).resolves.toMatchObject({
      complete: true,
      skills: [expect.objectContaining({ name: 'second-view' })],
    });
    finishFirst.resolve();
    await expect(a).resolves.toMatchObject({
      complete: true,
      skills: [expect.objectContaining({ name: 'first-view' })],
    });
    expect(first.send).toHaveBeenCalledOnce();
    expect(second.send).toHaveBeenCalledOnce();
  } finally {
    finishFirst.resolve();
    await ctx.fiber.dispose();
  }
});
