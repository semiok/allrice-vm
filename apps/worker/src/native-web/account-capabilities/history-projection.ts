import type { Agent } from '@deepseek-ai/dsh-agent';
import type { BrandMediaHistoryProof } from '@allrice/contracts';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import {
  historicalBrandReader,
  historicalBrandSkill,
  historicalBrandTools,
} from './brand-media-wire.js';
import {
  hasPersonalMemoryInput,
  omitHistoryFrames,
  projectPersonalMemoryHistory,
  selectPersonalMemoryFrames,
  usesPersonalMemory,
} from './memory-frames.js';
import {
  accountHistoryRecord,
  brandMediaHistoryGrants,
  brandMediaCompactionPolicy,
  brandMediaHistoryLimit,
  brandMediaHistoryKey,
  confirmedFilesOnly,
  fileInputs,
  hasHistoricalBrandProof,
  isEmployeeMaterialHistoryCandidate,
  projectedBrandRequests,
  readAccountToolDisclosure,
  readBrandMediaHistoryProof,
} from './tool-disclosure.js';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { ContextSnapshotSection } from '@deepseek-ai/dsh-llm/message';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import {
  provedResourceResultLookup,
  redactSkillCatalog,
} from './skill-history.js';
import {
  canTransferProtectedReply,
  isBrandSkillCall,
  brandMediaContextName,
} from './brand-media-wire.js';
import {
  repeatedAccountTool,
  requiresHumanAccountInput,
  type AccountToolDisclosure,
  type DisclosureKind,
} from './tool-disclosure.js';
import { isVocationalTool } from './vocational-policy.js';

