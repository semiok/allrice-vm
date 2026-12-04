import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  createDEntryDelegationToolInput,
  DEntryDelegationReturnTextLimit,
  DEntryDelegationToolName,
} from './account-delegation-wire.js';
import type { z as Zod } from 'zod';
import { createRequire } from 'node:module';
import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type {
  DEntryAccountHostKey,
  DEntryEmployeePresetSnapshot,
  DEntryEmployeeSessionBinding,
  ACCOUNT_OPENAI_SOL_HIGH,
} from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type * as NativeCommands from '@deepseek-ai/dsh-commands';
import type * as NativeScope from '@deepseek-ai/dsh-scope';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type * as NativeSystemPrompt from '@deepseek-ai/dsh-system-prompt';
import type { GenerateOptions, UserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { NativeWebModelAdapter } from './launch.js';
import { isDeepStrictEqual } from 'node:util';
import {
  accountEmployeePresetTools,
  accountEmployeeDispatchTools,
  accountEmployeeToolPromptProof,
  accountWebSearchProof,
  createAccountSubagentAuthority,
  installAccountEmployeeTools,
  loadAccountEmployeeToolModules,
} from './account-employee-tool-guard.js';
import type { AccountWorkspaceIdentity } from './account-employee-workspaces.js';
import { createStageAAccountGuest } from './account-guest-runtime.js';
import {
  createAccountAntCollab,
  createAccountAntCollabPreferenceStore,
} from './account-ant-collab.js';
import type { AntCollabPreference } from './account-ant-collab.js';
import {
  accountBrandMediaUnavailable,
  createAccountBrandMedia,
  logAccountBrandMediaUnavailable,
  type AccountBrandMediaDescriptor,
} from './account-brand-media.js';
import { assertNativeEmployeeAgent } from './employee-session-native.js';
import {
  activatePendingAccountRecovery,
  readAccountRecoveryCut,
  readPendingAccountRecovery,
  type PendingAccountRecovery,
} from './account-pending-recovery.js';

import {
  accountGuestProviderProof,
  hasAccountTerminalProvider,
  installAccountTerminalBroker,
} from './account-terminal-provider.js';
import type AccountAttachmentStore from './account-attachment-store.js';
import {
  installAccountGoalGuest,
  loadAccountGoalTools,
} from './account-goal-guest.js';
import {
  AccountAttachmentFailure,
  attachmentErrorType,
  logAccountAttachment,
} from './attachment-diagnostics.js';

type WriteCommand =
  | 'begin-a2-write'
  | 'finish-a2-write'
  | 'begin-terminal-a2-write'
  | 'discard-terminal-a2-write'
  | 'begin-attachment'
  | 'publish-attachment'
  | 'finish-attachment';

export const name = 'allrice-account-guest-control';
export const inject = [
  'agentPresets',
  'agentTeams',
  'storageDomain',
  'agents',
  'attachments',
  'commands',
  'connection',
  'fileUploads',
  'goals',
  'sandboxPolicy',
  'sessionController',
  'sessionPersistence',
  'sessionProjections',
  'sessions',
  'shellEnv',
  'skills',
  'subprocess',
  'systemPrompt',
  'subagents',
  'tools',
  'userQuestions',
  'workingDirectory',
  'workspaceController',
  'workspaceRegistry',
];

type Configuration = {
  host: DEntryAccountHostKey;
  employees: readonly AccountWorkspaceIdentity[];
  presets: readonly DEntryEmployeePresetSnapshot[];
  seal: { runtimeDigest: string; bwrapSha256: string };
  plugins: PresetDefinition['plugins'];
  cliPath: string;
  reverseOrigin: string;
  attachmentUploadMaxBytes: number;
  previewMaxBytes: number;
  egressCapability: string;
  secret: string;
  modelSelection?: true;
  openAiSolHigh?: Pick<
    typeof ACCOUNT_OPENAI_SOL_HIGH,
    'provider' | 'model' | 'reasoningEffort'
  >;
  webSearchEnabled?: true;
  goalEnabled?: true;
  brandMedia?: AccountBrandMediaDescriptor;
};

type AccountModel = {
  provider: 'openai-codex' | 'openai';
  model: string;
  reasoningEffort: string;
};

type Facts = Readonly<{
  messageId: string;
  cursor: number;
  observedCursor: number;
  terminal: 'succeeded' | 'failed' | null;
}>;

export type NativeInboxLookup = (
  | Readonly<{
      source: 'prompt' | 'delegation';
      requestId: string;
      scopeId: string;
      messageId?: string;
    }>
  | Readonly<{
      source: 'prompt' | 'schedule' | 'recovery' | 'delegation';
      requestId?: string;
      messageId: string;
      scopeId?: string;
    }>
) &
  Readonly<{ teamReturn?: true }>;

export type NativeDelegationInboxLookup = Readonly<
  | { requestId: string; scopeId: string; messageId?: never; legacy?: never }
  | { requestId: string; scopeId?: never; messageId?: never; legacy: true }
  | {
      requestId: string;
      scopeId?: never;
      messageId: string;
      cursor: number;
      legacy?: never;
    }
> &
  Readonly<{ teamReturn?: true }>;

function nativeRequestScope(source: UserMessage['source']) {
  return source?.kind === 'user' &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'scopeId' in source.principal &&
    typeof source.principal.scopeId === 'string'
    ? source.principal.scopeId
    : undefined;
}

function matchesNativeRequest(
  source: UserMessage['source'],
  wanted: Pick<NativeInboxLookup, 'requestId' | 'scopeId'>,
) {
  return (
    source?.kind === 'user' &&
    'rpcId' in source &&
    typeof source.rpcId === 'string' &&
    (wanted.requestId === undefined || source.rpcId === wanted.requestId) &&
    (wanted.scopeId === undefined ||
      nativeRequestScope(source) === wanted.scopeId)
  );
}

type NativeInboxInspection = Pick<
  Awaited<ReturnType<Context['sessionController']['inspect']>>,
  'events' | 'inheritedEventCount'
>;

function failedClaimedReturn(
  events: NativeInboxInspection['events'],
  messageId: string,
) {
  const pending: string[] = [];
  let turn: number | undefined;
  let claimed: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn;
    if (event.type === 'turn/end' && event.data.turn === turn) {
      if (claimed === turn)
        return (
          event.data.reason.kind !== 'completed' &&
          event.data.reason.kind !== 'interrupted'
        );
      turn = undefined;
    }
    if (
      event.type !== 'agent/inbox/spliced' ||
      event.data.target !== 'next-turn'
    )
      continue;
    const { start, removedCount = 0, inserted, outcome } = event.data;
    if (start < 0 || start + removedCount > pending.length) return false;
    const removed = pending.splice(
      start,
      removedCount,
      ...inserted.map(({ id }) => id),
    );
    // rc.2 claims next-turn at its head while an open turn owns the splice.
    // Queue cancellations instead carry a durable canceled outcome.
    if (
      turn !== undefined &&
      start === 0 &&
      removed.length === 1 &&
      removed[0] === messageId &&
      inserted.length === 0 &&
      outcome === undefined
    )
      claimed = turn;
  }
  return false;
}

