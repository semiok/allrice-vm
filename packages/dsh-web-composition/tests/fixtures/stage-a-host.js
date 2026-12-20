import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { argv, cwd } from 'node:process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';

/* global AbortController, AbortSignal */

const require = createRequire(argv[1]);
const { LlmAdapter } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);

export const inject = [
  'agentPresets',
  'agents',
  'attachments',
  'sessions',
  'workspaceRegistry',
  'sessionController',
  'sessionQuery',
  'subagents',
  'schedule',
  'shell',
  'sandboxPolicy',
  'terminalController',
  'llm',
];

const provider = 'allrice-stage-a-contract';
const model = 'fixture-model';
const output = new URL('stage-a-contract.json', import.meta.url);

async function publish(receipt) {
  const staged = new URL('stage-a-contract.tmp', import.meta.url);
  await writeFile(staged, JSON.stringify(receipt));
  await rename(staged, output);
}

async function until(read, matches, signal) {
  for (;;) {
    signal.throwIfAborted();
    const result = await read();
    if (matches(result)) return result;
    await delay(25, undefined, { signal });
  }
}

async function inspectSession(ctx, sessionId, signal) {
  using cut = await ctx.sessionQuery.observeSession(sessionId, {
    signal,
    projectionMode: 'none',
  });
  if (cut.header.id !== sessionId) throw Error('Observed a different Session');
  return { meta: cut.header, events: cut.events };
}

