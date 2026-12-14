import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const require = createRequire(argv[1]);
const { LlmAdapter, isAgentLoopRequest } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);
const tool = 'mcp__allrice__vocational_author_personal_skill';
const delegation = 'delegate_to_colleague';
const delegationId = 'd3010000-0000-4000-8000-000000000090';
const fixture = dirname(fileURLToPath(import.meta.url));
export const inject = [
  'llm',
  'tools',
  'sessionController',
  'workspaceRegistry',
  'webServer',
];

export function apply(ctx) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/api/v1/d-entry/panels',
      async handler(incoming, outgoing) {
        const destination = await readFile(
          join(fixture, 'authored-panel-origin.txt'),
          'utf8',
        ).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        const { pathname, search } = new URL(incoming.url, 'http://127.0.0.1');
        if (
          !destination ||
          !/^\/api\/v1\/d-entry\/panels\/[^/]+\/skills\/authored\/[^/]+$/.test(
            pathname,
          ) ||
          !['GET', 'POST'].includes(incoming.method)
        ) {
          outgoing.writeHead(404).end();
          return;
        }
        const target = new URL(destination);
        if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1')
          throw Error('Authored Skill fixture requires a loopback listener');
        const headers = { 'x-fixture-authored-browser-request': '1' };
        for (const key of [
          'cookie',
          'content-type',
          'x-allrice-expected-viewer-id',
          'x-allrice-expected-session-id',
          'x-allrice-organization-id',
          'x-allrice-workspace-id',
        ])
          if (incoming.headers[key]) headers[key] = incoming.headers[key];
        if (incoming.headers.origin === 'http://' + incoming.headers.host)
          headers.origin = target.origin;
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const response = await globalThis.fetch(
          new URL(pathname + search, target),
          {
            method: incoming.method,
            headers,
            ...(chunks.length && { body: Buffer.concat(chunks) }),
          },
        );
        outgoing
          .writeHead(response.status, Object.fromEntries(response.headers))
          .end(Buffer.from(await response.arrayBuffer()));
      },
    }),
  );
  const ids = [
    'd3010000-0000-4000-8000-000000000001',
    'd3010000-0000-4000-8000-000000000002',
  ];
  const settled = new Set();
  let continuationRequests = 0;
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
  ctx.effect(() =>
    ctx.tools.register({
      name: delegation,
      description: 'Synthetic delegation receipt for the browser fixture.',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object' },
        render: (_args, result) => [
          { type: 'text', text: JSON.stringify(result) },
        ],
        presentationMeta: (_args, result) => result,
      },
      execute: () => ({ delegationId, state: 'queued' }),
    }),
  );
  class Model extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'authored-fixture', name: 'Author fixture' }];
    }
    async *stream(request) {
      const continuationProbe = join(fixture, 'continuation-model-calls.txt');
      if (
        isAgentLoopRequest(request) &&
        (await readFile(continuationProbe).then(
          () => true,
          (error) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          },
        ))
      ) {
        await writeFile(continuationProbe, String(++continuationRequests));
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure:
              continuationRequests === 1
                ? { code: 'PI_AI_ERROR', message: 'Fixture model failure' }
                : { code: 'UNKNOWN', message: 'terminated' },
          },
        };
        return;
      }
      const plan = await readFile(join(fixture, 'authored-drafts.json'), 'utf8')
        .then(JSON.parse)
        .catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return ids.map((id) => ({ callId: id, draftId: id }));
        });
      const next = plan[settled.size];
      const lastUser = request.messages.findLastIndex(
        ({ role }) => role === 'user',
      );
      const lastTool = request.messages.findLastIndex(
        ({ role }) => role === 'tool',
      );
      const delegationRequested = request.messages[lastUser]?.content.some(
        (part) => part.type === 'text' && part.text === '把复核交给同事。',
      );
      const call = delegationRequested
        ? { id: delegationId, name: delegation, arguments: '{}' }
        : next && {
            id: next.callId,
            name: tool,
            arguments: JSON.stringify({ draftId: next.draftId }),
          };
      await writeFile(
        join(fixture, 'authored-model.json'),
        JSON.stringify({
          agentLoop: isAgentLoopRequest(request),
          lastUser,
          lastTool,
          next: next?.callId,
          tools: request.tools?.map(({ name }) => name),
        }),
      );
      if (isAgentLoopRequest(request) && call && lastUser > lastTool) {
        if (
          delegationRequested &&
          ![tool, delegation].every((name) =>
            request.tools.some((candidate) => candidate.name === name),
          )
        )
          throw Error('Expected both tool definitions in the same request');
        const block = { type: 'tool-call', ...call };
        yield { type: 'block-start', blockType: 'tool-call', index: 0 };
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: call.id,
          name: call.name,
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