export function nativeInboxFacts(
  inspection: NativeInboxInspection,
  wanted: NativeInboxLookup,
): Facts | null {
  // Seeded history belongs to another Session, even when it reuses the
  // original message id. The accepted cursor is the first actual splice.
  const events = inspection.events.slice(inspection.inheritedEventCount);
  type Event = (typeof events)[number];
  type Input = Extract<Event, { type: 'user/message' }>['data'];
  let messageId = wanted.messageId;
  function matchesInput({ id, source }: Input) {
    if (messageId !== undefined && id !== messageId) return false;
    // The runtime schedule plugin extends the native discriminator when loaded.
    const kind: string = String(source?.kind);
    if (wanted.source === 'schedule') return kind === 'schedule';
    if (wanted.source === 'recovery' && kind === 'schedule') return true;
    return matchesNativeRequest(source, wanted);
  }
  if (messageId === undefined) {
    if (
      (wanted.source !== 'prompt' && wanted.source !== 'delegation') ||
      !wanted.requestId ||
      !wanted.scopeId
    )
      return null;
    const matches = new Set<string>();
    for (const event of events) {
      if (event.type === 'agent/inbox/spliced') {
        for (const inserted of event.data.inserted)
          if (matchesInput(inserted)) matches.add(inserted.id);
      }
      if (matches.size > 1) return null;
    }
    [messageId] = matches;
    if (!messageId) return null;
  }
  const insertion = events.find(
    (event) =>
      event.type === 'agent/inbox/spliced' &&
      event.data.inserted.some(matchesInput),
  );
  const input = events.find(
    (event) => event.type === 'user/message' && matchesInput(event.data),
  );
  const accepted = insertion ?? input;
  if (!accepted) return null;
  let terminal: Facts['terminal'] = null;
  if (input) {
    const start = events.findLast(
      (event) =>
        event.seq < input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    const ended = events.find(
      (event) =>
        event.seq > input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    if (
      start?.type === 'turn/start' &&
      ended?.type === 'turn/end' &&
      ended.data.turn === start.data.turn &&
      (wanted.source !== 'delegation' ||
        ended.data.reason.kind !== 'interrupted')
    )
      terminal =
        ended.data.reason.kind === 'completed' ? 'succeeded' : 'failed';
  } else if (
    wanted.source === 'delegation' &&
    wanted.teamReturn === true &&
    messageId &&
    failedClaimedReturn(events, messageId)
  ) {
    terminal = 'failed';
  }
  return {
    messageId,
    cursor: accepted.seq,
    observedCursor: events.at(-1)!.seq,
    terminal,
  };
}

export async function readNativeDelegationJournal(
  ctx: Pick<Context, 'sessions' | 'sessionPersistence'>,
  id: SessionId,
  signal: AbortSignal,
) {
  const live = ctx.sessions.get(id);
  if (live && !(await ctx.sessions.flush(live)))
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  const stored = await ctx.sessionPersistence.open(id, 'read', { signal });
  try {
    const { events } = await stored.read(0, undefined, { signal });
    if (stored.header.id !== id || live !== ctx.sessions.get(id))
      throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
    signal.throwIfAborted();
    return { events, inheritedEventCount: stored.inheritedEventCount };
  } finally {
    await stored.close();
  }
}

export async function readAccountNativeInbox(
  ctx: Pick<Context, 'sessions' | 'sessionPersistence' | 'sessionController'>,
  args: NativeInboxLookup & { id: string },
  signal: AbortSignal,
) {
  const id = args.id as SessionId;
  // A cold inspect fills interrupted turns for display. Only the original
  // persisted events can establish a delegation terminal.
  if (args.source === 'delegation')
    return nativeInboxFacts(
      await readNativeDelegationJournal(ctx, id, signal),
      args,
    );
  const live = ctx.sessions.get(id);
  const snapshot = await ctx.sessionController.inspect(id, signal);
  const facts = nativeInboxFacts(snapshot, args);
  if (!facts) return null;
  if (
    live &&
    (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  signal.throwIfAborted();
  return facts;
}

export function nativeDelegationReceipt(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  wanted: NativeDelegationInboxLookup,
  nativeSessionId?: string,
) {
  if (
    !/^[a-f0-9]{64}$/.test(wanted.requestId) ||
    (wanted.messageId === undefined &&
      !wanted.scopeId &&
      wanted.legacy !== true)
  )
    return null;
  const messages = new Set<string>();
  let claimed = false;
  for (const event of inspection.events.slice(inspection.inheritedEventCount)) {
    const inputs =
      event.type === 'agent/inbox/spliced'
        ? event.data.inserted
        : event.type === 'user/message'
          ? [event.data]
          : [];
    for (const { id, source } of inputs) {
      if (
        (wanted.messageId === undefined || id === wanted.messageId) &&
        (wanted.legacy !== true || nativeRequestScope(source)) &&
        matchesNativeRequest(source, wanted)
      ) {
        messages.add(id);
        if (event.type === 'user/message') claimed = true;
      }
    }
  }
  if (messages.size !== 1) return null;
  const facts = nativeInboxFacts(inspection, {
    messageId: [...messages][0]!,
    source: 'delegation',
    requestId: wanted.requestId,
    scopeId: wanted.scopeId,
    teamReturn: wanted.teamReturn,
  });
  if (wanted.messageId !== undefined && facts?.cursor !== wanted.cursor)
    return null;
  claimed ||= wanted.teamReturn === true && facts?.terminal === 'failed';
  const recoveryCut =
    !claimed &&
    nativeSessionId !== undefined &&
    wanted.messageId !== undefined &&
    wanted.cursor !== undefined &&
    readAccountRecoveryCut(inspection, {
      nativeSessionId,
      messageId: wanted.messageId,
      requestId: wanted.requestId,
      cursor: wanted.cursor,
    });
  return (
    facts && {
      ...facts,
      claimed,
      ...(recoveryCut && {
        recoveryCut: {
          kind: recoveryCut.kind,
          checkpointId: recoveryCut.checkpointId,
        },
      }),
    }
  );
}

export function nativeDelegationIssuer(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  callId: string,
) {
  const events = inspection.events.slice(inspection.inheritedEventCount);
  const call = events.findLastIndex(
    (event) =>
      event.type === 'tool/call' &&
      event.data.callId === callId &&
      event.data.name === 'delegate_to_colleague',
  );
  if (
    call < 0 ||
    events
      .slice(call + 1)
      .some(
        (event) =>
          event.type === 'turn/end' ||
          event.type === 'turn/start' ||
          (event.type === 'tool/result' &&
            event.data.message.toolCallId === callId),
      )
  )
    return null;
  for (let index = call - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === 'turn/start' || event.type === 'turn/end') return null;
    if (event.type === 'user/message') {
      const { source, id } = event.data;
      // These rc.2 projections can follow the actual inbox message in the
      // same step. A direct message or a subagent input still ends this scan.
      if (
        (source.kind === 'model-selection' && source.form === 'notice') ||
        [
          'runtime-context',
          'skill-catalog',
          'skill-invocation',
          'time-context',
        ].includes(source.kind)
      )
        continue;
      return source?.kind === 'user' &&
        'rpcId' in source &&
        typeof source.rpcId === 'string'
        ? id
        : null;
    }
  }
  return null;
}

/** Only the completed native turn containing this queue message contributes
 * result text. Later turns, inherited history, reasoning and tool output do not. */
export function nativeDelegationResult(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  messageId: string,
  requestId: string,
  forTeamReturn = false,
) {
  if (
    nativeInboxFacts(inspection, { messageId, requestId, source: 'prompt' })
      ?.terminal !== 'succeeded'
  )
    return null;
  const events = inspection.events.slice(inspection.inheritedEventCount);
  const input = events.findIndex(
    (event) => event.type === 'user/message' && event.data.id === messageId,
  );
  if (input < 0) return null;
  for (
    let index = input + 1, result: string | null = null;
    index < events.length;
    index++
  ) {
    const event = events[index]!;
    if (event.type === 'turn/end') return result;
    if (event.type === 'turn/start') return null;
    if (event.type === 'assistant/message' && !event.data.interrupted) {
      const text = event.data.message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!text) continue;
      if (!forTeamReturn) result = text.slice(0, 2048);
      else if (text.length <= DEntryDelegationReturnTextLimit) result = text;
      else {
        const omitted = '\n… 中间内容已省略，完整结果见同事会话 …\n';
        const head = Math.floor(
          (DEntryDelegationReturnTextLimit - omitted.length) / 2,
        );
        result =
          text.slice(0, head) +
          omitted +
          text.slice(
            -(DEntryDelegationReturnTextLimit - head - omitted.length),
          );
      }
    }
  }
  return null;
}

function matches(expected: string, supplied: string | null) {
  return (
    supplied !== null &&
    /^[0-9a-f]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  );
}

/** Only the original positive A2 join reaches this reporter. Keep delivering
 * that exact receipt while the Guest is alive, including after a lost response
 * to a committed acknowledgement. A failed send does not authorize any write. */
export async function submitAccountWriteReceipt(
  send: (signal: AbortSignal) => Promise<void>,
  lifetime: AbortSignal,
  waitForRetries = false,
): Promise<void> {
  async function resend() {
    for (let wait = 125; ; wait = Math.min(wait * 2, 5_000)) {
      try {
        await delay(wait, undefined, { signal: lifetime, ref: false });
      } catch (error) {
        if (lifetime.aborted) return;
        throw error;
      }
      try {
        await send(AbortSignal.any([lifetime, AbortSignal.timeout(3_000)]));
        return;
      } catch {
        if (lifetime.aborted) return;
        // The same receipt is still pending. Back off before trying again.
      }
    }
  }

  try {
    // One final delivery can still use the original egress during retirement.
    await send(AbortSignal.timeout(3_000));
  } catch (error) {
    if (waitForRetries && !lifetime.aborted) {
      await resend();
      lifetime.throwIfAborted();
      return;
    }
    if (!lifetime.aborted)
      void resend().catch(() =>
        console.warn('[d-entry-a2] namespace receipt delivery unconfirmed'),
      );
    throw error;
  }
}

export function createAccountVocationalTools(
  ctx: Context,
  cliPath: string,
  lifetime: AbortSignal,
  readAllowed: (agent: Agent, signal: AbortSignal) => Promise<unknown>,
) {
  type Tool = NonNullable<NativeWebModelAdapter['vocationalTools']>[number];
  const catalog = new Map<string, Tool>();
  const scopeDisposals = new Set<Promise<void>>();
  let mountVocational:
    | ((
        agent: Agent,
        tool: Tool,
      ) => {
        definition: ToolDefinition;
        dispose(): void;
      })
    | undefined;
  const vocational = new Map<
    Agent,
    Map<string, ReturnType<NonNullable<typeof mountVocational>>>
  >();
  function releaseVocational(agent: Agent) {
    const tools = vocational.get(agent);
    vocational.delete(agent);
    for (const tool of tools?.values() ?? []) tool.dispose();
  }
  ctx.on('agent/disposed', ({ agent }) => releaseVocational(agent));
  const vocationalRegistration = {
    definition(agent: Agent, name: string) {
      return vocational.get(agent)?.get(name)?.definition;
    },
    definitions(agent: Agent) {
      return [...(vocational.get(agent)?.values() ?? [])].map(
        ({ definition }) => definition,
      );
    },
    async refresh(agent: Agent, signal: AbortSignal) {
      if (!mountVocational) return false;
      let allowed: string[];
      try {
        const accessible = await readAllowed(agent, signal);
        signal.throwIfAborted();
        if (
          !Array.isArray(accessible) ||
          !accessible.every(
            (ref: unknown): ref is string =>
              typeof ref === 'string' && catalog.has(ref),
          )
        )
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        allowed = accessible;
      } catch (error) {
        releaseVocational(agent);
        throw error;
      }
      const tools = vocational.get(agent) ?? new Map();
      vocational.set(agent, tools);
      const desired = new Set(allowed.map((ref) => catalog.get(ref)!.name));
      let changed = false;
      for (const [name, tool] of tools) {
        if (desired.has(name)) continue;
        tools.delete(name);
        tool.dispose();
        changed = true;
      }
      for (const ref of allowed) {
        const tool = catalog.get(ref)!;
        if (tools.has(tool.name)) continue;
        tools.set(tool.name, mountVocational(agent, tool));
        changed = true;
      }
      return changed;
    },
  };
  return {
    registration: vocationalRegistration,
    tools: {
      setVocationalTools(
        definitions: readonly Tool[],
        wrap: (definition: ToolDefinition, version: string) => ToolDefinition,
      ) {
        if (mountVocational) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        for (const definition of definitions)
          catalog.set(definition.ref, definition);
        const cli = createRequire(cliPath);
        const initialize = async () => {
          const sdk = createRequire(
            cli.resolve('@deepseek-ai/dsh-sdk-minimal/package.json'),
          );
          const toolPackage = createRequire(
            sdk.resolve('@deepseek-ai/dsh-tools'),
          );
          const scopes: typeof NativeScope = await import(
            pathToFileURL(toolPackage.resolve('@deepseek-ai/dsh-scope')).href
          );
          lifetime.throwIfAborted();
          mountVocational = (agent, tool) => {
            const scope = scopes.createScope(ctx, agent);
            const definition = wrap(
              {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
                output: {
                  schema: { type: 'string' },
                  render: (_ctx, output) => [
                    { type: 'text', text: String(output) },
                  ],
                },
                async execute() {
                  throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
                },
              },
              tool.version,
            );
            const remove = scope.ctx.tools.register(definition);
            return {
              definition,
              dispose() {
                remove();
                const done = scope.dispose();
                scopeDisposals.add(done);
                void done
                  .finally(() => scopeDisposals.delete(done))
                  .catch(() => {});
              },
            };
          };
        };
        return initialize().then(() => async () => {
          for (const agent of vocational.keys()) releaseVocational(agent);
          catalog.clear();
          mountVocational = undefined;
          await Promise.all(scopeDisposals);
        });
      },
      async prepareVocationalModelRequest(
        request: GenerateOptions,
        eligible: boolean,
      ) {
        const names = new Set([...catalog.values()].map(({ name }) => name));
        if (!names.size) return request;
        const scopes = request.sessionId && ctx.agents.get(request.sessionId);
        const announced = accountEmployeeDispatchTools(request).filter(
          ({ name }) => names.has(name),
        );
        if (announced.length && !request.purpose && eligible) {
          if (!scopes || !request.signal)
            throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
          await vocationalRegistration.refresh(scopes, request.signal);
          if (
            announced.some(({ name, description, parameters }) => {
              const definition = vocationalRegistration.definition(
                scopes,
                name,
              );
              return (
                !definition ||
                definition.description !== description ||
                !isDeepStrictEqual(definition.parameters, parameters)
              );
            })
          )
            throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        }
        const allowed = request.purpose || !eligible ? [] : announced;
        const keep = ({ name }: { name: string }) => !names.has(name);
        const messages = request.messages.flatMap(
          (message): GenerateOptions['messages'] => {
            if (
              message.role !== 'developer' ||
              message.source.kind !== 'tool-registry'
            )
              return [message];
            const content = message.content.filter(
              (block) =>
                (block.type !== 'tool-addition' &&
                  block.type !== 'tool-removal') ||
                !names.has(block.toolName),
            );
            return content.length ? [{ ...message, content }] : [];
          },
        );
        const history = request.toolHistory;
        return {
          ...request,
          messages,
          ...(request.tools && {
            tools: [...request.tools.filter(keep), ...allowed],
          }),
          ...(history && {
            toolHistory: {
              tools: [...history.tools.filter(keep), ...allowed],
              updates: history.updates
                .filter(({ messageId }) =>
                  messages.some(({ id }) => id === messageId),
                )
                .map((update) => ({
                  ...update,
                  additions: update.additions.filter(keep),
                })),
            },
          }),
        };
      },
    },
  };
}

type AccountGuestReverse = Pick<
  Configuration,
  'host' | 'secret' | 'reverseOrigin' | 'egressCapability'
>;

type NativeHumanOrigin = (id: string) => {
  signal: AbortSignal;
  rootSessionId: string;
  requestId: string;
  messageId: string;
  cursor: number;
} | null;

type BrandMediaOrigin = {
  (id: string, phase: 'assembly'): AbortSignal | null;
  (id: string, phase: 'dispatch'): ReturnType<NativeHumanOrigin>;
};

function postAccountGuestControl(
  config: AccountGuestReverse,
  command: string,
  args: object,
  signal: AbortSignal,
) {
  const { host, secret, reverseOrigin, egressCapability } = config;
  signal.throwIfAborted();
  return fetch(new URL('/v1/account-control', reverseOrigin), {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + egressCapability,
      'x-allrice-account-control': secret,
    },
    body: JSON.stringify({ generation: host.generation, command, args }),
  });
}

function isAccountGuestWriteFrozen(response: Response) {
  return (
    response.status === 503 &&
    response.headers.get('x-allrice-account-retry') === 'a2-write-frozen'
  );
}

function waitForAccountGuestControlRetry(signal: AbortSignal, waitMs = 100) {
  return delay(waitMs, undefined, { signal, ref: false }).catch(
    (error: unknown) => {
      signal.throwIfAborted();
      throw error;
    },
  );
}

function accountGuestReadTransportFailed(error: unknown) {
  const cause = error instanceof TypeError ? error.cause : undefined;
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (cause instanceof Error &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      [
        'ECONNREFUSED',
        'ECONNRESET',
        'EPIPE',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(cause.code))
  );
}

async function readAccountGuestToolGrant(
  config: AccountGuestReverse,
  command: 'read-ant-collab-grant' | 'read-subagent-grant',
  args: { id: string; forExecution?: true },
  caller: AbortSignal,
  firstTimeoutMs = 1_000,
) {
  const read = async (deadline: AbortSignal) => {
    const signal = AbortSignal.any([caller, deadline]);
    for (;;) {
      const response = await postAccountGuestControl(
        config,
        command,
        args,
        signal,
      );
      if (response.ok) {
        const value: unknown = await response.json();
        signal.throwIfAborted();
        return { ok: true as const, value };
      }
      await response.body?.cancel().catch(() => {});
      caller.throwIfAborted();
      if (!isAccountGuestWriteFrozen(response))
        return { ok: false as const, status: response.status };
      await waitForAccountGuestControlRetry(signal);
    }
  };
  const liveTeam = command === 'read-ant-collab-grant' && args.forExecution;
  const lastAttempt = liveTeam ? 2 : 1;
  let deadline = AbortSignal.timeout(firstTimeoutMs);
  let recoveryStarted = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await read(deadline);
      // A generic 502 did not confirm the grant. Check it again using the
      // exact same authenticated scope. A definitive reply ends the read.
      if (result.ok || result.status !== 502 || attempt === lastAttempt)
        return result;
    } catch (error) {
      caller.throwIfAborted();
      if (
        attempt === lastAttempt ||
        (!(attempt === 0 && deadline.aborted && error === deadline.reason) &&
          !accountGuestReadTransportFailed(error))
      )
        throw error;
    }
    caller.throwIfAborted();
    if (attempt === 0) {
      // A live Team recheck can contend with native child startup and
      // settlement. Let the Worker complete its bounded 1.5 s shared read.
      recoveryStarted = performance.now();
      deadline = AbortSignal.timeout(liveTeam ? 2_000 : 1_000);
    }
    // Concurrent streams can lose several replies in the same short burst.
    // Space recovery attempts from the start of the window so an already
    // slow reply leaves the remaining time available for one fresh read.
    const waitMs =
      recoveryStarted + (attempt === 0 ? 100 : 500) - performance.now();
    if (liveTeam && waitMs > 0)
      await waitForAccountGuestControlRetry(
        AbortSignal.any([caller, deadline]),
        waitMs,
      );
  }
}

