import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import { isAccountAntCollabTool } from '../account-ant-collab.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ContentBlock,
  GenerateOptions,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { accountEmployeeToolUnavailable as unavailable } from './native-proof.js';
import { isSubagentTool } from './registry.js';
import { type AccountTeamHistoryExclusion } from './team-lease-wire.js';
import {
  combineAccountHistory,
  isRetainedSessionReference,
  type ActiveAccountTeamReturn,
  type AccountHistoryClaims,
  type AccountHistorySource,
  type AccountTeamHistory,
} from './team-history.js';

import './turn-facts.js';
import { withoutSubagentPolicy } from './subagent-policy.js';

// Retained system messages can contain whole rendered prompts.
// Match the complete stock Team policy (with and without interrupt) only in
// model system input. The journal and user-authored messages are untouched.
const teamPolicyDigests = new Set([
  '037bf24c517d841f5f0b8d33498a88b20486e112c635f1fbb58ec02daa62c756',
  '5bd4afc3ff159a0c3ea7b39e800215b5f3f1be3d5151e19f9729aad363b78580',
  '3568126e35077421f5e0d0751da70afa01d0b9dcb43c775840ff72c52b576680',
]);

function withoutTeamPolicy(text: string) {
  const start = 'Agent Teams is available in this session';
  if (!text.includes(start)) return text;
  const sections = text.split('\n\n');
  for (let i = sections.length - 4; i >= 0; i--) {
    if (sections[i] !== start && sections[i] !== start + '.') continue;
    const candidate = sections.slice(i, i + 4).join('\n\n');
    if (
      teamPolicyDigests.has(
        createHash('sha256').update(candidate).digest('hex'),
      )
    )
      sections.splice(i, 4);
  }
  return sections.join('\n\n');
}

