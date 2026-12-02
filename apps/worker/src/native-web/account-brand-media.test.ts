import { brandMediaTools } from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SessionId } from '@deepseek-ai/dsh-session';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt, {
  joinContextSections,
} from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { accountBrandMediaDescriptor } from './account-guest-artifacts.js';
import {
  createAccountBrandMedia,
  projectAccountBrandMediaRequest,
} from './account-brand-media.js';

const wire = brandMediaTools[0].dshWireName;

it('registers the original rc.2 tool and Skill only in the authorized employee scope', async () => {
  const ctx = new Context();
  await ctx.plugin(ToolRuntime, {});
  await ctx.plugin(SkillRegistry, {});
  await ctx.plugin(SystemPrompt, {});
  const lifetime = new AbortController();
  function employee(name: string) {
    const agent = { id: SessionId(name) } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    return agent;
  }
  const a = employee('brand-a');
  const b = employee('brand-b');
  let grant: string | null = 'sha256:' + 'a'.repeat(64);
  const read = vi.fn(async () => ({
    view: 'topics',
    items: [],
    nextCursor: null,
  }));
  const brand = createAccountBrandMedia(
    ctx,
    {
      grant: async (agent) => (agent === a ? grant : null),
      read,
    },
    lifetime.signal,
    accountBrandMediaDescriptor,
  );
  const signal = new AbortController().signal;
  const options = {
    provider: 'openai',
    model: 'placeholder',
    sessionId: a.id,
    signal,
    messages: [],
  } satisfies GenerateOptions;
  try {
    expect(await brand.observe(b, signal)).toBe(false);
    expect(ctx.tools.get(wire, b)).toBeUndefined();
    expect(await ctx.skills.list({ scope: b })).toEqual([]);
    expect(await brand.observe(a, signal)).toBe(true);
    expect(ctx.tools.get(wire, a)).toBe(brand.definition(a, wire));
    expect(await ctx.skills.list({ scope: a })).toEqual([
      expect.objectContaining({ name: 'brand-media' }),
    ]);
    expect((await brand.prepare(options, joinContextSections)).grant).toBe(
      grant,
    );
    const received = await brand.execute(a, signal, signal, () =>
      ctx.tools.execute({
        agent: a,
        signal,
        name: wire,
        arguments: { view: 'topics' },
        callId: 'read-brand-media' as ToolCallId,
      }),
    );
    expect(received.isError).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    grant = null;
    await expect(
      brand.execute(a, signal, signal, async () => read()),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE');
    expect(await brand.observe(a, signal)).toBe(false);
    expect(await ctx.skills.list({ scope: a })).toEqual([]);
    expect(
      (await brand.prepare(options, joinContextSections)).grant,
    ).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it('keeps ordinary history and other skills while stripping native BrandMedia replay', () => {
  const content = [{ type: 'text', text: 'ordinary user sentence' }] as const;
  const tools = [
    { name: 'skill', description: 'Choose a Skill', parameters: {} },
    { name: wire, description: 'BrandMedia read', parameters: {} },
  ];
  const options = {
    provider: 'openai',
    model: 'placeholder',
    tools,
    messages: [
      createUserMessage({ content, source: { kind: 'user' } }),
      createUserMessage({
        content: [{ type: 'text', text: 'old BrandMedia runtime context' }],
        source: {
          kind: 'runtime-context',
          form: 'snapshot',
          sections: [
            { name: 'allrice:brand-media', text: 'private BrandMedia context' },
            { name: 'ordinary', text: 'ordinary runtime context' },
          ],
        },
      }),
      createUserMessage({
        content: [{ type: 'text', text: 'old BrandMedia catalog' }],
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [
            { name: 'brand-media', description: 'removed guide' },
            { name: 'ordinary', description: 'retain' },
          ],
        },
      }),
      createAssistantMessage({
        content: [
          {
            type: 'tool-call',
            id: 'old-read' as ToolCallId,
            name: wire,
            arguments: '{}',
          },
        ],
        source: { provider: 'openai', model: 'placeholder' },
      }),
      createToolResultMessage({
        callId: 'old-read' as ToolCallId,
        isError: false,
        content: [{ type: 'text', text: 'private BrandMedia records' }],
      }),
    ],
  } satisfies GenerateOptions;
  const output = projectAccountBrandMediaRequest(
    options,
    false,
    joinContextSections,
    accountBrandMediaDescriptor,
  );
  expect(output.tools).toEqual([tools[0]]);
  expect(output.messages[0]?.content).toEqual(content);
  expect(output.messages).toHaveLength(3);
  const ordinaryContext = [
    { name: 'ordinary', text: 'ordinary runtime context' },
  ];
  expect(output.messages[1]?.source).toEqual({
    kind: 'runtime-context',
    form: 'snapshot',
    sections: ordinaryContext,
  });
  expect(output.messages[1]?.content).toEqual([
    { type: 'text', text: joinContextSections(ordinaryContext) },
  ]);
  expect(JSON.stringify(output)).toContain('ordinary: retain');
  expect(JSON.stringify(output)).not.toContain('BrandMedia');
});