export async function readAccountGuestTeamGrant(
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
) {
  const active = AbortSignal.any([caller, lifetime]);
  const response = await readAccountGuestToolGrant(
    config,
    'read-ant-collab-grant',
    { id, forExecution },
    active,
  );
  active.throwIfAborted();
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) return null;
    throw Error('ANT_COLLAB_ADMISSION_REFUSED');
  }
  const { epoch, delegationActive } = z
    .strictObject({
      epoch: z.uuid().nullable(),
      delegationActive: z.literal(true).optional(),
    })
    .parse(response.value);
  return delegationActive ? undefined : epoch;
}

export async function readAccountGuestSubagentGrant(
  config: AccountGuestReverse,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
) {
  const response = await readAccountGuestToolGrant(
    config,
    'read-subagent-grant',
    { id },
    caller,
    // A live tool keeps its existing, shorter authority lease. Let a healthy
    // read finish within that lease, even if little time remains for retry.
    forExecution ? 1_000 : 2_000,
  );
  caller.throwIfAborted();
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) return null;
    throw Error('D_ENTRY_ACCOUNT_SUBAGENT_GRANT_UNAVAILABLE');
  }
  const { epoch } = z
    .strictObject({ epoch: z.uuid().nullable() })
    .parse(response.value);
  return epoch;
}

