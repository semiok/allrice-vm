import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ModelSourceHistoryProof } from '@allrice/contracts';

export type CapabilityToolContext = NonNullable<
  Parameters<Context['systemPrompt']['assemble']>[0]
>;

export type CapabilityHistory = {
  request: GenerateOptions;
  grant?: string;
  history?: ModelSourceHistoryProof[];
  memoryFrames?: readonly { messageId: string; digest: string }[];
};

export type NativeCompactionInput = Readonly<{
  sessionId: string;
  requestId: string;
  messageId: string;
  cursor: number;
}>;

/** Account assembly and execution keep ownership of the native hooks. A
 * capability contributes only for its own input and authorization scope. */
export interface CapabilityPolicy {
  isolates(agent: Agent): boolean;
  canPrepareOrdinaryTools(agent: Agent): boolean;
  observeTools(input: {
    agent: Agent;
    context: CapabilityToolContext;
    readSignal?: AbortSignal | undefined;
    human: boolean;
    memory: boolean;
    retain: boolean;
  }): Promise<boolean>;
  permitsTool(agent: Agent, name: string): boolean;
  definition(
    agent: Agent,
    name: string,
    retain?: boolean,
  ): ToolDefinition | undefined;
  guardsTool(name: string, args: unknown): boolean;
  permitsExecution(agent: Agent, signal: AbortSignal, name: string): boolean;
  execute<T>(
    agent: Agent,
    assembly: AbortSignal,
    signal: AbortSignal,
    next: () => Promise<T>,
    onDenied: () => void,
  ): Promise<T>;
  protectsContext(agent: Agent, signal: AbortSignal): boolean;
  blocksTransfer(agent: Agent, signal: AbortSignal): boolean;
  assertVocationalAllowed(agent: Agent, signal: AbortSignal): void;
  projectHistory(input: {
    original: GenerateOptions;
    request: GenerateOptions;
    agent: Agent | undefined;
    events?: readonly SessionEvent[] | undefined;
    human: boolean;
    join: typeof joinContextSections;
    automationInputId?: string | undefined;
    personalMemoryInput?: string | undefined;
    compactionInput?: NativeCompactionInput | undefined;
    signal: AbortSignal;
  }): Promise<CapabilityHistory | undefined>;
}

export function canTransferProtectedReply(name: string) {
  return (
    name === 'web_search' ||
    name === 'schedule_create' ||
    name === 'schedule_edit' ||
    name === 'schedule_update'
  );
}

const registered = new WeakMap<Context, CapabilityPolicy[]>();

export function registerAccountCapability(
  ctx: Context,
  policy: CapabilityPolicy,
) {
  const existing = registered.get(ctx);
  if (existing) existing.push(policy);
  else registered.set(ctx, [policy]);
}

export function accountCapabilities(ctx: Context): readonly CapabilityPolicy[] {
  return registered.get(ctx) ?? [];
}
