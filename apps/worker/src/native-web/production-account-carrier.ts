import { once } from 'node:events';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { randomUUID } from 'node:crypto';
import {
  dEntryEndpointDescription,
  DEntryGoalMutationSchema,
  DEntryModelDisclosureSchema,
  dEntryProjectionChanges,
  accountTeamAccessEndpoint,
  accountDraftModelCatalogEndpoint,
  accountDraftSkillRevisionsKey,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  DEntryPageRpcRequestSchema,
  projectDEntryModelHistory,
  sameDEntryIdentity,
  type DEntryAccountDirectory,
  type DEntryIdentity,
  type DEntryModelDisclosure,
  UuidSchema,
  type RequestContext,
} from '@allrice/contracts';
import { PLATFORM_MODEL_DEFAULT_EFFORT } from '@allrice/contracts/platform-model-api';
import { readPlatformModelCatalog } from '@allrice/model-gateway/platform-model-catalog';
import type {
  DEntryPageInput,
  DEntryPrincipalControlScope,
  DEntryScopeIssue,
} from '@allrice/d-entry-principal/types';
import {
  accountDirectoryPublicationSources,
  accountPublicationClaimMaxMs,
  accountPublicationPinMaxMs,
  assertDEntryAccountActiveRootOpen,
  createDEntryAccountReadBudget,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryAccountModelPolicyBusy,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountPublicationStale,
  DEntryAccountPublicationUnavailable,
  type DEntryAccountPublicationSource,
  DEntryDelegationHistoryUnavailable,
  getDatabase,
  hasDEntryAccountSourcesA2Freeze,
  readDEntryAccountModelSelection,
  readDEntryDelegationTeam,
  requireDEntryAccountStartupIdentity,
  publishDEntryAccountHistoryCatalog,
  saveDEntryAccountModelSelection,
  waitForDEntryAccountRead,
  watchDEntryNativeAuthority,
  withDatabaseShortRead,
  writeDEntryAccountSessionMetadata,
} from '@allrice/database';
import { REMOTE_EVENT_STREAM_PAYLOAD } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { TYPERT_REMOTE as TYPERT_COMMANDS } from '@deepseek-ai/dsh-commands/remote';
import { TYPERT_REMOTE as TYPERT_GOAL } from '@deepseek-ai/dsh-goal/remote';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import {
  isRemoteJsonValue,
  RemoteError,
  remoteErrorOf,
} from '@deepseek-ai/dsh-typert-protocol';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { z } from 'zod';
import {
  awaitAccountAuthorityRead,
  openAccountStreamAuthority,
} from '../d-entry/account-stream-authority.js';
import { FollowAuthorityPending } from '../d-entry/follow-authority.js';
import {
  buildDEntryAccountDelegationTeamPublication,
  captureDEntryAccountDelegationPublication,
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
  captureDEntryModelDisclosure,
  hasDEntryAccountPublicationCapture,
} from '../d-entry/account-workbench-http.js';
import type { OpenAccountNativeCarrier } from '../d-entry/account-workbench-owner.js';
import {
  controlTitleTargets,
  snapshotTitleTarget,
} from '../d-entry/native-title.js';
import { parseDEntryNativeInvocation } from '../d-entry/native-invocation.js';
import {
  encodeResult,
  encodeScopedResult,
} from '../d-entry/principal-page-rpc.js';
import { terminalCreateUnallocated } from '../d-entry/principal-control.js';
import { pageRemoteFailure } from '../d-entry/principal-profile-mux.js';
import { scheduleEndpoints } from '../d-entry/schedules.js';
import {
  accountModelSelectionEnabled,
  readAccountModelSelection,
  readAccountModelChoices,
} from './account-model-selection.js';
import { readProductionAccountSchedule } from './production-account-schedules.js';
import type { createProductionStageAAccountControl } from './production-account-control.js';
import {
  accountRpcFailures,
  accountLocaleMutationArgs,
  accountPresentationMutationArgs,
  accountPresentationNamespace,
  renameAccountSession,
  writeAccountPresentation,
} from './account-presentation-rpc.js';
import {
  accountTerminalInput,
  accountTerminalUplink,
  accountTerminalRequest,
  isAccountTerminalEndpoint,
} from './account-terminal-rpc.js';
import {
  accountOfficePreviewRequest,
  accountPreviewPath,
  accountPreviewRequest,
  accountPreviewResult,
  isAccountOfficePreviewEndpoint,
  isAccountPreviewEndpoint,
} from './account-workspace-preview.js';
import { accountResponseGuard } from './account-response-guard.js';
import { nativeAccountModel } from './account-capabilities/model-wire.js';
import { accountDraftSkillRevision } from './account-capabilities/skill-history.js';
import { accountDirectoryRequest } from './account-workspace-sidebar.js';

import {
  catalogEventSession,
  catalogSessions,
  ids,
  jobListArgs,
  jsonRows,
  nativeSessionList,
  scheduleChanged,
  jsonObject,
  nativeSettledTimingFrame,
  nativeStatusArgs,
  projectAccountCatalog,
  projectAccountJobRows,
  sameActivityParent,
  workspacePublicationSources,
} from './account-carrier/catalog-projection.js';
import { createAccountAttachmentUpload } from './account-carrier/attachment.js';
import { openAccountCarrierLifetime } from './account-carrier/lifecycle.js';
import { createAccountModelCatalog } from './account-carrier/model-catalog.js';
import { createAccountPrincipalScope } from './account-carrier/principal-scope.js';
import {
  createAccountSessionReads,
  delegationHistoryReads,
} from './account-carrier/session-reads.js';
import { createAccountStreamPublication } from './account-carrier/stream-publication.js';
import { createAccountTurnStop } from './account-carrier/team-control.js';
import {
  confirmTeamRead,
  createAccountTeamDelegation,
  membersOf,
  publishTeamHistory,
} from './account-carrier/team-delegation.js';
import {
  denied,
  rootSource,
  type AccountRoot,
} from './account-carrier/types.js';

export {
  projectAccountCatalog,
  projectAccountJobRows,
} from './account-carrier/catalog-projection.js';

function rpcFailure(rpcId: string, error: unknown) {
  const result = Response.json({
    type: 'server-response',
    rpcId,
    result: { ok: false, error: pageRemoteFailure(error) },
  });
  accountRpcFailures.set(result, error);
  return result;
}

const noArgs = z.strictObject({ args: z.strictObject({}) });
const accountCommands = new Set(['file', 'model']);
const commandCatalogRows = z.array(z.record(z.string(), z.json()));
const commandCatalogArgs = z.strictObject({
  agentId: z.string().min(1).max(256),
});
const presentationCorrection = {
  locale: 'Set preference to a locale identifier.',
  'ui-theme': 'Use a supported appearance or typography setting.',
  'ui-chat':
    'Use compact, standard, detailed or verbose for transcriptView, completion or next-input for collapseTiming, or compact or detailed for performanceUsage.',
  'ui-conversation': 'Set busyEnter to queue.',
  'ui-settings': 'Set enabled to a boolean.',
};
const goalCommandPlan = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mutation'),
    mutation: DEntryGoalMutationSchema,
  }),
  z.strictObject({
    kind: z.literal('pause'),
    expected: z.strictObject({ id: z.string(), revision: z.int().positive() }),
  }),
  z.strictObject({
    kind: z.literal('clear'),
    expected: z.strictObject({ id: z.string(), revision: z.int().positive() }),
  }),
  z.strictObject({
    kind: z.literal('native-result'),
    value: z.json().optional(),
  }),
]);
const streamEndpoints = new Set([
  '$events',
  'session/control',
  'session/follow',
  'workspace/follow',
  'remoteAccess/follow',
]);

const readSession = new Set([
  'session/attachment',
  'session/events',
  'session/projections',
  'skills/list',
]);

const metadata = new Set([
  'session/list',
  'models/catalog',
  'settings/describe',
  'settings/read',
]);