/** Use the same authenticated account-control request as the rest of the
 * Guest. Native proof identifies the accepted input independently of tool args. */
export function createAccountGuestBrandMedia(
  ctx: Context,
  config: AccountGuestReverse & { brandMedia: AccountBrandMediaDescriptor },
  lifetime: AbortSignal,
  getOrigin: () => BrandMediaOrigin | undefined,
  z: typeof Zod,
) {
  function requestOrigin(id: string) {
    const source = getOrigin()?.(id, 'dispatch');
    return source?.rootSessionId === id ? source : null;
  }
  const grantReceipt = z.strictObject({
    grant: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .nullable(),
    aiRoot: z.literal(true).optional(),
  });
  const rootKinds = new WeakMap<
    Agent,
    'ordinary' | 'brand-media' | 'unconfirmed'
  >();
  const readReceipt = z.strictObject({ result: z.unknown() });
  async function ai(agent: Agent, signal: AbortSignal, output?: unknown) {
    const source = requestOrigin(agent.id);
    if (!source || rootKinds.get(agent) !== 'brand-media')
      throw accountBrandMediaUnavailable('read-origin');
    const active = AbortSignal.any([signal, source.signal, lifetime]);
    const response = await postAccountGuestControl(
      config,
      'brand-media-ai',
      {
        id: agent.id,
        requestId: source.requestId,
        messageId: source.messageId,
        cursor: source.cursor,
        ...(output === undefined ? {} : { output }),
      },
      active,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw accountBrandMediaUnavailable('read-http', response.status);
    }
    const { result } = readReceipt.parse(await response.json());
    active.throwIfAborted();
    return result;
  }
  return createAccountBrandMedia(
    ctx,
    {
      input: (agent) => requestOrigin(agent.id)?.messageId,
      async grant(agent, signal, phase) {
        if (agent.session.header.parentSession !== undefined) return null;
        const claimed =
          phase === 'assembly'
            ? getOrigin()?.(agent.id, 'assembly')
            : requestOrigin(agent.id)?.signal;
        if (!rootKinds.has(agent)) rootKinds.set(agent, 'unconfirmed');
        const active = AbortSignal.any([signal, claimed ?? signal, lifetime]);
        try {
          const response = await postAccountGuestControl(
            config,
            'read-brand-media-grant',
            { id: agent.id },
            active,
          );
          if (!response.ok) {
            await response.body?.cancel();
            logAccountBrandMediaUnavailable('grant-http', response.status);
            return null;
          }
          const { grant, aiRoot } = grantReceipt.parse(await response.json());
          active.throwIfAborted();
          rootKinds.set(agent, aiRoot ? 'brand-media' : 'ordinary');
          return claimed ? grant : null;
        } catch (error) {
          active.throwIfAborted();
          if (!(error instanceof TypeError || error instanceof SyntaxError))
            throw error;
          logAccountBrandMediaUnavailable('grant-http');
          return null;
        }
      },
      rootKind: (agent) =>
        rootKinds.get(agent) ??
        (agent.session.header.parentSession === undefined
          ? 'unconfirmed'
          : 'ordinary'),
      async pendingAi(agent, signal) {
        const status = z
          .strictObject({
            operation: z
              .enum(['topics', 'draft', 'rewrite', 'image'])
              .nullable(),
          })
          .parse(await ai(agent, signal));
        return status.operation !== null;
      },
      submit: (agent, output, signal) => ai(agent, signal, output),
      async read(agent, grant, input, signal) {
        const source = requestOrigin(agent.id);
        if (!source) throw accountBrandMediaUnavailable('read-origin');
        const active = AbortSignal.any([signal, source.signal, lifetime]);
        const response = await postAccountGuestControl(
          config,
          'brand-media',
          {
            id: agent.id,
            requestId: source.requestId,
            messageId: source.messageId,
            cursor: source.cursor,
            read: { grant, input },
          },
          active,
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw accountBrandMediaUnavailable('read-http', response.status);
        }
        const value = readReceipt.parse(await response.json());
        active.throwIfAborted();
        return value.result;
      },
    },
    lifetime,
    config.brandMedia,
  );
}

export async function readAccountGuestSessionBinding(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  peers?: readonly string[],
  vocational?: true,
) {
  // Periodic A2 reads must release their listeners on the Guest lifetime.
  signal.throwIfAborted();
  revoked.throwIfAborted();
  const active = new AbortController();
  const cancel = () => active.abort(signal.reason);
  const revoke = () => active.abort(revoked.reason);
  signal.addEventListener('abort', cancel, { once: true });
  revoked.addEventListener('abort', revoke, { once: true });
  try {
    let retried = false;
    for (;;) {
      try {
        const response = await postAccountGuestControl(
          config,
          'read-session',
          { id, peers, vocational },
          active.signal,
        );
        active.signal.throwIfAborted();
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          active.signal.throwIfAborted();
          if (isAccountGuestWriteFrozen(response)) {
            await waitForAccountGuestControlRetry(active.signal);
            continue;
          }
          if (response.status === 502 && !retried) {
            retried = true;
            continue;
          }
          if (response.status === 404) return null;
          if (response.status >= 500)
            throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        }
        const {
          binding,
          peerEmployeeIds,
          vocational: tools,
        } = (await response.json()) as {
          binding?: DEntryEmployeeSessionBinding;
          peerEmployeeIds?: unknown;
          vocational?: unknown;
        };
        active.signal.throwIfAborted();
        if (
          binding?.nativeSessionId !== id ||
          !Array.isArray(peerEmployeeIds) ||
          !peerEmployeeIds.every(
            (peer: unknown) =>
              typeof peer === 'string' &&
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(peer),
          )
        )
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        return { binding, peerEmployeeIds, revoked, tools };
      } catch (error) {
        active.signal.throwIfAborted();
        if (retried || !accountGuestReadTransportFailed(error)) throw error;
        retried = true;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    revoked.removeEventListener('abort', revoke);
  }
}

export async function readAccountGuestVocationalTools(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  assertBinding?: (binding: DEntryEmployeeSessionBinding) => void,
) {
  const session = await readAccountGuestSessionBinding(
    config,
    revoked,
    id,
    signal,
    undefined,
    true,
  );
  if (!session || session.binding.parentNativeSessionId !== null)
    throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  assertBinding?.(session.binding);
  return session.tools;
}

export function createAccountGuestDelegationTool(
  ctx: Context,
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  z: typeof Zod,
  input: {
    readOrigin: NativeHumanOrigin;
    assertAgent(agent: Agent, binding: DEntryEmployeeSessionBinding): void;
  },
) {
  const delegationInput = createDEntryDelegationToolInput(z);
  const delegationRoster = z.strictObject({
    colleagues: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  });
  const delegationReceipt = z.strictObject({
    delegationId: z.uuid(),
    state: z.string().min(1).max(16),
  });
  return (grantEpoch: string, preferenceRevision: number): ToolDefinition => ({
    name: DEntryDelegationToolName,
    description:
      'First use operation=list to find real colleagues in this account. Use operation=delegate with a listed employee ID and a self-contained task. Each colleague works in their own conversation, workspace, memory, and permissions. Accepted tasks are queued and can run in parallel. After you finish this turn, the results will be returned to this conversation together. Summarize the returned results before giving the final answer.',
    parameters: {
      type: 'object',
      required: ['operation'],
      additionalProperties: false,
      properties: {
        operation: { enum: ['list', 'delegate'] },
        employeeInstanceId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        instructions: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => value,
    },
    async execute(args, { agent, callId, parent, signal }) {
      const refuse = (reason: string) => {
        ctx.logger.warn('Account delegation refused', {
          stage: 'guest-tool',
          reason,
        });
        return Error('D_ENTRY_DELEGATION_' + reason);
      };
      const parsed = delegationInput.safeParse(args);
      if (!parsed.success) throw refuse('INVALID_ARGUMENTS');
      const request = parsed.data;
      const origin =
        agent &&
        (await readAccountGuestSessionBinding(
          config,
          lifetime,
          agent.id,
          signal,
        ));
      if (
        parent ||
        !agent ||
        !origin ||
        origin.binding.parentNativeSessionId !== null
      )
        throw refuse('SOURCE_DENIED');
      input.assertAgent(agent, origin.binding);
      const active = AbortSignal.any([
        signal,
        lifetime,
        AbortSignal.timeout(12_000),
      ]);
      const messageId = nativeDelegationIssuer(
        await ctx.sessionController.inspect(agent.id, active),
        callId,
      );
      const proof = input.readOrigin(agent.id);
      if (
        !messageId ||
        proof?.messageId !== messageId ||
        proof.rootSessionId !== agent.id
      )
        throw refuse('ORIGIN_DENIED');
      const result =
        request.operation === 'list' ? delegationRoster : delegationReceipt;
      for (let attempt = 0; attempt < 2 && !active.aborted; attempt++) {
        // Leave budget for the same idempotency key if a fetch or its body stalls.
        const attemptSignal = AbortSignal.any([
          active,
          AbortSignal.timeout(5_000),
        ]);
        const response = await postAccountGuestControl(
          config,
          'delegate',
          {
            id: agent.id,
            callId,
            messageId,
            grantEpoch,
            preferenceRevision,
            request,
          },
          attemptSignal,
        ).catch(() => undefined);
        if (response?.ok) {
          try {
            return result.parse(await response.json());
          } catch {
            continue;
          }
        }
        await response?.body?.cancel().catch(() => {});
        if (response && response.status < 500) {
          if (attempt === 0) throw refuse('AUTHORITY_DENIED');
          break;
        }
      }
      ctx.logger.warn('Account delegation unconfirmed', {
        stage: 'guest-tool',
        reason: 'RECEIPT_UNAVAILABLE',
      });
      if (request.operation === 'list')
        throw Error('D_ENTRY_DELEGATION_ROSTER_UNAVAILABLE');
      return {
        state: 'uncertain',
        message:
          'Could not confirm acceptance. The same task may already be queued. Do not change or resend the task to force another delivery.',
      };
    },
  });
}

export async function readAccountAntCollabStatus(
  args: { id: string; grantEpoch: string },
  signal: AbortSignal,
  ant: Pick<ReturnType<typeof createAccountAntCollab>, 'read' | 'restore'>,
  available: () => boolean,
  z: typeof Zod,
) {
  if (typeof args.id !== 'string') throw Error('ANT_COLLAB_UNAVAILABLE');
  const epoch = z.uuid().parse(args.grantEpoch);
  // This authenticated Worker command already fences the exact root
  // and grant before dispatch and again before delivering the status.
  // A second reverse session lookup would re-enter physical admission.
  await ant.restore(args.id, signal, epoch);
  signal.throwIfAborted();
  if (!available()) throw Error('ANT_COLLAB_UNAVAILABLE');
  return ant.read(args.id, epoch, true);
}

export async function setAccountAntCollabStatus(
  args: { id: string; state: AntCollabPreference; grantEpoch: string },
  signal: AbortSignal,
  ant: Pick<ReturnType<typeof createAccountAntCollab>, 'set'>,
  z: typeof Zod,
) {
  if (typeof args.id !== 'string') throw Error('ANT_COLLAB_UNAVAILABLE');
  const state = z
    .strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() })
    .parse(args.state);
  signal.throwIfAborted();
  // set rechecks this exact root's live grant before touching the preference.
  // Its authenticated Worker reverse command rejects child sessions and
  // checks writability, so a separate full session projection is redundant.
  return ant.set(args.id, state, z.uuid().parse(args.grantEpoch), signal);
}