export function projectModelToolPolicy(
  request: GenerateOptions,
  stockTeam: boolean,
  canSpawn: boolean,
): GenerateOptions {
  if (stockTeam && canSpawn) return request;
  const project = (text: string) => {
    const team = stockTeam ? text : withoutTeamPolicy(text);
    return canSpawn ? team : withoutSubagentPolicy(team);
  };
  const messages = request.messages.flatMap(
    (message): GenerateOptions['messages'] => {
      if (message.role !== 'system') return [message];
      const content = message.content.flatMap<ContentBlock>((block) => {
        if (block.type !== 'text') return [block];
        const text = project(block.text);
        if (text === block.text) return [block];
        return text ? [{ ...block, text }] : [];
      });
      if (
        content.length === message.content.length &&
        content.every((block, i) => block === message.content[i])
      )
        return [message];
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const changed =
    messages.length !== request.messages.length ||
    messages.some((message, i) => message !== request.messages[i]);
  const system = request.system && project(request.system);
  if (!changed && system === request.system) return request;
  return {
    ...request,
    ...(changed && { messages }),
    ...(system !== undefined && system !== request.system && { system }),
  };
}

export function projectTeamModelRequest(
  request: GenerateOptions,
  active: readonly ToolSchema[],
  join: typeof joinContextSections,
  subagent: readonly ToolSchema[] = [],
  teamHistory?: {
    journal: AccountTeamHistory;
    current: AccountHistoryClaims;
    activeReturn?: AccountHistoryClaims;
    restoreNotice?: {
      notice: ActiveAccountTeamReturn['notice'];
      checkpoint: string;
    };
    allowsReturnHistory: (revision: number | undefined) => boolean;
    omitTeamHistory: boolean;
    excludedTeamHistory?: AccountTeamHistoryExclusion;
  },
) {
  const keep = ({ name }: ToolSchema) =>
    !isAccountAntCollabTool(name) && !isSubagentTool(name);
  const stockTeamActive = active.some(
    ({ name }) => name !== DEntryDelegationToolName,
  );
  const hasTeamIdentity = (message: GenerateOptions['messages'][number]) =>
    message.role === 'user' &&
    message.source?.kind === 'runtime-context' &&
    message.source.form === 'snapshot' &&
    message.source.sections.some(({ name }) => name === 'team:identity');
  const latestContext = stockTeamActive
    ? request.messages.findLast(hasTeamIdentity)
    : undefined;
  const showSubagentDepth = subagent.some(({ name }) => name === 'subagent');
  const removedUpdates = new Set<string>();
  const removedCalls = new Map<string, Set<string>>();
  let latestRemovedCalls: Set<string> | undefined;
  const restore = teamHistory?.restoreNotice;
  const input = restore
    ? request.messages.flatMap((message) =>
        message.id === restore.checkpoint
          ? [message, restore.notice]
          : [message],
      )
    : request.messages;
  const messages = input.flatMap((message): GenerateOptions['messages'] => {
    if (message.role === 'user' && isRetainedSessionReference(message.source))
      return [];
    if (teamHistory) {
      const {
        journal,
        current,
        activeReturn,
        allowsReturnHistory,
        omitTeamHistory,
        excludedTeamHistory,
      } = teamHistory;
      const source = journal.message(message.id);
      function permits(source: AccountHistorySource, callId?: string) {
        return (
          source !== false &&
          (!source?.teamEpoch ||
            (!omitTeamHistory &&
              source.teamEpoch === current.teamEpoch &&
              !source.teamSubjects?.some(
                (id) =>
                  (excludedTeamHistory?.allSubjects
                    ? !excludedTeamHistory.verifiedSubjects?.includes(id)
                    : excludedTeamHistory?.subjects.includes(id)) &&
                  !journal.freshRoster(message.id, id, callId),
              ) &&
              !source.teamReturns?.some(({ runId }) =>
                excludedTeamHistory?.allReturns
                  ? !excludedTeamHistory.verifiedReturns?.includes(runId)
                  : excludedTeamHistory?.returns.includes(runId),
              ) &&
              (source.teamReturns?.every(({ preferenceRevision }) =>
                allowsReturnHistory(preferenceRevision),
              ) ??
                true)) ||
            (source.teamEpoch === activeReturn?.teamEpoch &&
              !source.teamSubjects?.length &&
              isDeepStrictEqual(
                source.teamReturns,
                activeReturn.teamReturns,
              ))) &&
          (!source?.subagentEpoch ||
            source.subagentEpoch === current.subagentEpoch)
        );
      }
      const blocked = !permits(source);
      if (message.role === 'assistant') {
        const removed = new Set<string>();
        latestRemovedCalls = removed;
        if (message.id !== undefined) removedCalls.set(message.id, removed);
        for (const block of message.content) {
          if (block.type !== 'tool-call') continue;
          const grant = journal.call(message.id, block.id);
          if (
            blocked ||
            ((isAccountAntCollabTool(block.name) ||
              isSubagentTool(block.name)) &&
              (grant === undefined || !permits(grant, block.id)))
          )
            removed.add(block.id);
        }
        // A native tool result exposes the provider ID. If two blocks
        // share a removed ID, retain neither call so they stay paired.
        const content = message.content.filter((block) =>
          block.type === 'tool-call' ? !removed.has(block.id) : !blocked,
        );
        if (content.length !== message.content.length) {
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
        return [message];
      }
      if (message.role === 'tool') {
        const owner = journal.resultOwner(message.id);
        if (
          (owner ? removedCalls.get(owner) : latestRemovedCalls)?.has(
            message.toolCallId,
          )
        )
          return [];
      }
      if (blocked) return [];
    }
    if (
      message.role === 'user' &&
      message.id !== undefined &&
      message.source?.kind === 'runtime-context' &&
      message.source.form === 'snapshot'
    ) {
      const source = message.source;
      const sections = source.sections.filter(
        ({ name }) =>
          (message === latestContext || name !== 'team:identity') &&
          (subagent.length !== 0 || name !== 'subagent:identity') &&
          (showSubagentDepth || name !== 'tool:subagent:depth'),
      );
      if (sections.length === source.sections.length) return [message];
      return sections.length
        ? [
            {
              ...message,
              source: { ...source, sections },
              content: [{ type: 'text', text: join(sections) }],
            },
          ]
        : [];
    }
    if (message.role !== 'developer' || message.source.kind !== 'tool-registry')
      return [message];
    const content = message.content.filter(
      (block) =>
        (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
        (!isAccountAntCollabTool(block.toolName) &&
          !isSubagentTool(block.toolName)),
    );
    if (!content.length) removedUpdates.add(message.id);
    return content.length ? [{ ...message, content }] : [];
  });
  function disclosedHistory(finalMessages: GenerateOptions['messages']) {
    if (!teamHistory) return {};
    let used: AccountHistoryClaims | undefined;
    for (const message of finalMessages) {
      let source = teamHistory.journal.message(message.id);
      if (
        latestContext &&
        (message === latestContext ||
          (message.id !== undefined && message.id === latestContext.id)) &&
        teamHistory.current.teamEpoch &&
        hasTeamIdentity(message)
      )
        source = combineAccountHistory(source, {
          teamEpoch: teamHistory.current.teamEpoch,
        });
      const combined = combineAccountHistory(used, source);
      if (combined === false) throw Error(unavailable);
      used = combined;
    }
    return used ?? {};
  }
  const used = disclosedHistory(messages);
  const history = request.toolHistory;
  return {
    used,
    disclosedHistory(finalMessages: GenerateOptions['messages']) {
      return finalMessages === messages
        ? used
        : disclosedHistory(finalMessages);
    },
    request: {
      ...request,
      messages,
      ...(request.tools && {
        tools: [...request.tools.filter(keep), ...active, ...subagent],
      }),
      ...(history && {
        toolHistory: {
          tools: [...history.tools.filter(keep), ...active, ...subagent],
          updates: history.updates
            .filter(({ messageId }) => !removedUpdates.has(messageId))
            .map((update) => ({
              ...update,
              additions: update.additions.filter(keep),
            })),
        },
      }),
    },
  };
}