class FixtureModel extends LlmAdapter {
  calls = [];
  async listModels() {
    return [{ provider, id: model, name: model }];
  }
  async *stream({ messages, tools }) {
    this.calls.push({
      system: JSON.stringify(
        messages.filter(
          ({ role }) => role === 'system' || role === 'developer',
        ),
      ),
      tools: tools.map(({ name }) => name),
    });
    let text = 'stage-a-contract-reply';
    const content = messages.flatMap((message) => message.content);
    if (
      content.some(
        (part) =>
          part.type === 'text' &&
          part.text === 'Stage A conversation attachment',
      )
    ) {
      const seen = content.some(
        (part) =>
          part.type === 'text' &&
          part.text.includes('stage-a-upload.txt') &&
          part.text.includes('verbatim read-only copy'),
      );
      if (!seen || !content.some(({ type }) => type === 'image'))
        throw Error('Native model input lost an attachment');
      const { events } = await inspectSession(this.ctx, this.attachmentSession);
      const accepted = events.findLast(
        (event) => event.type === 'user/message',
      );
      const file = accepted?.data.content.find((part) => part.type === 'file');
      if (!file || file.attachment.name !== 'stage-a-upload.txt')
        throw Error('Native journal lost its immutable file reference');
      const chunks = [];
      for await (const bytes of this.ctx.attachments.readFileStream(
        file.attachment,
      ))
        chunks.push(bytes);
      if (Buffer.concat(chunks).toString() !== 'Stage A upload bytes')
        throw Error('Native attachment bytes diverged');
      text = 'stage-a-attachment-proof';
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 3 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function exercise(ctx, adapter, signal) {
  const workspacePath = join(cwd(), 'stage-a');
  await mkdir(workspacePath);
  const workspace = await ctx.workspaceRegistry.create(
    workspacePath,
    'Stage A workspace',
  );
  const register = (id, prefix) =>
    ctx.agentPresets.register({
      id,
      name: id,
      plugins: [
        { name: '@deepseek-ai/dsh-persona', config: { prefix } },
        { name: '@deepseek-ai/dsh-tool-fs' },
      ],
    });
  const disposeA = await register('a0-employee-v1', 'STAGE_A_PERSONA_V1');
  const disposeB = await register('a0-employee-v2', 'STAGE_A_PERSONA_V2');
  // The Host owns these definitions until it retires, including cold reads.
  ctx.effect(() => async () => {
    await Promise.all([disposeA(), disposeB()]);
  });
  const create = (agentPreset) =>
    ctx.sessionController.create({ workspaceId: workspace.id, agentPreset });
  const a = await create('a0-employee-v1');
  adapter.attachmentSession = a.sessionId;
  const standard = await ctx.sessionController.create({
    workspaceId: workspace.id,
    sessionId: a.sessionId,
  });
  const restored = await ctx.sessionController.create({
    workspaceId: workspace.id,
    sessionId: a.sessionId,
    agentPreset: 'a0-employee-v1',
  });
  const b = await create('a0-employee-v2');
  const parent = ctx.agents.get(a.sessionId);
  if (
    !parent ||
    !workspace.sessionIds.includes(a.sessionId) ||
    !workspace.sessionIds.includes(b.sessionId)
  )
    throw new Error('Native Workspace membership missing');

  const address = { kind: 'session', sessionId: a.sessionId };
  const firstStream = ctx.sessionController.follow({ address }, signal);
  const follow = firstStream[Symbol.asyncIterator]();
  let initial,
    committed = [],
    next;
  try {
    initial = (await follow.next()).value;
    if (initial?.type !== 'snapshot') throw new Error('No opening snapshot');
    const ack = await ctx.sessionController.prompt(
      {
        mode: 'queue',
        sessionId: a.sessionId,
        requestId: randomUUID(),
        content: [{ type: 'text', text: 'Stage A foreground contract' }],
      },
      signal,
    );
    if (!ack?.accepted) throw Error('Native inbox ACK missing');
    while ((next = await follow.next()).value?.type === 'event') {
      const event = next.value.event;
      committed.push(event.seq);
      if (event.type === 'turn/end') break;
    }
  } finally {
    await follow.return();
  }
  const reopenedStream = ctx.sessionController.follow({ address }, signal);
  const reopened = reopenedStream[Symbol.asyncIterator]();
  let resumed, page;
  try {
    resumed = (await reopened.next()).value;
    if (resumed?.type !== 'snapshot') throw Error('No resume snapshot');
    page = await ctx.sessionController.events(
      { address, throughSeq: resumed.cursor, maxMessages: 8 },
      signal,
    );
  } finally {
    await reopened.return();
  }
  const child = await ctx.subagents.startActivation({
    provider: 'spawn',
    label: 'Stage A scoped child',
    delivery: 'caller',
    signal,
    parent,
    prompt: [{ type: 'text', text: 'Stage A child contract' }],
  });
  let childInspection;
  try {
    await child.result;
    childInspection = await inspectSession(ctx, child.childId, signal);
  } finally {
    await child.dispose();
  }

  if (ctx.agents.get(child.childId))
    throw Error('Continuation fixture still has a live child Agent');
  const continuationId = await ctx.subagents.sendMessage(
    parent,
    child.childId,
    [{ type: 'text', text: 'Stage A child continuation' }],
    { signal },
  );
  const continued = await until(
    () => inspectSession(ctx, child.childId, signal),
    ({ events }) =>
      events.filter((event) => event.type === 'turn/end').length >= 2,
    signal,
  );

  const coldId = 'session-' + randomUUID();
  const owned = await ctx.agents.create({
    sessionId: coldId,
    meta: { cwd: workspacePath, agentPreset: 'a0-employee-v2' },
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, 'a0-employee-v2');
    },
    signal,
  });
  try {
    await workspace.attachSession(coldId);
    if (!(await ctx.sessions.flush(owned.agent.session)))
      throw Error('Native session persistence did not acknowledge');
  } finally {
    await owned.dispose();
  }
  if (ctx.agents.get(coldId))
    throw Error('Cold fixture still has a live Agent');
  const task = await ctx.schedule.create(
    {
      title: 'Stage A delivery receipt',
      prompt: 'Stage A scheduled contract',
      timing: { kind: 'after', after_seconds: 1 },
      target: { kind: 'session', sessionId: coldId },
    },
    undefined,
    signal,
  );
  const history = await until(
    () => ctx.schedule.history({ id: task.id, limit: 10 }),
    (result) => result.records?.length === 1,
    signal,
  );
  const receipt = history.records[0];
  const scheduled = await until(
    () => inspectSession(ctx, coldId, signal),
    ({ events }) => events.some((event) => event.type === 'turn/end'),
    signal,
  );

  const resumedAgent = ctx.agents.get(coldId);
  if (!resumedAgent) throw Error('Schedule did not resume its persisted Agent');
  const resumedPreset = ctx.agentPresets.composedPreset(resumedAgent.ctx);

  const sandboxPolicy = ctx.sandboxPolicy.resolve({ session: parent.session });
  const shell = await (
    await ctx.shell.execute(
      ctx.shell.resolve({
        command: 'printf stage-a-shell-contract',
        workdir: workspacePath,
        timeoutMs: 5000,
        sandboxPolicy,
      }),
    )
  ).result();
  const terminal = await ctx.terminalController.create(
    parent,
    { id: randomUUID(), cols: 80, rows: 24 },
    signal,
  );
  let listed;
  try {
    listed = ctx.terminalController.list(a.sessionId).map(({ id }) => id);
  } finally {
    await ctx.terminalController.close(parent, terminal.id);
  }

  return {
    workspaceId: workspace.id,
    original: a,
    standard,
    restored,
    nextRevision: b,
    child: {
      id: child.childId,
      parent: childInspection.meta.parentSession,
      preset: childInspection.meta.agentPreset,
      continuation: {
        firstId: child.messageId,
        nextId: continuationId,
        preset: continued.meta.agentPreset,
        completed:
          continued.events.filter((event) => event.type === 'turn/end').at(-1)
            .data.reason.kind === 'completed',
        inJournal: continued.events.some((event) =>
          JSON.stringify(event.data).includes(continuationId),
        ),
      },
    },
    initial: {
      cursor: initial.cursor,
      preset: initial.projections.values.agentPreset,
    },
    committed,
    resumed: {
      cursor: resumed.cursor,
      preset: resumed.projections.values.agentPreset,
    },
    history: page.records.map(({ event }) => event.seq),
    schedule: {
      id: task.id,
      sessionId: coldId,
      resumedPreset,
      completed:
        scheduled.events.find((event) => event.type === 'turn/end').data.reason
          .kind === 'completed',
      ...receipt,
      inJournal: scheduled.events.some((event) =>
        JSON.stringify(event.data).includes(receipt.messageId),
      ),
    },
    sandbox: {
      mode: sandboxPolicy.mode,
      exit: shell.exitCode,
      stdout: shell.stdout.text,
    },
    terminal: {
      id: terminal.id,
      listed,
      remaining: ctx.terminalController.list(a.sessionId).length,
    },
    calls: adapter.calls,
  };
}

export function apply(ctx) {
  ctx.effect(() => {
    const adapter = new FixtureModel();
    adapter.ctx = ctx;
    const remove = ctx.llm.registerAdapter([provider], adapter);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(40_000)]);
    const task = delay(0, undefined, { signal })
      .then(() => exercise(ctx, adapter, signal))
      .then(
        (result) => publish({ result }),
        (cause) => publish({ error: cause?.stack ?? String(cause) }),
      );
    return async () => {
      stop.abort();
      try {
        await task;
      } finally {
        remove();
      }
    };
  });
}
