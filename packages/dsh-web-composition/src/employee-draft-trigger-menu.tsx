import {
  useEffect,
  useRef,
  useState,
  type RefObject,
  type KeyboardEvent,
} from 'react';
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
  if (end !== editor.selectionEnd || /\S/.test(value[end] ?? '')) return;
  const prefix = value.slice(0, end);
  const at = prefix.lastIndexOf('@');
  const mention = prefix.slice(at + 1);
  const material =
    at >= 0 &&
    (at === 0 || /\s/.test(prefix[at - 1]!)) &&
    !mention.includes('\n') &&
    isMaterialMentionPath(mention)
      ? prefix.slice(at)
      : undefined;
  const token = material ?? /(?:^|\s)([@/][^\s@/]*)$/.exec(prefix)?.[1];
  if (!token) return;
  return {
    start: end - token.length,
    end,
    query: token.slice(1),
    trigger: token[0] as '@' | '/',
  };
}

function sameTrigger(a: DraftTrigger | undefined, b: DraftTrigger | undefined) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.start === b.start &&
      a.end === b.end &&
      a.trigger === b.trigger &&
      a.query === b.query)
  );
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
  let client: ReturnType<typeof createEmployeePanelsHttpClient> | undefined;
  const panels = () =>
    (client ??= createEmployeePanelsHttpClient(
      {
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.employeeInstanceId,
      },
      {
        expectedViewerId: scope.personId,
        expectedLoginSessionId: scope.loginSessionId,
        lifetimeSignal: lifetime,
      },
    ));
  let skills:
    | {
        request: ReturnType<typeof readDraftInvocableSkills>;
        controller: AbortController;
        expires: number;
      }
    | undefined;
  function readSkills() {
    if (skills && Date.now() < skills.expires) return skills.request;
    const controller = new AbortController();
    const request = readDraftInvocableSkills(
      scope,
      AbortSignal.any([controller.signal, lifetime]),
    );
    skills = { request, controller, expires: Infinity };
    void request.then(
      () => {
        if (skills?.request === request) skills.expires = Date.now() + 1_500;
      },
      () => {
        if (skills?.request === request) skills = undefined;
      },
    );
    return request;
  }

  async function read(
    { trigger, query }: DraftTrigger,
    signal: AbortSignal,
  ): Promise<Candidate[]> {
    const active = AbortSignal.any([signal, lifetime]);
    active.throwIfAborted();
    const workspaceId = scope.workspaceId;
    const search = query.toLowerCase().slice(0, 200);
    if (trigger === '/') {
      const local = localCommands.filter(({ label }) =>
        label.slice(1).startsWith(search),
      );
      const invocable = await readSkills().catch(() => []);
      active.throwIfAborted();
      return [
        ...local,
        ...invocable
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
      const directory = panels();
      type Cursor = NonNullable<
        Parameters<typeof directory.materialCandidates>[0]['query']['cursor']
      >;
      return mentionChoices<Candidate, Cursor>(async (cursor) => {
        const result = await directory.materialCandidates(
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
    await debounceMaterialMention(search.trim(), active);
    const deliverables = await mentionChoices<Candidate, string>(
      async (cursor) => {
        const result = await panels().listDeliverables(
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
    ).catch(() => {
      active.throwIfAborted();
      return [];
    });
    return [...candidates, ...deliverables];
  }

  return {
    read,
    closeSkills() {
      skills?.controller.abort();
      skills = undefined;
    },
  };
}

export function useDraftTriggerMenu(
  anchor: RefObject<HTMLDivElement | null>,
  source: ReturnType<typeof createDraftCandidateSource>,
  onChoose: (trigger: DraftTrigger, candidate: Candidate) => void,
  editable: boolean,
) {
  const [trigger, setTrigger] = useState<DraftTrigger>();
  const lastAtCaret = useRef<DraftTrigger>(undefined);
  const [result, setResult] = useState<{
    trigger: DraftTrigger;
    rows: Candidate[];
  }>();
  const [index, setIndex] = useState(0);
  const active = editable ? trigger : undefined;
  const rows = result?.trigger === active ? (result?.rows ?? []) : [];
  const close = () => setTrigger(undefined);
  function blur() {
    lastAtCaret.current = undefined;
    close();
  }
  function update(editor: HTMLTextAreaElement) {
    const next = readDraftTrigger(editor);
    if (sameTrigger(next, lastAtCaret.current)) return;
    lastAtCaret.current = next;
    setTrigger(next);
    setIndex(0);
  }
  const slash = active?.trigger === '/';
  useEffect(() => (slash ? source.closeSkills : undefined), [slash, source]);
  useEffect(() => {
    if (!active) return;
    const pending = new AbortController();
    void source.read(active, pending.signal).then(
      (rows) => {
        if (!pending.signal.aborted) setResult({ trigger: active, rows });
      },
      () => {
        if (!pending.signal.aborted) setResult({ trigger: active, rows: [] });
      },
    );
    return () => pending.abort();
  }, [active, source]);
  function pick(candidate: Candidate) {
    const editor = anchor.current?.querySelector('textarea');
    if (!active || !editor) return;
    if (!sameTrigger(active, readDraftTrigger(editor))) {
      update(editor);
      return;
    }
    close();
    onChoose(active, candidate);
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!active) return false;
    if (
      event.key === 'Home' ||
      event.key === 'End' ||
      (event.key === 'Tab' && event.shiftKey)
    ) {
      // Keep native caret movement and tab order when the editor owns focus.
      event.stopPropagation();
      return false;
    }
    if (!sameTrigger(active, readDraftTrigger(event.currentTarget))) {
      update(event.currentTarget);
      return false;
    }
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
    blur,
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
