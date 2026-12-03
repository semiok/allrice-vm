import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(argv[1]);
const { LlmAdapter, isAgentLoopRequest } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);
const tool = 'mcp__allrice__vocational_author_personal_skill';
const fixture = dirname(fileURLToPath(import.meta.url));
export const inject = [
  'llm',
  'tools',
  'sessionController',
  'workspaceRegistry',
];

export function apply(ctx) {
  const ids = [
    'd3010000-0000-4000-8000-000000000001',
    'd3010000-0000-4000-8000-000000000002',
  ];
  const settled = new Set();
  ctx.effect(() =>
    ctx.tools.register({
      name: tool,
      description: 'Synthetic preview receipt for the browser fixture.',
      parameters: {
        type: 'object',
        properties: { draftId: { type: 'string' } },
        required: ['draftId'],
      },
      output: {
        schema: { type: 'string' },
        render: (_ctx, text) => [{ type: 'text', text }],
      },
      execute({ draftId }) {
        settled.add(draftId);
        return JSON.stringify({
          kind: 'allrice-employee-skill-draft-v1',
          draftId,
        });
      },
    }),
  );
  class Model extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'authored-fixture', name: 'Author fixture' }];
    }
    async *stream(request) {
      const next = ids[settled.size];
      const lastUser = request.messages.findLastIndex(
        ({ role }) => role === 'user',
      );
      const lastTool = request.messages.findLastIndex(
        ({ role }) => role === 'tool',
      );
      await writeFile(
        join(fixture, 'authored-model.json'),
        JSON.stringify({
          agentLoop: isAgentLoopRequest(request),
          lastUser,
          lastTool,
          next,
          tools: request.tools?.map(({ name }) => name),
        }),
      );
      if (isAgentLoopRequest(request) && next && lastUser > lastTool) {
        const block = {
          type: 'tool-call',
          name: tool,
          id: next,
          arguments: JSON.stringify({ draftId: next }),
        };
        yield { type: 'block-start', blockType: 'tool-call', index: 0 };
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: next,
          name: tool,
          argumentsDelta: block.arguments,
        };
        yield { type: 'block-end', index: 0, block };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        const text = '已准备技能预览。';
        yield { type: 'block-start', blockType: 'text', index: 0 };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  }
  ctx.effect(() =>
    ctx.llm.registerAdapter(['account-workbench-fixture'], new Model()),
  );
  ctx.effect(() => {
    void (async () => {
      const cwd = join(fixture, 'author-employee');
      await mkdir(cwd);
      const workspace = await ctx.workspaceRegistry.create(cwd, '产品策划');
      const root = await ctx.sessionController.create({
        workspaceId: workspace.id,
        agentPreset: 'standard',
      });
      await writeFile(
        join(fixture, 'authored-skill.json'),
        JSON.stringify({
          nativeSessionId: root.sessionId,
          nativeWorkspaceId: workspace.id,
        }),
      );
    })();
  });
}