export function createProductionAccountCarrier(
  openNativeDocument: ReturnType<
    typeof createProductionStageAAccountControl
  >['openNativeDocument'],
): OpenAccountNativeCarrier {
  const modelObservers = new Map<string, Set<(id: string) => void>>();
  type TerminalScopes = Map<
    string,
    Promise<{
      scope: DEntryPrincipalControlScope;
      scopeId: string;
      identity: DEntryIdentity;
      authorityRevoked: AbortSignal;
      observation?: Awaited<
        ReturnType<typeof watchDEntryNativeAuthority>
      >['observation'];
      isClosing(): boolean;
      operations: number;
      revision: number;
      owned: Set<string>;
      sweep(signal: AbortSignal): Promise<void>;
      close(): Promise<void>;
    }>
  >;
  // A replacement can authenticate the same Host generation. The original
  // carrier's unresolved scopes cannot authorize work on its replacement.
  const terminalScopesByOwner = new WeakMap<AbortSignal, TerminalScopes>();
  const terminalScopeRetiringByOwner = new WeakMap<
    AbortSignal,
    Map<string, Promise<void>>
  >();
  const activePreviews = new Map<string, number>();
  return async (input) => {
    const native = await openNativeDocument(input);
    const terminalScopes: TerminalScopes =
      terminalScopesByOwner.get(native.revoked) ?? new Map();
    terminalScopesByOwner.set(native.revoked, terminalScopes);
    const terminalScopeRetiring: Map<
      string,
      Promise<void>
    > = terminalScopeRetiringByOwner.get(native.revoked) ?? new Map();
    terminalScopeRetiringByOwner.set(native.revoked, terminalScopeRetiring);

    const { revoked, held, own, close } = await openAccountCarrierLifetime(
      native,
      input,
      terminalScopeRetiring,
    );

    let selection = input.initial;
    let activeDraftThreadId: string | undefined;
    const firstSelection = new AbortController();
    function requireSelection() {
      if (!selection) throw denied();
      return selection;
    }

    async function draftPrincipal(
      context: RequestContext,
      signal: AbortSignal,
    ) {
      if (!input.draftEmployeeInstanceId) throw denied();
      const identity = await requireDEntryAccountStartupIdentity(context, {
        workspaceId: input.workspaceId,
        employeeInstanceId: input.draftEmployeeInstanceId,
        mode: 'draft',
      });
      signal.throwIfAborted();
      return { identity };
    }

    async function metadataPrincipal(
      context: RequestContext,
      signal: AbortSignal,
      root = selection,
    ) {
      if (root) return pin(context, root, signal, true);
      const facts = await draftPrincipal(context, signal);
      const { employeeInstanceId, employeeRevision, employeeVersionId } =
        facts.identity;
      captureDEntryAccountPublicationSource(() => ({
        employeeInstanceId,
        employeeRevision,
        employeeVersionId,
      }));
      return facts;
    }

    let goalSelection = new AbortController();
    const childCatalogObservers = new Set<(list: unknown) => void>();
    const selectionObservers = new Set<
      (catalogChanged: boolean, catalogOnly?: boolean) => void
    >();
    const accessObservers = new Set<(catalogChanged: boolean) => void>();
    const scheduleObservers = new Set<() => void>();
    let publishedRoots = new Map<string, AccountRoot>();
    let publishedRevision = -1;
    let publicationVersion = 0;
    let notifiedPublicationVersion = -1;
    let publishedCursor: string | null | undefined;
    let selectionDirectoryRevision = -1;
    let selectedDirectory: DEntryAccountDirectory | undefined;
    const modelOwner = native.host.generation;
    const localModelObservers = new Set<(id: string) => void>();
    // Keep Worker projections ahead of the native cursor across stream opens.
    let modelProjectionSequence = 2 ** 52;

    function publishModelChange(id: string, shared: boolean) {
      const observers = shared
        ? modelObservers.get(modelOwner)
        : localModelObservers;
      observers?.forEach((notify) => notify(id));
    }

    const focusSignal = () => goalSelection.signal;
    const team = createAccountTeamDelegation({
      native,
      workspaceId: input.workspaceId,
      selection: () => selection,
      focusSignal,
      revoked,
      own,
    });
    const teamCatalog = team.currentCatalog;
    const {
      authorize,
      directory,
      invocation,
      muxDirectory,
      pin,
      recheckInvocation,
      sidebarSessionList,
      sessionOriginWithRoot,
    } = createAccountSessionReads({
      native,
      document: input,
      selection: () => selection,
      activeDraftThreadId: () => activeDraftThreadId,
      teamCatalog,
    });
    const {
      publishedCatalog,
      projectNativeStreamItem,
      publishSubagentActivity,
    } = createAccountStreamPublication({
      native,
      workspaceId: input.workspaceId,
      directory,
      catalogState: () => ({
        selection,
        publishedRoots,
        publishedRevision,
        selectionDirectoryRevision,
      }),
    });
    const use = createAccountPrincipalScope(native);
    const cancelAccountTurn = createAccountTurnStop({
      host: native.host,
      sessionId: input.context.sessionId,
      requireSelection,
      teamCatalog,
      focusSignal,
      authorize,
      pin,
      use,
    });
    const { modelCatalog, draftModelCatalog } = createAccountModelCatalog(
      native,
      input.workspaceId,
    );

    async function authorizeActiveRoot(
      context: RequestContext,
      sessionId: string,
      signal: AbortSignal,
      checkCarrier?: true,
      options?: { a2WriteOpen?: true; captureSource?: boolean },
    ) {
      const found = (await sessionOriginWithRoot(sessionId, signal)).binding;
      if (
        found.workspaceId !== input.workspaceId ||
        found.parentNativeSessionId !== null
      )
        throw denied();
      await assertDEntryAccountActiveRootOpen(
        found,
        Boolean(options?.a2WriteOpen),
      );
      signal.throwIfAborted();
      const proof = await pin(context, found, signal, checkCarrier, options);
      return {
        proof,
        target: found,
        nativeSessionId: found.nativeSessionId,
        rootNativeSessionId: found.nativeSessionId,
        parentNativeSessionId: null as null,
        bindingRef: proof.rootOriginDigest,
      };
    }

    async function authorizeTerminal(
      context: RequestContext,
      id: string,
      signal: AbortSignal,
      checkCarrier?: true,
      options?: { captureSource?: boolean; carrierVerified?: true },
    ) {
      const target = await authorizeActiveRoot(
        context,
        id,
        signal,
        checkCarrier,
        {
          a2WriteOpen: true,
          captureSource: options?.captureSource,
        },
      );
      if (!checkCarrier && !options?.carrierVerified)
        await awaitAccountAuthorityRead(signal, (reading) =>
          native.assertCurrent(context, reading),
        );
      return target;
    }

    function terminalKey(
      context: RequestContext,
      target: Awaited<ReturnType<typeof authorizeTerminal>>,
    ) {
      return JSON.stringify([
        native.host.generation,
        context.sessionId,
        target.nativeSessionId,
        target.bindingRef,
        target.proof.identity.employeeVersionId,
        target.proof.identity.employeeRevision,
      ]);
    }

    function terminalScope(
      context: RequestContext,
      target: Awaited<ReturnType<typeof authorizeTerminal>>,
    ) {
      const { proof } = target;
      const key = terminalKey(context, target);
      const existing = terminalScopes.get(key);
      if (existing) return existing;
      const prior = terminalScopeRetiring.get(key);
      const opening = Promise.resolve().then(async () => {
        if (prior) await prior;
        const authority = await watchDEntryNativeAuthority(
          context,
          {
            workspaceId: proof.identity.workspaceId,
            employeeInstanceId: proof.identity.employeeInstanceId,
            ...(proof.identity.threadId && {
              threadId: proof.identity.threadId,
            }),
          },
          proof.identity,
          native.revoked,
          undefined,
          (checking) =>
            awaitAccountAuthorityRead(checking, async (reading) => {
              await native.assertCurrent(context, reading);
              reading.throwIfAborted();
              if (
                await withDatabaseShortRead(
                  reading,
                  (tx) =>
                    hasDEntryAccountSourcesA2Freeze(tx, proof.identity, [
                      proof.identity.employeeInstanceId,
                    ]),
                  getDatabase(),
                )
              )
                throw new DEntryA2WriteFrozenError();
            }),
        );
        const scopeId = randomUUID();
        const issue: DEntryScopeIssue = {
          scopeId,
          access: 'page',
          terminalOwner: true,
          identity: proof.identity,
          root: {
            nativeSessionId: proof.rootNativeSessionId,
            rootOriginDigest: proof.rootOriginDigest,
            rootBindingRef: proof.rootBindingRef,
          },
        };
        let activity:
          ReturnType<typeof native.owner.acquirePrincipal> | undefined;
        let scope: DEntryPrincipalControlScope | undefined;
        let closing: Promise<void> | undefined;
        let timer: ReturnType<typeof setInterval> | undefined;
        function close() {
          if (closing) return closing;
          // Detach synchronously so a concurrent terminal/create waits on the
          // retiring promise instead of dispatching into a dying scope.
          if (terminalScopes.get(key) === opening) terminalScopes.delete(key);
          const retiring = (async () => {
            if (timer) clearInterval(timer);
            authority.revoked.removeEventListener('abort', lost);
            scope?.revoked.removeEventListener('abort', lost);
            const settled = await Promise.allSettled([
              activity?.close(),
              authority.close(),
            ]);
            if (settled.some(({ status }) => status === 'rejected'))
              throw Error('D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN');
          })();
          closing = retiring;
          terminalScopeRetiring.set(key, retiring);
          void retiring.then(
            () => {
              if (terminalScopeRetiring.get(key) === retiring)
                terminalScopeRetiring.delete(key);
            },
            () => {
              // Keep join-unknown failures in terminalScopeRetiring so same
              // Host generation fails closed instead of leaking an unjoined PTY.
            },
          );
          return retiring;
        }
        function lost() {
          void close().catch(() => {
            console.error(
              '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
            );
          });
        }
        try {
          authority.revoked.throwIfAborted();
          activity = native.owner.acquirePrincipal(
            issue,
            authority.revoked,
            context,
          );
          scope = await activity.run(authority.revoked);
          authority.revoked.addEventListener('abort', lost, { once: true });
          scope.revoked.addEventListener('abort', lost, { once: true });
          authority.revoked.throwIfAborted();
          scope.revoked.throwIfAborted();
          const live = scope;
          const record = {
            scope: live,
            scopeId,
            identity: proof.identity,
            authorityRevoked: authority.revoked,
            observation: authority.observation,
            isClosing: () => Boolean(closing),
            operations: 0,
            revision: 0,
            owned: new Set<string>(),
            async sweep(signal: AbortSignal) {
              if (record.operations || closing || signal.aborted) return;
              const revision = record.revision;
              try {
                const listed = await live.invokePage(
                  {
                    kind: 'page',
                    scopeId,
                    endpoint: 'terminal/list',
                    args: { sessionId: target.nativeSessionId },
                  },
                  signal,
                );
                const ids = new Set(
                  z
                    .array(z.object({ id: z.string() }))
                    .parse(listed.value)
                    .map(({ id }) => id),
                );
                if (
                  record.operations ||
                  record.revision !== revision ||
                  closing
                )
                  return;
                for (const id of record.owned)
                  if (!ids.has(id)) record.owned.delete(id);
                if (!record.owned.size) await close();
              } catch {
                if (!signal.aborted)
                  console.warn(
                    '[d-entry-terminal] account terminal inventory unavailable',
                  );
              }
            },
            close,
          };
          let sweep: Promise<void> | undefined;
          timer = setInterval(() => {
            sweep ??= withLinkedAbortSignal(
              [authority.revoked, live.revoked],
              record.sweep,
              { timeoutMs: 5_000 },
            ).finally(() => {
              sweep = undefined;
            });
          }, 30_000).unref();
          return record;
        } catch (error) {
          await close();
          throw error;
        }
      });
      terminalScopes.set(key, opening);
      void opening.catch(() => {
        if (terminalScopes.get(key) === opening) terminalScopes.delete(key);
      });
      return opening;
    }

    type TitleReader = {
      context: RequestContext;
      scope: DEntryPrincipalControlScope;
      scopeId: string;
      signal: AbortSignal;
    };
    type TitleRequests = Map<TitleReader, () => void>;
    const pendingTitles = new Map<string, TitleRequests>();
    let titleDrain: Promise<void> | undefined;

    async function synchronizeTitle(
      { context, scope, scopeId, signal }: TitleReader,
      root: AccountRoot,
      storedTitle: string,
    ) {
      signal.throwIfAborted();
      const readTitle = async (active: AbortSignal) => {
        const native = await scope.invokePage(
          {
            kind: 'page',
            endpoint: 'session/projections',
            scopeId,
            args: { request: { sessionId: root.nativeSessionId } },
          },
          active,
        );
        const value = TYPERT_REMOTE.methods['session/projections'].result
          .create()
          .parse(native.value);
        const title = value?.values.title;
        return typeof title === 'string' && title.trim() ? title : undefined;
      };
      const observed = await readTitle(signal);
      if (!observed || observed === storedTitle) return;
      await writeDEntryAccountSessionMetadata(
        context,
        root,
        native.host,
        { title: observed },
        signal,
        async (actual, active) => {
          if (actual !== root.nativeSessionId) throw denied();
          // Read again in the same Worker queue as explicit rename.
          const title = await readTitle(active);
          if (!title) throw denied();
          return { title };
        },
        native.jobId,
        true,
      );
    }

    function warnTitleFailure(error: unknown, signal: AbortSignal) {
      if (
        !signal.aborted &&
        !(
          error instanceof DataAccessError &&
          error.code === 'authorization_denied'
        )
      )
        console.warn('[d-entry] account title projection unavailable');
    }

    function finishTitle(id: string, requests: TitleRequests, retry: boolean) {
      let pending = pendingTitles.get(id);
      for (const [reader, done] of requests) {
        if (retry && !reader.signal.aborted && !pending?.has(reader)) {
          if (!pending) pendingTitles.set(id, (pending = new Map()));
          pending.set(reader, done);
        } else done();
      }
    }

    async function drainTitles() {
      while (pendingTitles.size) {
        const batch = new Map<TitleReader, Map<string, TitleRequests>>();
        for (const [id, requests] of pendingTitles) {
          const reader = [...requests.keys()].find(
            (reader) => !reader.signal.aborted,
          );
          if (!reader) {
            finishTitle(id, requests, false);
            continue;
          }
          let group = batch.get(reader);
          if (!group) batch.set(reader, (group = new Map()));
          group.set(id, requests);
        }
        pendingTitles.clear();
        for (const [reader, group] of batch) {
          const { context, signal } = reader;
          try {
            if (signal.aborted) continue;
            const visible = await directory(context, signal, [...group.keys()]);
            const titles = new Map(
              visible.workspace.sessions.map(({ id, title }) => [id, title]),
            );
            for (const root of visible.roots) {
              const id = root.nativeSessionId;
              const stored = titles.get(root.threadId);
              if (stored === undefined || pendingTitles.has(id)) continue;
              try {
                await synchronizeTitle(reader, root, stored);
              } catch (error) {
                warnTitleFailure(error, signal);
              }
            }
          } catch (error) {
            warnTitleFailure(error, signal);
          } finally {
            for (const [id, requests] of group)
              finishTitle(
                id,
                requests,
                signal.aborted || pendingTitles.has(id),
              );
          }
        }
      }
    }

    function startTitleDrain() {
      if (titleDrain || !pendingTitles.size) return;
      titleDrain = own(
        Promise.resolve()
          .then(drainTitles)
          .finally(() => {
            titleDrain = undefined;
            startTitleDrain();
          }),
      );
    }

    function queueTitles(
      reader: TitleReader,
      ids: readonly string[],
      joined: Set<Promise<void>>,
    ) {
      for (const id of ids) {
        let readers = pendingTitles.get(id);
        if (!readers) pendingTitles.set(id, (readers = new Map()));
        if (readers.has(reader)) continue;
        // A closing follow must not discard the control stream's wakeup for
        // the same native root. Either live reader can fetch the current title.
        let done!: () => void;
        const promise = new Promise<void>((resolve) => {
          done = resolve;
        });
        joined.add(promise);
        readers.set(reader, done);
        void promise.then(() => joined.delete(promise));
      }
      // The drain serializes native title reads and writes in the background.
      // Stream frames never await it. A normal EOF joins just its own jobs.
      startTitleDrain();
    }

    async function invokePresentation(
      context: RequestContext,
      { method, payload, rpcId }: ReturnType<typeof clientRequestSchema.parse>,
      signal: AbortSignal,
    ) {
      const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(payload);
      const renaming = method === 'session/rename';
      const presentation = renaming
        ? undefined
        : args.ns === 'locale'
          ? accountLocaleMutationArgs.safeParse(args)
          : accountPresentationMutationArgs.safeParse(args);
      if (presentation && !presentation.success) {
        const namespace =
          args.ns === 'locale'
            ? 'locale'
            : accountPresentationNamespace.safeParse(args.ns).data;
        if (!namespace) return;
        await metadataPrincipal(context, signal);
        return rpcFailure(
          rpcId,
          new RemoteError(
            'gateway/arguments-invalid',
            presentationCorrection[namespace],
            { endpoint: 'settings/mutate', field: 'ops' },
          ),
        );
      }
      const checked = renaming
        ? await invocation(context, method, payload, 'http', signal)
        : undefined;
      const facts =
        checked?.resource.proof ?? (await metadataPrincipal(context, signal));
      const carrierChecked =
        !checked && 'rootNativeSessionId' in facts ? true : undefined;
      return use(
        context,
        facts,
        signal,
        async (scope, scopeId, active) => {
          try {
            const reply = presentation
              ? await writeAccountPresentation(
                  context,
                  facts.identity,
                  presentation.data,
                  scope,
                  scopeId,
                  active,
                )
              : {
                  value: await renameAccountSession(
                    context,
                    native.host,
                    checked!.resource.proof,
                    args,
                    scope,
                    scopeId,
                    active,
                    native.jobId,
                    native.history,
                  ),
                  attachments: [],
                };
            await native.assertCurrent(context, active);
            active.throwIfAborted();
            return encodeResult(rpcId, reply.value, reply.attachments);
          } catch (error) {
            active.throwIfAborted();
            return Response.json({
              type: 'server-response',
              rpcId,
              result: { ok: false, error: pageRemoteFailure(error) },
            });
          }
        },
        carrierChecked,
      );
    }

    return {
      host: native.host,
      jobId: native.jobId,
      revoked,
      profile: {
        manifestSha256: held.manifestSha256,
        graph: held.graph,
        injections: held.injections,
      },
      task: {
        async prompt(context, envelope, signal, receipt) {
          const input = clientRequestSchema.parse(JSON.parse(envelope));
          const args = DEntryPageRpcRequestSchema.shape.payload.parse(
            input.payload,
          ).args;
          const { request } = z
            .object({
              request: z.object({ sessionId: z.string().min(1) }),
            })
            .parse(args);
          const target =
            request.sessionId === selection?.nativeSessionId
              ? selection
              : publishedRoots.get(request.sessionId);
          if (target)
            captureDEntryAccountPublicationSource(() => rootSource(target));
          else await authorize(context, request.sessionId, signal);
          return native.task.prompt(context, envelope, signal, receipt);
        },
        steerQueued(context, taskId, threadId, signal) {
          return own(
            withLinkedAbortSignal([signal, revoked], (active) =>
              native.task.steerQueued(context, taskId, threadId, active),
            ),
          );
        },
      },
      async assertCurrent(context, signal) {
        await native.assertCurrent(context, signal);
        signal.throwIfAborted();
        captureDEntryAccountPublicationOwner(
          { host: native.host, jobId: native.jobId },
          selection ? rootSource(selection) : undefined,
        );
      },

      delegationStatus: team.delegationStatus,
      delegationTeam: team.delegationTeam,

      setSelection(
        next,
        directoryRevision = publishedRevision,
        draftThreadId,
        admittedDirectory,
      ) {
        activeDraftThreadId = draftThreadId;
        selectedDirectory = admittedDirectory;
        const same =
          selection &&
          sameActivityParent(selection, next) &&
          selection.workspaceId === next.workspaceId &&
          selection.organizationId === next.organizationId &&
          selection.personId === next.personId &&
          selection.vmId === next.vmId;
        const changed =
          !same ||
          selectionDirectoryRevision !== directoryRevision ||
          notifiedPublicationVersion !== publicationVersion;
        const catalogChanged = Boolean(
          native.adapter?.accountModelSelection && !same,
        );
        if (!same) {
          goalSelection.abort(denied());
          goalSelection = new AbortController();
          team.clearCatalog();
          selection = next;
          firstSelection.abort();
        }
        selectionDirectoryRevision = directoryRevision;
        notifiedPublicationVersion = publicationVersion;
        for (const notify of selectionObservers) notify(catalogChanged);
        if (changed) publishModelChange(next.nativeSessionId, false);
      },
      publishedDirectoryRootIds() {
        return [...publishedRoots.keys()];
      },
      didPublishDirectory({ roots, revision, nextCursor }, cursor) {
        if (cursor !== undefined) {
          // Only extend the page chain the browser is currently viewing.
          // A delayed page must not resurrect roots after a refresh/select.
          if (revision !== publishedRevision || cursor !== publishedCursor)
            return;
          selectedDirectory = undefined;
          publicationVersion++;
          for (const root of roots)
            publishedRoots.set(root.nativeSessionId, root);
          publishedCursor = nextCursor;
          if (selection) for (const notify of accessObservers) notify(false);
          return;
        }
        if (revision <= publishedRevision) return;
        if (selectedDirectory && revision > selectedDirectory.revision)
          selectedDirectory = undefined;
        publicationVersion++;
        publishedRevision = revision;
        publishedCursor = nextCursor;
        const previous = publishedRoots;
        publishedRoots = new Map(
          roots.map((root) => [root.nativeSessionId, root]),
        );
        const changed =
          previous.size !== publishedRoots.size ||
          roots.some(
            (root) =>
              !sameActivityParent(previous.get(root.nativeSessionId), root),
          );
        if (changed) {
          for (const invalidate of scheduleObservers) invalidate();
          if (selection) for (const notify of accessObservers) notify(false);
        }
      },

      close,

      bundle: ({ reference, revision }, signal) =>
        own(
          withLinkedAbortSignal(
            [signal, revoked],
            async (active) =>
              (await held.readReference(reference, revision, active)).data,
          ),
        ),

      uploadAttachment: createAccountAttachmentUpload(
        native,
        authorize,
        revoked,
        own,
      ),

      rpc: (context, request, caller) =>
        own(
          (async () => {
            using signalLink = createLinkedAbortSignal([caller, revoked]);
            const signal = signalLink.signal;
            const message = clientRequestSchema.parse(
              JSON.parse(request.envelope),
            );
            const { method, payload, rpcId } = message;
            if (
              method !== request.endpoint ||
              (request.teamThreadId &&
                method !== 'session/cancel' &&
                !delegationHistoryReads.has(method))
            )
              throw denied();
            if (method === accountDraftModelCatalogEndpoint) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              return encodeResult(
                rpcId,
                await draftModelCatalog(context, args, signal),
                [],
              );
            }
            if (method === 'session/cancel') {
              try {
                return await cancelAccountTurn(
                  context,
                  payload,
                  rpcId,
                  signal,
                  request.teamThreadId,
                );
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              }
            }
            if (method === 'session/rename' || method === 'settings/mutate') {
              const presentation = await invokePresentation(
                context,
                message,
                signal,
              );
              if (presentation) return presentation;
            }
            if (method === 'commands/execute') {
              try {
                const goals = native.goal;
                if (!goals) throw denied();
                const wire = TYPERT_COMMANDS.methods[method];
                const { args } =
                  DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                const { agentId, line, submittedAttachments } = wire
                  .input({ strict: true })
                  .create()
                  .parse(args);
                const currentRoot = requireSelection();
                const selected = goalSelection.signal;
                const target = await authorize(context, agentId, signal);
                if (
                  submittedAttachments.length > 0 ||
                  line.length > 4_096 ||
                  target.rootNativeSessionId !== agentId ||
                  currentRoot.nativeSessionId !== agentId ||
                  selected.aborted
                )
                  throw denied();
                const plan = goalCommandPlan.parse(
                  await goals.command(context, agentId, line, signal, 'plan'),
                );
                selected.throwIfAborted();
                const approve = (value: JsonValue) => {
                  selected.throwIfAborted();
                  wire.result.create().parse(value);
                };
                const result =
                  plan.kind === 'native-result'
                    ? await goals.command(
                        context,
                        agentId,
                        line,
                        signal,
                        'readonly',
                      )
                    : plan.kind === 'pause'
                      ? await goals.pause(
                          context,
                          agentId,
                          plan.expected,
                          signal,
                          line,
                          selected,
                        )
                      : plan.kind === 'clear'
                        ? await goals.clear(
                            context,
                            agentId,
                            plan.expected,
                            line,
                            signal,
                            selected,
                          )
                        : await goals.mutate(
                            context,
                            agentId,
                            rpcId,
                            plan.mutation,
                            signal,
                            line,
                            approve,
                          );
                await native.assertCurrent(context, signal);
                if (plan.kind === 'native-result') selected.throwIfAborted();
                const value = wire.result.create().parse(result);
                return encodeResult(
                  rpcId,
                  value === undefined ? undefined : z.json().parse(value),
                  [],
                );
              } catch (error) {
                signal.throwIfAborted();
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: { ok: false, error: pageRemoteFailure(error) },
                });
              }
            }
            if (
              method === 'goals/get' ||
              method === 'goals/create' ||
              method === 'goals/resume' ||
              method === 'goals/pause'
            ) {
              try {
                const goals = native.goal;
                if (!goals) throw denied();
                const wire = TYPERT_GOAL.methods[method];
                const { args } =
                  DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                const requested = wire
                  .input({ strict: true })
                  .create()
                  .parse(args);
                const id = requested.agentId;
                const currentRoot = requireSelection();
                const selected = goalSelection.signal;
                const target = await authorize(context, id, signal);
                if (
                  target.rootNativeSessionId !== id ||
                  currentRoot.nativeSessionId !== id ||
                  selected.aborted
                )
                  throw denied();
                const approve = (value: unknown) => {
                  selected.throwIfAborted();
                  wire.result.create().parse(value);
                };
                const created = (value: unknown) => {
                  const { id, revision } = z
                    .object({ id: z.string(), revision: z.int().positive() })
                    .parse(value);
                  return { ref: { id, revision } };
                };
                let result: unknown;
                if (method === 'goals/get') {
                  result = (await goals.get(context, id, signal)) ?? undefined;
                } else if (method === 'goals/create') {
                  const { request } = TYPERT_GOAL.methods[method]
                    .input({ strict: true })
                    .create()
                    .parse(args);
                  const goal = await goals.mutate(
                    context,
                    id,
                    rpcId,
                    DEntryGoalMutationSchema.parse({
                      operation: 'create',
                      ...request,
                    }),
                    signal,
                    undefined,
                    (value) => approve(created(value)),
                  );
                  result = created(goal);
                } else {
                  const { ref } = TYPERT_GOAL.methods[method]
                    .input({ strict: true })
                    .create()
                    .parse(args);
                  result =
                    method === 'goals/pause'
                      ? await goals.pause(
                          context,
                          id,
                          ref,
                          signal,
                          undefined,
                          selected,
                        )
                      : await goals.mutate(
                          context,
                          id,
                          rpcId,
                          DEntryGoalMutationSchema.parse({
                            operation: 'resume',
                            goalId: ref.id,
                            revision: ref.revision,
                          }),
                          signal,
                          undefined,
                          approve,
                        );
                }
                await native.assertCurrent(context, signal);
                if (method === 'goals/get') selected.throwIfAborted();
                const value = wire.result.create().parse(result);
                return encodeResult(
                  rpcId,
                  value === undefined ? undefined : z.json().parse(value),
                  [],
                );
              } catch (error) {
                signal.throwIfAborted();
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: { ok: false, error: pageRemoteFailure(error) },
                });
              }
            }
            if (method === accountTeamAccessEndpoint) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const root = requireSelection();
              const { sessionId } = z
                .strictObject({ sessionId: z.string().min(1).max(256) })
                .parse(args);
              if (sessionId !== root.nativeSessionId) throw denied();
              const result = await native.readTeamAccess(
                context,
                sessionId,
                signal,
              );
              if (selection !== root) throw denied();
              return encodeResult(rpcId, result, []);
            }
            if (method === 'session/selectModel') {
              try {
                const checked = await invocation(
                  context,
                  method,
                  payload,
                  'http',
                  signal,
                );
                const { target } = await authorize(
                  context,
                  checked.nativeSessionId,
                  signal,
                );
                const option = native.adapter?.accountModelSelection;
                if (
                  !option ||
                  !accountModelSelectionEnabled(
                    native.adapter,
                    target.nativeSessionId,
                  )
                )
                  throw denied();
                const { request: requested } = TYPERT_REMOTE.methods[method]
                  .input({ strict: true })
                  .create()
                  .parse(checked.payload.args);
                const codexAvailable = await option.codexAvailable?.(signal);
                const { choices } = await readAccountModelChoices(
                  target,
                  option,
                  undefined,
                  codexAvailable,
                );
                const offered = choices.find(
                  (row) =>
                    row.provider === requested.provider &&
                    row.model === requested.model,
                );
                if (!offered) throw denied();
                const reasoningEffort =
                  requested.reasoningEffort ??
                  (offered.credentialRevision === undefined
                    ? offered.defaultEffort
                    : ((await readPlatformModelCatalog()).models
                        .get(requested.provider)
                        ?.find(({ id }) => id === requested.model)?.reasoning
                        ?.defaultEffort ?? PLATFORM_MODEL_DEFAULT_EFFORT));
                if (
                  !reasoningEffort ||
                  !offered.efforts.includes(reasoningEffort)
                )
                  throw denied();
                const { connectionId, selected, revision, credentialRevision } =
                  await saveDEntryAccountModelSelection(
                    context,
                    native.host,
                    target,
                    offered.connectionId,
                    { ...requested, reasoningEffort },
                    signal,
                    option.openAiSolHigh,
                  );
                captureDEntryAccountPublicationSource(() => ({
                  ...rootSource(target),
                  modelSelectionRevision: revision,
                  modelRoutes: [
                    {
                      connectionId,
                      credentialRevision,
                      provider: selected.provider,
                      model: selected.model,
                      efforts: [selected.reasoningEffort],
                    },
                  ],
                }));
                publishModelChange(target.nativeSessionId, true);
                signal.throwIfAborted();
                return encodeResult(
                  rpcId,
                  z
                    .json()
                    .parse(
                      TYPERT_REMOTE.methods[method].result
                        .create()
                        .parse({ selected: nativeAccountModel(selected) }),
                    ),
                  [],
                );
              } catch (error) {
                if (signal.aborted) throw error;
                return rpcFailure(rpcId, error);
              }
            }
            if (method === 'session/create') {
              // rc.2 restores an existing blank by calling createNamed. The
              // account's explicit New button uses its separate select/create
              // operation. This unary can only acknowledge an existing root.
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const { request: saved } = TYPERT_REMOTE.methods[method]
                .input({ strict: true })
                .create()
                .parse(args);
              if (!saved.sessionId || saved.cwd !== undefined) throw denied();
              const { target: root } = await authorize(
                context,
                saved.sessionId,
                signal,
              );
              if (
                root.parentNativeSessionId !== null ||
                (saved.workspaceId !== undefined &&
                  saved.workspaceId !== root.nativeWorkspaceId) ||
                (saved.agentPreset !== undefined &&
                  saved.agentPreset !== root.preset.agentPreset &&
                  saved.agentPreset !== 'standard')
              )
                throw denied();
              signal.throwIfAborted();
              return encodeResult(
                rpcId,
                z.json().parse(
                  TYPERT_REMOTE.methods[method].result.create().parse({
                    sessionId: root.nativeSessionId,
                    agentPreset: root.preset.agentPreset,
                  }),
                ),
                [],
              );
            }
            if (isAccountTerminalEndpoint(method)) {
              try {
                const { args, sessionId, terminalId } = accountTerminalRequest(
                  method,
                  payload,
                  false,
                );
                const target = await authorizeTerminal(
                  context,
                  sessionId,
                  signal,
                  true,
                  { captureSource: true },
                );
                const invoke = async (
                  scope: DEntryPrincipalControlScope,
                  scopeId: string,
                  active: AbortSignal,
                ) => {
                  const result = await scope.invokePage(
                    { kind: 'page', scopeId, endpoint: method, args },
                    active,
                  );
                  return encodeResult(rpcId, result.value, result.attachments);
                };
                if (method === 'terminal/list') {
                  const owner = terminalScopes.get(
                    terminalKey(context, target),
                  );
                  if (!owner) return encodeResult(rpcId, [], []);
                  const record = await waitForDEntryAccountRead(owner, signal);
                  if (
                    record.isClosing() ||
                    record.scope.revoked.aborted ||
                    record.authorityRevoked.aborted ||
                    !sameDEntryIdentity(record.identity, target.proof.identity)
                  )
                    return encodeResult(rpcId, [], []);
                  const { scope, scopeId } = record;
                  using activeLink = createLinkedAbortSignal([
                    signal,
                    scope.revoked,
                    record.authorityRevoked,
                  ]);
                  const active = activeLink.signal;
                  record.operations++;
                  record.revision++;
                  const revision = record.revision;
                  let liveIds: Set<string> | undefined;
                  try {
                    const result = await scope.invokePage(
                      { kind: 'page', scopeId, endpoint: method, args },
                      active,
                    );
                    const filtered = Array.isArray(result.value)
                      ? result.value.filter(
                          (entry) =>
                            entry &&
                            typeof entry === 'object' &&
                            'id' in entry &&
                            typeof entry.id === 'string' &&
                            record.owned.has(entry.id),
                        )
                      : result.value;
                    if (Array.isArray(result.value)) {
                      liveIds = new Set(
                        result.value.flatMap((entry) =>
                          entry &&
                          typeof entry === 'object' &&
                          'id' in entry &&
                          typeof entry.id === 'string'
                            ? [entry.id]
                            : [],
                        ),
                      );
                    }
                    return encodeResult(rpcId, filtered, result.attachments);
                  } finally {
                    record.operations--;
                    if (
                      liveIds &&
                      !record.operations &&
                      record.revision === revision &&
                      !record.isClosing()
                    ) {
                      for (const id of record.owned)
                        if (!liveIds.has(id)) record.owned.delete(id);
                      if (!record.owned.size)
                        await waitForDEntryAccountRead(
                          record.close(),
                          signal,
                        ).catch(() => {});
                    }
                  }
                }
                const requiresOwned =
                  method === 'terminal/close' || method === 'terminal/rename';
                let owner =
                  method === 'terminal/create'
                    ? terminalScope(context, target)
                    : requiresOwned
                      ? terminalScopes.get(terminalKey(context, target))
                      : undefined;
                if (requiresOwned && !owner)
                  throw new RemoteError(
                    'terminal/unavailable',
                    'Terminal no longer exists in this Session',
                    {},
                  );
                if (owner) {
                  let record = await waitForDEntryAccountRead(owner, signal);
                  if (
                    method === 'terminal/create' &&
                    (record.isClosing() || record.scope.revoked.aborted) &&
                    !record.authorityRevoked.aborted
                  ) {
                    await waitForDEntryAccountRead(record.close(), signal);
                    owner = terminalScope(context, target);
                    record = await waitForDEntryAccountRead(owner, signal);
                  }
                  if (
                    record.isClosing() ||
                    record.scope.revoked.aborted ||
                    record.authorityRevoked.aborted ||
                    !sameDEntryIdentity(
                      record.identity,
                      target.proof.identity,
                    ) ||
                    (requiresOwned &&
                      (!terminalId || !record.owned.has(terminalId)))
                  )
                    throw record.authorityRevoked.aborted
                      ? denied()
                      : new RemoteError(
                          'terminal/unavailable',
                          'Terminal no longer exists in this Session',
                          {},
                        );
                  const { scope, scopeId } = record;
                  using activeLink = createLinkedAbortSignal([
                    signal,
                    scope.revoked,
                    record.authorityRevoked,
                  ]);
                  const active = activeLink.signal;
                  record.operations++;
                  record.revision++;
                  const creating = method === 'terminal/create' && terminalId;
                  const previouslyOwned =
                    creating && record.owned.has(creating);
                  if (creating) record.owned.add(creating);
                  try {
                    const result = await invoke(scope, scopeId, active);
                    if (creating) record.owned.add(creating);
                    if (method === 'terminal/close' && terminalId)
                      record.owned.delete(terminalId);
                    return result;
                  } catch (error) {
                    if (creating) {
                      if (terminalCreateUnallocated(pageRemoteFailure(error))) {
                        if (!previouslyOwned) record.owned.delete(creating);
                      } else record.owned.add(creating);
                    }
                    throw error;
                  } finally {
                    record.operations--;
                    if (!record.operations && !record.owned.size) {
                      await waitForDEntryAccountRead(
                        record.close(),
                        signal,
                      ).catch(() => {});
                    } else {
                      await withLinkedAbortSignal(
                        [
                          signal,
                          native.revoked,
                          scope.revoked,
                          record.authorityRevoked,
                        ],
                        record.sweep,
                        { timeoutMs: 5_000 },
                      );
                    }
                  }
                }
                return await use(context, target.proof, signal, invoke, true);
              } catch (error) {
                if (signal.aborted) throw error;
                return rpcFailure(rpcId, error);
              }
            }
            if (isAccountOfficePreviewEndpoint(method)) {
              try {
                const office = accountOfficePreviewRequest(method, payload);
                if (office.method === 'officeKit/generation') {
                  await awaitAccountAuthorityRead(signal, (reading) =>
                    native.assertCurrent(context, reading),
                  );
                } else {
                  const authorized = await native.authorizePreview(
                    context,
                    office.sessionId,
                    accountPreviewRequest('workspaceFiles/stat', {
                      args: {
                        workspaceFileScopeId: office.sessionId,
                        path: office.path,
                      },
                    }),
                    signal,
                  );
                  for (const s of authorized.sources ?? [])
                    captureDEntryAccountPublicationSource(() => s);
                }
                return rpcFailure(
                  rpcId,
                  new RemoteError(
                    'gateway/invocation-unavailable',
                    'Office document preview is unavailable.',
                    { endpoint: method },
                  ),
                );
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              }
            }
            if (isAccountPreviewEndpoint(method)) {
              const key = native.host.generation;
              let release: (() => void) | undefined;
              try {
                const count = activePreviews.get(key) ?? 0;
                if (count >= 2)
                  return Response.json({
                    type: 'server-response',
                    rpcId,
                    result: {
                      ok: false,
                      error: {
                        code: 'gateway/unavailable',
                        message: 'Preview capacity is busy. Retry shortly.',
                        details: {},
                      },
                    },
                  });
                activePreviews.set(key, count + 1);
                release = () => {
                  const remaining = (activePreviews.get(key) ?? 1) - 1;
                  if (remaining) activePreviews.set(key, remaining);
                  else activePreviews.delete(key);
                };
                const preview = accountPreviewRequest(method, payload);
                let capturedByNative = false;
                const snapshot = await native.readWorkspacePreview(
                  context,
                  preview.sessionId,
                  preview,
                  signal,
                  {
                    verifyAfterRead: false,
                    onAuthorized: (sources) => {
                      capturedByNative = true;
                      for (const s of sources)
                        captureDEntryAccountPublicationSource(() => s);
                    },
                  },
                );
                if (!capturedByNative) {
                  const fallback = await authorizeActiveRoot(
                    context,
                    preview.sessionId,
                    signal,
                    true,
                    { a2WriteOpen: true, captureSource: true },
                  );
                  const resolved = accountPreviewPath(
                    fallback.target.cwd,
                    preview.path,
                    preview.baseFile,
                  );
                  if (
                    resolved.relative.split('/')[0] !==
                    fallback.target.employeeInstanceId
                  )
                    throw denied();
                }
                const result = accountPreviewResult(rpcId, preview, snapshot);
                accountResponseGuard.set(result, {
                  verify: async (active) => {
                    using finalLink = createLinkedAbortSignal([
                      active,
                      caller,
                      revoked,
                    ]);
                    const final = finalLink.signal;
                    const next = await native.authorizePreview(
                      context,
                      preview.sessionId,
                      preview,
                      final,
                    );
                    if (snapshot && next.absolute !== snapshot.absolutePath)
                      throw denied();
                    final.throwIfAborted();
                  },
                  release,
                });
                release = undefined;
                return result;
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              } finally {
                release?.();
              }
            }
            if (method === 'workspaceFiles/list') {
              const {
                args: { workspaceFileScopeId, path },
              } = accountDirectoryRequest.parse(payload);
              const target = await authorize(
                context,
                workspaceFileScopeId,
                signal,
              );
              if (target.nativeSessionId !== target.rootNativeSessionId)
                throw denied();
              const value = await native.listWorkspaceDirectory(
                context,
                target.rootNativeSessionId,
                path,
                signal,
              );
              if ('error' in value)
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: {
                    ok: false,
                    error: {
                      code: 'workspace-file/' + value.error,
                      message: 'The directory cannot be listed.',
                      details: {
                        path,
                        ...('kind' in value && { kind: value.kind }),
                      },
                    },
                  },
                });
              return encodeResult(rpcId, value, []);
            }
            const schedule = scheduleEndpoints.find(
              (endpoint) => endpoint === method,
            );
            if (schedule) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const result = await readProductionAccountSchedule(
                {
                  context,
                  host: native.host,
                  owner: native.owner,
                  directory: async (active, nativeSessionIds) => {
                    const visible = await directory(
                      context,
                      active,
                      nativeSessionIds,
                    );
                    for (const source of accountDirectoryPublicationSources(
                      visible,
                    ))
                      captureDEntryAccountPublicationSource(() => source);
                    return visible;
                  },
                  assertCurrent: (active) =>
                    native.assertCurrent(context, active),
                },
                schedule,
                args,
                signal,
              );
              return Response.json({
                type: 'server-response',
                rpcId,
                ...result,
              });
            }
            if (
              !readSession.has(method) &&
              !metadata.has(method) &&
              method !== 'commands/list'
            )
              throw denied();
            if (method === 'models/catalog') noArgs.parse(payload);
            const checked = readSession.has(method)
              ? await invocation(
                  context,
                  method,
                  payload,
                  'http',
                  signal,
                  request.teamThreadId,
                  true,
                )
              : undefined;
            const args = jsonObject.parse(
              DEntryPageRpcRequestSchema.shape.payload.parse(payload).args,
            );
            const selectedRoot = selection;
            const selectedFocus = goalSelection.signal;
            const catalogTarget =
              method === 'commands/list'
                ? commandCatalogArgs.parse(args).agentId
                : undefined;
            if (catalogTarget === '') throw denied();
            const facts = catalogTarget
              ? (
                  await authorize(context, catalogTarget, signal, {
                    checkCarrier: true,
                  })
                ).proof
              : checked
                ? checked.resource.proof
                : method === 'settings/describe' || method === 'session/list'
                  ? await metadataPrincipal(context, signal, selectedRoot)
                  : await pin(
                      context,
                      selectedRoot ?? requireSelection(),
                      signal,
                      true,
                    );
            using team = checked?.resource.teamSource
              ? createLinkedAbortSignal([signal, checked.resource.teamSource])
              : undefined;
            return await use(
              context,
              facts,
              team?.signal ?? signal,
              async (scope, scopeId, active, holdForPublication) => {
                try {
                  if (method === 'session/attachment' && checked) {
                    const result = await scope.invoke(
                      {
                        scopeId,
                        endpoint: method,
                        args: TYPERT_REMOTE.methods[method]
                          .input({ strict: true })
                          .create()
                          .parse(args),
                      },
                      active,
                    );
                    await recheckInvocation(context, checked, active);
                    return confirmTeamRead(
                      native.host,
                      revoked,
                      invocation,
                      encodeScopedResult(rpcId, result),
                      context,
                      method,
                      payload,
                      checked,
                      caller,
                      request.teamThreadId,
                    );
                  }
                  const readPage = () =>
                    scope.invokePage(
                      { kind: 'page', scopeId, endpoint: method, args },
                      active,
                    );
                  const result = await readPage().catch((error: unknown) => {
                    active.throwIfAborted();
                    const failure = remoteErrorOf(error);
                    if (
                      (method !== 'models/catalog' &&
                        method !== 'session/list') ||
                      (failure && failure.code !== 'gateway/internal') ||
                      !(error instanceof Error) ||
                      error.message !== 'PRINCIPAL_JOIN_UNKNOWN'
                    )
                      throw error;
                    // A catalog read can be reissued on the live scope. The
                    // normal publication checks still run on its fresh result.
                    return readPage();
                  });
                  if (checked)
                    await recheckInvocation(context, checked, active);
                  if (result.modelDisclosure !== undefined) {
                    if (
                      (method !== 'session/events' &&
                        method !== 'session/projections') ||
                      !checked ||
                      result.attachments.length
                    )
                      throw denied();
                    captureDEntryModelDisclosure(
                      DEntryModelDisclosureSchema.parse(result.modelDisclosure),
                    );
                  }
                  if (catalogTarget)
                    await authorize(context, catalogTarget, active, {
                      checkCarrier: true,
                    });
                  const sidebar =
                    method === 'session/list'
                      ? await sidebarSessionList(context, result.value, active)
                      : undefined;
                  if (sidebar && hasDEntryAccountPublicationCapture())
                    for (const notify of childCatalogObservers)
                      notify(result.value);
                  const team = teamCatalog();
                  let value = sidebar
                    ? sidebar.value
                    : method === 'models/catalog'
                      ? await modelCatalog(
                          result.value,
                          selectedRoot ?? requireSelection(),
                          active,
                        )
                      : method === 'commands/list'
                        ? commandCatalogRows
                            .parse(result.value)
                            .filter(
                              ({ name }) =>
                                typeof name === 'string' &&
                                (accountCommands.has(name) ||
                                  (Boolean(native.goal) && name === 'goal')),
                            )
                        : result.value;
                  const crossWorkspaceSidebar = Boolean(
                    sidebar &&
                    team?.signal === selectedFocus &&
                    team.crossWorkspace.size &&
                    !result.attachments.length,
                  );
                  if (
                    crossWorkspaceSidebar &&
                    selectedRoot &&
                    hasDEntryAccountPublicationCapture()
                  ) {
                    using focusedLink = createLinkedAbortSignal([
                      active,
                      selectedFocus,
                    ]);
                    const focused = focusedLink.signal;
                    if (!focused.aborted) {
                      try {
                        const board = await readDEntryDelegationTeam(
                          context,
                          native.host,
                          selectedRoot.threadId,
                          focused,
                          { source: selectedRoot },
                        );
                        focused.throwIfAborted();
                        const peers = new Set(
                          membersOf(board)
                            .filter(
                              (member) =>
                                member.workspaceId !== input.workspaceId &&
                                team!.crossWorkspace.has(
                                  member.nativeSessionId,
                                ),
                            )
                            .map((member) => member.nativeSessionId),
                        );
                        if (peers.size) {
                          const catalog = nativeSessionList.parse(
                            projectAccountCatalog(
                              'session/list',
                              result.value,
                              {
                                roots: [...sidebar!.parents.values()],
                                titles: sidebar!.titles,
                              },
                              undefined,
                              peers,
                            ),
                          );
                          value = {
                            items: [...catalog.items, ...sidebar!.children],
                          };
                          captureDEntryAccountDelegationPublication(
                            buildDEntryAccountDelegationTeamPublication(
                              rootSource(selectedRoot),
                              board,
                              { a2WriteOpen: true },
                            ),
                          );
                        }
                      } catch (error) {
                        if (
                          !(focused.aborted && error === focused.reason) &&
                          !(error instanceof DEntryDelegationHistoryUnavailable)
                        )
                          throw error;
                      }
                    }
                  }
                  // Ordinary root, checked, and sidebar projections already
                  // rechecked the carrier in SQL opened after the native reply.
                  if (!sidebar && !catalogTarget && !checked)
                    await native.assertCurrent(context, active);
                  active.throwIfAborted();
                  if (method === 'skills/list') {
                    const observation = result.skillObservation;
                    if (!observation || !checked || checked.resource.teamSource)
                      throw denied();
                    const guard = scope.pinSkillPublication?.(observation);
                    if (!guard) throw denied();
                    await guard.verify(active);
                    const catalog = z
                      .looseObject({
                        skills: z.array(
                          z.looseObject({
                            name: z.string(),
                            description: z.string(),
                            whenToUse: z.string().optional(),
                            modelInvocable: z.boolean(),
                            path: z.string().optional(),
                          }),
                        ),
                      })
                      .safeParse(value);
                    const offered = new Map(
                      catalog.data?.skills.map((skill) => [skill.name, skill]),
                    );
                    const versions = guard.catalog?.flatMap((skill) => {
                      const choice = offered.get(skill.name);
                      return skill.userInvocable &&
                        choice &&
                        !choice.path &&
                        choice.description === skill.description &&
                        choice.whenToUse === skill.whenToUse &&
                        choice.modelInvocable === skill.modelInvocable
                        ? [
                            {
                              name: skill.name,
                              revision: accountDraftSkillRevision(
                                skill.revision,
                              ),
                            },
                          ]
                        : [];
                    });
                    const reply = encodeResult(
                      rpcId,
                      z.json().parse(
                        catalog.success && versions
                          ? {
                              ...catalog.data,
                              [accountDraftSkillRevisionsKey]: versions,
                            }
                          : value,
                      ),
                      result.attachments,
                    );
                    if (hasDEntryAccountPublicationCapture()) {
                      captureDEntryAccountPublicationSource(() => ({
                        ...rootSource(checked.resource.root),
                        skillFence: observation.fence,
                      }));
                      accountResponseGuard.set(reply, {
                        ...guard,
                        skillFence: observation.fence,
                        release: holdForPublication(),
                      });
                    }
                    return reply;
                  }
                  const reply = encodeResult(
                    rpcId,
                    value === undefined ? undefined : z.json().parse(value),
                    result.attachments,
                  );
                  if (checked)
                    return confirmTeamRead(
                      native.host,
                      revoked,
                      invocation,
                      reply,
                      context,
                      method,
                      payload,
                      checked,
                      caller,
                      request.teamThreadId,
                    );
                  if (
                    sidebar &&
                    team?.signal === selectedFocus &&
                    team.crossWorkspace.size &&
                    selectedRoot &&
                    !result.attachments.length &&
                    !hasDEntryAccountPublicationCapture()
                  )
                    accountResponseGuard.set(reply, {
                      async publish(write, final) {
                        using budget = createDEntryAccountReadBudget(caller, [
                          revoked,
                          final,
                        ]);
                        const active = budget.signal;
                        using focusedLink = createLinkedAbortSignal([
                          active,
                          selectedFocus,
                        ]);
                        const focused = focusedLink.signal;
                        let published = false;
                        const publish = (
                          ordinary: DEntryAccountDirectory['roots'],
                          locked: ReadonlySet<string>,
                          assertLive: () => void,
                          peers?: ReadonlySet<string>,
                        ) => {
                          const roots = ordinary.filter(({ threadId }) =>
                            locked.has(threadId),
                          );
                          const retained = new Map(
                            roots.map((root) => [root.nativeSessionId, root]),
                          );
                          const catalog = nativeSessionList.parse(
                            projectAccountCatalog(
                              'session/list',
                              result.value,
                              { roots, titles: sidebar.titles },
                              undefined,
                              peers,
                            ),
                          );
                          // Team peers and ordinary child activity have separate grants.
                          // Retain child activity only for the same locked parent.
                          const children = sidebar.children.filter(
                            ({ parentSessionId }) =>
                              sameActivityParent(
                                sidebar.parents.get(parentSessionId),
                                retained.get(parentSessionId),
                              ),
                          );
                          const body = JSON.stringify({
                            type: 'server-response',
                            rpcId,
                            result: {
                              ok: true,
                              value: { items: [...catalog.items, ...children] },
                            },
                          });
                          assertLive();
                          published = true;
                          write(body);
                        };
                        const ordinary = await waitForDEntryAccountRead(
                          directory(context, active, [
                            ...sidebar.parents.keys(),
                          ]),
                          active,
                        );
                        if (!focused.aborted) {
                          try {
                            await readDEntryDelegationTeam(
                              context,
                              native.host,
                              selectedRoot.threadId,
                              focused,
                              {
                                budget,
                                source: selectedRoot,
                                directoryRoots: ordinary.roots,
                                write(board, locked, assertLive) {
                                  focused.throwIfAborted();
                                  const peers = new Set(
                                    membersOf(board)
                                      .filter(
                                        (member) =>
                                          member.workspaceId !==
                                            input.workspaceId &&
                                          team.crossWorkspace.has(
                                            member.nativeSessionId,
                                          ),
                                      )
                                      .map((member) => member.nativeSessionId),
                                  );
                                  publish(
                                    ordinary.roots,
                                    locked,
                                    assertLive,
                                    peers,
                                  );
                                },
                              },
                            );
                            return;
                          } catch (error) {
                            if (
                              published ||
                              !budget.canStart() ||
                              (!(focused.aborted && error === focused.reason) &&
                                !(
                                  error instanceof
                                  DEntryDelegationHistoryUnavailable
                                ))
                            )
                              throw error;
                          }
                        }
                        // Losing the independent team proof must not suppress
                        // the regular same-workspace catalog.
                        await publishDEntryAccountHistoryCatalog(
                          context,
                          native.host,
                          ordinary.roots,
                          active,
                          (locked, assertLive) =>
                            publish(ordinary.roots, locked, assertLive),
                          budget,
                        );
                      },
                      release() {},
                    });
                  return reply;
                } catch (error) {
                  active.throwIfAborted();
                  return Response.json({
                    type: 'server-response',
                    rpcId,
                    result: { ok: false, error: pageRemoteFailure(error) },
                  });
                }
              },
              checked?.resource.teamSource || !('rootNativeSessionId' in facts)
                ? undefined
                : true,
            );
          })(),
        ),
      mux: (socket) =>
        own(
          (async () => {
            const stop = new AbortController();
            using signalLink = createLinkedAbortSignal([
              socket.signal,
              revoked,
              stop.signal,
            ]);
            const signal = signalLink.signal;
            let deliverChildTerminal:
              ((frame: unknown) => Promise<void>) | undefined;
            type CatalogView = {
              context: RequestContext;
              visible: Pick<DEntryAccountDirectory, 'roots' | 'workspace'>;
            };
            let catalogView:
              | {
                  root: AccountRoot;
                  focus: AbortSignal;
                  revision: number;
                  version: number;
                  admitted: boolean;
                  read(): Promise<CatalogView>;
                }
              | undefined;
            function selectionCatalog() {
              const root = requireSelection();
              const focus = goalSelection.signal;
              const revision = selectionDirectoryRevision;
              const version = publicationVersion;
              if (
                catalogView?.focus === focus &&
                catalogView.revision === revision &&
                catalogView.version === version
              )
                return catalogView;
              const ids = [
                ...new Set([root.nativeSessionId, ...publishedRoots.keys()]),
              ];
              const admitted =
                selectedDirectory?.revision === revision &&
                revision >= publishedRevision &&
                selectedDirectory.roots.some((candidate) =>
                  sameActivityParent(candidate, root),
                )
                  ? selectedDirectory
                  : undefined;
              let reading: Promise<CatalogView> | undefined;
              return (catalogView = {
                root,
                focus,
                revision,
                version,
                admitted: admitted !== undefined,
                // Both native streams share the SQL snapshot for this focus.
                // Each projected frame still goes through its live send gate.
                read: () =>
                  (reading ??= withLinkedAbortSignal(
                    [signal, focus],
                    async (active) => {
                      if (admitted && socket.publication) {
                        // The selection already published this roster. Each
                        // native frame still rechecks its exact sources.
                        const context = await socket.current(active, {
                          observe: true,
                        });
                        active.throwIfAborted();
                        return { context, visible: admitted };
                      }
                      return muxDirectory(
                        socket,
                        active,
                        { observe: true },
                        ids,
                        root,
                      );
                    },
                  )),
              });
            }
            type Stream = {
              stop: AbortController;
              cancel: AbortController;
              joined: Promise<void>;
              input?: (frame: DEntryPageInput) => Promise<void>;
              inputReady?: {
                promise: Promise<(frame: DEntryPageInput) => Promise<void>>;
                resolve: (
                  fn: (frame: DEntryPageInput) => Promise<void>,
                ) => void;
                reject: (reason?: unknown) => void;
              };
              uplink?: ReturnType<typeof accountTerminalUplink>;
              reportLoss?: boolean;
            };
            const streams = new Map<string, Stream>();
            const releaseFrames = new Set<Promise<void>>();
            // Older DSH clients ignore a valid item on an unallocated stream.
            const sendSeatReceipt = (
              value:
                | { type: 'mux-seats'; limit: typeof accountMuxStreamLimit }
                | { type: 'stream-released'; streamId: string },
            ) =>
              socket.send(
                JSON.stringify({
                  type: 'item',
                  streamId: accountMuxSeatStream,
                  value,
                }),
                undefined,
                signal,
                undefined,
                socket.publication ? [] : undefined,
              );
            try {
              await sendSeatReceipt({
                type: 'mux-seats',
                limit: accountMuxStreamLimit,
              });
              for await (const frame of socket.incoming) {
                signal.throwIfAborted();
                if (frame.type !== 'open') {
                  const stream = streams.get(frame.streamId);
                  // The native mux drops frames for streams that already ended.
                  if (!stream) continue;
                  if (frame.type === 'cancel') {
                    stream.cancel.abort();
                    stream.stop.abort();
                  } else if (frame.type === 'item' && !stream.uplink)
                    throw denied();
                  else if (stream.uplink && !stream.stop.signal.aborted) {
                    const write =
                      stream.input ??
                      (stream.inputReady
                        ? async (queued: DEntryPageInput) => {
                            const ready = await stream.inputReady!.promise;
                            return ready(queued);
                          }
                        : undefined);
                    if (!write) {
                      stream.stop.abort();
                      continue;
                    }
                    try {
                      stream.uplink.enqueue(
                        frame.type === 'end'
                          ? { type: 'input-end' }
                          : {
                              type: 'input',
                              value: accountTerminalInput(frame.value),
                            },
                        write,
                      );
                    } catch (error) {
                      stream.reportLoss = true;
                      stream.stop.abort(error);
                    }
                  }
                  continue;
                }
                const { streamId, endpoint } = frame;
                if (
                  streamId === accountMuxSeatStream ||
                  streams.has(streamId) ||
                  streams.size >= accountMuxStreamLimit
                )
                  throw denied();
                const streamStop = new AbortController();
                const browserCancel = new AbortController();
                const childLink = createLinkedAbortSignal([
                  signal,
                  streamStop.signal,
                ]);
                const child = childLink.signal;
                let inputReady: Stream['inputReady'];
                if (endpoint === 'terminal/attach') {
                  let resolve!: (
                    fn: (frame: DEntryPageInput) => Promise<void>,
                  ) => void;
                  let reject!: (reason?: unknown) => void;
                  const promise = new Promise<
                    (frame: DEntryPageInput) => Promise<void>
                  >((res, rej) => {
                    resolve = res;
                    reject = rej;
                  });
                  void promise.catch(() => {});
                  inputReady = { promise, resolve, reject };
                }
                const record: Stream = {
                  stop: streamStop,
                  cancel: browserCancel,
                  joined: Promise.resolve(),
                  inputReady,
                  uplink:
                    endpoint === 'terminal/attach'
                      ? accountTerminalUplink(streamStop)
                      : undefined,
                };
                // Native failure still needs its own error frame. Only the
                // browser's cancel may discard a pending scoped delivery.
                let source: DEntryAccountPublicationSource[] = [];
                let terminalStarted = false;
                const send = (
                  value: {
                    type: 'item' | 'error' | 'end';
                    streamId: string;
                    [key: string]: unknown;
                  },
                  assertObserved?: () => void,
                  publish?: (write: () => void) => Promise<void>,
                  sources = source,
                  terminal?: true,
                  modelDisclosure?: DEntryModelDisclosure,
                ) => {
                  if (value.type !== 'item') {
                    if (terminalStarted) return Promise.resolve();
                    terminalStarted = true;
                  }
                  const serialized = JSON.stringify(value);
                  const delivery =
                    (endpoint === 'session/follow' || terminal) &&
                    value.type !== 'item' &&
                    socket.finishFollow
                      ? socket.finishFollow(serialized, browserCancel.signal)
                      : value.type === 'item' &&
                          socket.publication &&
                          socket.sendBatch &&
                          !assertObserved &&
                          !publish &&
                          !modelDisclosure &&
                          sources.length > 0
                        ? socket.sendBatch(
                            [serialized],
                            browserCancel.signal,
                            sources,
                            streamId,
                          )
                        : socket.send(
                            serialized,
                            assertObserved,
                            browserCancel.signal,
                            publish,
                            socket.publication ? sources : undefined,
                            value.type === 'item' ? streamId : undefined,
                            modelDisclosure,
                          );
                  return delivery.catch((error: unknown) => {
                    if (!browserCancel.signal.aborted) throw error;
                  });
                };
                const sendFailure = (error: unknown, reportLoss: boolean) => {
                  const publicationLoss =
                    error instanceof DEntryAccountPublicationUnavailable &&
                    socket.finishFollow !== undefined &&
                    !browserCancel.signal.aborted;
                  if (!publicationLoss && !reportLoss) return;
                  // The transient publication failure is unsent. The exact
                  // account fence can deliver a source-free, scoped terminal.
                  return send(
                    {
                      type: 'error',
                      streamId,
                      error: publicationLoss
                        ? {
                            code: 'gateway/unavailable',
                            message: error.message,
                            details: { stage: 'publication-read-unavailable' },
                          }
                        : pageRemoteFailure(error),
                    },
                    undefined,
                    undefined,
                    [],
                    publicationLoss ? true : undefined,
                  );
                };
                const joined = (async () => {
                  let { payload } = frame;
                  let teamThreadId: string | undefined;
                  if (
                    endpoint === 'session/follow' &&
                    payload &&
                    typeof payload === 'object' &&
                    'teamThreadId' in payload
                  ) {
                    const scoped = z
                      .strictObject({
                        teamThreadId: UuidSchema,
                        args: jsonObject,
                      })
                      .parse(payload);
                    teamThreadId = scoped.teamThreadId;
                    payload = { args: scoped.args };
                  }
                  if (isAccountTerminalEndpoint(endpoint)) {
                    const { args, sessionId, terminalId } =
                      accountTerminalRequest(endpoint, payload, true);
                    if (!terminalId) throw denied();
                    const context = await socket.current(child);
                    const target = await authorizeTerminal(
                      context,
                      sessionId,
                      child,
                      undefined,
                      { captureSource: false, carrierVerified: true },
                    );
                    source = [
                      {
                        ...rootSource(target.target),
                        employeeVersionId:
                          target.proof.identity.employeeVersionId,
                        employeeRevision:
                          target.proof.identity.employeeRevision,
                        a2WriteOpen: true,
                      },
                    ];
                    const owner = terminalScopes.get(
                      terminalKey(context, target),
                    );
                    if (!owner)
                      throw new RemoteError(
                        'terminal/unavailable',
                        'Terminal no longer exists in this Session',
                        {},
                      );
                    const terminalRecord = await waitForDEntryAccountRead(
                      owner,
                      child,
                    );
                    if (
                      terminalRecord.isClosing() ||
                      terminalRecord.scope.revoked.aborted ||
                      terminalRecord.authorityRevoked.aborted ||
                      !sameDEntryIdentity(
                        terminalRecord.identity,
                        target.proof.identity,
                      ) ||
                      !terminalRecord.owned.has(terminalId)
                    )
                      throw new RemoteError(
                        'terminal/unavailable',
                        'Terminal no longer exists in this Session',
                        {},
                      );
                    const { scope, scopeId } = terminalRecord;
                    terminalRecord.operations++;
                    terminalRecord.revision++;
                    let terminalAuthorityLost = false;
                    const isTerminalAuthorityLoss = (error: unknown) =>
                      error instanceof DEntryA2WriteFrozenError ||
                      (error instanceof DataAccessError &&
                        (error.code === 'authorization_denied' ||
                          error.code === 'authentication_required' ||
                          error.code === 'not_found'));
                    const loseTerminalAuthority = (error: unknown) => {
                      record.reportLoss = true;
                      streamStop.abort(error);
                      if (isTerminalAuthorityLoss(error)) {
                        terminalAuthorityLost = true;
                        void terminalRecord.close().catch(() => {
                          console.error(
                            '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
                          );
                        });
                      }
                    };
                    try {
                      using ownedLink = createLinkedAbortSignal([
                        child,
                        scope.revoked,
                        terminalRecord.authorityRevoked,
                      ]);
                      const active = ownedLink.signal;
                      const verifyTerminalStream = async (
                        checking: AbortSignal,
                      ) => {
                        const login = await socket.current(checking, {
                          observe: true,
                        });
                        const next = await authorizeTerminal(
                          login,
                          sessionId,
                          checking,
                          undefined,
                          { captureSource: false, carrierVerified: true },
                        );
                        if (
                          next.bindingRef !== target.bindingRef ||
                          next.proof.rootBindingRef !==
                            target.proof.rootBindingRef ||
                          !sameDEntryIdentity(
                            next.proof.identity,
                            target.proof.identity,
                          ) ||
                          terminalScopes.get(terminalKey(login, next)) !== owner
                        )
                          throw denied();
                        if (!terminalRecord.owned.has(terminalId))
                          throw new RemoteError(
                            'terminal/unavailable',
                            'Terminal was closed in this Session',
                            {},
                          );
                      };
                      const onAuthorityRevoked = () =>
                        loseTerminalAuthority(
                          terminalRecord.authorityRevoked.reason ?? denied(),
                        );
                      terminalRecord.authorityRevoked.addEventListener(
                        'abort',
                        onAuthorityRevoked,
                        { once: true },
                      );
                      let authority:
                        | Awaited<ReturnType<typeof openAccountStreamAuthority>>
                        | undefined;
                      try {
                        if (terminalRecord.authorityRevoked.aborted)
                          onAuthorityRevoked();
                        authority = socket.publication
                          ? undefined
                          : await openAccountStreamAuthority(
                              target.proof.identity,
                              context.sessionId,
                              active,
                              verifyTerminalStream,
                              loseTerminalAuthority,
                              { workbenchDelivery: true },
                            );
                        const batchStop = new AbortController();
                        using streamLink = createLinkedAbortSignal(
                          authority
                            ? [active, authority.signal, batchStop.signal]
                            : [active, batchStop.signal],
                        );
                        const streamSignal = streamLink.signal;
                        const stream = scope.streamPage(
                          { kind: 'page', scopeId, endpoint, args },
                          streamSignal,
                        );
                        using deliveryLink = stream.failed
                          ? createLinkedAbortSignal([
                              streamSignal,
                              stream.failed,
                            ])
                          : undefined;
                        const delivery = deliveryLink?.signal ?? streamSignal;
                        const assertOwned = () => {
                          if (
                            terminalRecord.scope.revoked.aborted ||
                            terminalRecord.authorityRevoked.aborted
                          )
                            throw denied();
                          if (!terminalRecord.owned.has(terminalId))
                            throw new RemoteError(
                              'terminal/unavailable',
                              'Terminal was closed in this Session',
                              {},
                            );
                        };
                        if (record.uplink) {
                          record.input = async (frame) => {
                            try {
                              if (authority) {
                                await authority.deliver(
                                  async (assertObserved) => {
                                    assertObserved();
                                    assertOwned();
                                    stream.send(frame);
                                  },
                                  delivery,
                                );
                              } else {
                                delivery.throwIfAborted();
                                assertOwned();
                                let observedChange = false;
                                const unsubscribe =
                                  terminalRecord.observation?.subscribe(() => {
                                    observedChange = true;
                                  });
                                try {
                                  for (
                                    let attempt = 0;
                                    attempt < 2;
                                    attempt++
                                  ) {
                                    observedChange = false;
                                    await verifyTerminalStream(delivery);
                                    await terminalRecord.observation?.observeThroughCommit(
                                      delivery,
                                    );
                                    delivery.throwIfAborted();
                                    assertOwned();
                                    if (!observedChange) break;
                                    if (attempt === 1) throw denied();
                                  }
                                  stream.send(frame);
                                } finally {
                                  unsubscribe?.();
                                }
                              }
                            } catch (error) {
                              if (isTerminalAuthorityLoss(error))
                                loseTerminalAuthority(error);
                              else if (
                                !browserCancel.signal.aborted &&
                                !signal.aborted
                              )
                                record.reportLoss = true;
                              if (
                                stream.failed?.aborted &&
                                delivery.reason === stream.failed.reason
                              ) {
                                record.reportLoss = true;
                                throw stream.failed.reason;
                              }
                              throw error;
                            }
                          };
                          record.inputReady?.resolve(record.input);
                        }
                        if (socket.publication && socket.sendBatch) {
                          const sendBatch = socket.sendBatch;
                          const queued: string[] = [];
                          let queuedBytes = 0;
                          let sourceDone = false;
                          let wakeConsumer: (() => void) | undefined;
                          let wakeProducer: (() => void) | undefined;
                          const notifyConsumer = () => {
                            const fn = wakeConsumer;
                            wakeConsumer = undefined;
                            fn?.();
                          };
                          const notifyProducer = () => {
                            const fn = wakeProducer;
                            wakeProducer = undefined;
                            fn?.();
                          };
                          const onAbort = () => {
                            notifyConsumer();
                            notifyProducer();
                          };
                          delivery.addEventListener('abort', onAbort, {
                            once: true,
                          });
                          try {
                            const produce = (async () => {
                              try {
                                for await (const item of stream) {
                                  if (
                                    item.scopeId !== scopeId ||
                                    !isRemoteJsonValue(item.value)
                                  )
                                    throw denied();
                                  assertOwned();
                                  delivery.throwIfAborted();
                                  const encoded = JSON.stringify({
                                    type: 'item',
                                    streamId,
                                    value: item.value,
                                  });
                                  while (
                                    !delivery.aborted &&
                                    (queued.length >= 32 ||
                                      queuedBytes >= 64 * 1024)
                                  ) {
                                    await new Promise<void>((resolve) => {
                                      wakeProducer = resolve;
                                    });
                                  }
                                  delivery.throwIfAborted();
                                  queued.push(encoded);
                                  queuedBytes += Buffer.byteLength(encoded);
                                  notifyConsumer();
                                }
                              } catch (error) {
                                if (isTerminalAuthorityLoss(error))
                                  batchStop.abort(error);
                                throw error;
                              } finally {
                                sourceDone = true;
                                notifyConsumer();
                              }
                            })();
                            const consume = (async () => {
                              while (!delivery.aborted) {
                                if (!queued.length) {
                                  if (sourceDone) return;
                                  await new Promise<void>((resolve) => {
                                    wakeConsumer = resolve;
                                  });
                                  continue;
                                }
                                try {
                                  delivery.throwIfAborted();
                                  assertOwned();
                                  const batch = queued.splice(0, 32);
                                  queuedBytes = queued.reduce(
                                    (sum, entry) =>
                                      sum + Buffer.byteLength(entry),
                                    0,
                                  );
                                  notifyProducer();
                                  await sendBatch(
                                    batch,
                                    delivery,
                                    source,
                                    streamId,
                                  ).catch((error: unknown) => {
                                    if (!browserCancel.signal.aborted)
                                      throw error;
                                  });
                                } catch (error) {
                                  if (isTerminalAuthorityLoss(error))
                                    loseTerminalAuthority(error);
                                  batchStop.abort(error);
                                  throw error;
                                }
                              }
                            })();
                            const settled = await Promise.allSettled([
                              produce,
                              consume,
                            ]);
                            const rejected = settled.flatMap((result) =>
                              result.status === 'rejected'
                                ? [result.reason]
                                : [],
                            );
                            const authorityError = rejected.find(
                              isTerminalAuthorityLoss,
                            );
                            if (authorityError !== undefined)
                              throw authorityError;
                            if (rejected.length) throw rejected[0];
                          } finally {
                            delivery.removeEventListener('abort', onAbort);
                          }
                        } else {
                          for await (const item of stream) {
                            if (
                              item.scopeId !== scopeId ||
                              !isRemoteJsonValue(item.value)
                            )
                              throw denied();
                            assertOwned();
                            try {
                              if (socket.publication) {
                                delivery.throwIfAborted();
                                await send({
                                  type: 'item',
                                  streamId,
                                  value: item.value,
                                });
                              } else {
                                await authority!.deliver(
                                  (assertObserved) =>
                                    send(
                                      {
                                        type: 'item',
                                        streamId,
                                        value: item.value,
                                      },
                                      assertObserved,
                                    ),
                                  delivery,
                                );
                              }
                            } catch (error) {
                              if (isTerminalAuthorityLoss(error))
                                loseTerminalAuthority(error);
                              throw error;
                            }
                          }
                        }
                        delivery.throwIfAborted();
                      } finally {
                        terminalRecord.authorityRevoked.removeEventListener(
                          'abort',
                          onAuthorityRevoked,
                        );
                        await authority?.close();
                      }
                    } finally {
                      terminalRecord.operations--;
                      if (terminalAuthorityLost) {
                        await terminalRecord.close().catch(() => {
                          console.error(
                            '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
                          );
                        });
                      } else if (
                        !terminalRecord.operations &&
                        !terminalRecord.owned.size
                      ) {
                        await terminalRecord.close().catch(() => {});
                      } else if (
                        !scope.revoked.aborted &&
                        !terminalRecord.authorityRevoked.aborted
                      ) {
                        await withLinkedAbortSignal(
                          [
                            native.revoked,
                            scope.revoked,
                            terminalRecord.authorityRevoked,
                          ],
                          terminalRecord.sweep,
                          { timeoutMs: 5_000 },
                        );
                      }
                    }
                    await send(
                      { type: 'end', streamId },
                      undefined,
                      undefined,
                      [],
                    );
                    return;
                  }
                  if (endpoint === 'workspaceFiles/changes') {
                    // rc.2 falls back to its initial listing and manual
                    // refresh when the execution provider has no watch seam.
                    const context = await socket.current(child);
                    const {
                      args: { workspaceFileScopeId, path },
                    } = accountDirectoryRequest.parse(payload);
                    const target = await authorize(
                      context,
                      workspaceFileScopeId,
                      child,
                    );
                    if (target.nativeSessionId !== target.rootNativeSessionId)
                      throw denied();
                    source = [
                      rootSource({
                        ...target.target,
                        threadId: target.target.threadId,
                      }),
                    ];
                    await send({
                      type: 'error',
                      streamId,
                      error: {
                        code: 'workspace-file/watch-unsupported',
                        message: 'Directory watching is unavailable.',
                        details: { path },
                      },
                    });
                    return;
                  }
                  if (endpoint === 'job/list') {
                    const { args } =
                      DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                    const {
                      request: { sessionId },
                    } = jobListArgs.parse(args);
                    const { context, visible } = await muxDirectory(
                      socket,
                      child,
                    );
                    const target = await authorize(context, sessionId, child, {
                      checkCarrier: socket.publication,
                      visible,
                    });
                    // Job rows lack the native ancestry fence provided by
                    // session/follow. Admit only an exact A1 root.
                    if (
                      target.nativeSessionId !== target.rootNativeSessionId ||
                      target.parentNativeSessionId !== null
                    )
                      throw denied();
                    source = [
                      {
                        ...rootSource(target.target),
                        employeeVersionId:
                          target.proof.identity.employeeVersionId,
                        employeeRevision:
                          target.proof.identity.employeeRevision,
                      },
                    ];
                    const authority =
                      !socket.publication &&
                      (await openAccountStreamAuthority(
                        target.proof.identity,
                        context.sessionId,
                        child,
                        async (checking) => {
                          const current = await socket.current(checking, {
                            observe: true,
                          });
                          const fresh = await authorize(
                            current,
                            sessionId,
                            checking,
                          );
                          if (
                            fresh.parentNativeSessionId !==
                              target.parentNativeSessionId ||
                            fresh.rootNativeSessionId !==
                              target.rootNativeSessionId ||
                            fresh.bindingRef !== target.bindingRef ||
                            fresh.proof.rootBindingRef !==
                              target.proof.rootBindingRef ||
                            !sameDEntryIdentity(
                              fresh.proof.identity,
                              target.proof.identity,
                            )
                          )
                            throw denied();
                        },
                        undefined,
                        { workbenchDelivery: true },
                      ));
                    try {
                      await use(
                        context,
                        target.proof,
                        authority ? authority.signal : child,
                        async (scope, scopeId, active) => {
                          let previous: string | undefined;
                          const rows = scope.streamPage(
                            {
                              kind: 'page',
                              scopeId,
                              endpoint,
                              args: { request: { sessionId } },
                            },
                            active,
                          );
                          using deliveryLink = rows.failed
                            ? createLinkedAbortSignal([active, rows.failed])
                            : undefined;
                          const delivery = deliveryLink?.signal ?? active;
                          for await (const item of rows) {
                            if (item.scopeId !== scopeId) throw denied();
                            const value = projectAccountJobRows(
                              item.value,
                              sessionId,
                            );
                            const projected = JSON.stringify(value);
                            const modelDisclosure =
                              'modelDisclosure' in item &&
                              item.modelDisclosure !== undefined
                                ? DEntryModelDisclosureSchema.parse(
                                    item.modelDisclosure,
                                  )
                                : undefined;
                            // Re-enter the final gate on protected rows even
                            // when native Job state is byte-for-byte identical.
                            if (projected === previous && !modelDisclosure)
                              continue;
                            if (authority)
                              await authority.deliver(
                                (assertObserved) =>
                                  send(
                                    {
                                      type: 'item',
                                      streamId,
                                      value: modelDisclosure
                                        ? projectDEntryModelHistory(
                                            value,
                                            modelDisclosure,
                                            modelDisclosure.proofs.map(
                                              () => false,
                                            ),
                                          )
                                        : value,
                                    },
                                    assertObserved,
                                  ),
                                delivery,
                              );
                            else
                              await send(
                                { type: 'item', streamId, value },
                                undefined,
                                undefined,
                                source,
                                undefined,
                                modelDisclosure,
                              );
                            previous = projected;
                          }
                          delivery.throwIfAborted();
                        },
                        socket.publication,
                      );
                      await send({ type: 'end', streamId });
                    } finally {
                      if (authority) await authority.close();
                    }
                    return;
                  }
                  if (
                    !streamEndpoints.has(endpoint) ||
                    dEntryEndpointDescription(endpoint)?.mode !== 'stream'
                  )
                    throw denied();
                  const follow = endpoint === 'session/follow';
                  // DSH starts its connection generation from the first
                  // native $events frame, before a draft can open a Session.
                  if (
                    !selection &&
                    (endpoint === 'session/control' ||
                      endpoint === 'workspace/follow')
                  )
                    await once(firstSelection.signal, 'abort', {
                      signal: child,
                    });
                  const address =
                    follow && !teamThreadId
                      ? parseDEntryNativeInvocation(
                          endpoint,
                          payload,
                          'mux',
                          child,
                        )
                      : undefined;
                  // Root opens and direct children need one directory row. A
                  // deeper child falls back to its independently proven root
                  // inside authorize(), never to the whole account directory.
                  const view = address
                    ? await muxDirectory(socket, child, undefined, [
                        address.parentNativeSessionId ??
                          address.nativeSessionId,
                      ])
                    : undefined;
                  const context =
                    view?.context ?? (await socket.current(child));
                  const checked = follow
                    ? await invocation(
                        context,
                        endpoint,
                        payload,
                        'mux',
                        child,
                        teamThreadId,
                        socket.publication && !teamThreadId ? true : undefined,
                        view?.visible,
                      )
                    : undefined;
                  const pinnedFollow = follow && socket.publication;
                  if (pinnedFollow && !checked) throw denied();
                  if (!follow) noArgs.parse(payload);
                  const args = jsonObject.parse(
                    DEntryPageRpcRequestSchema.shape.payload.parse(payload)
                      .args,
                  );
                  const focused = selection;
                  // The account directory can retire the selected employee
                  // before the browser switches. Shared streams may open
                  // through a surviving root on this same account Host.
                  const survivingRoot =
                    !checked &&
                    socket.publication &&
                    publishedRevision > selectionDirectoryRevision &&
                    focused &&
                    !publishedRoots.has(focused.nativeSessionId)
                      ? publishedRoots.values().next().value
                      : undefined;
                  const streamRoot =
                    checked?.resource.root ?? survivingRoot ?? focused;
                  const rootFacts =
                    checked?.resource.proof ??
                    (streamRoot &&
                      (await pin(
                        context,
                        streamRoot,
                        child,
                        socket.publication,
                      )));
                  const facts =
                    rootFacts ?? (await draftPrincipal(context, child));
                  const teamPublication = checked?.resource.teamPublication;
                  const ordinaryRootFollow =
                    !teamThreadId &&
                    checked?.resource.parentNativeSessionId === null &&
                    checked.resource.nativeSessionId ===
                      checked.resource.rootNativeSessionId;
                  const directSubagentIds = checked?.resource.directSubagentIds;
                  if (socket.publication && streamRoot && rootFacts)
                    source = teamPublication
                      ? teamPublication.sources
                      : [
                          {
                            ...rootSource(streamRoot),
                            employeeVersionId:
                              rootFacts.identity.employeeVersionId,
                            employeeRevision:
                              rootFacts.identity.employeeRevision,
                            ...(directSubagentIds && { directSubagentIds }),
                          },
                        ];
                  using team = checked?.resource.teamSource
                    ? createLinkedAbortSignal([
                        child,
                        checked.resource.teamSource,
                      ])
                    : undefined;
                  const authority =
                    !socket.publication &&
                    checked &&
                    rootFacts &&
                    (await openAccountStreamAuthority(
                      facts.identity,
                      context.sessionId,
                      team?.signal ?? child,
                      async (signal) => {
                        const current = await socket.current(signal, {
                          observe: true,
                        });
                        const currentResource = (
                          await invocation(
                            current,
                            endpoint,
                            payload,
                            'mux',
                            signal,
                            teamThreadId,
                          )
                        ).resource;
                        if (
                          currentResource.nativeSessionId !==
                            checked.resource.nativeSessionId ||
                          currentResource.parentNativeSessionId !==
                            checked.resource.parentNativeSessionId ||
                          currentResource.rootNativeSessionId !==
                            checked.resource.rootNativeSessionId ||
                          currentResource.bindingRef !==
                            checked.resource.bindingRef ||
                          currentResource.teamSource !==
                            checked.resource.teamSource ||
                          (checked.resource.teamIdentity &&
                            (!currentResource.teamIdentity ||
                              !sameDEntryIdentity(
                                currentResource.teamIdentity,
                                checked.resource.teamIdentity,
                              ))) ||
                          currentResource.proof.rootBindingRef !==
                            rootFacts.rootBindingRef ||
                          !sameDEntryIdentity(
                            currentResource.proof.identity,
                            rootFacts.identity,
                          )
                        )
                          throw denied();
                      },
                      undefined,
                      {
                        workbenchDelivery: true,
                        accountTeam: checked.resource.teamSource
                          ? true
                          : undefined,
                      },
                    ));
                  await use(
                    context,
                    facts,
                    (authority && authority.signal) || team?.signal || child,
                    async (scope, scopeId, active) => {
                      if (follow && !scope.opened.followWithdrawals)
                        throw denied();
                      const followId = follow ? randomUUID() : undefined;
                      const stream =
                        endpoint === '$events'
                          ? scope.stream(
                              {
                                kind: 'events',
                                scopeId,
                                payload: REMOTE_EVENT_STREAM_PAYLOAD,
                              },
                              active,
                            )
                          : scope.streamPage(
                              {
                                kind: 'page',
                                scopeId,
                                endpoint,
                                args: pinnedFollow
                                  ? { ...args, allriceFollowPublication: true }
                                  : args,
                                ...(followId && { followId }),
                              },
                              active,
                            );
                      using deliveryLink = createLinkedAbortSignal([
                        active,
                        ...('revoked' in stream && stream.revoked
                          ? [stream.revoked]
                          : []),
                        ...('failed' in stream && stream.failed
                          ? [stream.failed]
                          : []),
                      ]);
                      const delivery = deliveryLink.signal;
                      const titleStop = new AbortController();
                      using titleScope = {
                        signal: AbortSignal.any([delivery, titleStop.signal]),
                        [Symbol.dispose]: () => titleStop.abort(),
                      };
                      const titleReader = {
                        context,
                        scope,
                        scopeId,
                        signal: titleScope.signal,
                      };
                      const titleJoins = new Set<Promise<void>>();
                      let eventsSent = Promise.resolve();
                      let liveStatus:
                        | {
                            root: AccountRoot;
                            running: boolean;
                            started: boolean;
                          }
                        | undefined;
                      let liveCatalogChange: { root: AccountRoot } | undefined;
                      // Order the two producers at send time. Neither one holds
                      // this queue while fetching a directory or reading the Guest.
                      const sendEvent = (
                        render: () => JsonValue | undefined,
                        sources: DEntryAccountPublicationSource[],
                      ) =>
                        (eventsSent = eventsSent.then(async () => {
                          if (active.aborted) return;
                          const value = render();
                          if (value !== undefined)
                            await send(
                              { type: 'item', streamId, value },
                              undefined,
                              undefined,
                              sources,
                            );
                        }));
                      const projectedModels = new Set<string>();
                      const modelHistory = new Map<string, JsonValue>();
                      const modelProjection = (
                        sessionId: string,
                        next: JsonValue,
                      ) => ({
                        type: 'projection',
                        sessionId,
                        seq: ++modelProjectionSequence,
                        changes: [
                          {
                            key: 'modelSelection',
                            val: {
                              next,
                              lastUsed: modelHistory.get(sessionId) ?? null,
                            },
                          },
                        ],
                      });
                      let refresh = Promise.resolve();
                      let catalogRefresh = Promise.resolve();
                      let childActivity = Promise.resolve();
                      const refreshFailed = async (error: unknown) => {
                        if (active.aborted) return;
                        try {
                          await sendFailure(error, true);
                        } finally {
                          streamStop.abort(error);
                        }
                      };
                      const queueRefresh = (run: () => Promise<void>) => {
                        refresh = refresh.then(run).catch(refreshFailed);
                        return refresh;
                      };
                      // Root selection reads can wait while the native event
                      // stream delivers a newer status. Order only child
                      // publications together and leave those reads outside.
                      const queueChildActivity = (
                        publish: () => Promise<void>,
                      ) => {
                        childActivity = childActivity
                          .then(publish)
                          .catch(refreshFailed);
                        return childActivity;
                      };
                      const notifyChildCatalog = (list: unknown) => {
                        void queueRefresh(() =>
                          publishSubagentActivity(
                            socket,
                            context,
                            'session/list',
                            list,
                            scope,
                            scopeId,
                            streamId,
                            delivery,
                          ),
                        );
                      };
                      const notifyChildTerminal = (frame: unknown) =>
                        queueChildActivity(() =>
                          publishSubagentActivity(
                            socket,
                            context,
                            'session/control',
                            frame,
                            scope,
                            scopeId,
                            streamId,
                            delivery,
                            'terminal-summary',
                          ),
                        );
                      const notifySchedule = () =>
                        queueRefresh(async () => {
                          // The client rechecks its schedule on this signal.
                          if (!active.aborted)
                            await send(
                              {
                                type: 'item',
                                streamId,
                                value: scheduleChanged,
                              },
                              undefined,
                              undefined,
                              [],
                            );
                        });
                      const publishModels = async (
                        sessionId = requireSelection().nativeSessionId,
                      ) => {
                        const option = native.adapter?.accountModelSelection;
                        if (
                          !option ||
                          !accountModelSelectionEnabled(
                            native.adapter,
                            sessionId,
                          )
                        )
                          return;
                        for (let attempt = 0; attempt < 2; attempt++) {
                          const { context, visible } = await muxDirectory(
                            socket,
                            active,
                            { observe: true },
                            [sessionId],
                          );
                          const root = visible.roots.find(
                            (candidate) =>
                              candidate.nativeSessionId === sessionId,
                          );
                          if (!root) return;
                          try {
                            const stored = socket.publication
                              ? await readDEntryAccountModelSelection(root)
                              : undefined;
                            const chosen = await readAccountModelSelection(
                              root,
                              option,
                              active,
                            );
                            if (
                              socket.publication &&
                              chosen &&
                              chosen.revision !== stored?.revision
                            )
                              continue;
                            await pin(context, root, active);
                            active.throwIfAborted();
                            // Missing or withdrawn choices use the current
                            // authorized catalog default in the native picker.
                            await send(
                              {
                                type: 'item',
                                streamId,
                                value: modelProjection(
                                  sessionId,
                                  chosen
                                    ? nativeAccountModel(chosen.selected)
                                    : null,
                                ),
                              },
                              undefined,
                              undefined,
                              [
                                {
                                  ...rootSource(root),
                                  ...(socket.publication && {
                                    modelSelectionRevision:
                                      stored?.revision ?? null,
                                    ...(chosen && {
                                      modelRoutes: [
                                        {
                                          connectionId: chosen.connectionId,
                                          credentialRevision:
                                            chosen.credentialRevision,
                                          provider: chosen.selected.provider,
                                          model: chosen.selected.model,
                                          efforts: [
                                            chosen.selected.reasoningEffort,
                                          ],
                                        },
                                      ],
                                    }),
                                  }),
                                },
                              ],
                            );
                            projectedModels.add(sessionId);
                            return;
                          } catch (error) {
                            if (
                              !socket.publication ||
                              (!(
                                error instanceof DEntryAccountPublicationStale
                              ) &&
                                !(
                                  error instanceof DEntryAccountModelPolicyBusy
                                ) &&
                                !(
                                  error instanceof
                                  DEntryAccountPublicationSourceDenied
                                ))
                            )
                              throw error;
                            // The Worker rejected the old projection before
                            // writing it. Re-read both the row and its policy.
                          }
                        }
                      };
                      const notifyModel = (
                        id = requireSelection().nativeSessionId,
                      ) => queueRefresh(() => publishModels(id));
                      let queuedCatalog:
                        ReturnType<typeof selectionCatalog> | undefined;
                      let deliveredCatalog:
                        ReturnType<typeof selectionCatalog> | undefined;
                      let latestWorkspaceUpdate:
                        Record<string, JsonValue> | undefined;
                      let acceptWorkspace:
                        | ((update: Record<string, JsonValue>) => void)
                        | undefined;
                      let latestSessionAdded:
                        Record<string, JsonValue> | undefined;
                      const advertisedAccess = new Set<string>();
                      let accessRevision = 0;
                      let accessSent = Promise.resolve();
                      const queueAccess = (deliver: () => Promise<boolean>) => {
                        const sent = accessSent.then(() =>
                          active.aborted ? false : deliver(),
                        );
                        accessSent = sent.then(
                          () => {},
                          () => {},
                        );
                        return sent;
                      };
                      const sendAccess = (
                        render: () => JsonValue | undefined,
                        sources: DEntryAccountPublicationSource[],
                      ) =>
                        queueAccess(async () => {
                          const value = render();
                          if (value === undefined) return false;
                          await send(
                            { type: 'item', streamId, value },
                            undefined,
                            undefined,
                            sources,
                          );
                          if (browserCancel.signal.aborted) return false;
                          if (jsonObject.parse(value).type === 'baseline')
                            advertisedAccess.clear();
                          for (const id of catalogSessions(endpoint, value))
                            advertisedAccess.add(id);
                          return true;
                        });
                      // A revoke only identifies a grant this socket has
                      // already received. It carries no data from that root.
                      const revokeAccess = (
                        targets: () => Iterable<string>,
                        current: () => boolean,
                      ) =>
                        queueAccess(async () => {
                          if (!current()) return false;
                          const ids = [...targets()].filter((id) =>
                            advertisedAccess.has(id),
                          );
                          const frames = ids.map((id) => ({
                            type: 'item' as const,
                            streamId,
                            value: {
                              type: 'remove',
                              resource: { kind: 'session', id },
                            },
                          }));
                          if (
                            socket.publication &&
                            socket.sendBatch &&
                            frames.length > 1
                          ) {
                            await socket.sendBatch(
                              frames.map((frame) => JSON.stringify(frame)),
                              browserCancel.signal,
                              [],
                              streamId,
                            );
                          } else {
                            for (const frame of frames)
                              await send(frame, undefined, undefined, []);
                          }
                          if (browserCancel.signal.aborted) return false;
                          for (const id of ids) advertisedAccess.delete(id);
                          return true;
                        });
                      const notify = (
                        catalogChanged: boolean,
                        catalogOnly = false,
                      ) => {
                        if (catalogOnly && endpoint !== '$events') return;
                        const catalog = selectionCatalog();
                        const expected = catalog.root;
                        const refreshCatalog =
                          !catalogOnly &&
                          deliveredCatalog !== catalog &&
                          queuedCatalog !== catalog;
                        if (refreshCatalog) queuedCatalog = catalog;
                        if (!refreshCatalog && !catalogChanged) return;
                        const focused = AbortSignal.any([
                          active,
                          catalog.focus,
                        ]);
                        const currentFocus = () => !focused.aborted;
                        const run = async () => {
                          if (refreshCatalog && queuedCatalog === catalog)
                            queuedCatalog = undefined;
                          const refresh =
                            refreshCatalog && deliveredCatalog !== catalog;
                          if (!refresh && !catalogChanged) return;
                          if (!currentFocus()) return;
                          const readSessionList = async () => {
                            const added = latestSessionAdded;
                            if (
                              catalog.admitted &&
                              added &&
                              Array.isArray(added.args) &&
                              catalogEventSession(added) ===
                                expected.nativeSessionId
                            )
                              return {
                                value: { items: [added.args[0]] },
                                fromEvent: added,
                              };
                            return {
                              value: (
                                await scope.invokePage(
                                  {
                                    kind: 'page',
                                    scopeId,
                                    endpoint: 'session/list',
                                    args: { _request: {} },
                                  },
                                  focused,
                                )
                              ).value,
                              fromEvent: undefined,
                            };
                          };
                          const readWorkspaceBaseline = async () => {
                            const matches = (
                              update: Record<string, JsonValue>,
                            ) => {
                              const workspace = jsonObject.parse(
                                update.workspace,
                              );
                              return (
                                workspace.workspaceId ===
                                  expected.nativeWorkspaceId &&
                                ids
                                  .parse(workspace.sessionIds)
                                  .includes(expected.nativeSessionId)
                              );
                            };
                            const update = latestWorkspaceUpdate;
                            if (catalog.admitted && update && matches(update))
                              return { value: update, update };

                            const pull = async (reading: AbortSignal) => {
                              const frames = scope.streamPage(
                                {
                                  kind: 'page',
                                  scopeId,
                                  endpoint: 'workspace/follow',
                                  args: {},
                                },
                                reading,
                              );
                              for await (const frame of frames) {
                                if (
                                  frame.scopeId !== scopeId ||
                                  jsonObject.parse(frame.value).type !==
                                    'baseline'
                                )
                                  throw denied();
                                return {
                                  value: frame.value,
                                  update: undefined,
                                };
                              }
                            };
                            if (!catalog.admitted) return pull(focused);
                            // The existing stream can get the new membership
                            // while a fresh baseline is still in flight.
                            const pushed = new Promise<{
                              value: Record<string, JsonValue>;
                              update: Record<string, JsonValue>;
                            }>((resolve) => {
                              acceptWorkspace = (update) => {
                                if (currentFocus() && matches(update))
                                  resolve({ value: update, update });
                              };
                            });
                            const stopPull = new AbortController();
                            try {
                              return await Promise.race([
                                pull(
                                  AbortSignal.any([focused, stopPull.signal]),
                                ),
                                pushed,
                              ]);
                            } finally {
                              acceptWorkspace = undefined;
                              stopPull.abort();
                            }
                          };
                          const catalogAtRead = liveCatalogChange;
                          const [view, sessionList, workspaceBaseline] =
                            await Promise.all([
                              catalog.read(),
                              refresh &&
                              catalog.admitted &&
                              endpoint === '$events'
                                ? readSessionList()
                                : undefined,
                              refresh &&
                              catalog.admitted &&
                              endpoint === 'workspace/follow'
                                ? readWorkspaceBaseline()
                                : undefined,
                            ]);
                          if (!currentFocus()) return;
                          const { context, visible: current } = view;
                          const publish = async (
                            render: () => JsonValue | undefined,
                            sources = [rootSource(expected)],
                          ) => {
                            if (!currentFocus()) return false;
                            // Recheck the selected root after the native read.
                            await pin(context, expected, focused);
                            if (!currentFocus()) return false;
                            if (endpoint === '$events') {
                              await sendEvent(
                                () => (currentFocus() ? render() : undefined),
                                sources,
                              );
                            } else if (endpoint === 'remoteAccess/follow') {
                              return sendAccess(
                                () => (currentFocus() ? render() : undefined),
                                sources,
                              );
                            } else {
                              const value = render();
                              if (value === undefined) return false;
                              await send(
                                { type: 'item', streamId, value },
                                undefined,
                                undefined,
                                sources,
                              );
                            }
                            return !browserCancel.signal.aborted;
                          };
                          if (endpoint === '$events') {
                            if (
                              !current.roots.some(
                                (root) =>
                                  root.nativeSessionId ===
                                  expected.nativeSessionId,
                              )
                            )
                              return;
                            if (refresh) {
                              const started =
                                sessionList === undefined
                                  ? liveCatalogChange
                                  : catalogAtRead;
                              const { value, fromEvent } =
                                sessionList ?? (await readSessionList());
                              const list = jsonObject.parse(
                                projectAccountCatalog(
                                  'session/list',
                                  value,
                                  current,
                                ),
                              );
                              const row = jsonRows
                                .parse(list.items)
                                .find(
                                  (row) =>
                                    row.sessionId === expected.nativeSessionId,
                                );
                              if (row)
                                await publish(() => {
                                  if (
                                    fromEvent &&
                                    fromEvent !== latestSessionAdded
                                  ) {
                                    notify(false);
                                    return;
                                  }
                                  if (
                                    liveCatalogChange !== started &&
                                    liveCatalogChange?.root === expected
                                  )
                                    return;
                                  const status =
                                    liveStatus?.root === expected
                                      ? liveStatus
                                      : undefined;
                                  deliveredCatalog = catalog;
                                  return {
                                    type: 'emit',
                                    event: 'api-session/added',
                                    args: [
                                      status
                                        ? {
                                            ...row,
                                            running: status.running,
                                            agentAvailable: true,
                                            blank:
                                              !status.started &&
                                              row.blank === true,
                                          }
                                        : row,
                                    ],
                                  };
                                });
                              if (
                                socket.publication &&
                                !fromEvent &&
                                currentFocus()
                              )
                                await publishSubagentActivity(
                                  socket,
                                  context,
                                  'session/list',
                                  value,
                                  scope,
                                  scopeId,
                                  streamId,
                                  focused,
                                );
                            }
                            // rc.2 caches the catalog per Host generation. Its
                            // standard adapter event refreshes a changed view.
                            if (catalogChanged)
                              await publish(() => ({
                                type: 'emit',
                                event: 'llm/adapters-updated',
                                args: [],
                              }));
                          } else if (
                            refresh &&
                            endpoint === 'remoteAccess/follow'
                          ) {
                            // Re-open the native snapshot for the newly
                            // authorized root while the directory catches up.
                            const observedRevision = accessRevision;
                            const snapshotCurrent = () =>
                              currentFocus() &&
                              observedRevision === accessRevision &&
                              selectionCatalog() === catalog;
                            const view = scope.streamPage(
                              { kind: 'page', scopeId, endpoint, args: {} },
                              focused,
                            );
                            for await (const item of view) {
                              const baseline = jsonObject.parse(
                                projectAccountCatalog(
                                  endpoint,
                                  item.value,
                                  current,
                                ),
                              );
                              if (
                                item.scopeId !== scopeId ||
                                baseline.type !== 'baseline'
                              )
                                throw denied();
                              if (!snapshotCurrent()) break;
                              const ids = catalogSessions(endpoint, baseline);
                              const visible = new Set(ids);
                              await revokeAccess(
                                () =>
                                  [...advertisedAccess].filter(
                                    (id) => !visible.has(id),
                                  ),
                                snapshotCurrent,
                              );
                              if (!snapshotCurrent()) break;
                              const roots = new Map(
                                current.roots.map((root) => [
                                  root.nativeSessionId,
                                  root,
                                ]),
                              );
                              const grants = jsonRows
                                .parse(baseline.grants)
                                .flatMap((grant) => {
                                  const resource = jsonObject.parse(
                                    grant.resource,
                                  );
                                  const root =
                                    resource.kind === 'session' &&
                                    typeof resource.id === 'string'
                                      ? roots.get(resource.id)
                                      : undefined;
                                  return root ? [{ grant, root }] : [];
                                });
                              const restored = await queueAccess(async () => {
                                if (!snapshotCurrent()) return false;
                                const additions = grants.filter(
                                  ({ root }) =>
                                    !advertisedAccess.has(root.nativeSessionId),
                                );
                                if (!additions.length) return true;
                                if (!socket.publication) {
                                  await pin(context, expected, active);
                                  if (!snapshotCurrent()) return false;
                                }
                                const frames = additions.map(({ grant }) => ({
                                  type: 'item' as const,
                                  streamId,
                                  value: { type: 'upsert', grant },
                                }));
                                const sources = additions.map(({ root }) =>
                                  rootSource(root),
                                );
                                if (frames.length > 1 && socket.sendBatch) {
                                  await socket.sendBatch(
                                    frames.map((frame) =>
                                      JSON.stringify(frame),
                                    ),
                                    browserCancel.signal,
                                    sources,
                                    streamId,
                                  );
                                } else {
                                  for (const [index, frame] of frames.entries())
                                    await send(frame, undefined, undefined, [
                                      sources[index]!,
                                    ]);
                                }
                                if (browserCancel.signal.aborted) return false;
                                for (const { root } of additions)
                                  advertisedAccess.add(root.nativeSessionId);
                                return true;
                              }).catch((error: unknown) => {
                                if (!snapshotCurrent()) return false;
                                throw error;
                              });
                              if (restored) deliveredCatalog = catalog;
                              break;
                            }
                            if (currentFocus() && !snapshotCurrent())
                              notify(false);
                          } else if (refresh) {
                            const item =
                              workspaceBaseline ??
                              (await readWorkspaceBaseline());
                            if (item) {
                              const projected = projectAccountCatalog(
                                'workspace/follow',
                                item.value,
                                current,
                              );
                              if (projected === undefined) return;
                              const value = jsonObject.parse(projected);
                              const workspace =
                                value.type === 'upsert'
                                  ? jsonObject.parse(value.workspace)
                                  : value.type === 'baseline'
                                    ? jsonRows
                                        .parse(
                                          jsonObject.parse(value.value).items,
                                        )
                                        .find(
                                          (row) =>
                                            row.workspaceId ===
                                            expected.nativeWorkspaceId,
                                        )
                                    : undefined;
                              if (!workspace) return;
                              const frame = {
                                type: 'upsert',
                                workspace,
                              } as const;
                              const sent = await publish(
                                () => {
                                  if (
                                    item.update &&
                                    item.update !== latestWorkspaceUpdate
                                  ) {
                                    notify(false);
                                    return;
                                  }
                                  return frame;
                                },
                                workspacePublicationSources(
                                  frame,
                                  current.roots,
                                ),
                              );
                              // The authorized Workspace can arrive before
                              // it contains the new root. A later focus receipt
                              // can retry that native pull using the same SQL view.
                              if (
                                sent &&
                                ids
                                  .parse(workspace.sessionIds)
                                  .includes(expected.nativeSessionId)
                              )
                                deliveredCatalog = catalog;
                            }
                          }
                        };
                        // Foreground catalog reads can run while schedule
                        // and background child refreshes are still pending.
                        catalogRefresh = catalogRefresh
                          .then(() =>
                            run().catch((error: unknown) => {
                              if (currentFocus()) throw error;
                            }),
                          )
                          .catch(refreshFailed);
                      };
                      try {
                        for await (const item of stream) {
                          if (
                            item.scopeId !== scopeId ||
                            !isRemoteJsonValue(item.value)
                          )
                            throw denied();
                          if (endpoint === 'workspace/follow') {
                            const frame = jsonObject.parse(item.value);
                            latestWorkspaceUpdate =
                              frame.type === 'upsert' ? frame : undefined;
                            if (latestWorkspaceUpdate)
                              acceptWorkspace?.(latestWorkspaceUpdate);
                          } else if (endpoint === '$events') {
                            const frame = jsonObject.parse(item.value);
                            if (frame.event === 'api-session/added')
                              latestSessionAdded = frame;
                            else if (
                              latestSessionAdded &&
                              catalogEventSession(frame) ===
                                catalogEventSession(latestSessionAdded)
                            )
                              latestSessionAdded = undefined;
                          }
                          const accessCatalog =
                            endpoint === 'remoteAccess/follow' &&
                            selection &&
                            !selectionObservers.has(notify)
                              ? selectionCatalog()
                              : undefined;
                          if (endpoint === 'remoteAccess/follow') {
                            accessRevision++;
                            if (
                              jsonObject.parse(item.value).type === 'remove'
                            ) {
                              const ids = catalogSessions(endpoint, item.value);
                              if (ids.length) {
                                await revokeAccess(
                                  () => ids,
                                  () => !active.aborted,
                                );
                                continue;
                              }
                            }
                          }
                          const current =
                            authority || socket.publication
                              ? context
                              : await socket.current(active, { observe: true });
                          const sealed =
                            socket.publication && !follow
                              ? publishedCatalog(endpoint, item.value)
                              : undefined;
                          let value: JsonValue | undefined;
                          const confirm =
                            'confirmDelivery' in stream
                              ? stream.confirmDelivery
                              : undefined;
                          if (authority) {
                            if (!confirm) throw denied();
                            value = z.json().parse(item.value);
                            await authority.deliver(async (guard) => {
                              // A frame can wait on the Guest transport even
                              // when the Worker did not see a buffered item.
                              const validUntil = await confirm(true);
                              if (validUntil === undefined)
                                throw Error(
                                  'D_ENTRY_GUEST_FOLLOW_PROOF_MISSING',
                                );
                              await send(
                                { type: 'item', streamId, value },
                                () => {
                                  if (performance.now() >= validUntil)
                                    throw new FollowAuthorityPending();
                                  guard(true);
                                },
                                checked?.resource.teamSource && teamThreadId
                                  ? (write) =>
                                      withLinkedAbortSignal(
                                        [
                                          delivery,
                                          browserCancel.signal,
                                          checked.resource.teamSource!,
                                        ],
                                        (active) =>
                                          publishTeamHistory(
                                            native.host,
                                            context,
                                            checked.resource,
                                            teamThreadId,
                                            active,
                                            write,
                                          ),
                                      )
                                  : undefined,
                              );
                            }, delivery);
                          } else if (pinnedFollow) {
                            if (!socket.sendPinned) throw denied();
                            const pinned = z
                              .strictObject({
                                allriceFollowFrame: UuidSchema,
                              })
                              .parse(item.value);
                            const claimPinned = async (signal: AbortSignal) => {
                              using holding = createLinkedAbortSignal([
                                signal,
                                delivery,
                              ]);
                              const assertHolding = () => {
                                if (!holding.signal.aborted) return;
                                const failed =
                                  'failed' in stream
                                    ? stream.failed
                                    : undefined;
                                if (
                                  failed?.aborted &&
                                  holding.signal.reason === failed.reason
                                ) {
                                  const failure = pageRemoteFailure(
                                    failed.reason,
                                  );
                                  // This signal is owned by the scoped Guest parser,
                                  // which exposes a plain validated error frame.
                                  throw Object.assign(
                                    Error(failure.message),
                                    failure,
                                    {
                                      isDSHRemoteError: true as const,
                                    },
                                  );
                                }
                                holding.signal.throwIfAborted();
                              };
                              assertHolding();
                              const started = performance.now();
                              const receipt = await scope
                                .invokePage(
                                  {
                                    kind: 'page',
                                    scopeId,
                                    endpoint: 'allrice/follow-publication',
                                    args: {
                                      followId: followId!,
                                      frameId: pinned.allriceFollowFrame,
                                    },
                                  },
                                  holding.signal,
                                )
                                .catch((error: unknown) => {
                                  assertHolding();
                                  throw error;
                                });
                              assertHolding();
                              if (
                                receipt.endpoint !==
                                  'allrice/follow-publication' ||
                                receipt.attachments.length
                              )
                                throw denied();
                              const issued = z
                                .strictObject({
                                  observedMs: z
                                    .int()
                                    .nonnegative()
                                    .max(accountPublicationClaimMaxMs)
                                    .default(0),
                                  validForMs: z
                                    .int()
                                    .positive()
                                    .max(accountPublicationPinMaxMs),
                                  value: z.json(),
                                  history:
                                    DEntryModelDisclosureSchema.optional(),
                                })
                                .parse(receipt.value);
                              value = issued.value;
                              return {
                                // Guest work is downstream of this send. Add
                                // only the duration the Guest actually observed.
                                deadline:
                                  started +
                                  issued.observedMs +
                                  issued.validForMs,
                                observedMs: issued.observedMs,
                                validForMs: issued.validForMs,
                                ...(issued.history && {
                                  modelDisclosure: issued.history,
                                }),
                                frame: JSON.stringify({
                                  type: 'item',
                                  streamId,
                                  value,
                                }),
                              };
                            };
                            if (teamPublication) {
                              if (!socket.sendPinnedDelegation) throw denied();
                              await socket
                                .sendPinnedDelegation(
                                  source,
                                  browserCancel.signal,
                                  claimPinned,
                                  {
                                    delegation: teamPublication.delegation,
                                    ...(teamPublication.delegationTeam && {
                                      delegationTeam:
                                        teamPublication.delegationTeam,
                                    }),
                                  },
                                  streamId,
                                )
                                .catch((error: unknown) => {
                                  if (!browserCancel.signal.aborted)
                                    throw error;
                                });
                            } else {
                              await socket
                                .sendPinned(
                                  source,
                                  browserCancel.signal,
                                  claimPinned,
                                  streamId,
                                  ordinaryRootFollow
                                    ? 'root-follow'
                                    : undefined,
                                )
                                .catch((error: unknown) => {
                                  if (!browserCancel.signal.aborted)
                                    throw error;
                                });
                            }
                          } else {
                            value = await projectNativeStreamItem(
                              current,
                              endpoint,
                              item.value,
                              active,
                              sealed,
                              'checkedModelBaseline' in item &&
                                item.checkedModelBaseline === true,
                            );
                            if (
                              value === undefined &&
                              (endpoint === '$events' ||
                                endpoint === 'session/control')
                            ) {
                              if (
                                endpoint === 'session/control' &&
                                deliverChildTerminal &&
                                nativeSettledTimingFrame.safeParse(item.value)
                                  .success
                              ) {
                                await deliverChildTerminal(item.value);
                              } else {
                                const publishChild = () =>
                                  publishSubagentActivity(
                                    socket,
                                    current,
                                    endpoint,
                                    item.value,
                                    scope,
                                    scopeId,
                                    streamId,
                                    delivery,
                                  );
                                if (
                                  socket.publication &&
                                  endpoint === '$events'
                                )
                                  await queueChildActivity(publishChild);
                                else await publishChild();
                              }
                            }
                          }
                          active.throwIfAborted();
                          const modelDisclosure =
                            value !== undefined &&
                            'modelDisclosure' in item &&
                            item.modelDisclosure !== undefined
                              ? DEntryModelDisclosureSchema.parse(
                                  item.modelDisclosure,
                                )
                              : undefined;
                          if (
                            value !== undefined &&
                            (!modelDisclosure ||
                              !sealed ||
                              sealed.roots.some(
                                ({ nativeSessionId }) =>
                                  nativeSessionId ===
                                  modelDisclosure.sourceNativeSessionId,
                              ))
                          ) {
                            let modelBaseline = false;
                            if (
                              endpoint === 'session/control' &&
                              native.adapter?.accountModelSelection
                            ) {
                              const frame = jsonObject.parse(value);
                              modelBaseline = frame.type === 'baseline';
                              if (modelBaseline) {
                                const { projections } = jsonObject.parse(
                                  frame.value,
                                );
                                for (const [id, snapshot] of Object.entries(
                                  jsonObject.parse(projections),
                                )) {
                                  const { modelSelection } = jsonObject.parse(
                                    jsonObject.parse(snapshot).values,
                                  );
                                  if (modelSelection !== undefined)
                                    modelHistory.set(
                                      id,
                                      jsonObject.parse(modelSelection)
                                        .lastUsed ?? null,
                                    );
                                }
                              } else if (
                                frame.type === 'projection' &&
                                typeof frame.sessionId === 'string'
                              ) {
                                const changes = dEntryProjectionChanges.parse(
                                  frame.changes,
                                );
                                const model = changes.find(
                                  ({ key }) => key === 'modelSelection',
                                );
                                if (model) {
                                  modelHistory.set(
                                    frame.sessionId,
                                    model.val === null
                                      ? null
                                      : (jsonObject.parse(model.val).lastUsed ??
                                          null),
                                  );
                                  if (projectedModels.has(frame.sessionId)) {
                                    await notifyModel(frame.sessionId);
                                    if (
                                      frame.sessionId ===
                                      selection?.nativeSessionId
                                    )
                                      for (const notify of selectionObservers)
                                        notify(true, true);
                                    const rest = changes.filter(
                                      ({ key }) => key !== 'modelSelection',
                                    );
                                    if (!rest.length) continue;
                                    value = { ...frame, changes: rest };
                                  }
                                }
                              }
                            }
                            if (!authority && !pinnedFollow) {
                              const sources = !sealed
                                ? source
                                : endpoint === 'workspace/follow'
                                  ? workspacePublicationSources(
                                      value,
                                      sealed.roots,
                                    )
                                  : endpoint === 'session/control' &&
                                      modelDisclosure
                                    ? sealed.roots
                                        .filter(
                                          ({ nativeSessionId }) =>
                                            nativeSessionId ===
                                            modelDisclosure.sourceNativeSessionId,
                                        )
                                        .map(rootSource)
                                    : sealed.roots.map(rootSource);
                              if (endpoint === '$events') {
                                const event = jsonObject.parse(value);
                                const root = selection;
                                const selectedEvent =
                                  root &&
                                  catalogEventSession(event) ===
                                    root.nativeSessionId;
                                await sendEvent(() => {
                                  if (
                                    root &&
                                    selectedEvent &&
                                    event.event === 'api-session/status'
                                  ) {
                                    const status = nativeStatusArgs.safeParse(
                                      event.args,
                                    ).data;
                                    if (status)
                                      liveStatus = {
                                        root,
                                        running: status[1],
                                        started:
                                          status[1] ||
                                          (liveStatus?.root === root &&
                                            liveStatus.started),
                                      };
                                  } else if (
                                    root &&
                                    selectedEvent &&
                                    (event.event === 'api-session/added' ||
                                      event.event === 'api-session/removed')
                                  ) {
                                    liveStatus = undefined;
                                    liveCatalogChange = { root };
                                  }
                                  return value;
                                }, sources);
                                if (
                                  socket.publication &&
                                  event.type === 'ready'
                                ) {
                                  childCatalogObservers.add(notifyChildCatalog);
                                  deliverChildTerminal = notifyChildTerminal;
                                  // List can finish before this stream opens
                                  // on reconnect. Recover the opening cut here.
                                  if (root)
                                    void queueRefresh(async () => {
                                      const catalog = await scope
                                        .invokePage(
                                          {
                                            kind: 'page',
                                            scopeId,
                                            endpoint: 'session/list',
                                            args: { _request: {} },
                                          },
                                          delivery,
                                        )
                                        .catch((error: unknown) => {
                                          delivery.throwIfAborted();
                                          const code =
                                            remoteErrorOf(error)?.code;
                                          if (
                                            code &&
                                            code !== 'gateway/internal'
                                          )
                                            throw error;
                                          console.warn(
                                            'Subagent publication opening catalog unavailable',
                                          );
                                        });
                                      if (!catalog) return;
                                      await queueChildActivity(() =>
                                        publishSubagentActivity(
                                          socket,
                                          context,
                                          'session/list',
                                          catalog.value,
                                          scope,
                                          scopeId,
                                          streamId,
                                          delivery,
                                          'restore-catalog',
                                        ),
                                      );
                                    });
                                }
                              } else if (endpoint === 'remoteAccess/follow') {
                                await sendAccess(() => value, sources);
                              } else {
                                await send(
                                  {
                                    type: 'item',
                                    streamId,
                                    value:
                                      modelDisclosure && !socket.publication
                                        ? projectDEntryModelHistory(
                                            value,
                                            modelDisclosure,
                                            modelDisclosure.proofs.map(
                                              () => false,
                                            ),
                                          )
                                        : value,
                                  },
                                  undefined,
                                  undefined,
                                  sources,
                                  undefined,
                                  socket.publication
                                    ? modelDisclosure
                                    : undefined,
                                );
                              }
                            }
                            if (
                              endpoint === '$events' &&
                              native.adapter?.accountModelSelection
                            ) {
                              const frame = jsonObject.parse(value);
                              const id = selection?.nativeSessionId;
                              // rc.2 can reuse the last model projection when
                              // consecutive turns use the same fallback route.
                              if (
                                id &&
                                frame.event === 'api-session/status' &&
                                Array.isArray(frame.args) &&
                                frame.args[0] === id &&
                                frame.args[1] === true
                              ) {
                                publishModelChange(id, false);
                                notify(true, true);
                              }
                            }
                            if (
                              sealed &&
                              endpoint === 'session/control' &&
                              jsonObject.parse(value).type === 'baseline'
                            )
                              await publishSubagentActivity(
                                socket,
                                current,
                                endpoint,
                                item.value,
                                scope,
                                scopeId,
                                streamId,
                                delivery,
                              );
                            if (modelBaseline) {
                              localModelObservers.add(notifyModel);
                              const observers =
                                modelObservers.get(modelOwner) ?? new Set();
                              observers.add(notifyModel);
                              modelObservers.set(modelOwner, observers);
                              await notifyModel();
                            }
                            if (endpoint === '$events') {
                              scheduleObservers.add(notifySchedule);
                            }
                            if (
                              endpoint === '$events' ||
                              endpoint === 'remoteAccess/follow' ||
                              endpoint === 'workspace/follow'
                            ) {
                              const first = !selectionObservers.has(notify);
                              selectionObservers.add(notify);
                              if (endpoint === 'remoteAccess/follow') {
                                accessObservers.add(notify);
                                if (
                                  first &&
                                  selection &&
                                  selectionCatalog() !== accessCatalog
                                )
                                  notify(false);
                              }
                            }
                            if (
                              (endpoint === 'session/control' || follow) &&
                              !teamPublication &&
                              !checked?.resource.parentNativeSessionId
                            ) {
                              let titles: string[];
                              if (follow) {
                                const title = snapshotTitleTarget(value);
                                titles = title === undefined ? [] : [title];
                              } else {
                                // Redacted baseline titles still wake a fresh
                                // title read for the permitted native roots.
                                const visibleIds = new Set(
                                  catalogSessions(endpoint, value),
                                );
                                titles = controlTitleTargets(item.value).filter(
                                  (id) => visibleIds.has(id),
                                );
                              }
                              if (titles.length)
                                queueTitles(titleReader, titles, titleJoins);
                            }
                          }
                        }
                      } finally {
                        scheduleObservers.delete(notifySchedule);
                        childCatalogObservers.delete(notifyChildCatalog);
                        if (deliverChildTerminal === notifyChildTerminal)
                          deliverChildTerminal = undefined;
                        selectionObservers.delete(notify);
                        accessObservers.delete(notify);
                        localModelObservers.delete(notifyModel);
                        const observers = modelObservers.get(modelOwner);
                        observers?.delete(notifyModel);
                        if (observers?.size === 0)
                          modelObservers.delete(modelOwner);
                        await Promise.all([
                          refresh,
                          catalogRefresh,
                          childActivity,
                        ]);
                      }
                      if (!socket.publication)
                        await socket.current(active, { observe: true });
                      active.throwIfAborted();
                      const end = { type: 'end' as const, streamId };
                      await send(
                        end,
                        undefined,
                        undefined,
                        // The shared native catalog terminal carries no root
                        // bytes. A withdrawn original selection cannot block
                        // the account's other still-authorized streams.
                        teamPublication || (socket.publication && !follow)
                          ? []
                          : source,
                      );
                      if (titleJoins.size && !delivery.aborted)
                        await waitForDEntryAccountRead(
                          Promise.all(titleJoins),
                          delivery,
                        ).catch((error: unknown) => {
                          if (!delivery.aborted) throw error;
                        });
                    },
                    socket.publication,
                  ).finally(() => (authority ? authority.close() : undefined));
                })()
                  .catch(async (error: unknown) => {
                    if (
                      !child.aborted ||
                      (record.reportLoss && !signal.aborted)
                    )
                      await sendFailure(error, true);
                    else await sendFailure(error, false);
                  })
                  .finally(async () => {
                    record.inputReady?.reject(
                      streamStop.signal.reason ?? denied(),
                    );
                    streamStop.abort();
                    childLink.dispose();
                    await record.uplink?.join();
                  });
                record.joined = joined;
                streams.set(streamId, record);
                const release = () => {
                  if (!streams.delete(streamId) || signal.aborted) return;
                  const acknowledgment = sendSeatReceipt({
                    type: 'stream-released',
                    streamId,
                  })
                    .catch((error: unknown) => {
                      if (!signal.aborted) stop.abort(error);
                    })
                    .finally(() => releaseFrames.delete(acknowledgment));
                  releaseFrames.add(acknowledgment);
                };
                void joined.then(release, (error: unknown) => {
                  stop.abort(error);
                  release();
                });
              }
            } finally {
              stop.abort();
              await Promise.allSettled(
                [...streams.values()]
                  .map(({ joined }) => joined)
                  .concat([...releaseFrames]),
              );
            }
            signal.throwIfAborted();
          })(),
        ),
    };
  };
}
