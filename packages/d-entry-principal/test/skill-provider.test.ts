import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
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

it('keeps one native registry revision while distinct Agents enter and exit discovery', async () => {
  const ctx = new Context();
  await ctx.plugin(SkillRegistry, {});
  const registry = ctx.skills;
  ctx.provide('agents', {} as typeof ctx.agents);
  ctx.provide('tools', {} as typeof ctx.tools);
  const provider = installPrincipalSkillProvider(ctx, new Map());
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
    return {
      send,
      read: () =>
        provider.run(
          { issue: selected, current: (read) => read(), abort, skills },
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