export async function apply(ctx: Context, config: Configuration) {
  const linuxHome = new URL('./linux-account-guest.js', import.meta.url).href;
  const linux: typeof LinuxAccount = await import(linuxHome);
  const closing = new AbortController();
  const { host, secret } = config;
  if (!/^[0-9a-f]{64}$/.test(secret))
    throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
  const attachments = ctx.attachments as AccountAttachmentStore;
  if (
    typeof attachments.publish !== 'function' ||
    !hasAccountTerminalProvider(ctx)
  )
    throw Error('D_ENTRY_ACCOUNT_GUEST_PROVIDER_UNAVAILABLE');

  function reverse(
    command:
      | 'read-model'
      | 'register-child'
      | 'authorize-goal'
      | 'authorize-goal-round'
      | 'record-goal-mutation'
      | WriteCommand,
    args: object,
    signal: AbortSignal,
  ) {
    // A2 joins still need to settle the original receipt during retirement.
    const active =
      command === 'finish-a2-write' ||
      command === 'finish-attachment' ||
      command === 'discard-terminal-a2-write' ||
      command === 'record-goal-mutation'
        ? signal
        : AbortSignal.any([signal, closing.signal]);
    return postAccountGuestControl(config, command, args, active);
  }

  async function readModel(id: string, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(3_000);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await reverse('read-model', { id }, active);
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
    }
    const selected = (await response.json()) as AccountModel | null;
    active.throwIfAborted();
    closing.signal.throwIfAborted();
    return selected;
  }

  function readSession(
    id: string,
    signal: AbortSignal,
    peers?: readonly string[],
  ) {
    return readAccountGuestSessionBinding(
      config,
      closing.signal,
      id,
      signal,
      peers,
    );
  }

  async function observeWrite(
    command: WriteCommand,
    id: string,
    operationId: string,
    signal: AbortSignal,
  ) {
    const response = await reverse(
      command,
      {
        id,
        operationId,
        ...(command === 'begin-terminal-a2-write' && { issuedAt: Date.now() }),
      },
      signal,
    );
    if (response.status !== 204) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
    }
  }

  const nativeRequire = createRequire(config.cliPath);
  const { z } = nativeRequire('zod') as { z: typeof Zod };
  const subagentAuthority = createAccountSubagentAuthority(
    ctx,
    (id, signal, forExecution) =>
      readAccountGuestSubagentGrant(
        config,
        id,
        AbortSignal.any([signal, closing.signal]),
        z,
        forExecution,
      ),
  );
  const guest = await createStageAAccountGuest(ctx, {
    binding: host,
    seal: config.seal,
    lifetime: closing.signal,
    linux,
    plugins: accountEmployeePresetTools(config.plugins),
    employees: config.employees,
    authority: {
      readSession,
      // Employee directories are real A2 roots. This bridge grants no virtual
      // files unless the Worker supplies exact immutable per-operation files.
      async readCapabilityViews() {
        return [];
      },
    },
    async registerChild(parent, id, signal) {
      const epoch = subagentAuthority.spawningEpoch(parent);
      const response = await reverse(
        'register-child',
        {
          parent,
          id,
          ...(epoch && { subagentGrantEpoch: epoch }),
        },
        signal,
      );
      if (!response.ok) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      const binding = (await response.json()) as DEntryEmployeeSessionBinding;
      signal.throwIfAborted();
      return binding;
    },
  });
  const goal = config.goalEnabled === true ? await enableGoal() : undefined;
  async function enableGoal() {
    // rc.2 cannot prove disposal of an external child rolled back before it
    // publishes its lifecycle events. The sealed account profile uses only
    // continuable in-process providers for Goal families.
    const subagents = ctx.get('subagents');
    if (
      subagents
        ?.list()
        .some((name) => !subagents.getProvider(name)?.prepareContinuable)
    )
      throw Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    const fromCli = createRequire(config.cliPath);
    const commands: typeof NativeCommands = await import(
      pathToFileURL(fromCli.resolve('@deepseek-ai/dsh-commands')).href
    );
    const scope: typeof NativeScope = await import(
      pathToFileURL(fromCli.resolve('@deepseek-ai/dsh-scope')).href
    );
    return installAccountGoalGuest(ctx, {
      host,
      lifetime: closing.signal,
      readSession,
      runLinux: guest.linux.run,
      parseCommand: commands.parseCommand,
      carrierKeyOf: scope.carrierKeyOf,
      tools: await loadAccountGoalTools(ctx, config.cliPath),
      authorize(args, signal) {
        return goalControl('authorize-goal', args, signal);
      },
      authorizeRound(scope, signal) {
        return goalControl('authorize-goal-round', { scope }, signal);
      },
      recordMutation(receipt, signal) {
        return goalControl(
          'record-goal-mutation',
          { scope: receipt.scope, receipt },
          signal,
        );
      },
    });
  }
  async function goalControl(
    command: 'authorize-goal' | 'authorize-goal-round' | 'record-goal-mutation',
    args: object,
    caller: AbortSignal,
  ) {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(3_000)]);
    const response = await reverse(command, args, signal);
    if (response.status !== 204) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    }
    signal.throwIfAborted();
  }
  installAccountTerminalBroker(ctx, {
    guest: guest.linux,
    lifetime: closing.signal,
    async authorize(id, cwd, signal) {
      const origin = await readSession(id, signal);
      const agent = ctx.agents.get(id as SessionId);
      if (
        !origin ||
        !agent ||
        origin.binding.parentNativeSessionId !== null ||
        origin.binding.cwd !== cwd
      )
        throw Error('D_ENTRY_ACCOUNT_TERMINAL_DENIED');
      assertNativeEmployeeAgent(ctx, agent, origin.binding);
    },
    register(id, operationId, signal) {
      return observeWrite('begin-terminal-a2-write', id, operationId, signal);
    },
    discard(id, operationId) {
      return submitAccountWriteReceipt(
        (signal) =>
          observeWrite('discard-terminal-a2-write', id, operationId, signal),
        closing.signal,
        true,
      );
    },
    finish(id, operationId) {
      return submitAccountWriteReceipt(
        (signal) => observeWrite('finish-a2-write', id, operationId, signal),
        closing.signal,
        true,
      );
    },
  });
  const sdk = createRequire(
    nativeRequire.resolve('@deepseek-ai/dsh-sdk-minimal/package.json'),
  );
  const { createScope } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-scope')).href
  )) as Pick<typeof NativeScope, 'createScope'>;
  const { joinContextSections } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-system-prompt')).href
  )) as Pick<typeof NativeSystemPrompt, 'joinContextSections'>;
  const preferences = createAccountAntCollabPreferenceStore(ctx, z);
  await preferences.ensureAvailable().catch(() => {
    ctx.logger.warn('Native Team preference storage unavailable');
  });
  let readAntOrigin: NativeHumanOrigin | undefined;
  let readBrandMediaOrigin: BrandMediaOrigin | undefined;
  let readAntBusy:
    ((lead?: string) => { busy: boolean; revision: number }) | undefined;
  const delegationTool = createAccountGuestDelegationTool(
    ctx,
    config,
    closing.signal,
    z,
    {
      readOrigin: (id) => readAntOrigin?.(id) ?? null,
      assertAgent: (agent, binding) =>
        assertNativeEmployeeAgent(ctx, agent, binding),
    },
  );
  const ant = createAccountAntCollab(
    ctx,
    { createScope, delegationTool },
    preferences,
    {
      signal: closing.signal,
      readGrant: (id, signal, forExecution) =>
        readAccountGuestTeamGrant(
          config,
          closing.signal,
          id,
          signal,
          z,
          forExecution,
        ),
    },
  );
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.parentSession === undefined)
      await ant.restore(agent.id).catch(() => {});
  });
  ctx.effect(() => async () => {
    closing.abort();
    await ant.close();
    await preferences.close();
  });
  const vocational = createAccountVocationalTools(
    ctx,
    config.cliPath,
    closing.signal,
    (agent, signal) =>
      readAccountGuestVocationalTools(
        config,
        closing.signal,
        agent.id,
        signal,
        (binding) => assertNativeEmployeeAgent(ctx, agent, binding),
      ),
  );
  const brandMedia =
    config.brandMedia &&
    createAccountGuestBrandMedia(
      ctx,
      { ...config, brandMedia: config.brandMedia },
      closing.signal,
      () => readBrandMediaOrigin,
      z,
    );
  const { admitMemoryTools, prepareTeamModelRequest, hasManagedWebSearch } =
    await installAccountEmployeeTools(ctx, {
      antCollab: ant,
      brandMedia,
      joinContextSections,
      goalDefinition: goal?.toolDefinition,
      vocational: vocational.registration,
      subagents: subagentAuthority,
      modules: await loadAccountEmployeeToolModules(
        config.cliPath,
        config.webSearchEnabled,
      ),
      plugins: config.plugins,
      webSearchEnabled: config.webSearchEnabled,
      linux: goal ? { run: goal.runLinux } : guest.linux,
      writes: {
        register(id, operationId, signal) {
          return observeWrite('begin-a2-write', id, operationId, signal);
        },
        finish(id, operationId) {
          return submitAccountWriteReceipt(
            (signal) =>
              observeWrite('finish-a2-write', id, operationId, signal),
            closing.signal,
          );
        },
      },
      lifetime: closing.signal,
      async readCurrent(agent, active) {
        const current = await readSession(agent.id, active);
        if (!current) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        assertNativeEmployeeAgent(ctx, agent, current.binding);
        return current;
      },
    });
  for (const preset of config.presets)
    await guest.sessions.ensurePreset(preset);

  type Resume = PendingAccountRecovery & {
    binding: DEntryEmployeeSessionBinding;
  };
  function matchesRecoveryRoot(wanted: Resume) {
    const { binding, nativeSessionId } = wanted;
    return (
      binding.nativeSessionId === nativeSessionId &&
      binding.parentNativeSessionId === null &&
      binding.organizationId === host.organizationId &&
      binding.personId === host.personId &&
      binding.vmId === host.vmId
    );
  }

  async function pendingResume(wanted: Resume, signal: AbortSignal) {
    const { binding, nativeSessionId } = wanted;
    if (!matchesRecoveryRoot(wanted)) return null;
    const fact = await guest.sessions.inspect(
      nativeSessionId,
      binding.nativeWorkspaceId,
      signal,
    );
    if (
      fact.subagent ||
      fact.parentNativeSessionId !== null ||
      fact.nativeSessionId !== nativeSessionId ||
      fact.nativeWorkspaceId !== binding.nativeWorkspaceId ||
      fact.cwd !== binding.cwd ||
      fact.agentPreset !== binding.preset.agentPreset ||
      (fact.liveAgentPreset !== undefined &&
        fact.liveAgentPreset !== binding.preset.agentPreset)
    )
      return null;
    const id = nativeSessionId as SessionId;
    const live = ctx.sessions.get(id);
    const inspection = await ctx.sessionController.inspect(id, signal);
    const proof = readPendingAccountRecovery(inspection, wanted);
    if (!proof) return null;
    if (
      live &&
      (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
    )
      return null;
    signal.throwIfAborted();
    return proof;
  }

  const commands = {
    prove: async () => ({
      host,
      ...(config.modelSelection &&
        config.openAiSolHigh && {
          openAiSolHigh: config.openAiSolHigh,
        }),
      ...(goal && { goalEnabled: true }),
      toolPrompt: accountEmployeeToolPromptProof,
      ...(hasManagedWebSearch() && {
        webSearch: accountWebSearchProof,
      }),
      providers:
        readAntBusy &&
        hasAccountTerminalProvider(ctx) &&
        typeof (ctx.attachments as AccountAttachmentStore).publish ===
          'function'
          ? accountGuestProviderProof
          : null,
    }),
    ...(goal && {
      'goal-mutate': goal.mutate,
      'goal-close': goal.close,
      'goal-round': goal.readRound,
      'goal-command-plan': goal.planCommand,
      'goal-command-readonly': goal.readCommand,
      'goal-clear': goal.clear,
      'goal-read': ({ id }: { id: string }, signal: AbortSignal) =>
        goal.read(id, signal),
    }),
    'ant-busy': async (args: { lead?: string }) => {
      if (args.lead !== undefined && typeof args.lead !== 'string')
        throw Error('ANT_COLLAB_UNAVAILABLE');
      if (!readAntBusy) throw Error('ANT_COLLAB_UNAVAILABLE');
      return readAntBusy(args.lead);
    },
    'read-ant-collab': (
      args: { id: string; grantEpoch: string },
      signal: AbortSignal,
    ) =>
      readAccountAntCollabStatus(args, signal, ant, preferences.available, z),
    'read-ant-collab-preference': async (
      args: { id: string; grantEpoch: string; storedOnly?: boolean },
      signal: AbortSignal,
    ) => {
      const { id, grantEpoch, storedOnly } = z
        .strictObject({
          id: z.string().min(1).max(256),
          grantEpoch: z.uuid(),
          storedOnly: z.literal(true).optional(),
        })
        .parse(args);
      signal.throwIfAborted();
      // The Worker holds the authorization transaction. This command may
      // recover local storage for a cold return, without reentering PG.
      if (storedOnly) return ant.readReturnPreference(id, grantEpoch, signal);
      if (!preferences.available()) throw Error('ANT_COLLAB_UNAVAILABLE');
      return ant.read(id, grantEpoch);
    },
    'set-ant-collab': (
      args: { id: string; state: AntCollabPreference; grantEpoch: string },
      signal: AbortSignal,
    ) => setAccountAntCollabStatus(args, signal, ant, z),
    'workspace-enroll': (args: AccountWorkspaceIdentity, signal: AbortSignal) =>
      guest.enrollEmployee(args, signal),
    workspace: (args: { id: string }, signal: AbortSignal) =>
      guest.employeeWorkspace(args.id, signal),
    'ensure-preset': async (
      args: { preset: DEntryEmployeePresetSnapshot },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.ensurePreset(args.preset);
      signal.throwIfAborted();
      return null;
    },
    'create-session': async (
      args: Parameters<typeof guest.sessions.create>[0],
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const created = await guest.sessions.create(args);
      signal.throwIfAborted();
      return created;
    },
    'inspect-session': (
      args: { id: string; workspaceId: string },
      signal: AbortSignal,
    ) => guest.sessions.inspect(args.id, args.workspaceId, signal),
    'select-blank-preset': async (
      args: { id: string; preset: string },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.selectBlankPreset(args.id, args.preset);
      signal.throwIfAborted();
      return null;
    },
    'cancel-brand-media': (
      args: { binding: DEntryEmployeeSessionBinding; requestId: string },
      signal: AbortSignal,
    ) => {
      const { binding } = args;
      const agent = ctx.agents.get(binding.nativeSessionId as SessionId);
      const origin = readBrandMediaOrigin?.(
        binding.nativeSessionId,
        'dispatch',
      );
      if (
        !agent ||
        agent.status !== 'running' ||
        !origin ||
        origin.rootSessionId !== binding.nativeSessionId ||
        origin.requestId !== args.requestId
      )
        return false;
      assertNativeEmployeeAgent(ctx, agent, binding);
      signal.throwIfAborted();
      agent.cancel({ kind: 'user' });
      return true;
    },
    rename: async (
      args: { id: string; title: string },
      signal: AbortSignal,
    ) => {
      await guest.history.rename(args.id, args.title, signal);
      return null;
    },
    'read-title': async (args: { id: string }, signal: AbortSignal) =>
      (await guest.history.readTitle(args.id, signal)) ?? null,
    archive: async (
      args: { id: string; archived: boolean; stopActivity: boolean },
      signal: AbortSignal,
    ) => {
      await guest.history.archive(
        args.id,
        args.archived,
        args.stopActivity,
        signal,
      );
      return null;
    },
    'read-archived': (args: { id: string }, signal: AbortSignal) =>
      guest.history.readArchived(args.id, signal),
    'read-resume': async (
      args: Resume & { teamReturn?: true },
      signal: AbortSignal,
    ) => {
      if (args.teamReturn === true) {
        if (
          !matchesRecoveryRoot(args) ||
          !/^[a-f0-9]{64}$/.test(args.requestId)
        )
          return null;
        const retained = await readNativeDelegationJournal(
          ctx,
          args.nativeSessionId as SessionId,
          signal,
        );
        const proof = readPendingAccountRecovery(retained, args);
        return proof ? { checkpointId: proof.checkpointId } : null;
      }
      const proof = await pendingResume(args, signal);
      return proof ? { checkpointId: proof.checkpointId } : null;
    },
    resume: async (
      args: Resume & { checkpointId: string },
      signal: AbortSignal,
    ) => {
      const retained = await pendingResume(args, signal);
      if (retained?.checkpointId !== args.checkpointId)
        throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
      // Resolving the original cold Agent restores its actual inbox. rc.2
      // exposes no wake-only method and refuses steer while it is idle.
      const result = await ctx.sessionController.resolveAgent(
        args.nativeSessionId as SessionId,
      );
      if ('error' in result) throw result.error;
      const { agent } = result;
      const proof = await pendingResume(args, signal);
      assertNativeEmployeeAgent(ctx, agent, args.binding);
      if (!proof || proof.checkpointId !== args.checkpointId)
        throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
      const messageId = await activatePendingAccountRecovery(
        agent,
        proof.message,
        () => ctx.sessions.flush(agent.session),
        signal,
      );
      return { messageId, cursor: args.cursor };
    },
    'discard-team-return': async (
      args: Resume & {
        checkpointId: string;
        preset: DEntryEmployeePresetSnapshot;
      },
      signal: AbortSignal,
    ) => {
      const id = args.nativeSessionId as SessionId;
      const { instructions, ...revision } = args.preset;
      if (
        !matchesRecoveryRoot(args) ||
        !isDeepStrictEqual(revision, args.binding.preset) ||
        typeof instructions !== 'string' ||
        !/^[a-f0-9]{64}$/.test(args.requestId)
      )
        throw Error('D_ENTRY_TEAM_RETURN_DISCARD_DENIED');
      const inspect = async () =>
        readAccountRecoveryCut(
          await readNativeDelegationJournal(ctx, id, signal),
          args,
        );
      const cut = await inspect();
      if (cut?.checkpointId !== args.checkpointId)
        throw Error('D_ENTRY_TEAM_RETURN_DISCARD_UNCONFIRMED');
      if (cut.kind === 'discarded')
        return { messageId: cut.message.id, cursor: args.cursor };

      // The original pinned preset may be absent from the current roster.
      // Restore it only to dispose of this exact, unclaimed Inbox item.
      await guest.sessions.ensurePreset(args.preset);
      signal.throwIfAborted();
      const resolved = await ctx.sessionController.resolveAgent(id);
      if ('error' in resolved) throw resolved.error;
      const { agent } = resolved;
      const pending = await inspect();
      assertNativeEmployeeAgent(ctx, agent, args.binding);
      if (
        pending?.kind !== 'pending' ||
        pending?.checkpointId !== args.checkpointId ||
        agent.status !== 'idle' ||
        agent.inbox.nextTurn.length !== 1 ||
        agent.inbox.nextStep.length !== 0 ||
        !isDeepStrictEqual(agent.inbox.nextTurn[0], pending.message)
      )
        throw Error('D_ENTRY_TEAM_RETURN_DISCARD_UNCONFIRMED');
      signal.throwIfAborted();
      await ctx.sessionController.updateQueue({
        sessionId: id,
        itemId: pending.message.id,
        action: { kind: 'remove' },
      });
      const discarded = await inspect();
      if (
        discarded?.kind !== 'discarded' ||
        discarded.checkpointId !== args.checkpointId
      )
        throw Error('D_ENTRY_TEAM_RETURN_DISCARD_UNCONFIRMED');
      return { messageId: discarded.message.id, cursor: args.cursor };
    },

    'list-workspace-files': async (
      { id, path }: { id: string; path: string },
      signal: AbortSignal,
    ) => {
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 256 ||
        typeof path !== 'string'
      )
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      const session = await readSession(id, signal);
      if (!session || session.binding.parentNativeSessionId !== null)
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      const execution = await guest.linux.run(
        id,
        { entry: 'native-list', path },
        signal,
      );
      execution.stdin.end();
      const chunks: Uint8Array[] = [];
      const collect = async () => {
        for await (const chunk of execution.stdout)
          chunks.push(chunk as Uint8Array);
      };
      const drainDiagnostics = async () => {
        for await (const chunk of execution.stderr) void chunk;
      };
      const [exit, output, diagnostics] = await Promise.allSettled([
        execution.done,
        collect(),
        drainDiagnostics(),
      ]);
      signal.throwIfAborted();
      if (exit.status === 'rejected') throw exit.reason;
      if (
        exit.value.code !== 0 ||
        output.status !== 'fulfilled' ||
        diagnostics.status !== 'fulfilled'
      )
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    },
    'read-delegation-result': async (
      {
        id,
        messageId,
        requestId,
        forTeamReturn,
      }: {
        id: string;
        messageId: string;
        requestId: string;
        forTeamReturn?: true;
      },
      signal: AbortSignal,
    ) => {
      const origin = await readSession(id, signal);
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw Error('D_ENTRY_DELEGATION_DENIED');
      return nativeDelegationResult(
        await ctx.sessionController.inspect(id as SessionId, signal),
        messageId,
        requestId,
        forTeamReturn === true,
      );
    },
    'has-attachment-receipts': async (
      {
        binding,
        receipts,
      }: { binding: DEntryEmployeeSessionBinding; receipts: string[] },
      signal: AbortSignal,
    ) => {
      const id = binding?.nativeSessionId;
      const sessionId = id as SessionId;
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 256 ||
        binding.organizationId !== host.organizationId ||
        binding.personId !== host.personId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null ||
        !Array.isArray(receipts) ||
        receipts.length > 32 ||
        !receipts.every(
          (receipt) => typeof receipt === 'string' && receipt.length <= 256,
        )
      )
        throw Error('D_ENTRY_ATTACHMENT_RECEIPT_DENIED');
      signal.throwIfAborted();
      const live = ctx.agents.get(sessionId);
      if (!live) return false;
      // The Worker supplies its current A1 binding over the Host-only
      // channel. Confirm the exact live agent and that root's receipts here.
      assertNativeEmployeeAgent(ctx, live, binding);
      return receipts.every((receipt) =>
        ctx.fileUploads.resolve(
          live,
          receipt as Parameters<Context['fileUploads']['resolve']>[1],
        ),
      );
    },
    'recover-delegation-inbox': async (
      { id, ...wanted }: NativeDelegationInboxLookup & { id: string },
      signal: AbortSignal,
    ) =>
      nativeDelegationReceipt(
        await readNativeDelegationJournal(ctx, id as SessionId, signal),
        wanted,
        id,
      ),
    'read-inbox': async (
      args: NativeInboxLookup & { id: string },
      signal: AbortSignal,
    ) => readAccountNativeInbox(ctx, args, signal),
    'sync-model': async (
      args: { id: string; selected: AccountModel },
      signal: AbortSignal,
    ) => {
      const { selected } = args;
      if (
        !config.modelSelection ||
        typeof args.id !== 'string' ||
        !args.id ||
        (selected?.provider !== 'openai-codex' &&
          !(
            config.openAiSolHigh &&
            selected?.provider === config.openAiSolHigh.provider &&
            selected.model === config.openAiSolHigh.model &&
            selected.reasoningEffort === config.openAiSolHigh.reasoningEffort
          )) ||
        typeof selected.model !== 'string' ||
        !selected.model ||
        typeof selected.reasoningEffort !== 'string' ||
        !selected.reasoningEffort
      )
        throw Error('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
      signal.throwIfAborted();
      const id = args.id as SessionId;
      // The authenticated Worker supplies the authorized selection. A reverse
      // model read here would need the VM row the Worker already has fenced.
      await ctx.sessionController.selectModel({
        sessionId: id,
        provider: selected.provider,
        model: selected.model,
        reasoningEffort: selected.reasoningEffort,
      });
      const live = ctx.sessions.get(id);
      if (
        !live ||
        !(await ctx.sessions.flush(live)) ||
        live !== ctx.sessions.get(id)
      )
        throw Error('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
      return null;
    },
  };
  type Command = keyof typeof commands;

  ctx.connection.fetch.register({
    // rc.2 exact custom fetch routes run only for its authenticated Node peer.
    path: '/api/allrice-account/control',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const body: { generation?: unknown; command?: unknown; args?: unknown } =
        await request.json();
      if (
        body.generation !== host.generation ||
        typeof body.command !== 'string' ||
        !Object.hasOwn(commands, body.command) ||
        !body.args ||
        typeof body.args !== 'object'
      )
        return new Response(null, { status: 404 });
      const dispatch = commands[body.command as Command] as (
        args: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<unknown>;
      const signal = AbortSignal.any([request.signal, closing.signal]);
      try {
        const value = await dispatch(
          body.args as Record<string, unknown>,
          signal,
        );
        signal.throwIfAborted();
        return Response.json({ value });
      } catch (error) {
        if (error instanceof Error && error.name === 'ApiSessionNotFound')
          return Response.json({ code: 'session/not-found' }, { status: 404 });
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'workspace/session-active' &&
          'details' in error
        )
          return Response.json(
            { code: error.code, details: error.details },
            { status: 409 },
          );
        return new Response(null, { status: 503 });
      }
    },
  });
  let previews = 0;
  ctx.connection.fetch.register({
    path: '/api/allrice-account/preview',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const input = (await request.json()) as {
        generation?: unknown;
        id?: unknown;
        path?: unknown;
        mode?: unknown;
        offset?: unknown;
        length?: unknown;
      };
      if (
        input.generation !== host.generation ||
        typeof input.id !== 'string' ||
        !input.id ||
        input.id.length > 256 ||
        typeof input.path !== 'string' ||
        !input.path ||
        input.path.length > 512 ||
        (input.mode !== 'stat' &&
          input.mode !== 'text' &&
          input.mode !== 'bytes' &&
          input.mode !== 'whole') ||
        typeof input.offset !== 'number' ||
        typeof input.length !== 'number'
      )
        return new Response(null, { status: 404 });
      if (previews >= 2) return new Response(null, { status: 429 });
      previews++;
      const stop = new AbortController();
      const signal = AbortSignal.any([
        request.signal,
        closing.signal,
        stop.signal,
      ]);
      try {
        const origin = await readSession(input.id, signal);
        if (!origin || origin.binding.parentNativeSessionId !== null)
          return new Response(null, { status: 404 });
        const execution = await guest.linux.run(
          input.id,
          {
            entry: 'native-preview',
            mode: input.mode,
            offset: input.offset,
            length: input.length,
            path: input.path,
          },
          signal,
        );
        execution.stdin.end();
        const chunks: Buffer[] = [];
        let length = 0;
        let tooLarge = false;
        const collect = async () => {
          for await (const chunk of execution.stdout) {
            length += chunk.byteLength;
            if (length > config.previewMaxBytes + 512) {
              tooLarge = true;
              stop.abort();
              break;
            }
            chunks.push(chunk);
          }
        };
        const drain = async () => {
          for await (const chunk of execution.stderr) void chunk;
        };
        const [exit, output, diagnostics] = await Promise.allSettled([
          execution.done,
          collect(),
          drain(),
        ]);
        if (exit.status === 'rejected') throw exit.reason;
        if (tooLarge) return new Response(null, { status: 413 });
        signal.throwIfAborted();
        if (
          exit.value.code !== 0 ||
          output.status !== 'fulfilled' ||
          diagnostics.status !== 'fulfilled'
        )
          return new Response(null, { status: 404 });
        const current = await readSession(input.id, signal);
        if (
          !current ||
          current.binding.employeeInstanceId !==
            origin.binding.employeeInstanceId
        )
          return new Response(null, { status: 404 });
        return new Response(new Uint8Array(Buffer.concat(chunks, length)), {
          headers: { 'content-type': 'application/octet-stream' },
        });
      } finally {
        previews--;
      }
    },
  });
  const uploading = new Set<string>();
  ctx.connection.fetch.register({
    path: '/api/allrice-account/attachment',
    methods: ['POST'],
    requestBody: 'streaming',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        request.headers.get('content-type') !== 'application/octet-stream' ||
        !request.body ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const query = new URL(request.url).searchParams;
      const id = query.get('sessionId');
      const name = query.get('name');
      const operationId = query.get('operationId');
      if (
        !id ||
        id.length > 256 ||
        (name !== null && name.length > 255) ||
        !operationId ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(operationId)
      )
        return new Response(null, { status: 400 });
      const requestId = operationId;
      const signal = AbortSignal.any([request.signal, closing.signal]);
      function reply(status: number, stage: string, errorType: string) {
        logAccountAttachment(requestId, stage, status, errorType);
        return new Response(null, { status });
      }
      let origin: Awaited<ReturnType<typeof readSession>>;
      try {
        origin = await readSession(id, signal);
      } catch (error) {
        return reply(503, 'guest-admission', attachmentErrorType(error));
      }
      if (!origin || origin.binding.parentNativeSessionId !== null)
        return reply(404, 'guest-admission', 'session-denied');
      async function* chunks(body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        let bytes = 0;
        const cancel = () => {
          void reader.cancel(signal.reason).catch(() => {});
        };
        signal.addEventListener('abort', cancel, { once: true });
        try {
          for (;;) {
            signal.throwIfAborted();
            const piece = await reader.read();
            signal.throwIfAborted();
            if (piece.done) return;
            bytes += piece.value.length;
            if (bytes > config.attachmentUploadMaxBytes)
              throw new AccountAttachmentFailure('byte-limit', 413);
            yield piece.value;
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          reader.releaseLock();
        }
      }
      if (uploading.has(operationId))
        return reply(409, 'guest-admission', 'duplicate-operation');
      uploading.add(operationId);
      async function observeAttachmentWrite(
        command:
          'begin-attachment' | 'publish-attachment' | 'finish-attachment',
        active: AbortSignal,
      ) {
        const response = await reverse(
          command,
          { id, operationId: requestId },
          active,
        );
        logAccountAttachment(
          requestId,
          command,
          response.status,
          response.status !== 204 ? 'write-authority-unconfirmed' : undefined,
        );
        await response.body?.cancel();
        if (response.status !== 204)
          throw new AccountAttachmentFailure('guest-http', response.status);
      }
      logAccountAttachment(operationId, 'guest-admission', undefined);
      let stage = 'begin-attachment';
      let outcome: Response;
      try {
        await observeAttachmentWrite('begin-attachment', signal);
        stage = 'guest-native-upload';
        const value = await ctx.fileUploads.uploadStream({
          sessionId: id as SessionId,
          data: chunks(request.body),
          signal,
          ...(name === null ? {} : { name }),
        });
        stage = 'guest-publish';
        const current = await readSession(id, signal);
        if (
          !current ||
          current.binding.employeeInstanceId !==
            origin.binding.employeeInstanceId
        )
          outcome = reply(404, stage, 'session-denied');
        else {
          await attachments.publish(
            value.file,
            () => observeAttachmentWrite('publish-attachment', signal),
            signal,
          );
          outcome = Response.json({ ok: true, value });
        }
      } catch (error) {
        const errorType = attachmentErrorType(error);
        const status =
          error instanceof AccountAttachmentFailure &&
          (error.status === 404 || error.status === 409 || error.status === 413)
            ? error.status
            : errorType === 'session/not-found'
              ? 404
              : errorType === 'session/attachment-invalid'
                ? 400
                : 503;
        outcome = reply(status, stage, errorType);
      }
      try {
        await submitAccountWriteReceipt(
          (active) => observeAttachmentWrite('finish-attachment', active),
          closing.signal,
        );
      } catch (error) {
        const failed = reply(503, 'guest-join', attachmentErrorType(error));
        if (outcome.ok) outcome = failed;
      } finally {
        uploading.delete(operationId);
      }
      if (outcome.ok) logAccountAttachment(operationId, 'guest-response', 200);
      return outcome;
    },
  });
  ctx.provide('allriceAccountGuestReady', {
    admitMemoryTools,
    prepareTeamModelRequest,
    subagentChildEpoch: subagentAuthority.childEpoch,
    ...vocational.tools,
    ...(brandMedia && {
      prepareBrandMediaModelRequest: (request: GenerateOptions) =>
        brandMedia.prepare(request, joinContextSections),
      brandMediaSearchGrant: brandMedia.searchGrant,
    }),
    setAntProof(
      read: NonNullable<typeof readAntOrigin>,
      busy: NonNullable<typeof readAntBusy>,
      _children: unknown,
      _drain: unknown,
      brandMediaOrigin: NonNullable<typeof readBrandMediaOrigin>,
    ) {
      readAntOrigin = read;
      readAntBusy = busy;
      readBrandMediaOrigin = brandMediaOrigin;
      return () => {
        if (readAntOrigin === read) {
          readAntOrigin = undefined;
          readAntBusy = undefined;
          readBrandMediaOrigin = undefined;
        }
      };
    },
    async deliveryRoot(id: string, signal: AbortSignal) {
      const current = await readSession(id, signal);
      const binding = current?.binding;
      if (
        !binding ||
        binding.personId !== host.personId ||
        binding.organizationId !== host.organizationId ||
        binding.vmId !== host.vmId ||
        binding.cwd !== '/work/employees/' + binding.employeeInstanceId ||
        (await guest.employeeWorkspace(binding.employeeInstanceId, signal)) !==
          binding.nativeWorkspaceId
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      signal.throwIfAborted();
      return binding.cwd;
    },
    ...(config.modelSelection && { readModel }),
  });
  ctx.effect(() => () => closing.abort());
}