export function withoutHumanAccountTools(
  request: GenerateOptions,
  filterDerivedHistory: boolean,
  disclosure?: AccountToolDisclosure,
  allowsVocational: (name: string) => boolean = () => false,
  returnReplies?: ReadonlySet<string>,
  continuation = false,
): GenerateOptions {
  const keep = ({ name }: { name: string }) =>
    !requiresHumanAccountInput(name) || allowsVocational(name);
  const emptyUpdates = new Set<string>();
  const removedCalls = new Set<string>();
  let afterRestrictedCall = false;
  const messages = request.messages.flatMap(
    (message): GenerateOptions['messages'] => {
      if (
        message.role === 'user' &&
        (continuation
          ? message.source?.kind === 'compact-checkpoint' &&
            message.id &&
            disclosure?.boundaries.has(message.id)
          : message.source?.kind === 'user' ||
            (message.id && disclosure?.boundaries.has(message.id)))
      )
        afterRestrictedCall = false;
      if (message.id && disclosure?.hidden.has(message.id)) return [];
      if (message.role === 'assistant') {
        const projected =
          message.id && disclosure?.projectedReplies.has(message.id);
        const derived = !projected && afterRestrictedCall;
        removedCalls.clear();
        const content = message.content.filter((block) => {
          if (
            block.type !== 'tool-call' ||
            (!derived &&
              (!requiresHumanAccountInput(block.name) ||
                (returnReplies?.has(message.id) &&
                  allowsVocational(block.name))))
          )
            return true;
          removedCalls.add(block.id);
          return false;
        });
        afterRestrictedCall =
          filterDerivedHistory &&
          !projected &&
          (derived || removedCalls.size > 0);
        if (derived) return [];
        if (!removedCalls.size) return [message];
        const { provider, model } = message.source;
        const calls = content.filter(({ type }) => type === 'tool-call');
        return calls.length
          ? [
              {
                ...message,
                content: calls,
                source: { kind: 'model' as const, provider, model },
              },
            ]
          : [];
      }
      if (message.role === 'tool' && removedCalls.has(message.toolCallId))
        return [];
      if (!keep({ name: repeatedAccountTool(message) ?? '' })) return [];
      if (
        message.role !== 'developer' ||
        message.source?.kind !== 'tool-registry'
      )
        return [message];
      const content = message.content.filter(
        (block) =>
          (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
          keep({ name: block.toolName }),
      );
      if (content.length === message.content.length) return [message];
      if (!content.length) emptyUpdates.add(message.id);
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const history = request.toolHistory;
  return {
    ...request,
    messages,
    ...(request.tools && { tools: request.tools.filter(keep) }),
    ...(history && {
      toolHistory: {
        tools: history.tools.filter(keep),
        updates: history.updates
          .filter(({ messageId }) => !emptyUpdates.has(messageId))
          .map((update) => ({
            ...update,
            additions: update.additions.filter(keep),
          })),
      },
    }),
  };
}

export function projectAccountBrandMediaRequest(
  request: GenerateOptions,
  allowed: boolean,
  join: typeof joinContextSections,
  { readTool, writeTool, toolNames, skillName }: HistoricalBrandTools,
  currentInput = -1,
  hideTransferTools = false,
  projection: {
    automationInputId?: string;
    disclosure?: AccountToolDisclosure;
    hideReader?: true;
    blockTransfer?: boolean;
    allowConfirmedFileTools?: true;
    dropCurrentBrand?: boolean;
    withheldFrames?: ReadonlySet<string>;
  } = {},
): GenerateOptions {
  const showReader = allowed && !projection.hideReader;
  const keep = ({ name }: { name: string }) =>
    ((projection.allowConfirmedFileTools && isConfirmedFileTool(name)) ||
      ((!hideTransferTools || !isVocationalTool(name)) &&
        (!projection.blockTransfer || !canTransferProtectedReply(name)))) &&
    (!toolNames.includes(name) || (showReader && name === readTool.name));
  const removedUpdates = new Set<string>();
  const revokedCalls = new Set<string>();
  const redactedRepeatedTools = new Set<string>();
  let brandHistory = false;
  const messages = request.messages.flatMap(
    (message, index): GenerateOptions['messages'] => {
      const source = message.source;
      const allowHistory =
        allowed && index >= currentInput && !projection.dropCurrentBrand;
      const authorizedReply =
        allowed &&
        index < currentInput &&
        message.id &&
        (message.role === 'assistant' ||
          (message.role === 'user' && source?.kind === 'compact-checkpoint')) &&
        projection.disclosure?.authorized.has(message.id);
      if (
        message.role === 'user' &&
        (source?.kind === 'user' ||
          (message.id &&
            (message.id === projection.automationInputId ||
              projection.disclosure?.boundaries.has(message.id)) &&
            ['schedule', 'goal'].includes(source?.kind ?? '')))
      )
        brandHistory = false;
      if (
        !allowHistory &&
        !authorizedReply &&
        message.id &&
        projection.disclosure?.hidden.has(message.id)
      )
        return [];
      if (
        message.role === 'user' &&
        source?.kind === 'compact-checkpoint' &&
        message.id &&
        projection.withheldFrames?.has(message.id)
      )
        return [];
      if (
        request.purpose === 'compaction' &&
        !projection.disclosure &&
        message.role === 'user' &&
        source?.kind === 'compact-checkpoint'
      )
        return [];
      if (message.role === 'assistant') {
        // Native tool call IDs can repeat when a later assistant replies.
        // Associate the following results only with their owning assistant.
        revokedCalls.clear();
        const calls = message.content.filter(
          (block) => block.type === 'tool-call',
        );
        if (projection.withheldFrames?.has(message.id)) {
          for (const call of calls) {
            revokedCalls.add(call.id);
            redactedRepeatedTools.add(call.name);
          }
          return [];
        }
        const isBrandCall = (call: (typeof calls)[number]) =>
          toolNames.includes(call.name) ||
          isBrandSkillCall(call.name, call.arguments, skillName);
        const projected =
          message.id && projection.disclosure?.projectedReplies.has(message.id);
        const afterBrandCall = !projected && brandHistory;
        brandHistory =
          !projected && (afterBrandCall || calls.some(isBrandCall));
        const ordinary = calls.filter((call) => {
          if (allowHistory) {
            if (
              !isBrandCall(call) ||
              (projection.hideReader
                ? call.name === writeTool?.name
                : call.name === readTool.name || call.name === 'skill')
            )
              return true;
            revokedCalls.add(call.id);
            return false;
          }
          // Any later model step can carry a prior result into a tool.
          // Preserve independent calls in the first assistant frame.
          if (
            !afterBrandCall &&
            !isBrandCall(call) &&
            !(
              brandHistory &&
              (call.name === 'web_search' || isVocationalTool(call.name))
            )
          )
            return true;
          revokedCalls.add(call.id);
          return false;
        });
        if (
          authorizedReply &&
          (!calls.some(isBrandCall) ||
            (message.id && projection.disclosure?.hidden.has(message.id)))
        )
          for (const call of calls) revokedCalls.add(call.id);
        for (const { name } of ordinary) redactedRepeatedTools.delete(name);
        for (const { id, name } of calls)
          if (revokedCalls.has(id)) redactedRepeatedTools.add(name);
        if (allowHistory && !revokedCalls.size) return [message];
        if (authorizedReply) {
          const content = message.content.filter(
            (block) =>
              block.type === 'text' ||
              (block.type === 'tool-call' && !revokedCalls.has(block.id)),
          );
          const { provider, model } = message.source;
          return content.length
            ? [
                {
                  ...message,
                  content,
                  source: { kind: 'model' as const, provider, model },
                },
              ]
            : [];
        }
        // Text and replay state from a reply after a BrandMedia call can
        // restate its result. Keep the Session transcript, but project only
        // unrelated structured calls from this part of the model history.
        if (!revokedCalls.size && !brandHistory) return [message];
        if (!ordinary.length) return [];
        // The original replay envelope can reproduce removed calls. Preserve
        // only neutral calls which still have results, using normal encoding.
        const { provider, model } = message.source;
        return [
          {
            ...message,
            content: ordinary,
            source: { kind: 'model' as const, provider, model },
          },
        ];
      }
      if (message.role === 'tool' && revokedCalls.has(message.toolCallId))
        return [];
      const repeated = repeatedAccountTool(message);
      if (repeated) {
        if (
          (!allowHistory && brandHistory) ||
          (!showReader && toolNames.includes(repeated)) ||
          redactedRepeatedTools.has(repeated)
        )
          return [];
      }
      if (
        (!allowHistory || projection.hideReader) &&
        message.role === 'user' &&
        source?.kind === 'skill-invocation' &&
        source.name === skillName
      )
        return [];
      if (
        !showReader &&
        message.role === 'user' &&
        message.id !== undefined &&
        source?.kind === 'skill-catalog'
      ) {
        const safe = redactSkillCatalog(message, skillName);
        return safe ? [safe] : [];
      }
      if (!showReader && message.role === 'user' && message.id !== undefined) {
        const snapshot = readRuntimeContextSnapshot(source);
        if (snapshot) {
          const sections = snapshot.filter(
            ({ name }) => name !== brandMediaContextName,
          );
          if (sections.length === snapshot.length) return [message];
          const projection = {
            kind: 'runtime-context',
            form: 'snapshot',
            sections,
          } as const;
          return sections.length
            ? [
                {
                  ...message,
                  source: projection,
                  content: [{ type: 'text', text: join(sections) }],
                },
              ]
            : [];
        }
      }
      if (
        message.role !== 'developer' ||
        message.source.kind !== 'tool-registry'
      )
        return [message];
      const content = message.content.filter(
        (block) =>
          (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
          keep({ name: block.toolName }),
      );
      if (!content.length) removedUpdates.add(message.id);
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const history = request.toolHistory;
  return {
    ...request,
    messages,
    ...(request.tools && { tools: request.tools.filter(keep) }),
    ...(history && {
      toolHistory: {
        tools: history.tools.filter(keep),
        updates: history.updates
          .filter(({ messageId }) => !removedUpdates.has(messageId))
          .map((update) => ({
            ...update,
            additions: update.additions.filter(keep),
          })),
      },
    }),
  };
}

function readRuntimeContextSnapshot(
  source: unknown,
): readonly ContextSnapshotSection[] | undefined {
  if (
    !source ||
    typeof source !== 'object' ||
    !('kind' in source) ||
    source.kind !== 'runtime-context' ||
    !('form' in source) ||
    source.form !== 'snapshot' ||
    !('sections' in source) ||
    !Array.isArray(source.sections) ||
    !source.sections.every(
      (section: unknown): section is ContextSnapshotSection =>
        !!section &&
        typeof section === 'object' &&
        'name' in section &&
        typeof section.name === 'string' &&
        'text' in section &&
        typeof section.text === 'string',
    )
  )
    return;
  return source.sections;
}

type HistoricalBrandTools = {
  readTool: { name: string };
  writeTool?: { name: string };
  toolNames: readonly string[];
  skillName: string;
};

type Source = BrandMediaHistoryProof;
export type ReadMaterialHistory = (
  sessionId: string,
  sources: readonly Source[],
  signal: AbortSignal,
) => Promise<unknown>;

export function isBrandHistoryMessage(
  message: GenerateOptions['messages'][number],
) {
  if (message.role === 'assistant')
    return message.content.some(
      (block) =>
        block.type === 'tool-call' &&
        (historicalBrandTools.some((name) => name === block.name) ||
          isBrandSkillCall(block.name, block.arguments, historicalBrandSkill)),
    );
  if (message.role === 'developer' && message.source.kind === 'tool-registry')
    return message.content.some(
      (block) =>
        (block.type === 'tool-addition' || block.type === 'tool-removal') &&
        historicalBrandTools.some((name) => name === block.toolName),
    );
  const source = message.role === 'user' && message.source;
  return Boolean(
    source &&
    ((source.kind === 'skill-invocation' &&
      source.name === historicalBrandSkill) ||
      (source.kind === 'skill-catalog' &&
        source.form === 'catalog' &&
        source.entries.some(({ name }) => name === historicalBrandSkill)) ||
      readRuntimeContextSnapshot(source)?.some(
        ({ name }) => name === brandMediaContextName,
      ) ||
      historicalBrandTools.some(
        (name) => name === repeatedAccountTool(message),
      )),
  );
}

function hasBrandRecord(event: SessionEvent) {
  const record = event as { type: string; ignorable?: true; data: unknown };
  if (
    record.type !== accountHistoryRecord ||
    !record.ignorable ||
    !record.data ||
    typeof record.data !== 'object' ||
    !('brandMediaGrant' in record.data)
  )
    return false;
  return hasHistoricalBrandProof(record.data.brandMediaGrant);
}

const recordedBrandHistory = new WeakMap<readonly SessionEvent[], boolean>();
export function hasRecordedBrandHistory(events: readonly SessionEvent[]) {
  const checked = recordedBrandHistory.get(events);
  if (checked !== undefined) return checked;
  const found = events.some(
    (event) =>
      hasBrandRecord(event) ||
      (event.type === 'assistant/message' &&
        isBrandHistoryMessage(event.data.message)) ||
      (event.type === 'user/message' && isBrandHistoryMessage(event.data)) ||
      (event.type === 'tool/call' &&
        historicalBrandTools.some((name) => name === event.data.name)),
  );
  recordedBrandHistory.set(events, found);
  return found;
}

/** Apply the existing personal-memory policy to the frames a source policy
 * can retain. Neither access decision confers the other capability. */
export function accountMemoryFrameProjection(input: {
  request: GenerateOptions;
  originalMessages: GenerateOptions['messages'];
  root: Agent | undefined;
  eligible: boolean;
  currentHumanInput: boolean;
  personalMemoryInput: string | undefined;
}) {
  const {
    root,
    eligible,
    request,
    originalMessages,
    currentHumanInput,
    personalMemoryInput,
  } = input;
  const allowed = Boolean(
    eligible &&
    root &&
    root.id === request.sessionId &&
    root.session.header.parentSession === undefined &&
    (currentHumanInput ||
      hasPersonalMemoryInput(originalMessages, root, personalMemoryInput)),
  );
  return {
    allowed,
    withholdUnprovedFrame(digest: string | undefined, exactInput: boolean) {
      return (allowed && !exactInput) || usesPersonalMemory(digest);
    },
    select(
      digestFor: (id: string) => string | undefined,
      withheld: Set<string>,
    ) {
      return selectPersonalMemoryFrames(request, allowed, digestFor, withheld);
    },
  };
}

export function accountHistoryDisclosure(request: GenerateOptions) {
  const receipt = brandMediaHistoryGrants.get(request);
  const projected = projectedBrandRequests.has(request);
  const kinds: DisclosureKind[] = projected ? ['brand-media'] : [];
  return {
    kinds,
    hasSources: Boolean(receipt?.history.length),
    confirmedFiles:
      receipt?.grant === null && confirmedFilesOnly(receipt.history)
        ? receipt.history
        : undefined,
    hasReceipt: receipt !== undefined,
    journal: {
      ...(receipt && { brandMediaGrant: receipt }),
      ...(projected &&
        request.purpose === 'compaction' && {
          brandMediaCompaction: brandMediaCompactionPolicy,
        }),
    },
  };
}

export function isConfirmedFileTool(name: string) {
  return (
    name === DEntryDelegationToolName ||
    name === 'mcp__allrice__vocational_workspace_export_create'
  );
}

/** The model's ordinary history and the native journal have the same IDs.
 * Check the original, pre-Team view so a removed call still taints derivatives.
 * Only the presence of actual source evidence activates the source policy. */
export async function projectOfflineAccountHistory(input: {
  original: GenerateOptions;
  request: GenerateOptions;
  events?: readonly SessionEvent[] | undefined;
  acceptsMemory: boolean;
  acceptsContinuationMaterial?: boolean;
  isScheduleChangeNotice?: NonNullable<
    Parameters<typeof readAccountToolDisclosure>[7]
  >['isScheduleChangeNotice'];
  join: typeof joinContextSections;
  reader?: ReadMaterialHistory | undefined;
  signal: AbortSignal;
}) {
  const { original, request, events, acceptsMemory, join, reader, signal } =
    input;
  const { sessionId } = request;
  const hasBrand =
    original.tools?.some(({ name }) =>
      historicalBrandTools.some((tool) => tool === name),
    ) ||
    original.toolHistory?.tools.some(({ name }) =>
      historicalBrandTools.some((tool) => tool === name),
    ) ||
    original.messages.some(isBrandHistoryMessage) ||
    (events && hasRecordedBrandHistory(events));
  const hasFileSources = events?.some((event) => {
    if (
      event.type !== 'user/message' ||
      input.isScheduleChangeNotice?.(event.data)
    )
      return false;
    const kind: string = event.data.source.kind;
    return (
      (kind === 'user' || kind === 'schedule') &&
      // Material sourcing adopts text blocks even beside native attachments.
      fileInputs(event.data.content, kind === 'schedule', true)?.length !== 0
    );
  });
  if (!hasBrand && !hasFileSources)
    return projectPersonalMemoryHistory(request, events, acceptsMemory);

  const { classifyOfflineBrandHistory } = hasBrand
    ? await import('./brand-media-policy.js')
    : { classifyOfflineBrandHistory: undefined };
  const acceptsMaterial = acceptsMemory || input.acceptsContinuationMaterial;
  const provedResourceResult =
    acceptsMaterial && events && sessionId && hasFileSources
      ? provedResourceResultLookup(events, sessionId)
      : undefined;
  const policy = { isScheduleChangeNotice: input.isScheduleChangeNotice };
  const disclosure =
    events && sessionId
      ? classifyOfflineBrandHistory
        ? classifyOfflineBrandHistory(
            events,
            sessionId,
            provedResourceResult,
            policy,
          )
        : readAccountToolDisclosure(
            events,
            () => false,
            'brand-media',
            {
              sessionId,
              grant: null,
              readTool: historicalBrandReader,
              dataTools: [],
              ...(provedResourceResult && { provedResourceResult }),
            },
            undefined,
            undefined,
            policy,
          )
      : undefined;
  signal.throwIfAborted();

  const candidates = new Map<string, Source[]>();
  const needed = new Map<string, Source>();
  let availableBytes = 44 * 1024;
  if (acceptsMaterial && sessionId && reader && disclosure) {
    for (const message of [...request.messages].reverse()) {
      if (message.role !== 'assistant' || disclosure.hidden.has(message.id))
        continue;
      const frame = disclosure.brandFrames.get(message.id);
      if (
        !frame ||
        frame.branded ||
        frame.unproven ||
        frame.scheduled ||
        frame.memoryDigest === undefined ||
        !isEmployeeMaterialHistoryCandidate(frame.history)
      )
        continue;
      candidates.set(message.id, frame.history);
      for (const pin of frame.history) {
        const key = brandMediaHistoryKey(pin);
        if (needed.has(key)) continue;
        const bytes = Buffer.byteLength(JSON.stringify(pin)) + 1;
        if (needed.size < brandMediaHistoryLimit && bytes <= availableBytes) {
          needed.set(key, pin);
          availableBytes -= bytes;
        }
      }
    }
  }
  const live = new Set<string>();
  if (reader && sessionId && needed.size) {
    let result: unknown;
    try {
      result = await reader(sessionId, [...needed.values()], signal);
    } catch {
      signal.throwIfAborted();
      console.warn('[person-vm] native material history unavailable');
    }
    signal.throwIfAborted();
    if (Array.isArray(result)) {
      for (const value of result) {
        const pin = readBrandMediaHistoryProof(value);
        if (pin && needed.has(brandMediaHistoryKey(pin)))
          live.add(brandMediaHistoryKey(pin));
      }
    }
  }

  const withheld = new Set(disclosure?.hidden);
  for (const [id, frame] of disclosure?.brandFrames ?? []) {
    if (
      frame.branded ||
      (frame.replayed && frame.history.length === 0) ||
      frame.unproven ||
      (frame.history.length &&
        !candidates
          .get(id)
          ?.every((pin) => live.has(brandMediaHistoryKey(pin))))
    )
      withheld.add(id);
  }
  // Without a journal there is no native proof that a checkpoint or a
  // derivative step excluded a protected source.
  if (!disclosure && hasBrand)
    for (const message of request.messages)
      if (
        message.id &&
        (message.role === 'assistant' ||
          message.role === 'tool' ||
          message.source?.kind === 'compact-checkpoint')
      )
        withheld.add(message.id);

  const memory = projectPersonalMemoryHistory(
    omitHistoryFrames(request, withheld),
    events,
    acceptsMemory,
  );
  const retained = new Map<string, Source>();
  for (const message of memory.request.messages) {
    if (message.role !== 'assistant') continue;
    for (const pin of candidates.get(message.id) ?? [])
      retained.set(brandMediaHistoryKey(pin), pin);
  }
  const history = retained.size ? [...retained.values()] : undefined;
  const result =
    hasBrand || history
      ? projectAccountBrandMediaRequest(
          memory.request,
          false,
          join,
          {
            readTool: { name: historicalBrandReader },
            toolNames: historicalBrandTools,
            skillName: historicalBrandSkill,
          },
          -1,
          Boolean(history),
          {
            disclosure,
            blockTransfer: Boolean(history),
            ...(history &&
              confirmedFilesOnly(history) && {
                allowConfirmedFileTools: true as const,
              }),
          },
        )
      : memory.request;
  if (disclosure) projectedBrandRequests.add(result);
  if (sessionId && history)
    brandMediaHistoryGrants.set(result, {
      version: 1,
      sessionId,
      grant: null,
      human: true,
      replayed: false,
      history,
    });
  return {
    request: result,
    memoryFrames: memory.memoryFrames,
    ...(history && { history }),
  };
}
