import { createElement } from 'react';
import type {
  InputTriggerCandidate,
  InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import {
  EmployeeFileMentionPinSchema,
  ReferenceSelectionSchema,
  UuidSchema,
  type ReferencePublicationCandidate,
} from '@allrice/contracts';
import { z } from 'zod';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import {
  employeeChoice,
  employeeChoiceId,
  employeeChoices,
} from '../../../apps/web/app/chatflow/employee-instances';
import {
  employeeAccent,
  employeeAccentStyle,
} from '../../../apps/web/app/chatflow/employee-navigation';
import { isScienceMentionPath } from './employee-science-mention';
import sidebarCss from '../../../apps/web/app/chatflow/employee-sidebar.module.css';

type MentionPage<T, Cursor> = { choices: T[]; next: Cursor | null };
export async function mentionChoices<T, Cursor>(
  load: (cursor?: Cursor) => Promise<MentionPage<T, Cursor>>,
  signal: AbortSignal,
) {
  const choices: T[] = [];
  let cursor: Cursor | undefined;
  // Fill up to a native menu's useful working set, including paths where the
  // first authorized page contains rows that cannot be quoted.
  for (let page = 0; page < 4 && choices.length < 50; page++) {
    signal.throwIfAborted();
    const result = await load(cursor);
    choices.push(...result.choices);
    if (result.next === null) break;
    cursor = result.next;
  }
  return choices.slice(0, 50);
}

export const materialFolder = '企业资料';
export const materialPath = materialFolder + '/';
export const filesSection = '文件与文件夹';
export const nativeReferenceSource = 'reference';

/** The native trigger aborts the previous candidate request on every edit. */
export async function debounceMaterialMention(
  search: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!search) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 180);
    signal.addEventListener('abort', abort, { once: true });
  });
  signal.throwIfAborted();
}

export function isMaterialMentionPath(query: string) {
  // r1-exempt(format): Routes the fixed virtual materials directory prefix.
  return query.startsWith(materialPath);
}

const employeeSection = 'AI 员工';
const outdatedEmployee: InputTriggerCandidate = {
  name: '员工名单已更新',
  section: employeeSection,
};

const mentionedEmployeeId = (candidate: InputTriggerCandidate) =>
  candidate.value?.split(':', 1)[0];

function employeeMentionRows(
  workspace: Workspace | undefined,
  query: string,
): InputTriggerCandidate[] {
  if (!workspace || isMaterialMentionPath(query) || isScienceMentionPath(query))
    return [];
  const search = query.toLowerCase();
  return employeeChoices(workspace).flatMap((employee) => {
    const { name, appearance } = employee.currentVersion.manifest;
    if (!name.toLowerCase().includes(search)) return [];
    const color = employeeAccent(name, appearance?.accentColor);
    const accent = employeeAccentStyle(name, color);
    return [
      {
        name,
        section: employeeSection,
        value: employeeChoiceId(employee) + ':' + color,
        icon: ({ size = 14 }) =>
          createElement('span', {
            className: sidebarCss.initial,
            style: {
              ...accent,
              // Center the compact swatch inside DSH's icon slot.
              width: size - 4,
              height: size - 4,
              borderRadius: 'var(--dsw-radius-xs)',
            },
          }),
      },
    ];
  });
}

export function refreshEmployeeMentionRows(
  workspace: Workspace | undefined,
  shown: readonly InputTriggerCandidate[],
  query: string,
) {
  const current = new Map(
    employeeMentionRows(workspace, query).map((row) => [
      mentionedEmployeeId(row),
      row,
    ]),
  );
  const rows = shown.map((previous) => {
    const id = mentionedEmployeeId(previous);
    if (!id) return previous;
    const next = current.get(id);
    if (!next || next.name !== previous.name) return outdatedEmployee;
    current.delete(id);
    return next.value === previous.value ? previous : next;
  });
  // A native pick addresses its row by index. Keep existing choices in place.
  rows.push(...current.values());
  if (
    rows.length === shown.length &&
    rows.every((row, index) => row === shown[index])
  )
    return;
  return rows.some((row) => row.value) ? rows : [outdatedEmployee];
}

export function employeeMentionSource(
  currentWorkspace: (sessionId: string) => Workspace | undefined,
  refreshRows?: (
    sessionId: string,
  ) => readonly InputTriggerCandidate[] | undefined,
): InputTriggerSource {
  return {
    trigger: '@',
    name: 'allrice-ai-employees',
    order: -1,
    showGroupTitle: false,
    async candidates({ sessionId }, { query, signal }) {
      if (signal.aborted) return [];
      return (
        refreshRows?.(sessionId) ??
        employeeMentionRows(currentWorkspace(sessionId), query)
      );
    },
    onPick({ session, candidate }) {
      const workspace = currentWorkspace(session.sessionId);
      const id = mentionedEmployeeId(candidate);
      if (!workspace || !id) return;
      const name = employeeChoice(workspace, id)?.currentVersion.manifest.name;
      if (name === candidate.name) return { text: '@' + name + ' ' };
    },
  };
}

export const materialPin = ReferenceSelectionSchema.pick({
  sourceId: true,
  revisionId: true,
  revision: true,
  checksum: true,
  fileName: true,
})
  .strip()
  .extend({ digest: ReferenceSelectionSchema.shape.digest.optional() });
const mentionTarget = z
  .object({
    pin: EmployeeFileMentionPinSchema,
    fileName: z.string().min(1),
  })
  .strict();
export const mentionOccurrence = z
  .object({
    version: z.literal(2),
    target: mentionTarget,
    sessionId: z.string().min(1),
    documentId: z.uuid(),
    ownerEpoch: z.number().int().positive(),
  })
  .strict();
export type MentionTarget = z.infer<typeof mentionTarget>;

export function materialTarget(
  reference: ReferencePublicationCandidate,
): MentionTarget {
  return {
    fileName: reference.fileName,
    pin: {
      kind: 'material',
      sourceId: reference.sourceId,
      revisionId: reference.revisionId,
      revision: reference.revision,
      digest: reference.manifestDigest,
      checksum: reference.checksum,
    },
  };
}

export const conversationPick = z
  .object({
    kind: z.literal('session'),
    mention: z.string().min(1),
    nativeSessionId: z.string().min(1).optional(),
  })
  .strict();

function conversationTitle(title: string | undefined, sessionId: string) {
  const trimmed = title?.trim();
  const lower = trimmed?.toLowerCase();
  const suffix = lower?.startsWith('session-') ? lower.slice(8) : lower;
  if (
    !trimmed ||
    lower === sessionId.toLowerCase() ||
    UuidSchema.safeParse(suffix).success
  )
    return '新建对话';
  return trimmed;
}

export function conversationCandidate(
  candidate: {
    sessionId: string;
    displayTitle?: string;
    label: string;
    mention: string;
  },
  title?: string,
): InputTriggerCandidate {
  const name = conversationTitle(
    title ?? candidate.displayTitle ?? candidate.label,
    candidate.sessionId,
  );
  // rc.2 returns a Markdown mention with a native URI. Retain the URI (the
  // runtime resolves it) and replace its visible label along with the chip.
  const link = candidate.mention.lastIndexOf('](');
  const mention =
    link < 0
      ? candidate.mention
      : '@[' +
        name
          .replaceAll('\\', '\\\\')
          .replaceAll('[', '\\[')
          .replaceAll(']', '\\]') +
        candidate.mention.slice(link);
  return {
    name,
    icon: 'session',
    section: '对话',
    value: JSON.stringify({
      kind: 'session',
      mention,
      nativeSessionId: candidate.sessionId,
    }),
  };
}
