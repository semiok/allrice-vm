import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { InputTriggerCandidate } from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type {} from '@deepseek-ai/dsh-session-reference/remote';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {
  PropsRuntime,
  SessionIdOf,
} from '@deepseek-ai/dsh-client-ui-slots';
import {
  type ReferencePublicationQuerySchema,
  decodeEmployeeFileMention,
  employeeFileMentionPrefix,
  supportsEmployeeMaterialMention,
  encodeEmployeeFileMention,
  ReferenceSelectionSchema,
} from '@allrice/contracts';
import { isScienceMentionPath } from './employee-science-mention';
import {
  conversationCandidate,
  conversationPick,
  debounceMaterialMention,
  employeeMentionSource,
  filesSection,
  isMaterialMentionPath,
  materialFolder,
  materialPath,
  materialPin as pin,
  materialTarget,
  mentionOccurrence,
  mentionChoices,
  nativeReferenceSource,
  refreshEmployeeMentionRows,
  type MentionTarget,
} from './employee-mention-source';
import { useEffect } from 'react';
import { z } from 'zod';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { findAccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import { readEmployeeDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import type {
  EmployeePanelsPort,
  EmployeePanelsSnapshot,
} from './employee-panels-port';

const source = 'allrice-panel-reference';
export function restoredEmployeeFileReference(
  sessionId: string,
  target: MentionTarget,
  documentId: string,
) {
  return {
    source,
    ref: JSON.stringify({
      version: 2,
      target,
      sessionId,
      documentId,
      ownerEpoch: 1,
    }),
    appearance: 'file' as const,
    label: target.fileName,
    clipboardText: '@' + target.fileName,
  };
}

const deliverableSource = 'allrice-deliverable-reference-search';
const selectionPin = pin.extend({
  manifestDigest: ReferenceSelectionSchema.shape.digest.optional(),
});
const occurrence = pin
  .extend({
    version: z.literal(1),
    sessionId: z.string().min(1),
    documentId: z.uuid(),
    ownerEpoch: z.number().int().positive(),
  })
  .strict();
const unavailable = () => new Error('这条引用已失效，请从工作台重新选择。');
type InputDock = PropsRuntime<'conversation.input.dock'>;
type ReferenceRequest = Parameters<
  NonNullable<EmployeePanelsPort['useReference']>
>[0];

interface DocumentReferences {
  matches(sessionId: SessionIdOf, snapshot: EmployeePanelsSnapshot): boolean;
  insert(request: ReferenceRequest, ownerEpoch: number): boolean;
}

// The sealed document and Cordis owner share this lifetime. Existing business
// binders keep their own independent snapshots, without relying on a new
// global auth source or a port added to the memory/capability owners.
interface ReferenceSource {
  readonly current: DocumentReferences | undefined;
  subscribe(listener: () => void): () => void;
  bindOwner(
    signal: AbortSignal,
    read: (id: SessionIdOf) => EmployeePanelsSnapshot | null,
  ): number;
}

const documents = new WeakMap<Document, ReferenceSource>();
export function employeePanelReferences() {
  return typeof document === 'undefined' ? undefined : documents.get(document);
}

export function apply(ctx: Context) {
  const account =
    typeof window === 'undefined'
      ? undefined
      : window.__ALLRICE_ACCOUNT_WORKBENCH__;
  const legacyLifetime = (
    globalThis as typeof globalThis & {
      __ALLRICE_D_ENTRY_LIFETIME__?: AbortSignal;
    }
  ).__ALLRICE_D_ENTRY_LIFETIME__;
  const lifetime = account?.signal ?? legacyLifetime;
  if (!lifetime || lifetime.aborted || documents.has(document)) return;
  const page = account ? null : document.querySelector<HTMLElement>('#app');
  const fixed = page && readEmployeeDocument(page.dataset);
  if (
    !account &&
    (!fixed || !fixed.selection.threadId || !fixed.nativeSessionId)
  )
    return;
  const documentId = crypto.randomUUID();
  const sessionReferenceSource = account
    ? 'allrice-account-session-reference'
    : nativeReferenceSource;

  // Publish the document slot before the panels owner starts. Cordis may
  // activate the input services later than the existing business binder.
  let currentReferences: DocumentReferences | undefined;
  let ownerEpoch = 0;
  let panelOwner:
    | {
        epoch: number;
        signal: AbortSignal;
        replace: AbortController;
        read: (id: SessionIdOf) => EmployeePanelsSnapshot | null;
      }
    | undefined;
  const listeners = new Set<() => void>();
  const referenceSource: ReferenceSource = {
    get current() {
      return currentReferences;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bindOwner(signal, read) {
      if (signal.aborted || lifetime.aborted) return 0;
      panelOwner?.replace.abort();
      const replace = new AbortController();
      const next = {
        epoch: ++ownerEpoch,
        signal: AbortSignal.any([signal, lifetime, replace.signal]),
        replace,
        read,
      };
      panelOwner = next;
      next.signal.addEventListener(
        'abort',
        () => {
          if (panelOwner === next) panelOwner = undefined;
        },
        { once: true },
      );
      return next.epoch;
    },
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const publish = (bridge: DocumentReferences | undefined) => {
    if (currentReferences === bridge) return;
    currentReferences = bridge;
    notify();
  };
  const clear = () => publish(undefined);
  documents.set(document, referenceSource);
  lifetime.addEventListener('abort', clear, { once: true });
  ctx.effect(() => () => {
    lifetime.removeEventListener('abort', clear);
    if (documents.get(document) === referenceSource) documents.delete(document);
    panelOwner?.replace.abort();
    clear();
    listeners.clear();
  });

  ctx.inject(['uiConversation'], (native) => {
    if (!native.uiConversation) return;
    native.effect(() =>
      native.uiConversation.userText.register({
        id: 'allrice-file-mention',
        order: 20,
        match(text, from) {
          let start = text.indexOf(employeeFileMentionPrefix, from);
          while (start >= 0) {
            const end = text.indexOf(']', start) + 1;
            if (end > start) {
              const raw = text.slice(start, end);
              try {
                const mention = decodeEmployeeFileMention(raw);
                if (mention)
                  return {
                    id: 'text',
                    start,
                    end,
                    data: { text: raw, display: '@' + mention.label },
                  };
              } catch {
                // Ordinary user text that is not a valid fixed locator stays literal.
              }
            }
            start = text.indexOf(
              employeeFileMentionPrefix,
              start + employeeFileMentionPrefix.length,
            );
          }
        },
      }),
    );
  });
  let lookupConversations:
    Context['remote']['sessionReferenceResolver']['candidates'] | undefined;
  ctx.inject(['remote', 'remote.sessionReferenceResolver'], (native) => {
    const resolver = native.remote?.sessionReferenceResolver;
    if (!resolver) return;
    const lookup: NonNullable<typeof lookupConversations> = (
      id,
      query,
      signal,
    ) => resolver.candidates(id, query, signal);
    native.effect(() => {
      lookupConversations = lookup;
      return () => {
        if (lookupConversations === lookup) lookupConversations = undefined;
      };
    });
  });
  ctx.inject(
    ['slots', 'sessions', 'conversation', 'sidebarRight', 'inputTriggers'],
    (native) => {
      if (lifetime.aborted) return;
      const owner = new AbortController();
      const active = AbortSignal.any([lifetime, owner.signal]);
      const editors = new Map<SessionIdOf, InputDock['inputActions']>();
      function Capture({ sessionId, inputActions }: InputDock) {
        useEffect(() => {
          editors.set(sessionId, inputActions);
          if (currentReferences) notify();
          return () => {
            if (editors.get(sessionId) === inputActions) {
              editors.delete(sessionId);
              if (currentReferences) notify();
            }
          };
        }, [sessionId, inputActions]);
        return null;
      }
      const resolveOwner = (id: string) => {
        if (!account)
          return (
            fixed && {
              organizationId: fixed.organizationId,
              viewerId: fixed.viewerId,
              loginSessionId: page?.dataset.loginSessionId,
              selection: fixed.selection,
              signal: lifetime,
            }
          );
        const view = native
          .get('allriceEmployeeAccountSelection')
          ?.getSnapshot();
        if (
          !view ||
          view.signal.aborted ||
          view.root.target.nativeSessionId !== id
        )
          return null;
        const target = view.root.target;
        return {
          organizationId: target.organizationId,
          viewerId: target.personId,
          loginSessionId: account.loginSessionId,
          selection: {
            workspaceId: target.workspaceId,
            employeeInstanceId: target.employeeInstanceId,
            threadId: target.threadId,
          },
          signal: view.signal,
        };
      };
      const mayReference = (from: string, candidateId?: string) => {
        if (!account) return true;
        const owner = resolveOwner(from);
        if (!owner || !candidateId) return false;
        const directory = account.getDirectory();
        const target = directory?.roots.find(
          (root) => root.target.nativeSessionId === candidateId,
        )?.target;
        return (
          !!target &&
          target.workspaceId === owner.selection.workspaceId &&
          target.employeeInstanceId === owner.selection.employeeInstanceId &&
          !!findAccountWorkbenchRoot(account.principal, directory, target)
        );
      };
      const current = (id: string) => {
        const mounted = native.sidebarRight.mounted.getSnapshot();
        if (
          active.aborted ||
          mounted === undefined ||
          mounted !== id ||
          !resolveOwner(id)
        )
          return;
        const binding = native.sessions.binding(mounted);
        return binding?.session.getSnapshot().openState === 'open'
          ? binding
          : undefined;
      };
      const parse = (raw: string) => {
        const decoded: unknown = JSON.parse(raw);
        const menu = mentionOccurrence.safeParse(decoded);
        const value = menu.success ? menu.data : occurrence.parse(decoded);
        if (value.sessionId !== native.sidebarRight.mounted.getSnapshot())
          throw unavailable();
        return value;
      };
      const currentPanelOwner = (id: SessionIdOf) => {
        const bound = panelOwner;
        const snapshot = bound?.read(id);
        return bound &&
          bound === panelOwner &&
          !bound.signal.aborted &&
          snapshot &&
          referenceSource.current?.matches(id, snapshot)
          ? { bound, snapshot }
          : undefined;
      };

      const dataClient = (
        owner: NonNullable<ReturnType<typeof resolveOwner>>,
        threadId: string,
      ) =>
        createEmployeePanelsHttpClient(
          { ...owner.selection, threadId },
          {
            expectedViewerId: owner.viewerId,
            expectedLoginSessionId: owner.loginSessionId,
            lifetimeSignal: owner.signal,
          },
        );
      const sameOwner = (
        id: SessionIdOf,
        target: NonNullable<ReturnType<typeof currentPanelOwner>>,
      ) => {
        const live = currentPanelOwner(id);
        return (
          live?.bound === target.bound &&
          live.snapshot.scopeKey === target.snapshot.scopeKey &&
          live.snapshot.publicationManagement ===
            target.snapshot.publicationManagement
        );
      };
      const rootCrumb = 'root';
      const quotedRootCrumb = 'root-quoted';
      const folderCrumb = 'materials';
      const quotedFolderCrumb = 'materials-quoted';
      const unavailableConversation: InputTriggerCandidate = {
        name: '会话已不可用',
        icon: 'session',
        section: '历史会话',
      };
      let mentionRefresh:
        | {
            sessionId: string;
            query: string;
            employees?: readonly InputTriggerCandidate[];
            references: ReadonlyMap<string, readonly InputTriggerCandidate[]>;
          }
        | undefined;
      if (account)
        native.effect(() => {
          const readWorkspace = (id: string) => {
            const owner = current(id) && resolveOwner(id);
            const directory = account.getDirectory();
            if (
              !owner ||
              directory?.workspace.writable !== true ||
              !findAccountWorkbenchRoot(
                account.principal,
                directory,
                owner.selection,
              )
            )
              return;
            return directory.workspace;
          };
          const employees = employeeMentionSource(readWorkspace, (id) =>
            mentionRefresh?.sessionId === id
              ? mentionRefresh.employees
              : undefined,
          );
          const unregister = native.inputTriggers.registerSource(employees);
          const unsubscribe = account.subscribeDirectory(() => {
            const sessionId = native.sidebarRight.mounted.getSnapshot();
            const binding = sessionId && native.sessions.binding(sessionId);
            if (!sessionId || !binding) return;
            const controller = native.inputTriggers.sessionOf(binding.ctx);
            const menu = controller.menu.getSnapshot();
            if (!menu.open || menu.hit?.trigger !== '@') return;
            const group = menu.groups.find(
              ({ source }) => source === employees.name,
            );
            const rows =
              group?.status === 'ready'
                ? refreshEmployeeMentionRows(
                    readWorkspace(sessionId),
                    group.items,
                    menu.hit.query,
                  )
                : undefined;
            const references = new Map(
              menu.groups
                .filter(({ status }) => status === 'ready')
                .map(({ source, items }) => [source, items]),
            );
            const conversations = references.get(sessionReferenceSource);
            const selectedIndex =
              menu.highlight?.source === sessionReferenceSource
                ? menu.highlight.index
                : -1;
            const visibleConversations = conversations?.flatMap(
              (candidate, index) => {
                const target = conversationPick.safeParse(
                  JSON.parse(candidate.value ?? 'null'),
                );
                if (
                  target.success &&
                  mayReference(sessionId, target.data.nativeSessionId)
                )
                  return [candidate];
                // rc.2 parks the keyboard highlight by index. Keep the slot
                // occupied by an inert row until moving or reopening the menu.
                return index <= selectedIndex ? [unavailableConversation] : [];
              },
            );
            const withdrewConversation =
              visibleConversations &&
              (visibleConversations.length !== conversations?.length ||
                visibleConversations.some(
                  (candidate, index) => candidate !== conversations?.[index],
                ));
            if (!rows && !withdrewConversation) return;
            if (withdrewConversation)
              references.set(sessionReferenceSource, visibleConversations);
            // Unchanged ready groups keep the native (source, index) cursor.
            mentionRefresh = {
              sessionId,
              query: menu.hit.query,
              employees:
                rows ?? (group?.status === 'ready' ? group.items : undefined),
              references,
            };
            try {
              controller.refreshOpenMenu();
            } finally {
              mentionRefresh = undefined;
            }
          });
          return () => {
            unsubscribe();
            unregister();
          };
        });
      function cachedCandidates(id: SessionIdOf, name: string) {
        return mentionRefresh?.sessionId === id
          ? mentionRefresh.references.get(name)
          : undefined;
      }

      let materialReader:
        | {
            key: string;
            owner: AbortSignal;
            bound: AbortSignal;
            stop: AbortController;
            catalog: ReturnType<typeof createEmployeePanelsHttpClient>;
          }
        | undefined;
      function panelQuery(
        id: SessionIdOf,
        signal: AbortSignal,
        materials = false,
      ) {
        const binding = current(id);
        const owner = resolveOwner(id);
        const target = currentPanelOwner(id);
        const threadId = target?.snapshot.publicationManagement?.threadId;
        if (!binding || !owner || !target || !threadId) return;
        const attempt = AbortSignal.any([
          signal,
          active,
          owner.signal,
          target.bound.signal,
        ]);
        if (materials) {
          const key = JSON.stringify([
            target.snapshot.scopeKey,
            owner.viewerId,
            owner.selection,
            threadId,
          ]);
          if (
            materialReader?.key !== key ||
            materialReader.owner !== owner.signal ||
            materialReader.bound !== target.bound.signal
          ) {
            materialReader?.stop.abort();
            const stop = new AbortController();
            materialReader = {
              key,
              stop,
              owner: owner.signal,
              bound: target.bound.signal,
              catalog: dataClient(
                {
                  ...owner,
                  signal: AbortSignal.any([
                    active,
                    owner.signal,
                    target.bound.signal,
                    stop.signal,
                  ]),
                },
                threadId,
              ),
            };
          }
        }
        return {
          catalog: materials
            ? materialReader!.catalog
            : dataClient(owner, threadId),
          workspaceId: owner.selection.workspaceId,
          viewerId: owner.viewerId,
          attempt,
          valid: () =>
            !attempt.aborted &&
            current(id) === binding &&
            sameOwner(id, target),
          encode: (value: MentionTarget) =>
            JSON.stringify({
              version: 2,
              target: value,
              sessionId: id,
              documentId,
              ownerEpoch: target.bound.epoch,
            }),
        };
      }

      function pickFile(id: SessionIdOf, value: string | undefined) {
        if (!value || !current(id)) return;
        const menu = mentionOccurrence.safeParse(JSON.parse(value));
        const target = currentPanelOwner(id);
        if (
          !target ||
          !menu.success ||
          menu.data.sessionId !== id ||
          menu.data.ownerEpoch !== target.bound.epoch ||
          menu.data.documentId !== documentId
        )
          return;
        return {
          insert: {
            source,
            ref: value,
            appearance: 'file' as const,
            label: menu.data.target.fileName,
            clipboardText: '@' + menu.data.target.fileName,
          },
        };
      }
      native.effect(() =>
        native.inputTriggers.registerSource({
          trigger: '@',
          name: source,
          showGroupTitle: false,
          header: (_, { query, quoted }) =>
            isMaterialMentionPath(query)
              ? [
                  {
                    label: filesSection,
                    value: quoted ? quotedRootCrumb : rootCrumb,
                  },
                  { label: materialFolder, value: folderCrumb, current: true },
                ]
              : undefined,
          async candidates({ sessionId: id }, { query, quoted, signal }) {
            if (signal.aborted || !current(id) || !currentPanelOwner(id))
              return [];
            if (!isMaterialMentionPath(query)) {
              return !query || materialFolder.includes(query)
                ? [
                    {
                      name: materialFolder,
                      icon: 'folder',
                      section: filesSection,
                      drill: true,
                      value: quoted ? quotedFolderCrumb : folderCrumb,
                    },
                  ]
                : [];
            }
            const scope = panelQuery(id, signal, true);
            if (!scope?.valid()) return [];
            const { catalog, workspaceId, viewerId, attempt, valid, encode } =
              scope;
            const cached =
              mentionRefresh?.query === query && cachedCandidates(id, source);
            if (cached) return cached;
            const search = query
              .slice(materialPath.length, materialPath.length + 200)
              .trim();
            await debounceMaterialMention(search, attempt);
            if (!valid()) return [];
            const choices = await mentionChoices<
              InputTriggerCandidate,
              NonNullable<
                z.input<typeof ReferencePublicationQuerySchema>['cursor']
              >
            >(async (cursor) => {
              const result = await catalog.materialCandidates(
                {
                  workspaceId,
                  query: {
                    category: 'all',
                    query: search,
                    limit: 50,
                    cursor,
                  },
                },
                attempt,
              );
              if (
                !valid() ||
                result.viewerId !== viewerId ||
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
                    name: row.fileName,
                    icon: 'file',
                    value: encode(materialTarget(row)),
                  })),
                next: result.nextCursor,
              };
            }, attempt);
            return valid() ? choices : [];
          },
          onPick({ session, candidate }) {
            if (!current(session.sessionId) || !candidate.value) return;
            if (
              candidate.value === rootCrumb ||
              candidate.value === quotedRootCrumb
            )
              return {
                text: candidate.value === quotedRootCrumb ? '@"' : '@',
                continue: true,
              };
            if (
              candidate.value === folderCrumb ||
              candidate.value === quotedFolderCrumb
            ) {
              if (currentPanelOwner(session.sessionId))
                return {
                  text:
                    (candidate.value === quotedFolderCrumb ? '@"' : '@') +
                    materialPath,
                  continue: true,
                };
              return;
            }
            return pickFile(session.sessionId, candidate.value);
          },
          codec: {
            clipboardText: (raw) => {
              const selected = parse(raw);
              return (
                '@' +
                (selected.version === 2
                  ? selected.target.fileName
                  : selected.fileName)
              );
            },
            async serialize(raw, signal) {
              const selected = parse(raw);
              const id = native.sidebarRight.mounted.getSnapshot();
              if (id === undefined || id !== selected.sessionId)
                throw unavailable();
              const binding = current(id);
              const owner = resolveOwner(id);
              if (!owner) throw unavailable();
              const {
                viewerId,
                selection: { workspaceId },
              } = owner;
              const target = currentPanelOwner(id);
              const threadId = target?.snapshot.publicationManagement?.threadId;
              // A restored draft belongs to the initial owner of this
              // document. Replacing that owner must also fence restored chips.
              const expectedEpoch =
                selected.documentId === documentId ? selected.ownerEpoch : 1;
              if (
                !binding ||
                !target ||
                !threadId ||
                expectedEpoch !== target.bound.epoch
              )
                throw unavailable();
              const { bound, snapshot } = target;
              const attempt = AbortSignal.any([
                signal,
                active,
                owner.signal,
                bound.signal,
              ]);
              attempt.throwIfAborted();
              const data = dataClient(owner, threadId);
              if (selected.version === 2) {
                // The native journal and drafts retain a stable locator only.
                return `\n${encodeEmployeeFileMention({ threadId, label: selected.target.fileName.slice(0, 160), pin: selected.target.pin })}\n`;
              }
              const result = await data.selectMaterial(
                {
                  workspaceId,
                  revisionId: selected.revisionId,
                },
                attempt,
              );
              attempt.throwIfAborted();
              const actual = result.selection;
              const rechecked = currentPanelOwner(id);
              if (
                current(selected.sessionId) !== binding ||
                rechecked?.bound !== bound ||
                rechecked.snapshot.scopeKey !== snapshot.scopeKey ||
                rechecked.snapshot.publicationManagement !==
                  snapshot.publicationManagement ||
                result.viewerId !== viewerId ||
                result.workspaceId !== workspaceId ||
                result.canReference !== true ||
                actual.sourceId !== selected.sourceId ||
                actual.revisionId !== selected.revisionId ||
                actual.revision !== selected.revision ||
                actual.checksum !== selected.checksum ||
                (selected.digest !== undefined &&
                  actual.digest !== selected.digest)
              )
                throw unavailable();
              // The native composer submits the verified reference metadata as
              // text. It never embeds file bytes or supplies an attachment receipt.
              const {
                sourceId,
                revisionId,
                revision,
                digest,
                checksum,
                fileName,
              } = actual;
              if (result.publication) {
                return `\n${encodeEmployeeFileMention({
                  threadId,
                  label: fileName.slice(0, 160),
                  pin: {
                    kind: 'material',
                    sourceId,
                    revisionId,
                    revision,
                    digest,
                    checksum,
                  },
                })}\n`;
              }
              return `\n引用资料 ${JSON.stringify({
                sourceId,
                revisionId,
                revision,
                digest,
                checksum,
                fileName,
              })}\n`;
            },
          },
        }),
      );
      native.effect(() =>
        native.inputTriggers.registerSource({
          trigger: '@',
          name: deliverableSource,
          order: 2,
          showGroupTitle: false,
          async candidates({ sessionId: id }, { query, signal }) {
            if (isMaterialMentionPath(query) || isScienceMentionPath(query))
              return [];
            const scope = panelQuery(id, signal);
            if (!scope?.valid()) return [];
            const { catalog, workspaceId, viewerId, attempt, valid, encode } =
              scope;
            const cached = cachedCandidates(id, deliverableSource);
            if (cached) return cached;
            const choices = await mentionChoices<InputTriggerCandidate, string>(
              async (cursor) => {
                const result = await catalog.listDeliverables(
                  {
                    workspaceId,
                    category: 'artifact',
                    mention: true,
                    query: query.slice(0, 200),
                    cursor,
                  },
                  attempt,
                );
                if (!valid() || result.viewerId !== viewerId)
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
                      name: file.fileName,
                      icon: 'file',
                      section: '文件',
                      value: encode({
                        fileName: file.fileName,
                        pin: {
                          kind: 'deliverable',
                          objectId: file.objectId,
                          checksum: file.checksum,
                        },
                      }),
                    })),
                  next: result.nextCursor,
                };
              },
              attempt,
            );
            return valid() ? choices : [];
          },
          onPick: ({ session, candidate }) =>
            pickFile(session.sessionId, candidate.value),
        }),
      );
      // Keep serialization for restored native chips. The profile no longer
      // registers the native source that discovers arbitrary guest files.
      native.effect(() =>
        native.inputTriggers.registerSource({
          trigger: '@',
          name: sessionReferenceSource,
          order: 1,
          showGroupTitle: false,
          async candidates({ sessionId: id }, { query, quoted, signal }) {
            if (
              signal.aborted ||
              quoted ||
              isMaterialMentionPath(query) ||
              isScienceMentionPath(query)
            )
              return [];
            const binding = current(id);
            const owner = resolveOwner(id);
            if (!binding || !owner || !lookupConversations) return [];
            const cached = cachedCandidates(id, sessionReferenceSource);
            if (cached) return cached;
            const attempt = AbortSignal.any([signal, active, owner.signal]);
            const result = await lookupConversations(id, query, attempt);
            if (!result.ok || attempt.aborted || current(id) !== binding)
              return [];
            const listed = native.sessions.list.getSnapshot().byId;
            return result.value
              .filter((row) => mayReference(id, row.sessionId))
              .map((row) =>
                conversationCandidate(row, listed[row.sessionId]?.title),
              );
          },
          onPick({ session, candidate }) {
            if (!current(session.sessionId) || !candidate.value) return;
            const conversation = conversationPick.safeParse(
              JSON.parse(candidate.value),
            );
            if (
              !conversation.success ||
              !mayReference(
                session.sessionId,
                conversation.data.nativeSessionId,
              )
            )
              return;
            return {
              insert: {
                source: sessionReferenceSource,
                ref: account
                  ? JSON.stringify(conversation.data)
                  : conversation.data.mention,
                appearance: 'session',
                label: candidate.name,
                clipboardText: conversation.data.mention,
              },
            };
          },
          codec: {
            clipboardText: (ref) =>
              account ? conversationPick.parse(JSON.parse(ref)).mention : ref,
            async serialize(ref, signal) {
              if (!account) return ref;
              const { nativeSessionId } = conversationPick.parse(
                JSON.parse(ref),
              );
              const id = native.sidebarRight.mounted.getSnapshot();
              if (!id || !nativeSessionId || !mayReference(id, nativeSessionId))
                throw unavailable();
              const owner = resolveOwner(id);
              const binding = current(id);
              if (!owner || !binding || !lookupConversations)
                throw unavailable();
              const attempt = AbortSignal.any([active, signal, owner.signal]);
              const resolved = await lookupConversations(
                id,
                nativeSessionId,
                attempt,
              );
              attempt.throwIfAborted();
              if (current(id) !== binding || !mayReference(id, nativeSessionId))
                throw unavailable();
              const match =
                resolved.ok &&
                resolved.value.find(
                  ({ sessionId }) => sessionId === nativeSessionId,
                );
              if (!match) throw unavailable();
              return match.mention;
            },
          },
        }),
      );
      native.slots.inject('conversation.input.dock', () =>
        native.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'allrice-employee-panels.reference-input',
          },
          Capture,
        ),
      );
      const bridge: DocumentReferences = {
        matches(id, snapshot) {
          const scope = snapshot.publicationManagement;
          const owner = resolveOwner(id);
          if (
            !owner ||
            (account && scope?.threadId !== owner.selection.threadId)
          )
            return false;
          const {
            organizationId,
            viewerId,
            selection: { workspaceId, employeeInstanceId },
          } = owner;
          return (
            !active.aborted &&
            native.sidebarRight.mounted.getSnapshot() === id &&
            editors.has(id) &&
            scope?.organizationId === organizationId &&
            scope.employeeInstanceId === employeeInstanceId &&
            scope.threadId === snapshot.materials.sessionId &&
            scope.threadId === snapshot.files.sessionId &&
            snapshot.materials.workspaceId === workspaceId &&
            snapshot.files.workspaceId === workspaceId &&
            snapshot.materials.viewerId === viewerId &&
            snapshot.files.viewerId === viewerId
          );
        },
        insert(request, epoch) {
          const binding = current(request.sessionId);
          const target = currentPanelOwner(request.sessionId);
          const actions = editors.get(request.sessionId);
          if (
            !binding ||
            !target ||
            target.bound.epoch !== epoch ||
            !actions ||
            request.signal.aborted ||
            request.scopeKey !== target.snapshot.scopeKey
          )
            return false;
          const reference = selectionPin.safeParse(request.reference);
          if (!reference.success) return false;
          const { manifestDigest, digest, ...exact } = reference.data;
          if (manifestDigest && digest && manifestDigest !== digest)
            return false;
          const span = actions.captureInsertion();
          const rechecked = currentPanelOwner(request.sessionId);
          if (
            request.signal.aborted ||
            current(request.sessionId) !== binding ||
            rechecked?.bound !== target.bound ||
            rechecked.snapshot.scopeKey !== target.snapshot.scopeKey ||
            rechecked.snapshot.publicationManagement !==
              target.snapshot.publicationManagement
          )
            return false;
          return native.conversation.input.for(binding.ctx).insertReference(
            {
              source,
              ref: JSON.stringify({
                ...exact,
                digest: digest ?? manifestDigest,
                version: 1,
                sessionId: request.sessionId,
                documentId,
                ownerEpoch: target.bound.epoch,
              }),
              label: reference.data.fileName,
              appearance: 'file',
              clipboardText: `@${reference.data.fileName}`,
            },
            span,
          );
        },
      };
      native.effect(() => () => {
        owner.abort();
        if (referenceSource.current === bridge) clear();
      });
      publish(bridge);
    },
  );
}
