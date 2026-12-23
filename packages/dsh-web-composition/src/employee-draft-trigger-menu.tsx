import { useEffect, useState, type RefObject, type KeyboardEvent } from 'react';
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  supportsEmployeeMaterialMention,
  type DraftSkillCandidate,
} from '@allrice/contracts';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import {
  employeeChoices,
  employeeChoiceId,
} from '../../../apps/web/app/chatflow/employee-instances';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import {
  debounceMaterialMention,
  isMaterialMentionPath,
  materialFolder,
  materialPath,
  materialTarget,
  mentionChoices,
  type MentionTarget,
} from './employee-mention-source';
import {
  readDraftInvocableSkills,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import css from './employee-new-session-guide.module.css';

type Candidate =
  | { kind: 'file' | 'model' | 'materials'; label: string; id: string }
  | { kind: 'reference'; label: string; id: string; target: MentionTarget }
  | { kind: 'employee'; label: string; id: string }
  | { kind: 'skill'; label: string; id: string; skill: DraftSkillCandidate };

export type DraftTrigger = {
  start: number;
  end: number;
  query: string;
  trigger: '@' | '/';
};

export function readDraftTrigger(
  editor: HTMLTextAreaElement,
): DraftTrigger | undefined {
  const { selectionStart: end, value } = editor;
  if (end !== editor.selectionEnd) return;
  const prefix = value.slice(0, end);
  const material = /(?:^|\s)(@企业资料\/[^\n@]*)$/.exec(prefix);
  const token = material?.[1] ?? /(?:^|\s)([@/][^\s@/]*)$/.exec(prefix)?.[1];
  if (!token) return;
  return {
    start: end - token.length,
    end,
    query: token.slice(1),
    trigger: token[0] as '@' | '/',
  };
}

const localCommands: readonly Candidate[] = [
  { kind: 'file', label: '/file', id: 'file' },
  { kind: 'model', label: '/model', id: 'model' },
];

export function createDraftCandidateSource(
  scope: VocationalSkillScope,
  lifetime: AbortSignal,
  workspace: () => Workspace | undefined,
) {
  const client = createEmployeePanelsHttpClient(
    {
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.employeeInstanceId,
    },
    {
      expectedViewerId: scope.personId,
      expectedLoginSessionId: scope.loginSessionId,
      lifetimeSignal: lifetime,
    },
  );
  return async (
    { trigger, query }: DraftTrigger,
    signal: AbortSignal,
  ): Promise<Candidate[]> => {
    const active = AbortSignal.any([signal, lifetime]);
    active.throwIfAborted();
    const workspaceId = scope.workspaceId;
    const search = query.toLowerCase().slice(0, 200);
    if (trigger === '/') {
      const local = localCommands.filter(({ label }) =>
        label.slice(1).startsWith(search),
      );
      const skills = await readDraftInvocableSkills(scope, active).catch(() => {
        active.throwIfAborted();
        return [];
      });
      return [
        ...local,
        ...skills
          .filter(({ name }) => name.toLowerCase().includes(search))
          .map((skill): Candidate => ({
            kind: 'skill',
            id: skill.name,
            label: '/' + skill.name,
            skill,
          })),
      ];
    }
    if (isMaterialMentionPath(query)) {
      const search = query
        .slice(materialPath.length, materialPath.length + 200)
        .trim();
      await debounceMaterialMention(search, active);
      type Cursor = NonNullable<
        Parameters<typeof client.materialCandidates>[0]['query']['cursor']
      >;
      return mentionChoices<Candidate, Cursor>(async (cursor) => {
        const result = await client.materialCandidates(
          {
            workspaceId,
            query: { category: 'all', limit: 50, query: search, cursor },
          },
          active,
        );
        if (
          result.viewerId !== scope.personId ||
          result.workspaceId !== workspaceId
        )
          return { choices: [], next: null };
        return {
          choices: result.references
            .filter(
              (row) =>
                row.status === 'active' &&
                row.processing !== 'uploading' &&
                supportsEmployeeMaterialMention(row),
            )
            .map((row) => ({
              kind: 'reference',
              id: row.sourceId,
              label: row.fileName,
              target: materialTarget(row),
            })),
          next: result.nextCursor,
        };
      }, active);
    }
    const candidates: Candidate[] = [];
    if (materialFolder.includes(query))
      candidates.push({
        kind: 'materials',
        label: materialFolder,
        id: 'materials',
      });
    const directory = workspace();
    if (directory)
      for (const employee of employeeChoices(directory)) {
        const name = employee.currentVersion.manifest.name;
        if (name.toLowerCase().includes(search))
          candidates.push({
            kind: 'employee',
            label: name,
            id: employeeChoiceId(employee),
          });
      }
    const deliverables = await mentionChoices<Candidate, string>(
      async (cursor) => {
        const result = await client.listDeliverables(
          {
            workspaceId,
            category: 'artifact',
            mention: true,
            query: query.slice(0, 200),
            cursor,
          },
          active,
        );
        if (result.viewerId !== scope.personId)
          return { choices: [], next: null };
        const quotable = new Set(result.quotableFileIds);
        return {
          choices: result.files
            .filter(
              (file) =>
                file.ownedByMe &&
                file.origin === 'business-deliverable' &&
                quotable.has(file.objectId),
            )
            .map((file) => ({
              kind: 'reference',
              id: file.objectId,
              label: file.fileName,
              target: {
                fileName: file.fileName,
                pin: {
                  kind: 'deliverable',
                  objectId: file.objectId,
                  checksum: file.checksum,
                },
              },
            })),
          next: result.nextCursor,
        };
      },
      active,
    );
    return [...candidates, ...deliverables];
  };
}

export function useDraftTriggerMenu(
  anchor: RefObject<HTMLDivElement | null>,
  read: ReturnType<typeof createDraftCandidateSource>,
  onChoose: (trigger: DraftTrigger, candidate: Candidate) => void,
  editable: boolean,
) {
  const [trigger, setTrigger] = useState<DraftTrigger>();
  const [result, setResult] = useState<{
    trigger: DraftTrigger;
    rows: Candidate[];
  }>();
  const [index, setIndex] = useState(0);
  const active = editable ? trigger : undefined;
  const rows = result?.trigger === active ? (result?.rows ?? []) : [];
  const close = () => setTrigger(undefined);
  function update(editor: HTMLTextAreaElement) {
    setTrigger(readDraftTrigger(editor));
    setIndex(0);
  }
  useEffect(() => {
    if (!active) return;
    const pending = new AbortController();
    void read(active, pending.signal).then(
      (rows) => {
        if (!pending.signal.aborted) setResult({ trigger: active, rows });
      },
      () => {
        if (!pending.signal.aborted) setResult({ trigger: active, rows: [] });
      },
    );
    return () => pending.abort();
  }, [active, read]);
  function pick(candidate: Candidate) {
    if (!active) return;
    close();
    onChoose(active, candidate);
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!active) return false;
    if (event.key === 'Escape') close();
    else if (rows.length && event.key === 'ArrowDown')
      setIndex((index + 1) % rows.length);
    else if (rows.length && event.key === 'ArrowUp')
      setIndex((index + rows.length - 1) % rows.length);
    else if (
      rows[index] &&
      !event.shiftKey &&
      (event.key === 'Enter' || event.key === 'Tab')
    )
      pick(rows[index]);
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  return {
    close,
    update,
    key,
    menu: (
      <Menu
        anchor={null}
        anchorRef={anchor}
        className={css.draftTriggerAnchor}
        listClassName={css.draftModelMenu}
        align="start"
        side="top"
        portal
        open={active !== undefined}
        onClose={close}
      >
        <div
          data-draft-trigger-menu=""
          onMouseDown={(event) => event.preventDefault()}
        >
          {rows.map((item, row) => (
            <MenuItemButton
              key={item.kind + ':' + item.id}
              current={index === row}
              onSelect={() => pick(item)}
            >
              {item.label}
              {item.kind === 'skill' && item.skill.description && (
                <span className={css.draftTriggerDescription}>
                  {item.skill.description}
                </span>
              )}
            </MenuItemButton>
          ))}
          {rows.length === 0 && (
            <span role="status">
              {result?.trigger === active ? '没有匹配项' : '正在查找…'}
            </span>
          )}
        </div>
      </Menu>
    ),
  };
}
