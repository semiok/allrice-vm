import type { Context } from '@deepseek-ai/cordis';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import {
  accountSystemPrompt,
  accountTools,
} from '../src/native-web/account-system-prompt.js';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import type { ToolExecutionInput } from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';

export function scheduleFixtureRrule(
  timestamp: number,
  recurrence = 'FREQ=DAILY;COUNT=1',
) {
  const utc = new Date(timestamp)
    .toISOString()
    .slice(0, 19)
    .replaceAll('-', '')
    .replaceAll(':', '');
  return `DTSTART:${utc}Z\nRRULE:${recurrence}`;
}

/** Mount the public direct registry and its data services for isolated tools. */
export async function loadFixtureToolRuntime(ctx: Context) {
  if (!ctx.get('sessionData')) await ctx.plugin(SessionData).await();
  if (!ctx.get('sessionProjections'))
    await ctx.plugin(SessionProjections).await();
  await ctx.plugin(accountSystemPrompt(SystemPrompt), {}).await();
  await ctx.plugin(accountTools(ToolRuntime)).await();
  await ctx.plugin(NativeTools).await();
}

/** Dispatch a single model call through the public batch pipeline. */
export async function executeNativeTool(
  tools: Pick<Context['tools'], 'execute'>,
  input: Pick<
    ToolExecutionInput,
    'callId' | 'name' | 'arguments' | 'signal' | 'agent'
  >,
) {
  const reply = await tools.execute({
    signal: input.signal,
    ...(input.agent && { agent: input.agent }),
    calls: [
      {
        type: 'tool-call',
        id: input.callId,
        name: input.name,
        arguments: JSON.stringify(input.arguments) ?? '',
      },
    ],
  });
  const [call] = reply.results;
  if (reply.results.length !== 1 || call?.callId !== input.callId)
    throw new Error('Native tool test received an unrelated batch receipt');
  return call.result;
}
