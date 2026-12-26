import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AccountAuthorityLeaseBusy,
  awaitAccountAuthorityRead,
} from '../../d-entry/account-stream-authority.js';
import {
  lockAccountSchedule,
  lockAccountSchedules,
} from '../../native-web/production-account-schedules.js';
import {
  boundBusinessFirstWrite,
  type BusinessTransaction,
} from '../production-dentry-business.js';
import { createProductionAccountModel } from '../production-account-model.js';
import { createProductionAccountSearchAuthority } from './account-search-authority.js';
import {
  inheritPlatformTitleModel,
  readAccountModelAuthority,
  resolveAccountModelRoute,
} from '../../native-web/account-model-selection.js';
import { hasDraftSkillInvocations } from '../../native-web/account-capabilities/skill-history.js';
import type { NativeWebModelAdapter } from '../../native-web/launch.js';
import { createProductionFileMentionContext } from './file-mentions.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SessionId } from '@deepseek-ai/dsh-session';
import { setTimeout as wait } from 'node:timers/promises';
import {
  sameDEntryIdentity,
  type RequestContext,
  type StoragePort,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  getDEntryNativeRootPin,
  getDEntryScheduledRootPin,
  withDEntryScheduledRootAuthority,
  getDatabase,
  watchDEntryNativeRosterAuthority,
  requireCurrentPlatformAdmin,
  requireDEntryNativeIdentity,
  readDEntryNativeExecution,
  readDEntryLoginDispatchDeadline,
  requireCurrentWorkspaceWriteAuthority,
  readAdmittedSteers,
  withDatabaseShortRead,
} from '@allrice/database';
import { EgressError, type ManagedHostService } from '@allrice/egress-gateway';
import {
  ModelGatewayError,
  sameModelRoute,
  type ModelCallBinding,
  type ModelGatewayAuthority,
} from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmError,
  sameVmBinding,
  type PersonVmBinding,
} from '@allrice/person-vm';
import {
  currentDEntryNativeOwner,
  dEntryNativeOwnerPort,
  resolveDEntryNativeResource,
} from '../../d-entry/native-owner.js';
import type {
  NativeModelAttemptKind,
  NativeScheduledMessage,
} from '../../native-web/owner.js';
import {
  assertOwnerSchedule,
  scheduledRunId,
} from '../production-scheduled-model.js';
import {
  deferredPromptFact,
  waitForPromptFact,
  type NativePromptOccurrence,
  type NativeRequestObservation,
  type NativeToolObservation,
} from '../../native-web/prompt-observation.js';
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types';
import type { ProductionNativeModelExecution } from '../production-sources.js';
import {
  prepareVocationalAdmission,
  vocationalToolUnavailable,
  vocationalTools,
} from '../production-vocational-tools.js';
import {
  reconcileNativeDeliveries,
  reconcileNativeRunTerminals,
  reconcileRetiredNativeGoalRuns,
} from '../production-native-run-reconciliation.js';
import {
  recordNativeExecutionTool,
  recoverNativeMemoryRun,
} from '../production-native-execution-evidence.js';
import { createTurnDelivery } from './delivery.js';
import { nativeModelPinTiming } from '../../native-web/startup-diagnostic.js';
import {
  assertAccountExecutionInTransaction,
  assertAccountExecutionProjection,
  assertPersistedExecution,
  persistExecution,
  readAccountExecutionProjection,
} from './execution-record.js';
import { createTurnMemoryContext } from './memory-context.js';
import { createTurnImageReader } from './image-context.js';
import {
  promptKey,
  nativeRunExecutionIds,
  readNativePromptContributors,
} from './prompt-ownership.js';
import {
  bindMaterialReferenceLogins,
  createTurnReferenceContext,
} from './reference-context.js';
import {
  readSelection,
  logModelReferenceFailure,
  reject,
  type ModelReferenceStage,
} from './reference-request.js';
import { createTurnSearchServices } from './search.js';
import {
  createProductionAccountMaterialsProjectAuthority,
  createTurnMaterialsProjectProxyServices,
} from '../../science/materials-project-proxy.js';
import {
  createManagedStream,
  proveManagedAttempt,
  type ManagedStreamSelection,
  type PreparedManagedStream,
  type ResolveManagedStream,
} from './managed-stream.js';
import type {
  AccountChildWitness,
  NativeModelAccountAttribution,
  NativeModelSelection,
  NativeTurnCall,
  PromptOwner,
  SelectedPrompt,
  ToolReceipts,
} from './types.js';

type Installed = Awaited<
  ReturnType<ProductionNativeModelExecution['attach']>
> & {
  accountWebSearchEnabled: boolean;
  assertCall: ModelGatewayAuthority['assertCall'];
  assertPreparedInput: NonNullable<
    ModelGatewayAuthority['assertPreparedInput']
  >;
  hasAccountAttribution(call: ModelCallBinding): boolean;
  requiresCompleteModelRequest(call: ModelCallBinding): boolean;
  recordsPersonalMemory: NonNullable<
    ModelGatewayAuthority['recordsPersonalMemory']
  >;
  teamModelDispatchGuard: NonNullable<
    ProductionNativeModelExecution['authority']['teamModelDispatchGuard']
  >;
  lockAccountExecution: NonNullable<
    ProductionNativeModelExecution['authority']['lockAccountExecution']
  >;
  withScheduledDispatch: NonNullable<
    ModelGatewayAuthority['withScheduledDispatch']
  >;
  withFirstWritePreparation: NonNullable<
    ModelGatewayAuthority['withFirstWritePreparation']
  >;
  withGoalDispatch: NonNullable<ModelGatewayAuthority['withGoalDispatch']>;
  deliverySignal(call: ModelCallBinding): AbortSignal;
  openDelivery: NonNullable<ModelGatewayAuthority['openDelivery']>;
  assertDeliveryObserved(
    call: ModelCallBinding,
    signal: AbortSignal,
  ): Promise<void>;
  confirmStopped(ownerId: string, signal: AbortSignal): Promise<string>;
};

type ResolvedModelReference = Awaited<
  ReturnType<NonNullable<ManagedHostService['resolve']>>
>;

const rejectScheduleEgress = (error: unknown): never => {
  if (
    (error instanceof ModelGatewayError &&
      error.code === 'AUTHORIZATION_DENIED') ||
    (error instanceof DataAccessError && error.code === 'authorization_denied')
  )
    throw new EgressError('DENIED');
  throw error;
};

/** Share the contributing login rows through the socket write. Anchor
 * deadlines before the SQL round trip, as for the primary login. */
export async function lockSteerDispatchLogins(
  tx: BusinessTransaction,
  personId: string,
  ids: string[],
) {
  const before = performance.now();
  const rows = await tx<{ remaining_ms: number }[]>`
    select floor(extract(epoch from (expires_at-clock_timestamp())) * 1000)::float8 as remaining_ms
    from allrice_sessions
    where id=any(${ids}::uuid[]) and user_id=${personId} and revoked_at is null
    order by id for share nowait`;
  if (rows.length !== ids.length) return reject();
  const deadline =
    before + Math.min(...rows.map(({ remaining_ms }) => remaining_ms));
  const assertCurrent = () => {
    if (!Number.isFinite(deadline) || performance.now() >= deadline)
      return reject();
  };
  assertCurrent();
  return assertCurrent;
}

async function withSteerLoginGuard(
  entry: NativeTurnCall,
  tx: BusinessTransaction,
  active: AbortSignal,
  assertPrimary: void | (() => void),
) {
  const extra = entry.prompts.slice(1);
  if (!extra.length) return assertPrimary;
  const source = entry.account?.vocationalSource;
  const { identity } = entry.scope;
  if (!source || entry.call.context.sessionId !== source.loginSessionId)
    return reject();
  // This is the same exact A4 claim verified by account admission. Take no
  // wait on an already-held writer transaction, including legacy carriers.
  const [task] = await tx<{ input: Record<string, unknown> }[]>`
    select input from allrice_d_entry_task_queue
    where id=${source.taskId} and claim_id=${source.taskClaimId}
      and claim_generation=${source.generation} and state='running' and source='prompt'
      and person_id=${identity.personId} and organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and native_session_id=${entry.call.native.rootSessionId}
      and login_session_id=${source.loginSessionId}
    for share nowait`;
  if (!task) return reject();
  const admitted = readAdmittedSteers(task.input);
  const ids = new Set([source.loginSessionId]);
  for (const { requestId, scopeId } of extra) {
    const match = admitted.find(
      (row) => row.requestId === requestId && row.scopeId === scopeId,
    );
    if (!match) return reject();
    ids.add(match.loginSessionId);
  }
  active.throwIfAborted();
  if (ids.size === 1) return assertPrimary;
  const assertSteers = await lockSteerDispatchLogins(tx, identity.personId, [
    ...ids,
  ]);
  return () => {
    assertPrimary?.();
    assertSteers();
  };
}

export function createProductionNativeModelExecution(
  deliveryStorage?: StoragePort,
  account?: NativeModelAccountAttribution,
  vocational?: { workerId: string; storageRoot: string },
): ProductionNativeModelExecution & {
  prepareGuestModelAdapter(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<NativeWebModelAdapter>;
  accountWebSearchEnabled(): boolean;
} {
  let guestModelAdapter:
    | ((
        binding: PersonVmBinding,
        signal: AbortSignal,
      ) => Promise<NativeWebModelAdapter>)
    | undefined;
  let installed: Installed | undefined;
  const interactiveRoot = account?.interactiveRoot ?? getDEntryNativeRootPin;
  const scheduledRoot = account?.scheduledRoot ?? getDEntryScheduledRootPin;

  return {
    accountWebSearchEnabled: () => installed?.accountWebSearchEnabled ?? false,
    prepareGuestModelAdapter(binding, signal) {
      if (!installed || !guestModelAdapter) return reject();
      return guestModelAdapter(binding, signal);
    },
    authority: {
      assertPreparedInput(call, input) {
        if (!installed) return reject();
        installed.assertPreparedInput(call, input);
      },
      hasAccountAttribution(call) {
        return installed?.hasAccountAttribution(call) ?? false;
      },
      requiresCompleteModelRequest(call) {
        return installed?.requiresCompleteModelRequest(call) ?? false;
      },
      recordsPersonalMemory(call) {
        return installed?.recordsPersonalMemory(call) ?? false;
      },
      lockAccountExecution(call, signal, transaction, readLockedPrincipal) {
        if (!installed) return reject();
        return installed.lockAccountExecution(
          call,
          signal,
          transaction,
          readLockedPrincipal,
        );
      },
      teamModelDispatchGuard(call, signal) {
        if (!installed) return reject();
        return installed.teamModelDispatchGuard(call, signal);
      },
      async assertCall(call, signal) {
        if (!installed) return reject();
        await installed.assertCall(call, signal);
      },
      async withFirstWritePreparation(call, signal, send, checkpoint) {
        if (!installed) return reject();
        return installed.withFirstWritePreparation(
          call,
          signal,
          send,
          checkpoint,
        );
      },
      async withScheduledDispatch(call, signal, dispatch, transaction) {
        if (!installed) return reject();
        await installed.withScheduledDispatch(
          call,
          signal,
          dispatch,
          transaction,
        );
      },
      async withGoalDispatch(call, signal, dispatch) {
        if (!installed) return reject();
        await installed.withGoalDispatch(call, signal, dispatch);
      },
      deliverySignal(call) {
        if (!installed) return reject();
        return installed.deliverySignal(call);
      },
      openDelivery(call, lifetime) {
        if (!installed) return reject();
        return installed.openDelivery(call, lifetime);
      },
      async assertDeliveryObserved(call, signal) {
        if (!installed) return reject();
        await installed.assertDeliveryObserved(call, signal);
      },
      async authorizeUsage(context, signal) {
        signal.throwIfAborted();
        if (context.actor.type !== 'user' || !context.workspaceId)
          return reject();
        const workspaceId = context.workspaceId;
        await withDatabaseShortRead(
          signal,
          (tx) =>
            requireCurrentWorkspaceWriteAuthority(context, workspaceId, tx),
          getDatabase(),
        );
        signal.throwIfAborted();
        return {
          personId: context.actor.id,
          organizationId: context.organizationId,
        };
      },
      async confirmOwnerStopped(context, ownerId, signal) {
        signal.throwIfAborted();
        await requireCurrentPlatformAdmin(context, undefined, false);
        signal.throwIfAborted();
        if (!installed) return reject();
        return { evidenceRef: await installed.confirmStopped(ownerId, signal) };
      },
    },
    async attach(host, input) {
      if (installed) return reject();
      const authorizeAccount =
        host.account && createProductionAccountModel(host.account);
      const authorizeAccountSearch =
        input.webSearch &&
        host.account &&
        createProductionAccountSearchAuthority(host.account);
      const authorizeAccountScienceProxy =
        host.account &&
        createProductionAccountMaterialsProjectAuthority(host.account);
      const stopped = new AbortController();
      const live = createLinkedAbortSignal([
        host.lifetime,
        stopped.signal,
        input.routeRevoked,
      ]).signal;
      const managedStream = authorizeAccount
        ? createManagedStream(live)
        : undefined;
      const selected = new Map<string, SelectedPrompt>();
      const promptDispatches = new Map<string, Promise<void>>();
      const calls = new Map<string, NativeTurnCall>();
      const operations = new Set<Promise<unknown>>();
      const prepareFileMentions = createProductionFileMentionContext();
      const toolRequests: ToolReceipts = new WeakMap();
      const memory = host.nativeMemory;
      const { matchesMemoryTools, publishMemoryCall, readMemoryIndex } =
        createTurnMemoryContext({
          allowsPersonalMemory: (call) => call.native.brandMediaAi !== true,
          memory,
          calls,
          toolRequests,
          run,
          vocational,
          readAuthorizedCall,
        });
      function collectNativeTool(
        prompt: PromptOwner,
        fact: NativeToolObservation,
      ) {
        const receipt = toolRequests.get(prompt)?.get(fact.attemptId);
        if (!receipt || prompt.revoked.aborted) return;
        void run(prompt.revoked, (active) =>
          recordNativeExecutionTool(receipt, fact, active),
        ).catch(() => {
          // Missing evidence makes this call unavailable to a future consumer.
          // It does not change the outcome of the native tool.
        });
      }
      const executions = new WeakMap<PromptOwner, Map<string, string>>();
      const sourceExecutions = new WeakMap<
        PromptOwner,
        ModelCallBinding['execution']
      >();
      const trackedTurns = new WeakMap<PromptOwner, Set<PromptOwner>>();
      const endedPrompts = new WeakSet<PromptOwner>();
      const promptWatches = new Map<
        string,
        {
          stop: AbortController;
          ready: ReturnType<typeof watchDEntryNativeRosterAuthority>;
          count: number;
        }
      >();
      function acquirePromptWatch(
        key: string,
        create: (
          signal: AbortSignal,
        ) => ReturnType<typeof watchDEntryNativeRosterAuthority>,
      ) {
        let entry = promptWatches.get(key);
        if (!entry) {
          const stop = new AbortController();
          entry = { stop, ready: create(stop.signal), count: 0 };
          promptWatches.set(key, entry);
        }
        entry.count++;
        const watch = entry;
        let released = false;
        return {
          ready: watch.ready,
          async release() {
            if (released) return;
            released = true;
            if (--watch.count !== 0) return;
            promptWatches.delete(key);
            watch.stop.abort();
            await watch.ready.then(
              (ready) => ready.close(),
              () => {},
            );
          },
        };
      }
      let promptChange = new AbortController();
      function notifyPromptChange() {
        const was = promptChange;
        promptChange = new AbortController();
        was.abort();
      }
      function trackTurn(
        prompt: PromptOwner,
        owner: ReturnType<typeof host.startup.catalog>['owner'],
        address: SessionAddress,
        turn: number,
        coalesced: readonly PromptOwner[],
      ) {
        const existing = trackedTurns.get(prompt);
        if (existing) {
          for (const member of coalesced) existing.add(member);
          return;
        }
        const members = new Set(coalesced);
        trackedTurns.set(prompt, members);
        void run(live, async (active) => {
          await owner.waitNativeTurnEnd(prompt.context, address, turn, active);
          for (const member of members) endedPrompts.add(member);
          endedPrompts.add(prompt);
          notifyPromptChange();
        }).catch(() => {
          // A lost observation is not a fabricated Run terminal.
          trackedTurns.delete(prompt);
        });
      }
      guestModelAdapter = async (binding, signal) => {
        using activeLink = createLinkedAbortSignal([live, signal]);
        const active = activeLink.signal;
        const scoped = await input.scoped?.guestCatalog(binding, active);
        const modelMetadata = scoped
          ? {
              modelInfo: scoped.defaultModelInfo,
              historicalModels: scoped.historicalModels,
            }
          : await input.readModelMetadata(active);
        const access = await host.providers.egressInstallation.readAccess(
          binding,
          active,
        );
        active.throwIfAborted();
        const materialsScienceEnabled = input.materialsProjectProxy
          ?.readMaterialsScienceEnabled
          ? await input.materialsProjectProxy
              .readMaterialsScienceEnabled(binding.organizationId, active)
              .catch((error: unknown) => {
                if (active.aborted) throw error;
                return false;
              })
          : false;
        active.throwIfAborted();
        const routing = input.scoped;
        return {
          ...access,
          ...(managedStream && {
            managedStream: true as const,
            openManagedStreamCarrier: (target, lifetime) => {
              if (!sameVmBinding(binding, target.host))
                throw new PersonVmError('AUTHORIZATION_DENIED');
              return managedStream.openCarrier(target, lifetime);
            },
          }),
          ...(scoped ? { scoped } : {}),
          ...(routing?.accountModelSelection && {
            accountModelSelection: {
              ...routing.accountModelSelection,
              // The Guest catalog is sealed at launch. Recheck any offer from
              // that launch before using it on the long-lived Host.
              ...(routing.offersOpenAiSolHigh(binding) && {
                openAiSolHigh: () => routing.offersOpenAiSolHigh(binding),
              }),
            },
          }),
          provider: input.route.provider,
          model: input.route.model,
          ...modelMetadata,
          webSearchEnabled:
            input.webSearch !== undefined &&
            (authorizeAccount !== undefined || !scoped),
          ...(materialsScienceEnabled ? { materialsScienceEnabled: true } : {}),
          ...(authorizeAccount && vocational && { vocationalTools }),
        };
      };
      const uninstall = authorizeAccount
        ? () => {}
        : host.startup.installModelAdapter(guestModelAdapter);
      async function forgetPrompt(key: string) {
        const prompt = selected.get(key);
        if (!prompt) return;
        selected.delete(key);
        notifyPromptChange();
        prompt.stop.abort();
        const joined = prompt.join();
        operations.add(joined);
        try {
          await joined;
        } finally {
          operations.delete(joined);
        }
      }
      async function readPromptInsertions(
        adapterId: string,
        root: string,
        binding: PersonVmBinding,
        includes: (scope: PromptOwner) => boolean,
        signal: AbortSignal,
      ) {
        const candidates = [...selected.values()].filter(
          ({ scope }) =>
            scope.root === root &&
            scope.adapterId === adapterId &&
            sameVmBinding(scope.binding, binding) &&
            !scope.revoked.aborted &&
            includes(scope),
        );
        const insertions = await Promise.all(
          candidates.map(async ({ scope, observation }) => {
            try {
              const messageId = await withLinkedAbortSignal(
                [signal, scope.revoked],
                (active) => observation.readInsertedMessageId(active),
              );
              if (messageId && !scope.revoked.aborted)
                return { scope, messageId };
            } catch {
              signal.throwIfAborted();
            }
          }),
        );
        return insertions.filter((entry) => entry !== undefined);
      }
      async function findPromptContributors(
        adapterId: string,
        root: string,
        binding: PersonVmBinding,
        prompts: readonly NativePromptOccurrence[],
        signal: AbortSignal,
      ) {
        const sourceKey = (
          source: Pick<
            PromptOwner,
            'sessionId' | 'parentSessionId' | 'scopeId' | 'requestId'
          >,
        ) =>
          JSON.stringify([
            source.sessionId,
            source.parentSessionId,
            source.scopeId,
            source.requestId,
          ]);
        const sources = new Set(prompts.map(sourceKey));
        const insertions = await readPromptInsertions(
          adapterId,
          root,
          binding,
          (scope) => sources.has(sourceKey(scope)),
          signal,
        );
        const matches = new Map<string, PromptOwner | undefined>();
        const key = (
          source: Parameters<typeof sourceKey>[0],
          messageId: string,
        ) => JSON.stringify([sourceKey(source), messageId]);
        for (const { scope, messageId } of insertions) {
          const id = key(scope, messageId);
          matches.set(id, matches.has(id) ? undefined : scope);
        }
        return readNativePromptContributors(prompts, (prompt) =>
          matches.get(key(prompt, prompt.messageId)),
        );
      }
      function conflictingLogin(
        adapterId: string,
        root: string,
        context: RequestContext,
      ) {
        return [...selected.values()].some(
          ({ scope: previous }) =>
            previous.adapterId === adapterId &&
            previous.root === root &&
            !previous.revoked.aborted &&
            !endedPrompts.has(previous) &&
            previous.context.sessionId !== context.sessionId,
        );
      }
      async function waitForLoginOwner(
        adapterId: string,
        root: string,
        context: RequestContext,
        mode: 'queue' | 'steer',
        active: AbortSignal,
      ) {
        // Keep native queued sends ordered by admitted login. A different login
        // cannot steer the open turn owned by another response scope.
        while (conflictingLogin(adapterId, root, context)) {
          if (mode === 'steer') throw new PersonVmError('VM_ACTIVE');
          using wakeLink = createLinkedAbortSignal([
            active,
            promptChange.signal,
          ]);
          const wake = wakeLink.signal;
          if (!wake.aborted)
            await new Promise<void>((resolve) =>
              wake.addEventListener('abort', () => resolve(), { once: true }),
            );
          active.throwIfAborted();
        }
      }
      const uninstallPrompt = authorizeAccount
        ? () => {}
        : host.startup.installModelPromptObserver((request, signal) =>
            run(signal, async (active) => {
              active.throwIfAborted();
              const { binding, adapterId, context, issue } = request;
              const { identity } = issue;
              if (issue.access !== 'execute' || !identity.threadId)
                return reject();
              const profile = host.startup.catalog(
                binding,
                identity.employeeInstanceId,
              );
              if (profile.owner.modelAdapterId !== adapterId) return reject();
              const root = await interactiveRoot(
                context,
                {
                  workspaceId: identity.workspaceId,
                  employeeInstanceId: identity.employeeInstanceId,
                  threadId: identity.threadId,
                },
                { signal: active },
              );
              if (
                root.vmId !== binding.vmId ||
                root.rootNativeSessionId !== issue.root.nativeSessionId ||
                root.rootBindingRef !== issue.root.rootBindingRef ||
                root.rootOriginDigest !== issue.root.rootOriginDigest ||
                root.forkedFromNativeSessionId !==
                  issue.root.forkedFromNativeSessionId
              )
                return reject();
              const authorityKey = JSON.stringify([
                adapterId,
                profile.owner.nativeInstanceId,
                profile.bindingRef,
                profile.receipt.rosterDigest,
                binding.vmId,
                binding.instanceId,
                binding.leaseEpoch,
                binding.organizationId,
                binding.personId,
                identity.organizationId,
                identity.workspaceId,
                identity.personId,
                identity.employeeInstanceId,
                identity.employeeRevision,
                identity.employeeVersionId,
                identity.threadId,
                root.rootNativeSessionId,
                root.rootBindingRef,
                root.rootOriginDigest,
                context.sessionId,
              ]);
              async function assertWakeOwner(current: AbortSignal) {
                const wake = await profile.owner.readNativeRootWakeFor(
                  context,
                  root.rootNativeSessionId,
                  current,
                );
                if (wake.kind === 'clear') return;
                if (wake.kind !== 'delegated')
                  throw new PersonVmError('VM_ACTIVE');
                const claimed = await findPromptContributors(
                  adapterId,
                  root.rootNativeSessionId,
                  binding,
                  wake.prompts,
                  current,
                );
                if (!claimed || claimed.first.authorityKey !== authorityKey)
                  throw new PersonVmError('VM_ACTIVE');
                await Promise.all(
                  claimed.contributors.map((member, index) =>
                    member.assertClaimed(current, wake.prompts[index]!),
                  ),
                );
              }
              if (request.endpoint === 'session/updateQueue') {
                using currentLink = createLinkedAbortSignal([
                  active,
                  profile.revoked,
                ]);
                const current = currentLink.signal;
                current.throwIfAborted();
                if (
                  conflictingLogin(adapterId, root.rootNativeSessionId, context)
                )
                  throw new PersonVmError('VM_ACTIVE');
                if (request.child && request.action === 'steer') {
                  const { sessionId, parentSessionId } = request.child;
                  const insertions = await readPromptInsertions(
                    adapterId,
                    root.rootNativeSessionId,
                    binding,
                    (scope) =>
                      scope.authorityKey === authorityKey &&
                      scope.sessionId === sessionId &&
                      scope.parentSessionId === parentSessionId,
                    current,
                  );
                  if (
                    insertions.filter(
                      ({ messageId }) => messageId === request.itemId,
                    ).length !== 1
                  )
                    throw new PersonVmError('VM_ACTIVE');
                }
                await assertWakeOwner(current);
                current.throwIfAborted();
                if (
                  conflictingLogin(adapterId, root.rootNativeSessionId, context)
                )
                  throw new PersonVmError('VM_ACTIVE');
                return;
              }
              const { requestId, mode, observe, child } = request;
              const sessionId = child?.sessionId ?? root.rootNativeSessionId;
              const requestKey = promptKey(adapterId, sessionId, requestId);
              for (
                let previous = promptDispatches.get(requestKey);
                previous;
                previous = promptDispatches.get(requestKey)
              ) {
                await waitForPromptFact(previous, active);
              }
              const dispatch = deferredPromptFact<void>();
              promptDispatches.set(requestKey, dispatch.promise);
              const dispatched = () => {
                if (promptDispatches.get(requestKey) === dispatch.promise) {
                  promptDispatches.delete(requestKey);
                  dispatch.resolve();
                }
              };
              const close = new AbortController();
              let retireUndispatched = async () => {
                close.abort();
              };
              try {
                if (
                  [...selected.values()].some(
                    ({ scope, observation, unknown }) =>
                      unknown &&
                      !observation.inserted() &&
                      !scope.revoked.aborted &&
                      promptKey(
                        scope.adapterId,
                        scope.sessionId,
                        scope.requestId,
                      ) === requestKey,
                  )
                )
                  return reject();
                await waitForLoginOwner(
                  adapterId,
                  root.rootNativeSessionId,
                  context,
                  mode,
                  active,
                );
                const route = input.scoped?.applies(binding)
                  ? live
                  : await input.assertRouteCurrent(active);
                const authority = acquirePromptWatch(
                  authorityKey,
                  async (watching) => {
                    const lifetime = createLinkedAbortSignal([
                      live,
                      route,
                      profile.revoked,
                      watching,
                    ]);
                    try {
                      const watch = await watchDEntryNativeRosterAuthority(
                        context,
                        {
                          workspaceId: identity.workspaceId,
                          employeeInstanceId: identity.employeeInstanceId,
                          threadId: identity.threadId,
                        },
                        identity,
                        lifetime.signal,
                        {
                          verifyBinding: (current) =>
                            host.vm.assertCurrentBinding(
                              context,
                              binding,
                              current,
                            ),
                          async verifyRoster(current) {
                            const observed = await currentDEntryNativeOwner(
                              dEntryNativeOwnerPort,
                              context,
                              identity,
                              current,
                            );
                            if (
                              !sameVmBinding(
                                observed.view.receipt.binding,
                                binding,
                              ) ||
                              observed.view.bindingRef !== profile.bindingRef ||
                              observed.view.receipt.rosterDigest !==
                                profile.receipt.rosterDigest
                            )
                              return reject();
                          },
                        },
                      );
                      return {
                        ...watch,
                        async close() {
                          try {
                            await watch.close();
                          } finally {
                            lifetime.dispose();
                          }
                        },
                      };
                    } catch (error) {
                      lifetime.dispose();
                      throw error;
                    }
                  },
                );
                retireUndispatched = async () => {
                  close.abort();
                  await authority.release();
                };
                const watch = await authority.ready;
                const revoked = createLinkedAbortSignal([
                  watch.revoked,
                  route,
                  profile.revoked,
                  close.signal,
                ]).signal;
                using admissionLink = createLinkedAbortSignal([
                  active,
                  revoked,
                ]);
                const admission = admissionLink.signal;
                while (
                  conflictingLogin(adapterId, root.rootNativeSessionId, context)
                )
                  await waitForLoginOwner(
                    adapterId,
                    root.rootNativeSessionId,
                    context,
                    mode,
                    admission,
                  );
                admission.throwIfAborted();
                const observation = observe(
                  revoked,
                  (fact) => collectNativeTool(scope, fact),
                  memory &&
                    ((fact, active, args) =>
                      publishMemoryCall(scope, fact, active, args)),
                );
                const scope: PromptOwner = Object.freeze({
                  context: structuredClone(context),
                  identity,
                  binding,
                  adapterId,
                  root: root.rootNativeSessionId,
                  sessionId,
                  ...(child && { parentSessionId: child.parentSessionId }),
                  ...(root.forkedFromNativeSessionId && {
                    forkedFromNativeSessionId: root.forkedFromNativeSessionId,
                  }),
                  authorityKey,
                  revoked,
                  requestId,
                  scopeId: issue.scopeId,
                  assertObserved: watch.assertObserved,
                  assertObservedNow: watch.assertObservedNow,
                  assertCurrent: watch.assertCurrent,
                  assertClaimed: observation.assertClaimed,
                  runId: randomUUID(),
                });
                const key = scope.runId;
                const retire = () => {
                  void forgetPrompt(key).catch(() => {});
                };
                const entry = {
                  scope,
                  stop: close,
                  observation,
                  unknown: false,
                  async join() {
                    revoked.removeEventListener('abort', retire);
                    await Promise.all([
                      observation.close(),
                      authority.release(),
                    ]);
                  },
                };
                selected.set(key, entry);
                toolRequests.set(scope, new Map());
                retireUndispatched = () => forgetPrompt(key);
                revoked.addEventListener('abort', retire, { once: true });
                void observation.settled
                  .then(async (outcome) => {
                    toolRequests.delete(scope);
                    if (selected.get(key) !== entry) return;
                    if (outcome === 'discarded') return forgetPrompt(key);
                    // An ended prompt loses its queue occupancy. Keep its exact
                    // claimed source under the shared authority for native descendants.
                    endedPrompts.add(scope);
                    notifyPromptChange();
                  })
                  .catch(() => {
                    toolRequests.delete(scope);
                    // Loss of the carrier proves neither discard nor turn end.
                  });
                await waitForPromptFact(observation.ready, admission);
                if (mode === 'steer') await assertWakeOwner(admission);
                admission.throwIfAborted();
                return {
                  async undispatched() {
                    try {
                      await forgetPrompt(key);
                    } finally {
                      dispatched();
                    }
                  },
                  accepted() {
                    dispatched();
                    if (revoked.aborted || observation.inserted()) return;
                    void run(revoked, async () => {
                      if (await observation.confirmedReplay())
                        await forgetPrompt(key);
                    }).catch(() => {
                      // A missing exact replay proof cannot release this scope.
                    });
                  },
                  unknown() {
                    entry.unknown = true;
                    dispatched();
                  },
                };
              } catch (error) {
                try {
                  await retireUndispatched();
                } finally {
                  dispatched();
                }
                throw error;
              }
            }),
          );
      function run<T>(
        signal: AbortSignal,
        work: (active: AbortSignal) => Promise<T>,
      ) {
        const lifetime = createLinkedAbortSignal([live, signal]);
        const active = lifetime.signal;
        active.throwIfAborted();
        const task = Promise.resolve()
          .then(() => work(active))
          .finally(lifetime.dispose);
        operations.add(task);
        const settle = () => operations.delete(task);
        void task.then(settle, settle);
        return task;
      }
      async function resolveLiveSession(
        scope: NativeModelSelection,
        sessionId: string,
        signal: AbortSignal,
        requireRunning = false,
      ) {
        using checking = createLinkedAbortSignal([signal, scope.revoked]);
        const active = checking.signal;
        active.throwIfAborted();
        const { context, identity, binding } = scope;
        const current = await currentDEntryNativeOwner(
          dEntryNativeOwnerPort,
          context,
          identity,
          active,
        );
        const profile = host.startup.catalog(
          binding,
          identity.employeeInstanceId,
        );
        if (
          !sameVmBinding(binding, current.view.receipt.binding) ||
          current.view.bindingRef !== profile.bindingRef ||
          !profile.owner.modelAdapterId ||
          profile.endpoint.employeeVersionId !== identity.employeeVersionId ||
          profile.endpoint.employeeRevision !== identity.employeeRevision
        )
          return reject();
        profile.revoked.throwIfAborted();
        const resource = await resolveDEntryNativeResource({
          context,
          identity,
          owner: current.owner,
          root: interactiveRoot,
          nativeSessionId: sessionId,
          requireLiveAgent: true,
          requireRunning,
          signal: active,
        });
        if (!('nativeAddress' in resource) || !resource.nativeAddress)
          return reject();
        return { resource, profile, address: resource.nativeAddress };
      }
      async function resolveSession(
        scope: NativeModelSelection,
        sessionId: string,
        kind: NativeModelAttemptKind,
        signal: AbortSignal,
      ) {
        const { resource, profile, address } = await resolveLiveSession(
          scope,
          sessionId,
          signal,
        );
        using checking = createLinkedAbortSignal([signal, scope.revoked]);
        const active = checking.signal;
        active.throwIfAborted();
        const attempt = await profile.owner.readNativeAttemptFor(
          scope.context,
          address,
          active,
          kind,
        );
        profile.revoked.throwIfAborted();
        active.throwIfAborted();
        if (!attempt) return reject();
        return { resource, profile, attempt };
      }
      async function readScheduledAttempt(
        context: RequestContext,
        scheduled: NonNullable<NativeModelSelection['scheduled']>,
        sessionId: string,
        kind: NativeModelAttemptKind,
        signal: AbortSignal,
      ) {
        if (kind === 'session-title') return reject();
        const { profile, readPin, messages } = scheduled;
        using activeLink = createLinkedAbortSignal([signal, profile.revoked]);
        const active = activeLink.signal;
        const verify = async (current: AbortSignal) => {
          await readPin(current);
        };
        const address = {
          kind: 'session' as const,
          sessionId: SessionId(sessionId),
        };
        const pin = await readPin(active);
        const attempt = await profile.owner.readNativeAttemptFor(
          context,
          address,
          active,
          kind,
          verify,
        );
        if (
          !attempt?.scheduled ||
          JSON.stringify(attempt.scheduled) !== JSON.stringify(messages)
        )
          return reject();
        return {
          profile,
          attempt,
          resource: {
            rootNativeSessionId: sessionId,
            parentNativeSessionId: null,
            threadId: pin.identity.threadId,
            bindingRef: profile.bindingRef,
          },
        };
      }

      async function resolveScheduledCall(
        wanted: Awaited<ReturnType<typeof readSelection>>,
        binding: PersonVmBinding,
        kind: Exclude<NativeModelAttemptKind, 'session-title'>,
        active: AbortSignal,
      ) {
        using publicationLink = createLinkedAbortSignal([active], {
          timeoutMs: 20_000,
        });
        const publication = publicationLink.signal;
        const employee = await account?.scheduledEmployee(
          binding,
          wanted.sessionId,
          publication,
        );
        if (account && !employee) return reject();
        const findProfile = () =>
          host.startup
            .runJournalOwners()
            .filter(
              (profile) =>
                sameVmBinding(profile.receipt.binding, binding) &&
                profile.owner.modelAdapterId === wanted.adapterId &&
                (!employee || profile.endpoint.employeeInstanceId === employee),
            );
        let profiles = findProfile();
        while (!profiles.length && host.startup.hasLocalOwner(binding)) {
          await wait(100, undefined, { signal: publication, ref: false });
          profiles = findProfile();
        }
        if (profiles.length !== 1) return reject();
        const profile = profiles[0]!;
        using currentLink = createLinkedAbortSignal([active, profile.revoked]);
        const current = currentLink.signal;
        const readRoot = async (signal: AbortSignal) => {
          const catalog = host.startup.catalog(
            binding,
            profile.endpoint.employeeInstanceId,
          );
          catalog.revoked.throwIfAborted();
          if (
            catalog.owner !== profile.owner ||
            catalog.bindingRef !== profile.bindingRef ||
            !sameVmBinding(catalog.receipt.binding, binding)
          )
            return reject();
          const pin = await scheduledRoot(
            binding,
            profile.endpoint,
            wanted.sessionId,
            signal,
          );
          catalog.revoked.throwIfAborted();
          signal.throwIfAborted();
          return pin;
        };
        // An overdue native wake can reach egress before the same startup
        // publishes running and releases the physical lease. Wait only for
        // that existing generation. Never dispatch under the starting lease.
        using publishingLink = createLinkedAbortSignal([
          publication,
          profile.revoked,
        ]);
        const publishing = publishingLink.signal;
        let pin = await readRoot(publishing);
        while (!pin) {
          await wait(100, undefined, { signal: publishing, ref: false });
          pin = await readRoot(publishing);
        }
        const publishedPin = pin;
        const identity = pin.identity;
        if (!identity.threadId) return reject();
        const threadId = identity.threadId;
        const readPin = async (signal: AbortSignal) => {
          const after = await readRoot(signal);
          if (
            !after ||
            !sameDEntryIdentity(after.identity, identity) ||
            after.rootOriginDigest !== publishedPin.rootOriginDigest
          )
            return reject();
          return after;
        };
        const verify = async (signal: AbortSignal) => {
          await readPin(signal);
        };
        const operationId = randomUUID();
        const context: RequestContext = {
          requestId: operationId,
          sessionId: operationId,
          actor: { type: 'user', id: binding.personId },
          organizationId: binding.organizationId,
          workspaceId: identity.workspaceId,
          memberships: [],
          authenticatedAt: new Date().toISOString(),
        };
        const address = {
          kind: 'session' as const,
          sessionId: SessionId(wanted.sessionId),
        };
        const attempt = await profile.owner.readNativeAttemptFor(
          context,
          address,
          current,
          kind,
          verify,
        );
        if (
          !attempt?.scheduled ||
          attempt.prompts.length !== 0 ||
          attempt.sourceTurn === null ||
          attempt.rootSessionId !== wanted.sessionId ||
          !attempt.recipient ||
          !timingSafeEqual(
            Buffer.from(attempt.recipient),
            Buffer.from(wanted.recipient),
          )
        )
          return reject();
        const messages = attempt.scheduled;
        await assertOwnerSchedule(
          profile.owner,
          verify,
          wanted.sessionId,
          messages,
          current,
          true,
        );
        const messageIds = Object.freeze(
          messages.map(({ messageId }) => messageId),
        );
        const runId = scheduledRunId([
          binding.vmId,
          binding.instanceId,
          binding.leaseEpoch,
          profile.owner.nativeInstanceId,
          threadId,
          attempt.sourceTurn,
          messageIds,
        ]);
        const scope: PromptOwner = {
          context,
          identity,
          binding,
          revoked: profile.revoked,
          runId,
          requestId: messageIds[0]!,
          scopeId: operationId,
          adapterId: wanted.adapterId,
          root: wanted.sessionId,
          sessionId: wanted.sessionId,
          forkedFromNativeSessionId: pin.forkedFromNativeSessionId,
          authorityKey: operationId,
          scheduled: {
            profile,
            messages,
            readPin,
            rootOriginDigest: publishedPin.rootOriginDigest,
          },
          async assertObserved(signal) {
            using guardLink = createLinkedAbortSignal([
              signal,
              profile.revoked,
            ]);
            const guard = guardLink.signal;
            await assertOwnerSchedule(
              profile.owner,
              verify,
              wanted.sessionId,
              messages,
              guard,
            );
          },
          assertObservedNow: () => profile.revoked.throwIfAborted(),
          assertCurrent: verify,
          async assertClaimed() {
            return reject();
          },
        };
        const native = {
          instanceId: profile.owner.nativeInstanceId,
          profile: wanted.adapterId,
          sessionId: wanted.sessionId,
          rootSessionId: wanted.sessionId,
          parentSessionId: null,
          callId: randomUUID(),
          attemptKind: attempt.kind,
          attemptId: attempt.id,
          attemptTurn: attempt.turn,
          attemptCursor: attempt.cursor,
          scheduledMessageIds: messageIds,
          scheduledOnly: true as const,
        };
        const selectedRoute =
          input.scoped?.select(binding, native) ?? input.route;
        if (!sameModelRoute(wanted, selectedRoute)) return reject();
        return {
          scope,
          owner: profile.owner,
          address,
          sourceTurn: attempt.sourceTurn,
          observation: null,
          coalesced: [],
          delegated: false,
          prompts: [],
          scheduled: messages,
          inheritedPromptIndexes: [],
          call: {
            context: structuredClone(context),
            vm: binding,
            execution: {
              runId,
              executionId: scheduledRunId([runId, attempt.id]),
            },
            employeeInstanceId: identity.employeeInstanceId,
            employeeRelease: identity.employeeVersionId,
            allriceThreadRef: threadId,
            native,
            executionGeneration: '4.0',
            gatewayRelease: host.providers.applicationBuild.manifestDigest,
            provider: selectedRoute.provider,
            model: selectedRoute.model,
          } satisfies ModelCallBinding,
        };
      }

      async function readAccountRecoveryAttempt(
        scope: PromptOwner,
        sessionId: string,
        kind: NativeModelAttemptKind,
        signal: AbortSignal,
        child?: AccountChildWitness,
      ) {
        if (sessionId !== scope.sessionId) return reject();
        const { binding, identity } = scope;
        const profile = host.startup.catalog(
          binding,
          identity.employeeInstanceId,
        );
        using activeLink = createLinkedAbortSignal([
          signal,
          scope.revoked,
          profile.revoked,
        ]);
        const active = activeLink.signal;
        const verify = async (current: AbortSignal) => {
          await scope.assertCurrent(current);
          const selected = host.startup.catalog(
            binding,
            identity.employeeInstanceId,
          );
          if (
            selected.owner !== profile.owner ||
            selected.owner.modelAdapterId !== scope.adapterId ||
            selected.bindingRef !== profile.bindingRef ||
            !sameVmBinding(selected.receipt.binding, binding) ||
            selected.endpoint.workspaceId !== identity.workspaceId ||
            selected.endpoint.employeeVersionId !==
              identity.employeeVersionId ||
            selected.endpoint.employeeRevision !== identity.employeeRevision
          )
            return reject();
          current.throwIfAborted();
        };
        const nativeAddress: SessionAddress = scope.parentSessionId
          ? {
              kind: 'subagent',
              parentSessionId: SessionId(scope.parentSessionId),
              childSessionId: SessionId(sessionId),
              mode: 'unknown',
            }
          : { kind: 'session', sessionId: SessionId(sessionId) };
        await verify(active);
        const attempt = child
          ? await child.readAttempt(profile.owner, kind, active)
          : await profile.owner.readNativeAttemptFor(
              scope.context,
              nativeAddress,
              active,
              kind,
              verify,
            );
        if (
          !attempt ||
          attempt.kind !== kind ||
          attempt.rootSessionId !== scope.root ||
          (child && (!attempt.delegated || attempt.scheduled))
        )
          return reject();
        await verify(active);
        return {
          resource: {
            rootNativeSessionId: scope.root,
            parentNativeSessionId: scope.parentSessionId ?? null,
            threadId: identity.threadId,
            bindingRef: profile.bindingRef,
            nativeAddress,
          },
          profile,
          attempt,
        };
      }

      async function resolveAccountContinuation(
        wanted: Awaited<ReturnType<typeof readSelection>>,
        binding: PersonVmBinding,
        kind: NativeModelAttemptKind,
        active: AbortSignal,
        continuation: Pick<AccountChildWitness, 'scope' | 'execution'>,
        accountChild?: AccountChildWitness,
      ) {
        const { scope, execution } = continuation;
        if (
          accountChild &&
          (!scope.parentSessionId ||
            scope.parentSessionId === scope.sessionId ||
            scope.scheduled ||
            accountChild.parentRunId === execution.runId ||
            accountChild.inheritedRequestIds.length > 64 ||
            new Set(accountChild.inheritedRequestIds).size !==
              accountChild.inheritedRequestIds.length ||
            !accountChild.inheritedRequestIds.includes(scope.requestId))
        )
          return reject();
        if (
          !sameVmBinding(scope.binding, binding) ||
          scope.sessionId !== wanted.sessionId ||
          scope.adapterId !== wanted.adapterId ||
          execution.runId !== scope.runId
        )
          return reject();
        const { resource, profile, attempt } = scope.scheduled
          ? await readScheduledAttempt(
              scope.context,
              scope.scheduled,
              wanted.sessionId,
              kind,
              active,
            )
          : await readAccountRecoveryAttempt(
              scope,
              wanted.sessionId,
              kind,
              active,
              accountChild ?? undefined,
            );
        if (
          resource.rootNativeSessionId !== scope.root ||
          attempt.rootSessionId !== scope.root ||
          attempt.sourceTurn === null ||
          !attempt.recipient ||
          !timingSafeEqual(
            Buffer.from(attempt.recipient),
            Buffer.from(wanted.recipient),
          )
        )
          return reject();
        if (!resource.threadId) return reject();
        await scope.assertCurrent(active);
        for (const prompt of attempt.prompts)
          await scope.assertClaimed(active, prompt);
        if (attempt.scheduled)
          await assertOwnerSchedule(
            profile.owner,
            scope.assertCurrent,
            wanted.sessionId,
            attempt.scheduled,
            active,
          );
        const native = {
          instanceId: profile.owner.nativeInstanceId,
          profile: wanted.adapterId,
          sessionId: wanted.sessionId,
          rootSessionId: resource.rootNativeSessionId,
          parentSessionId: resource.parentNativeSessionId,
          callId: randomUUID(),
          attemptKind: attempt.kind,
          attemptId: attempt.id,
          attemptTurn: attempt.turn,
          attemptCursor: attempt.cursor,
          ...(attempt.scheduled && {
            scheduledMessageIds: attempt.scheduled.map(
              ({ messageId }) => messageId,
            ),
            ...(scope.scheduled && { scheduledOnly: true as const }),
          }),
        };
        const route = input.scoped?.select(binding, native) ?? input.route;
        if (!sameModelRoute(wanted, route)) return reject();
        return {
          scope,
          fromCheckpoint: accountChild ? undefined : (true as const),
          accountChild: accountChild ?? undefined,
          call: {
            ...route,
            context: {
              ...structuredClone(scope.context),
              requestId: randomUUID(),
            },
            vm: binding,
            execution,
            employeeInstanceId: scope.identity.employeeInstanceId,
            employeeRelease: scope.identity.employeeVersionId,
            allriceThreadRef: resource.threadId,
            native,
            executionGeneration: '4.0',
            gatewayRelease: host.providers.applicationBuild.manifestDigest,
          } satisfies ModelCallBinding,
          owner: profile.owner,
          address:
            'nativeAddress' in resource
              ? resource.nativeAddress
              : {
                  kind: 'session' as const,
                  sessionId: SessionId(wanted.sessionId),
                },
          sourceTurn: attempt.sourceTurn,
          observation: attempt.observation ?? null,
          coalesced: [],
          delegated: attempt.delegated,
          prompts: attempt.prompts,
          scheduled: attempt.scheduled,
          inheritedPromptIndexes: attempt.inheritedPromptIndexes,
        };
      }

      async function assertDelegatedOrigins(
        scope: PromptOwner,
        contributing: readonly PromptOwner[],
        call: ModelCallBinding,
        signal: AbortSignal,
      ) {
        const checked = new Map<
          string,
          Awaited<ReturnType<typeof readDEntryNativeExecution>>
        >();
        for (const member of contributing) {
          const ids = sourceExecutions.get(member);
          if (!ids) return reject();
          let original = checked.get(ids.executionId);
          if (!original) {
            original = await readDEntryNativeExecution(
              scope.context,
              ids,
              signal,
            );
            checked.set(ids.executionId, original);
          }
          const { prompt, attempt } = original;
          if (
            (prompt.source !== 'dsh-native-prompt' &&
              !(
                'directRequestIds' in attempt &&
                Array.isArray(attempt.directRequestIds) &&
                attempt.directRequestIds.includes(member.requestId)
              )) ||
            prompt.rootSessionId !== scope.root ||
            prompt.loginSessionId !== scope.context.sessionId ||
            prompt.threadId !== call.allriceThreadRef ||
            prompt.employeeInstanceId !== scope.identity.employeeInstanceId ||
            prompt.employeeRelease !== scope.identity.employeeVersionId ||
            prompt.vmId !== call.vm.vmId ||
            prompt.adapterId !== scope.adapterId ||
            attempt.nativeInstanceId !== call.native.instanceId ||
            attempt.vmInstanceId !== call.vm.instanceId ||
            attempt.leaseEpoch !== call.vm.leaseEpoch ||
            attempt.sessionId !== member.sessionId ||
            attempt.parentSessionId !== (member.parentSessionId ?? null) ||
            attempt.kind !== 'assistant' ||
            !attempt.contributingRequestIds.includes(member.requestId)
          )
            return reject();
        }
      }
      const preparedLegacySchedule = new AsyncLocalStorage<{
        callId: string;
        signal: AbortSignal;
        resolved?:
          | Awaited<ReturnType<typeof readScheduledAttempt>>
          | Awaited<ReturnType<typeof readAccountRecoveryAttempt>>
          | Awaited<ReturnType<typeof resolveSession>>;
      }>();
      const callsWithPreparedReferences = new WeakSet<object>();
      const assertCallRoute = (
        call: ModelCallBinding,
        signal: AbortSignal,
        transaction?: BusinessTransaction,
      ) =>
        input.scoped
          ? input.scoped.assertCurrent(call, signal, transaction)
          : input.assertRouteCurrent(signal, transaction);
      async function readAuthorizedCall(
        call: ModelCallBinding,
        signal: AbortSignal,
        checkpoint?: 'before-wire',
        transaction?: BusinessTransaction,
        recordPoolWait?: (durationMs: number) => void,
      ) {
        return run(signal, async (active) => {
          const owned = calls.get(call.native.callId);
          if (
            !owned ||
            owned.scope.revoked.aborted ||
            JSON.stringify(call) !== JSON.stringify(owned.call)
          )
            return reject();
          const pinned = owned.business;
          const projection = owned.executionProjection;
          const allowSucceededTerminal =
            !transaction &&
            checkpoint !== 'before-wire' &&
            call.native.attemptKind === 'session-title' &&
            Boolean(owned.dispatched);
          const evidence =
            !transaction && owned.account?.ordinaryAttemptEvidence;
          const readAttempt =
            evidence && pinned && (!owned.persisted || projection)
              ? (active: AbortSignal) =>
                  evidence.read(
                    pinned,
                    active,
                    projection &&
                      ((tx, current) =>
                        assertAccountExecutionInTransaction(
                          call,
                          projection,
                          tx,
                          current,
                        )),
                  )
              : undefined;
          if (readAttempt) {
            owned.route.throwIfAborted();
          } else {
            await assertCallRoute(call, active, transaction);
            if (!transaction && projection && pinned)
              await assertAccountExecutionProjection(
                call,
                projection,
                pinned,
                active,
                allowSucceededTerminal,
              );
            else if (owned.persisted)
              await assertPersistedExecution(
                call,
                active,
                owned.scope.scheduled,
                pinned,
                owned.account?.scheduleTurn,
                owned.account?.goal,
                transaction,
                allowSucceededTerminal,
              );
          }
          const { resource, profile, attempt } = owned.account
            ? {
                resource: {
                  rootNativeSessionId: owned.account.rootNativeSessionId,
                  parentNativeSessionId:
                    owned.account.session.parentNativeSessionId,
                  threadId: owned.account.session.threadId,
                  bindingRef: owned.account.guest.nativeInstanceId,
                },
                profile: {
                  owner: owned.account.guest,
                  bindingRef: owned.account.guest.nativeInstanceId,
                  revoked: owned.account.guest.revoked,
                  endpoint: undefined,
                },
                attempt: readAttempt
                  ? await readAttempt(active)
                  : await owned.account.readAttempt(
                      call.context,
                      active,
                      transaction,
                    ),
              }
            : await (async () => {
                const preparedLegacy = preparedLegacySchedule.getStore();
                if (
                  preparedLegacy?.callId === call.native.callId &&
                  preparedLegacy.resolved
                ) {
                  preparedLegacy.signal.throwIfAborted();
                  return preparedLegacy.resolved;
                }
                if (transaction) throw new AccountAuthorityLeaseBusy();
                return owned.scope.scheduled
                  ? readScheduledAttempt(
                      owned.scope.context,
                      owned.scope.scheduled,
                      call.native.sessionId,
                      call.native.attemptKind ?? 'assistant',
                      active,
                    )
                  : (owned.business?.recovering || owned.accountChild
                      ? readAccountRecoveryAttempt
                      : resolveSession)(
                      owned.scope,
                      call.native.sessionId,
                      call.native.attemptKind ?? 'assistant',
                      active,
                      owned.accountChild,
                    );
              })();
          if (
            !attempt ||
            attempt.kind !== call.native.attemptKind ||
            attempt.id !== call.native.attemptId ||
            (owned.account &&
              (attempt.recipient !== owned.account.attempt.recipient ||
                attempt.managedAttemptId !==
                  owned.account.attempt.managedAttemptId)) ||
            attempt.turn !== call.native.attemptTurn ||
            attempt.cursor !== call.native.attemptCursor ||
            attempt.rootSessionId !== call.native.rootSessionId ||
            attempt.delegated !== owned.delegated ||
            !isDeepStrictEqual(attempt.goal, owned.account?.attempt.goal) ||
            JSON.stringify(attempt.scheduled) !==
              JSON.stringify(owned.scheduled) ||
            JSON.stringify(attempt.prompts) !== JSON.stringify(owned.prompts) ||
            JSON.stringify(attempt.inheritedPromptIndexes) !==
              JSON.stringify(owned.inheritedPromptIndexes) ||
            resource.rootNativeSessionId !== call.native.rootSessionId ||
            resource.parentNativeSessionId !== call.native.parentSessionId ||
            resource.threadId !== call.allriceThreadRef ||
            resource.bindingRef !== profile.bindingRef ||
            profile.owner.nativeInstanceId !== call.native.instanceId ||
            profile.owner.modelAdapterId !== call.native.profile
          )
            return reject();
          const observe =
            readAttempt && evidence && input.scoped?.observeCurrent;
          const route = observe
            ? await observe(call, active, evidence.readHostAndLogin)
            : await assertCallRoute(call, active, transaction);
          if (owned.scheduled && checkpoint !== 'before-wire') {
            using finalLink = createLinkedAbortSignal([
              active,
              route,
              profile.revoked,
            ]);
            const final = finalLink.signal;
            await assertOwnerSchedule(
              profile.owner,
              (current) => owned.scope.assertCurrent(current),
              call.native.sessionId,
              owned.scheduled,
              final,
            );
            final.throwIfAborted();
          }
          const account = owned.account;
          if (readAttempt && evidence) {
            if (!observe)
              await evidence.readHostAndLogin(active, async () => {});
          } else if (account?.loginSessionId) {
            const readLogin = (tx: BusinessTransaction) =>
              requireCurrentWorkspaceWriteAuthority(
                account.context,
                account.identity.workspaceId,
                tx,
              );
            if (transaction) await readLogin(transaction);
            else {
              const requested = performance.now();
              await withDatabaseShortRead(
                active,
                (tx) => {
                  recordPoolWait?.(performance.now() - requested);
                  return readLogin(tx);
                },
                getDatabase(),
              );
            }
          }
          route.throwIfAborted();
          active.throwIfAborted();
          return { owner: profile.owner, attempt, profile, owned, route };
        });
      }
      async function assertCall(
        call: ModelCallBinding,
        signal: AbortSignal,
        recordPoolWait?: (durationMs: number) => void,
      ) {
        const read = () =>
          readAuthorizedCall(
            call,
            signal,
            undefined,
            undefined,
            recordPoolWait,
          );
        if (calls.get(call.native.callId)?.account)
          await awaitAccountAuthorityRead(signal, read);
        else await read();
      }

      const withFirstWritePreparation: Installed['withFirstWritePreparation'] =
        (call, signal, send, checkpoint) =>
          run(signal, async (active) => {
            const owned = calls.get(call.native.callId);
            const account = owned?.account;
            if (!owned) return send();
            if (!account) {
              if (!owned.scheduled) return send();
              if (
                !owned.delivery ||
                !owned.persisted ||
                JSON.stringify(call) !== JSON.stringify(owned.call)
              )
                return reject();
              const profile = host.startup.catalog(
                call.vm,
                call.employeeInstanceId,
              );
              const scope = new AbortController();
              using currentLink = createLinkedAbortSignal([
                active,
                owned.delivery,
                profile.revoked,
                scope.signal,
              ]);
              const current = currentLink.signal;
              try {
                await assertOwnerSchedule(
                  profile.owner,
                  async (checking) => {
                    checking.throwIfAborted();
                    owned.scope.assertObservedNow();
                    const now = host.startup.catalog(
                      call.vm,
                      call.employeeInstanceId,
                    );
                    now.revoked.throwIfAborted();
                    if (
                      now.owner !== profile.owner ||
                      now.bindingRef !== profile.bindingRef ||
                      calls.get(call.native.callId) !== owned
                    )
                      return reject();
                  },
                  call.native.sessionId,
                  owned.scheduled,
                  current,
                );
                const resolved = owned.scope.scheduled
                  ? await readScheduledAttempt(
                      owned.scope.context,
                      owned.scope.scheduled,
                      call.native.sessionId,
                      call.native.attemptKind ?? 'assistant',
                      current,
                    )
                  : await (
                      owned.business?.recovering || owned.accountChild
                        ? readAccountRecoveryAttempt
                        : resolveSession
                    )(
                      owned.scope,
                      call.native.sessionId,
                      call.native.attemptKind ?? 'assistant',
                      current,
                      owned.accountChild,
                    );
                await preparedLegacySchedule.run(
                  { callId: call.native.callId, signal: current, resolved },
                  send,
                );
              } finally {
                scope.abort();
              }
              return;
            }
            const dispatch = async () => {
              if (call.native.attemptKind === 'session-title')
                owned.dispatched = false;
              await send();
              if (call.native.attemptKind === 'session-title')
                owned.dispatched = true;
            };
            const needsPreparedFirstWrite = Boolean(
              !owned.scheduled &&
              owned.business &&
              account.withPreparedFirstWrite &&
              (account.goal ||
                callsWithPreparedReferences.has(owned) ||
                owned.vocationalFileRequest),
            );
            if (
              !owned.scheduled &&
              !account.withTeamFirstWrite &&
              !needsPreparedFirstWrite
            )
              return dispatch();
            if (
              !owned.delivery ||
              !owned.persisted ||
              JSON.stringify(call) !== JSON.stringify(owned.call)
            )
              return reject();
            using currentLink = createLinkedAbortSignal([
              active,
              owned.delivery,
              account.guest.revoked,
              ...(account.taskRuntimeRevoked
                ? [account.taskRuntimeRevoked]
                : []),
            ]);
            const current = currentLink.signal;
            current.throwIfAborted();
            // The ordinary projection is verified with the exact task and
            // Host under the observation's admission locks. Reuse that read;
            // the dispatch transaction still locks its own current grants.
            if (
              !checkpoint?.assertProofCurrent ||
              !account.ordinaryAttemptEvidence ||
              !owned.executionProjection
            )
              await account.assertAdmission(current);
            checkpoint?.assertProofCurrent?.();
            const write = () => {
              current.throwIfAborted();
              if (calls.get(call.native.callId) !== owned) return reject();
              checkpoint?.assertProofCurrent?.();
              const prepare = () =>
                account.withTeamFirstWrite?.(current, dispatch) ?? dispatch();
              return checkpoint
                ? nativeModelPinTiming.run(checkpoint.recordPinMs, prepare)
                : prepare();
            };
            if (owned.scheduled) {
              if (!account.withPreparedScheduleWrite) return reject();
              await account.withPreparedScheduleWrite(current, write);
              return;
            }
            if (needsPreparedFirstWrite) {
              await account.withPreparedFirstWrite!(current, write);
              return;
            }
            await write();
          });

      const withGoalDispatch: Installed['withGoalDispatch'] = (
        call,
        signal,
        dispatch,
      ) =>
        run(signal, async (active) => {
          const { profile, owned, route } = await readAuthorizedCall(
            call,
            active,
          );
          if (!owned.account?.goal || !owned.business || !owned.delivery)
            return reject();
          using lockedLink = createLinkedAbortSignal([
            active,
            route,
            profile.revoked,
            owned.delivery,
          ]);
          const locked = lockedLink.signal;
          await owned.business.withDispatch(locked, async (tx, current) => {
            if (calls.get(call.native.callId) !== owned) return reject();
            const deadline = await readDEntryLoginDispatchDeadline(
              tx,
              call.context,
            );
            current.throwIfAborted();
            await dispatch(
              current,
              tx as unknown as ReturnType<typeof getDatabase>,
              () => {
                if (performance.now() >= deadline) return reject();
              },
            );
          });
        });

      const withScheduledDispatch: Installed['withScheduledDispatch'] = (
        call,
        signal,
        dispatch,
        transaction,
      ) =>
        run(signal, async (active) => {
          const tx =
            transaction &&
            'savepoint' in transaction &&
            typeof transaction.savepoint === 'function'
              ? (transaction as unknown as BusinessTransaction)
              : undefined;
          // Fail closed before any in-tx SQL or Guest readNativeAttemptFor RPC
          // if an account caller holds an open PG transaction without having
          // prepared its schedule outside PG via withFirstWritePreparation.
          const currentCall = calls.get(call.native.callId);
          if (tx && currentCall?.business && !currentCall.account)
            return reject();
          if (
            tx &&
            currentCall?.account &&
            !currentCall.account.readPreparedScheduleWrite?.()
          )
            throw new AccountAuthorityLeaseBusy();
          if (
            tx &&
            currentCall &&
            !currentCall.account &&
            preparedLegacySchedule.getStore()?.callId !== call.native.callId
          )
            throw new AccountAuthorityLeaseBusy();
          if (tx) await boundBusinessFirstWrite(tx);
          using readingLink = createLinkedAbortSignal([active], {
            timeoutMs: 5_000,
          });
          const reading = readingLink.signal;
          const { profile, owned, route } = await readAuthorizedCall(
            call,
            reading,
            'before-wire',
            tx,
          );
          if (!owned.scheduled || !owned.delivery) return reject();
          using lockedLink = createLinkedAbortSignal(
            [
              active,
              route,
              profile.revoked,
              owned.delivery,
              ...(owned.account?.taskRuntimeRevoked
                ? [owned.account.taskRuntimeRevoked]
                : []),
            ],
            { timeoutMs: 5000 },
          );
          const locked = lockedLink.signal;
          const verify = async (
            current: AbortSignal,
            tx?: BusinessTransaction,
          ) => {
            current.throwIfAborted();
            owned.scope.assertObservedNow();
            if (owned.account) {
              if (calls.get(call.native.callId) !== owned) return reject();
              return owned.account.assertHostCurrent(current, tx);
            }
            const now = host.startup.catalog(call.vm, call.employeeInstanceId);
            now.revoked.throwIfAborted();
            if (
              now.owner !== profile.owner ||
              now.bindingRef !== profile.bindingRef ||
              calls.get(call.native.callId) !== owned
            )
              return reject();
          };
          const preparedSchedule = owned.account?.readPreparedScheduleWrite?.();
          const ids = new Set(
            owned.scheduled.flatMap(({ scheduleIds }) => scheduleIds),
          );
          const verifyAndDispatch = async (
            current: AbortSignal,
            tx?: BusinessTransaction,
            directGuard?: () => boolean,
          ) => {
            const scheduleWriteCurrent: (() => boolean) | undefined =
              preparedSchedule?.scheduleWriteCurrent ?? directGuard;
            if (owned.account) {
              if (!tx) return reject();
              if (ids.size === 1) {
                const [id] = ids;
                if (
                  !(await lockAccountSchedule(
                    tx,
                    call.vm,
                    call.native.sessionId,
                    id!,
                  ))
                )
                  throw new AccountAuthorityLeaseBusy();
              } else if (
                !(await lockAccountSchedules(
                  tx,
                  call.vm,
                  call.native.sessionId,
                  ids,
                ))
              )
                throw new AccountAuthorityLeaseBusy();
              // Pre-lock scheduleWriteGuard registered before outside-PG
              // schedule/catalog is mandatory; fail closed if absent or stale.
              if (scheduleWriteCurrent?.() === false)
                throw new AccountAuthorityLeaseBusy();
              if (!scheduleWriteCurrent) throw new AccountAuthorityLeaseBusy();
            }
            const observe = (checking: AbortSignal) => verify(checking, tx);
            await observe(current);
            const lockTeam = owned.account?.lockPluginModelDispatch;
            if (lockTeam && !tx) return reject();
            const assertPluginCurrent = await (tx && lockTeam?.(current, tx));
            const assertCurrent = () => {
              if (scheduleWriteCurrent?.() === false)
                throw new AccountAuthorityLeaseBusy();
              assertPluginCurrent?.();
            };
            assertCurrent();
            await dispatch(current, assertCurrent);
          };
          if (owned.business) {
            if (transaction && !tx) return reject();
            if (!owned.account) return reject();
            if (!preparedSchedule) {
              // Direct callers without an open PG tx prepare outside PG first.
              // Callers holding an open PG tx must have prepared via
              // withFirstWritePreparation so remote Guest I/O never runs in tx.
              if (tx || !owned.account.withPreparedScheduleWrite)
                throw new AccountAuthorityLeaseBusy();
              const runDispatch = () =>
                owned.business!.withDispatch(
                  locked,
                  (innerTx, current) =>
                    verifyAndDispatch(
                      current,
                      innerTx,
                      owned.account?.readPreparedScheduleWrite?.()
                        ?.scheduleWriteCurrent,
                    ),
                  undefined,
                );
              await owned.account.withPreparedScheduleWrite(
                locked,
                () =>
                  owned.account?.withTeamFirstWrite?.(locked, runDispatch) ??
                  runDispatch(),
              );
              return;
            }
            await owned.business.withDispatch(
              locked,
              (innerTx, current) => verifyAndDispatch(current, innerTx),
              tx,
            );
            return;
          }
          if (!profile.endpoint) return reject();
          // Legacy non-account D-Entry scheduled path: always verify the remote
          // Guest schedule catalog strictly outside PG before taking row locks.
          const preparedLegacy = preparedLegacySchedule.getStore();
          if (preparedLegacy?.callId === call.native.callId) {
            preparedLegacy.signal.throwIfAborted();
          } else if (transaction) {
            throw new AccountAuthorityLeaseBusy();
          } else {
            await assertOwnerSchedule(
              profile.owner,
              (checking) => verify(checking),
              call.native.sessionId,
              owned.scheduled,
              locked,
            );
          }
          await withDEntryScheduledRootAuthority(
            call.vm,
            profile.endpoint,
            call.native.rootSessionId,
            locked,
            async (pin, current) => {
              if (
                !sameDEntryIdentity(pin.identity, owned.scope.identity) ||
                (owned.scope.scheduled &&
                  pin.rootOriginDigest !==
                    owned.scope.scheduled.rootOriginDigest)
              )
                return reject();
              await verifyAndDispatch(current);
            },
            {
              transaction,
              loginSessionId: owned.scope.scheduled
                ? undefined
                : owned.scope.context.sessionId,
            },
          );
        });

      const webSearch = input.webSearch;

      const paths = [
        ['assistant', '/v1/reference'],
        ['compaction', '/v1/reference/compaction'],
        ['session-title', '/v1/reference/session-title'],
      ] as const;
      const invocation = {
        async resolve(
          request: Parameters<ResolveManagedStream>[0],
          binding: PersonVmBinding,
          signal: AbortSignal,
          kind: NativeModelAttemptKind,
          managed?: ManagedStreamSelection,
        ): Promise<ResolvedModelReference | PreparedManagedStream> {
          let stage: ModelReferenceStage = 'selection';
          const resolve = async (
            active: AbortSignal,
          ): Promise<ResolvedModelReference | PreparedManagedStream> => {
            const wanted: Awaited<ReturnType<typeof readSelection>> & {
              managed?: ManagedStreamSelection['locator'];
            } = managed
              ? { ...managed, managed: managed.locator }
              : await readSelection(request, active);
            if (
              (wanted.teamGrantEpoch &&
                (!authorizeAccount || kind === 'session-title')) ||
              (wanted.subagentGrantEpoch &&
                (!authorizeAccount || kind === 'session-title')) ||
              ((wanted.skillHistoryFence || wanted.returnFileProofIds) &&
                (!authorizeAccount || kind === 'session-title')) ||
              ((wanted.brandMediaGrant || wanted.brandMediaHistory) &&
                (!authorizeAccount || kind === 'session-title')) ||
              (wanted.mcpHistory?.length && !authorizeAccount) ||
              (wanted.mcpTools?.length &&
                (!authorizeAccount || kind !== 'assistant'))
            )
              return reject();
            if (
              !(authorizeAccount && input.scoped?.accountModelSelection) &&
              !input.scoped?.applies(binding) &&
              !sameModelRoute(wanted, input.route)
            )
              return reject();
            const selector = {
              host: binding,
              nativeSessionId: wanted.sessionId,
              signal: active,
            };
            // An authenticated new child has its own first execution. An
            // unrelated retained human observer cannot decide its authority.
            stage = 'attribution';
            const accountAdmission = await authorizeAccount?.(
              binding,
              wanted,
              kind,
              active,
              (checkpoint) => {
                stage = checkpoint;
              },
            );
            if (managed && !accountAdmission) return reject();
            stage = 'attribution';
            const childWitness =
              authorizeAccount || kind === 'session-title'
                ? null
                : await account?.child(selector);
            let matched:
              | {
                  scope: PromptOwner;
                  call: ModelCallBinding;
                  owner?: ReturnType<typeof host.startup.catalog>['owner'];
                  address: SessionAddress;
                  sourceTurn: number;
                  observation: NativeRequestObservation | null;
                  coalesced: readonly PromptOwner[];
                  delegated: boolean;
                  prompts: readonly NativePromptOccurrence[];
                  scheduled?: readonly NativeScheduledMessage[];
                  inheritedPromptIndexes: readonly number[];
                  recoveredOriginalRequestId?: string;
                  fromCheckpoint?: true;
                  accountChild?: AccountChildWitness;
                }
              | undefined = childWitness
              ? await resolveAccountContinuation(
                  wanted,
                  binding,
                  kind,
                  active,
                  childWitness,
                  childWitness,
                )
              : undefined;
            if (accountAdmission) {
              const {
                context,
                session,
                root,
                rootNativeSessionId,
                requestId,
                guest,
                attempt,
                messages,
                scheduledOnly,
                goal,
                identity,
                execution,
                address,
                assertAdmission,
              } = accountAdmission;
              const native = {
                instanceId: guest.nativeInstanceId,
                profile: wanted.adapterId,
                sessionId: session.nativeSessionId,
                rootSessionId: rootNativeSessionId,
                parentSessionId: session.parentNativeSessionId,
                ...(session.parentNativeSessionId === rootNativeSessionId &&
                  accountAdmission.subagentGrantEpoch && {
                    accountSubagent: true as const,
                  }),
                callId: randomUUID(),
                attemptKind: attempt.kind,
                attemptId: attempt.id,
                attemptTurn: attempt.turn,
                attemptCursor: attempt.cursor,
                ...(goal && {
                  goal: {
                    messageId: goal.messageId,
                    receiptId: goal.receiptId,
                  },
                }),
                ...(messages && {
                  scheduledMessageIds: messages.map(
                    ({ messageId }) => messageId,
                  ),
                  ...(scheduledOnly && { scheduledOnly: true as const }),
                }),
              };
              stage = 'model_route';
              const option = input.scoped?.accountModelSelection;
              const fallback =
                input.scoped?.select(binding, native) ?? input.route;
              const canChoose =
                option &&
                (native.parentSessionId === null ||
                  accountAdmission.subagentGrantEpoch) &&
                input.scoped?.allowsAccountSelection(binding, native);
              const pin =
                canChoose && native.attemptKind !== 'assistant'
                  ? input.scoped?.accountModelPin(binding, native)
                  : undefined;
              const useConversationChoice =
                native.attemptKind === 'assistant' ||
                (native.attemptKind === 'compaction' && !!canChoose && !pin);
              const preference = canChoose
                ? await readAccountModelAuthority(
                    active,
                    (tx) =>
                      resolveAccountModelRoute(
                        root,
                        {
                          ...option,
                          openAiSolHigh: accountAdmission.openAiSolHigh,
                          platformApi: accountAdmission.platformApi,
                        },
                        useConversationChoice
                          ? {
                              ...fallback,
                              reasoningEffort: option.reasoningEffort,
                            }
                          : (pin ?? wanted),
                        !useConversationChoice,
                        tx,
                      ),
                    (checking) => assertAdmission(checking),
                  )
                : null;
              const inheritsTitle =
                native.attemptKind === 'session-title' && !pin;
              const titleSource = inheritsTitle
                ? accountAdmission.offerModelRoute
                : undefined;
              const hasPlatformTitle =
                inheritsTitle &&
                (preference?.credentialRevision !== undefined ||
                  titleSource?.credentialRevision !== undefined);
              // A title uses the original turn's picker and credential.
              const selectedRoute = hasPlatformTitle
                ? inheritPlatformTitleModel(preference, titleSource)
                : preference;
              if (hasPlatformTitle && !selectedRoute) return reject();
              const route = selectedRoute?.selected ?? fallback;
              if (
                (canChoose && !preference) ||
                !sameModelRoute(wanted, route)
              ) {
                if (!native.accountSubagent || managed) return reject();
                // Only the verified child's own model route can carry this
                // reason. Grant metadata also appears on ordinary roots.
                throw new EgressError(
                  'DENIED',
                  'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED',
                );
              }
              if (
                accountAdmission.offerModelRoute &&
                useConversationChoice &&
                !isDeepStrictEqual(accountAdmission.offerModelRoute, preference)
              )
                return reject();
              if (
                managed &&
                !isDeepStrictEqual(
                  managed.modelChoice,
                  preference
                    ? {
                        connectionId: preference.connectionId,
                        pickerRevision: preference.pickerRevision,
                        ...(preference.credentialRevision !== undefined && {
                          credentialRevision: preference.credentialRevision,
                        }),
                        reasoningEffort: preference.selected.reasoningEffort,
                      }
                    : null,
                )
              )
                return reject();
              matched = {
                scope: {
                  context,
                  identity,
                  binding,
                  revoked:
                    accountAdmission.memoryPrompt?.revoked ?? guest.revoked,
                  runId: execution.runId,
                  requestId,
                  scopeId: attempt.prompts[0]?.scopeId ?? context.requestId,
                  adapterId: wanted.adapterId,
                  root: rootNativeSessionId,
                  sessionId: session.nativeSessionId,
                  parentSessionId: session.parentNativeSessionId ?? undefined,
                  authorityKey: context.requestId,
                  assertObserved: assertAdmission,
                  assertObservedNow: () => guest.revoked.throwIfAborted(),
                  assertCurrent: assertAdmission,
                  async assertClaimed() {
                    return reject();
                  },
                },
                call: {
                  context: structuredClone(context),
                  vm: binding,
                  execution,
                  native: accountAdmission.brandMediaAi
                    ? { ...native, brandMediaAi: true }
                    : native,
                  employeeInstanceId: identity.employeeInstanceId,
                  employeeRelease: identity.employeeVersionId,
                  allriceThreadRef: session.threadId,
                  executionGeneration: '4.0',
                  gatewayRelease:
                    host.providers.applicationBuild.manifestDigest,
                  provider: route.provider,
                  model: route.model,
                  ...(option &&
                    selectedRoute && {
                      accountModelSelection: {
                        connectionId: selectedRoute.connectionId,
                        ...(selectedRoute.credentialRevision !== undefined && {
                          credentialRevision: selectedRoute.credentialRevision,
                        }),
                        ...((useConversationChoice || hasPlatformTitle) && {
                          pickerRevision: selectedRoute.pickerRevision,
                        }),
                        reasoningEffort: selectedRoute.selected.reasoningEffort,
                      },
                    }),
                },
                address,
                sourceTurn: attempt.sourceTurn!,
                observation: attempt.observation,
                coalesced: [],
                delegated: attempt.delegated,
                prompts: attempt.prompts,
                scheduled: messages,
                inheritedPromptIndexes: attempt.inheritedPromptIndexes,
              };
            }
            const checked = new Set<string>();
            for (const [key, { scope: probe }] of selected) {
              if (matched) break;
              if (
                probe.adapterId !== wanted.adapterId ||
                !sameVmBinding(probe.binding, binding)
              )
                continue;
              if (probe.revoked.aborted) {
                await forgetPrompt(key);
                continue;
              }
              // Every admitted prompt in this authority scope shares the same
              // current subject and exact owner. Only native proof selects IDs.
              if (checked.has(probe.authorityKey)) continue;
              checked.add(probe.authorityKey);
              const resolved = await resolveSession(
                probe,
                wanted.sessionId,
                kind,
                active,
              ).catch(async (error: unknown) => {
                if (
                  error instanceof DataAccessError &&
                  error.code === 'not_found'
                ) {
                  // Resource absence can mean the requested session belongs to
                  // another root. Recheck this candidate's own selector before
                  // removing its prompt authority.
                  const keySelection = {
                    workspaceId: probe.identity.workspaceId,
                    employeeInstanceId: probe.identity.employeeInstanceId,
                    threadId: probe.identity.threadId,
                  };
                  try {
                    await requireDEntryNativeIdentity(
                      probe.context,
                      keySelection,
                    );
                  } catch (identityError) {
                    if (
                      identityError instanceof DataAccessError &&
                      identityError.code === 'not_found'
                    )
                      await forgetPrompt(key);
                    else if (!probe.revoked.aborted) throw identityError;
                  }
                  return null;
                }
                if (
                  probe.revoked.aborted ||
                  (error instanceof DataAccessError &&
                    error.code === 'authorization_denied') ||
                  (error instanceof IdentityError &&
                    error.code === 'authorization_denied')
                )
                  return null;
                throw error;
              });
              if (!resolved) continue;
              const { resource, profile, attempt } = resolved;
              if (
                profile.owner.modelAdapterId !== wanted.adapterId ||
                resource.rootNativeSessionId !== probe.root ||
                attempt.rootSessionId !== probe.root ||
                attempt.sourceTurn === null ||
                !attempt.recipient ||
                !timingSafeEqual(
                  Buffer.from(attempt.recipient),
                  Buffer.from(wanted.recipient),
                )
              )
                continue;
              if (attempt.scheduled && !attempt.prompts.length) continue;
              let proven = await findPromptContributors(
                wanted.adapterId,
                probe.root,
                binding,
                attempt.prompts,
                active,
              );
              let recoveredRunId: string | undefined;
              let recoveredOriginalRequestId: string | undefined;
              const original = attempt.observation?.originalHuman;
              const adopted = attempt.observation?.human;
              const first = attempt.prompts[0];
              if (
                !account &&
                !proven &&
                memory &&
                matchesMemoryTools(attempt.observation) &&
                original &&
                adopted?.kind === 'adopted-steering' &&
                attempt.observation?.proofState === 'adopted' &&
                kind === 'assistant' &&
                !attempt.delegated &&
                probe.context.sessionId &&
                resource.nativeSessionId === probe.root &&
                resource.parentNativeSessionId === null &&
                first &&
                original.occurrence.messageId === first.messageId &&
                original.occurrence.scopeId === first.scopeId &&
                original.occurrence.requestId === first.requestId &&
                original.occurrence.sessionId === probe.root &&
                original.occurrence.turn === attempt.sourceTurn
              ) {
                const currentPrompts = attempt.prompts.slice(1);
                const current = await findPromptContributors(
                  wanted.adapterId,
                  probe.root,
                  binding,
                  currentPrompts,
                  active,
                );
                if (
                  current &&
                  current.first.authorityKey === probe.authorityKey &&
                  currentPrompts.some(
                    (item) =>
                      item.messageId === adopted.occurrence.messageId &&
                      item.requestId === adopted.occurrence.requestId &&
                      item.scopeId === adopted.occurrence.scopeId,
                  )
                ) {
                  const pin = await getDEntryNativeRootPin(
                    probe.context,
                    {
                      workspaceId: probe.identity.workspaceId,
                      employeeInstanceId: probe.identity.employeeInstanceId,
                      threadId: probe.identity.threadId,
                    },
                    { signal: active },
                  );
                  if (
                    pin.vmId !== binding.vmId ||
                    pin.rootNativeSessionId !== probe.root
                  )
                    return reject();
                  recoveredRunId =
                    (await recoverNativeMemoryRun(
                      {
                        ...probe.identity,
                        ownerId: binding.personId,
                        loginSessionId: probe.context.sessionId,
                        threadId: resource.threadId,
                        employeeRelease: probe.identity.employeeVersionId,
                        rootOriginRef: pin.rootOriginDigest,
                        nativeOwnerRef: profile.owner.nativeInstanceId,
                        nativeProfileRef: wanted.adapterId,
                        vm: binding,
                        moduleConfigRevisionRef: memory.moduleConfigRevisionRef,
                        original,
                      },
                      active,
                    )) ?? undefined;
                  if (recoveredRunId) {
                    proven = current;
                    recoveredOriginalRequestId = first.requestId;
                  }
                }
              }
              if (!proven) return reject();
              const { first: scope, contributors: coalesced } = proven;
              if (scope.authorityKey !== probe.authorityKey) continue;
              await Promise.all(
                coalesced.map((member, index) =>
                  member.assertClaimed(
                    active,
                    attempt.prompts[index + (recoveredRunId ? 1 : 0)]!,
                  ),
                ),
              );
              if (attempt.scheduled)
                await assertOwnerSchedule(
                  profile.owner,
                  (current) => scope.assertCurrent(current),
                  resource.nativeSessionId,
                  attempt.scheduled,
                  active,
                  true,
                ).catch(rejectScheduleEgress);
              let scopeExecutions = executions.get(scope);
              if (!scopeExecutions) {
                scopeExecutions = new Map();
                executions.set(scope, scopeExecutions);
              }
              const execution = nativeRunExecutionIds(
                scopeExecutions,
                recoveredRunId ?? scope.runId,
                {
                  ...attempt,
                  sessionId: resource.nativeSessionId,
                  sourceTurn: attempt.sourceTurn,
                },
              );
              const native = {
                instanceId: profile.owner.nativeInstanceId,
                profile: profile.owner.modelAdapterId!,
                sessionId: resource.nativeSessionId,
                rootSessionId: resource.rootNativeSessionId,
                parentSessionId: resource.parentNativeSessionId,
                callId: randomUUID(),
                attemptKind: attempt.kind,
                attemptId: attempt.id,
                attemptTurn: attempt.turn,
                attemptCursor: attempt.cursor,
                ...(attempt.scheduled && {
                  scheduledMessageIds: Object.freeze(
                    attempt.scheduled.map(({ messageId }) => messageId),
                  ),
                }),
              };
              const selectedRoute =
                input.scoped?.select(binding, native) ?? input.route;
              if (!sameModelRoute(wanted, selectedRoute)) return reject();
              matched = {
                scope,
                owner: profile.owner,
                address: resource.nativeAddress!,
                sourceTurn: attempt.sourceTurn,
                observation: attempt.observation ?? null,
                coalesced,
                prompts: attempt.prompts,
                scheduled: attempt.scheduled,
                delegated: attempt.delegated,
                inheritedPromptIndexes: attempt.inheritedPromptIndexes,
                recoveredOriginalRequestId,
                call: {
                  context: structuredClone(scope.context),
                  vm: binding,
                  execution,
                  employeeInstanceId: scope.identity.employeeInstanceId,
                  employeeRelease: scope.identity.employeeVersionId,
                  allriceThreadRef: resource.threadId,
                  native,
                  executionGeneration: '4.0',
                  gatewayRelease:
                    host.providers.applicationBuild.manifestDigest,
                  provider: selectedRoute.provider,
                  model: selectedRoute.model,
                },
              };
              break;
            }
            if (!matched && account && !authorizeAccount) {
              const recovery = await account.recover(selector);
              if (recovery)
                matched = await resolveAccountContinuation(
                  wanted,
                  binding,
                  kind,
                  active,
                  recovery,
                );
            }
            if (!matched && !authorizeAccount && kind !== 'session-title')
              matched = await resolveScheduledCall(
                wanted,
                binding,
                kind,
                active,
              ).catch(rejectScheduleEgress);
            if (!matched) return reject();
            const {
              scope,
              call: proposedCall,
              owner: profileOwner,
              address,
              sourceTurn,
              observation,
              coalesced,
              prompts,
              scheduled,
              delegated,
              inheritedPromptIndexes,
              recoveredOriginalRequestId,
              accountChild,
            } = matched;
            stage = 'attribution';
            const attributed = accountAdmission
              ? await accountAdmission.bind(proposedCall, active)
              : await account?.bind(
                  proposedCall,
                  active,
                  accountChild && {
                    parentRunId: accountChild.parentRunId,
                    inheritedRequestIds: accountChild.inheritedRequestIds,
                  },
                );
            if (
              accountChild &&
              (!attributed ||
                attributed.recovering ||
                attributed.childParentRunId !== accountChild.parentRunId ||
                JSON.stringify(attributed.call) !==
                  JSON.stringify(proposedCall))
            )
              return reject();
            if (matched.fromCheckpoint && !attributed?.recovering)
              return reject();
            const call = attributed?.call ?? proposedCall;
            stage = 'model_route';
            const route = await assertCallRoute(call, active);
            const callId = call.native.callId;
            const issuanceStop = new AbortController();
            const issuance = createLinkedAbortSignal(
              [
                live,
                scope.revoked,
                ...coalesced.map((member) => member.revoked),
                route,
                issuanceStop.signal,
              ],
              managed ? undefined : { timeoutMs: 30_000 },
            );
            const effective = issuance.signal;
            const readAuthority =
              (accountChild || accountAdmission) && attributed
                ? (current: AbortSignal) =>
                    entry.persisted
                      ? attributed.assertCurrent(current)
                      : attributed.assertCanIssue(current)
                : matched.fromCheckpoint
                  ? attributed?.assertCurrent
                  : scope.scheduled?.readPin;
            let releaseModelRead: (() => void) | undefined;
            try {
              releaseModelRead =
                readAuthority &&
                host.current.registerModelRead(
                  call.context,
                  effective,
                  readAuthority,
                );
            } catch (error) {
              issuance.dispose();
              throw error;
            }
            let issued = false;
            let releaseManagedMemory: (() => void) | undefined;
            const abort = () => {
              if (!issued) {
                issuanceStop.abort(signal.reason);
                revoke();
              }
            };
            let retired = false;
            const revoke = () => {
              if (retired) return;
              retired = true;
              calls.delete(callId);
              signal.removeEventListener('abort', abort);
              effective.removeEventListener('abort', revoke);
              entry.delivery?.removeEventListener('abort', revoke);
              entry.releaseDelivery?.();
              // An issued ticket can already be in the reference registry,
              // even if admission cleanup prevents writing it to the Guest.
              issuanceStop.abort(new PersonVmError('AUTHORIZATION_DENIED'));
              issuance.dispose();
              releaseModelRead?.();
              releaseManagedMemory?.();
            };
            const entry: NonNullable<ReturnType<typeof calls.get>> = {
              scope,
              call,
              revokedAt: effective,
              revoke,
              redeemed: false,
              route,
              business: attributed,
              account: accountAdmission,
              accountChild,
              delegated,
              prompts,
              scheduled,
              inheritedPromptIndexes,
            };
            calls.set(callId, entry);
            effective.addEventListener('abort', revoke, { once: true });
            try {
              // Denial at egress removes the pending context before it can issue a ticket.
              signal.addEventListener('abort', abort, { once: true });
              effective.throwIfAborted();
              let dispatchStage: ModelReferenceStage = 'gateway_admission';
              const prepare = async (admitted: AbortSignal) => {
                let accountPrompt = accountAdmission?.memoryPrompt;
                if (managed) {
                  try {
                    accountPrompt =
                      await accountAdmission?.readManagedMemoryPrompt?.(
                        admitted,
                      );
                  } catch (error) {
                    if (admitted.aborted && error === admitted.reason)
                      throw new ModelGatewayError('ADMISSION_CLOSED', {
                        cause: error,
                      });
                    throw error;
                  }
                }
                if (managed && accountPrompt) {
                  const { revoked } = accountPrompt;
                  const retire = () => issuanceStop.abort(revoked.reason);
                  revoked.addEventListener('abort', retire, { once: true });
                  releaseManagedMemory = () =>
                    revoked.removeEventListener('abort', retire);
                  if (revoked.aborted) retire();
                  admitted.throwIfAborted();
                }
                const returnPrompt =
                  accountAdmission?.teamReturnVocational &&
                  (await accountAdmission.teamReturnVocational.readPrompt(
                    admitted,
                  ));
                dispatchStage = 'execution_evidence';
                const inherited = new Set(inheritedPromptIndexes);
                const firstObservedIndex = recoveredOriginalRequestId ? 1 : 0;
                const direct = coalesced.filter(
                  (_, index) => !inherited.has(index + firstObservedIndex),
                );
                if (entry.business)
                  entry.business.assertInherited(
                    accountChild?.inheritedRequestIds ??
                      prompts
                        .filter((_member, index) => inherited.has(index))
                        .map(({ requestId }) => requestId),
                  );
                else
                  await assertDelegatedOrigins(
                    scope,
                    coalesced.filter((_, index) =>
                      inherited.has(index + firstObservedIndex),
                    ),
                    call,
                    admitted,
                  );
                dispatchStage = 'vocational_admission';
                const vocationalAdmission =
                  vocational && accountAdmission
                    ? await prepareVocationalAdmission(
                        { ...accountAdmission, memoryPrompt: accountPrompt },
                        observation,
                        admitted,
                      ).catch((error: unknown) => {
                        if (
                          managed &&
                          error instanceof Error &&
                          error.message === vocationalToolUnavailable
                        )
                          throw new ModelGatewayError('AUTHORIZATION_DENIED', {
                            cause: error,
                          });
                        throw error;
                      })
                    : undefined;
                dispatchStage = 'execution_evidence';
                const evidence = await persistExecution(
                  call,
                  scope,
                  accountAdmission?.goal
                    ? [accountAdmission.goal.messageId]
                    : scope.scheduled || call.native.scheduledOnly
                      ? scheduled!.map(({ messageId }) => messageId)
                      : accountChild
                        ? [...accountChild.inheritedRequestIds].sort()
                        : prompts.map((member) => member.requestId).sort(),
                  direct.map((member) => member.requestId).sort(),
                  delegated,
                  {
                    build: host.nativeExecutionBuild ?? null,
                    observation,
                    prompts,
                    moduleConfigRevisionRef:
                      (!accountAdmission || accountPrompt) &&
                      matchesMemoryTools(observation)
                        ? memory?.moduleConfigRevisionRef
                        : undefined,
                    recoveredOriginalRequestId,
                    accountSchedule: accountAdmission?.scheduleTurn,
                    toolDelegation: accountAdmission?.toolDelegation,
                    accountGoal: accountAdmission?.goal,
                    managedTools: vocationalAdmission?.declarations,
                    teamReturnAuthority: vocationalAdmission?.teamReturn,
                    ...((accountChild ||
                      (accountAdmission &&
                        delegated &&
                        accountAdmission.session.parentNativeSessionId !==
                          null)) && {
                      accountDelegated: true,
                    }),
                  },
                  admitted,
                  entry.business,
                );
                entry.persisted = true;
                const business = entry.business;
                const ordinaryBusiness =
                  accountAdmission?.loginSessionId &&
                  !accountAdmission.goal &&
                  !accountAdmission.rootRelay &&
                  !accountAdmission.teamRootRelay &&
                  !accountAdmission.toolDelegation &&
                  !accountAdmission.brandMediaAi &&
                  business &&
                  !business.recovering &&
                  call.native.parentSessionId === null &&
                  call.native.sessionId === call.native.rootSessionId &&
                  !delegated &&
                  !scheduled &&
                  !recoveredOriginalRequestId &&
                  kind === 'assistant'
                    ? business
                    : undefined;
                if (!ordinaryBusiness)
                  await assertPersistedExecution(
                    call,
                    admitted,
                    scope.scheduled,
                    entry.business,
                    accountAdmission?.scheduleTurn,
                    accountAdmission?.goal,
                  );
                if (recoveredOriginalRequestId && !evidence?.request.human)
                  return reject();
                const adoptedHuman = evidence?.request.human;
                const human = adoptedHuman?.occurrence;
                const humanAuthor =
                  human &&
                  (accountPrompt
                    ? isDeepStrictEqual(observation?.human, adoptedHuman)
                      ? scope
                      : undefined
                    : coalesced.find(
                        (member) =>
                          member.sessionId === human.sessionId &&
                          member.scopeId === human.scopeId &&
                          member.requestId === human.requestId,
                      ));
                if (evidence?.origin.moduleConfigRevisionRef && humanAuthor) {
                  entry.memoryEvidence = evidence;
                  entry.memoryAuthor = humanAuthor;
                }
                const returnAuthor =
                  evidence?.request.teamReturn &&
                  returnPrompt &&
                  evidence.request.teamReturn.occurrence.sessionId ===
                    scope.sessionId &&
                  evidence.request.teamReturn.occurrence.scopeId ===
                    scope.scopeId &&
                  evidence.request.teamReturn.occurrence.requestId ===
                    scope.requestId
                    ? scope
                    : undefined;
                const author = humanAuthor ?? returnAuthor;
                if (vocationalAdmission && !author) return reject();
                if (
                  vocationalAdmission &&
                  observation?.vocationalFiles &&
                  evidence?.request.human
                ) {
                  const reader = (
                    [
                      ['all', ['workspace.project', 'python.execute']],
                      ['document', ['workspace.document.read']],
                      ['csv', ['cloud.process.execute']],
                    ] as const
                  )
                    .map(([fileScope, tools]) => ({
                      fileScope,
                      pins: tools.flatMap(
                        (tool) => vocationalAdmission.pins.get(tool) ?? [],
                      ),
                    }))
                    .find(({ pins }) => pins.length > 0);
                  if (reader)
                    entry.vocationalFileRequest = {
                      request: evidence.request,
                      ...reader,
                    };
                }
                dispatchStage = 'reserve_call';
                if (managed) {
                  const prove = accountAdmission?.assertManagedAttempt;
                  if (!prove) return reject();
                  await proveManagedAttempt(() => prove(admitted));
                }
                if (ordinaryBusiness) {
                  // Recheck the current login after the native attempt proof.
                  // The managed reservation commits under that same row lock.
                  const { projection, loginDeadline } =
                    await readAccountExecutionProjection(
                      call,
                      ordinaryBusiness,
                      admitted,
                      accountAdmission?.withModelEvidence,
                      managed
                        ? (tx) => host.reserveNativeModelCall(call, tx)
                        : undefined,
                    );
                  entry.executionProjection = projection;
                  if (!managed && performance.now() >= loginDeadline)
                    return reject();
                }
                if (!ordinaryBusiness || !managed)
                  await host.reserveNativeModelCall(call);
                admitted.throwIfAborted();
                if (kind === 'assistant')
                  for (const member of direct)
                    sourceExecutions.set(member, call.execution);
                if (
                  profileOwner &&
                  !delegated &&
                  !scope.scheduled &&
                  coalesced.length
                )
                  trackTurn(
                    scope,
                    profileOwner,
                    address,
                    sourceTurn,
                    coalesced,
                  );
                if (evidence && author) {
                  const toolPrompt = returnAuthor
                    ? returnPrompt
                    : accountPrompt;
                  // Model references and tool facts use separate
                  // transports. A later request cannot evict an older
                  // receipt before the prompt carrier has drained.
                  if (
                    toolPrompt &&
                    (entry.memoryAuthor === author || vocationalAdmission)
                  ) {
                    // Keep receipts for earlier attempts until the scoped prompt is retired.
                    if (!toolRequests.has(author))
                      toolRequests.set(author, new Map());
                    toolPrompt.register(
                      evidence.request.nativeAttemptId,
                      (fact, signal, args) =>
                        publishMemoryCall(author, fact, signal, args),
                    );
                  }
                  toolRequests
                    .get(author)
                    ?.set(evidence.request.nativeAttemptId, {
                      ...evidence,
                      business: entry.business,
                      vocationalAdmission,
                      readCurrentMaterialHistory: () =>
                        entry.currentMaterialHistory,
                    });
                }
              };
              if (managed) {
                return {
                  call,
                  lifetime: effective,
                  prepare,
                  wake: accountAdmission?.loginSessionId
                    ? (active, resume) => {
                        const context = {
                          ...call.context,
                          requestId: randomUUID(),
                        };
                        return host.current.withCurrentSelection(
                          context,
                          scope.identity,
                          active,
                          () => resume(context),
                        );
                      }
                    : undefined,
                  close: revoke,
                };
              }
              input.bindReference(call, signal);
              return {
                context: call.context,
                onAuthorizationFailure(error, current) {
                  logModelReferenceFailure(
                    'egress_authorization',
                    error,
                    current,
                  );
                },
                async dispatch(response, current) {
                  try {
                    current.throwIfAborted();
                    using authorizationLink = createLinkedAbortSignal([
                      current,
                      effective,
                    ]);
                    const authorization = authorizationLink.signal;
                    const reference = await host.issueReference(
                      call,
                      authorization,
                      async (admitted) => {
                        await prepare(admitted);
                        dispatchStage = 'issue_reference';
                        return input.issueCall(
                          call,
                          effective,
                          wanted.recipient,
                        );
                      },
                    );
                    authorization.throwIfAborted();
                    issued = true;
                    const liveDisclosureLoginIds =
                      accountAdmission?.liveDisclosureLoginIds;
                    if (liveDisclosureLoginIds)
                      response.setHeader(
                        'x-allrice-live-disclosure-logins',
                        JSON.stringify(liveDisclosureLoginIds),
                      );
                    const teamReturnDisclosure =
                      accountAdmission?.teamReturnReport?.disclosure;
                    if (teamReturnDisclosure)
                      response.setHeader(
                        'x-allrice-team-return-disclosure',
                        JSON.stringify(teamReturnDisclosure),
                      );
                    if (
                      kind === 'assistant' &&
                      wanted.mcpTools &&
                      accountAdmission
                    )
                      response.setHeader(
                        'x-allrice-mcp-model-execution',
                        accountAdmission.execution.executionId,
                      );
                    response.writeHead(200, {
                      'content-type': 'application/json',
                      'cache-control': 'no-store',
                    });
                    response.end(JSON.stringify({ reference }));
                  } catch (error) {
                    logModelReferenceFailure(dispatchStage, error, current);
                    issuanceStop.abort(error);
                    revoke();
                    if (scheduled) return rejectScheduleEgress(error);
                    throw error;
                  } finally {
                    signal.removeEventListener('abort', abort);
                  }
                },
              };
            } catch (error) {
              revoke();
              throw error;
            }
          };
          try {
            return await run(signal, resolve);
          } catch (error) {
            logModelReferenceFailure(stage, error, signal);
            throw error;
          }
        },
      };

      const references = paths.map<ManagedHostService>(([kind, path]) => ({
        id: 'model-reference',
        path,
        method: 'POST',
        admissionOwner: 'service',
        async resolve(request, binding, signal) {
          const reference = await invocation.resolve(
            request,
            binding,
            signal,
            kind,
          );
          if (!('dispatch' in reference)) return reject();
          return reference;
        },
      }));
      const resolveManaged: ResolveManagedStream | undefined = managedStream
        ? (request, binding, signal) =>
            managedStream.resolve(
              request,
              binding,
              signal,
              async (selection) => {
                const stream = await invocation.resolve(
                  request,
                  binding,
                  signal,
                  'assistant',
                  selection,
                );
                if (!('prepare' in stream)) return reject();
                return stream;
              },
            )
        : undefined;
      const delivery = createTurnDelivery({ calls, host, run, assertCall });
      let closing: Promise<void> | undefined;
      const owner: Installed = {
        assertPreparedInput(call, input) {
          const expected = calls.get(call.native.callId)?.account
            ?.draftSkillInput;
          if (
            expected &&
            !hasDraftSkillInvocations(
              input.messages,
              expected.messageId,
              expected.skills,
            )
          )
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
        requiresCompleteModelRequest(call) {
          return (
            calls.get(call.native.callId)?.account
              ?.requiresCompleteModelRequest ?? false
          );
        },
        recordsPersonalMemory(call) {
          const entry = calls.get(call.native.callId);
          // Root Goal and scheduled assistant turns can attest an empty
          // memory context. History projection preserves their tool pairs
          // when it has this proof.
          if (
            !entry?.account ||
            call.native.attemptKind !== 'assistant' ||
            call.native.parentSessionId ||
            call.native.brandMediaAi ||
            entry.account.rootRelay ||
            call.context.actor.type !== 'user'
          )
            return false;
          if (
            !entry.delivery ||
            !entry.persisted ||
            JSON.stringify(call) !== JSON.stringify(entry.call)
          )
            return reject();
          return true;
        },
        teamModelDispatchGuard(call, signal) {
          const entry = calls.get(call.native.callId);
          if (!entry?.account) return;
          const lock = entry.account.lockPluginModelDispatch;
          if (!lock && entry.prompts.length < 2) return;
          return async (tx, writer, readLockedPrincipal) => {
            if (
              calls.get(call.native.callId) !== entry ||
              !entry.delivery ||
              !entry.persisted ||
              JSON.stringify(call) !== JSON.stringify(entry.call)
            )
              return reject();
            return withLinkedAbortSignal(
              [signal, writer ?? signal, entry.delivery],
              async (active) => {
                const transaction = tx as BusinessTransaction;
                const guard = await lock?.(
                  active,
                  transaction,
                  readLockedPrincipal,
                );
                return withSteerLoginGuard(entry, transaction, active, guard);
              },
            );
          };
        },
        async lockAccountExecution(
          call,
          signal,
          transaction,
          readLockedPrincipal,
        ) {
          const entry = calls.get(call.native.callId);
          if (
            !entry?.account ||
            !entry.delivery ||
            !entry.persisted ||
            JSON.stringify(call) !== JSON.stringify(entry.call)
          )
            return reject();
          using currentLink = createLinkedAbortSignal([signal, entry.delivery]);
          const current = currentLink.signal;
          const tx = transaction as BusinessTransaction;
          const guard = await entry.account.lockAdmission(
            current,
            tx,
            readLockedPrincipal,
          );
          return withSteerLoginGuard(entry, tx, current, guard);
        },
        hasAccountAttribution(call) {
          const entry = calls.get(call.native.callId);
          return (
            !!entry?.business &&
            !entry.revokedAt.aborted &&
            JSON.stringify(entry.call) === JSON.stringify(call)
          );
        },
        assertCall,
        withFirstWritePreparation,
        withScheduledDispatch,
        withGoalDispatch,
        confirmStopped: input.confirmTransportStopped,
        ...delivery,
        readModelImage: createTurnImageReader(run, readAuthorizedCall),
        resolveManaged,
        references: [
          ...references,
          ...createTurnSearchServices(input, host, {
            webSearch,
            authorizeAccountSearch,
            run,
            selected,
            live,
            resolveLiveSession,
            findPromptContributors,
          }),
          ...(input.materialsProjectProxy
            ? createTurnMaterialsProjectProxyServices({
                bind: input.materialsProjectProxy.bind,
                vm: host.vm,
                admission: host.admission,
                scopedApplies: input.scoped?.applies,
                authorizeAccountScienceProxy,
                run,
                selected,
                live,
                resolveLiveSession,
                findPromptContributors,
              })
            : []),
        ],
        accountWebSearchEnabled: authorizeAccountSearch !== undefined,
        readMemoryIndex,
        prepareReferences: (() => {
          const basePrepareReferences = createTurnReferenceContext({
            calls,
            prepareFileMentions,
            readAuthorizedCall,
            vocational,
          });
          return async (call, messages, signal, assertVisualInput) => {
            const entry = calls.get(call.native.callId);
            const runPrepare = () =>
              basePrepareReferences(call, messages, signal, assertVisualInput);
            const prepared =
              entry?.account?.withPreparedFirstWrite &&
              entry.vocationalFileRequest
                ? await entry.account.withPreparedFirstWrite(signal, runPrepare)
                : await runPrepare();
            const current =
              entry && calls.get(call.native.callId) === entry
                ? entry
                : undefined;
            const authorized = bindMaterialReferenceLogins(
              prepared,
              current?.account?.currentMaterialLoginIds,
            );
            if (authorized && current) {
              callsWithPreparedReferences.add(current);
              if (
                authorized.materialHistory !== undefined &&
                (authorized.materialHistory.length === 0 ||
                  authorized.materialLoginIds?.length)
              )
                current.currentMaterialHistory = authorized.materialHistory;
            }
            return authorized;
          };
        })(),
        async withMemoryIndex(call, signal, authority, start) {
          if (!authority) return reject();
          await readMemoryIndex(call, signal, 'dispatch', { authority, start });
        },
        redeem(call, signal) {
          const entry = calls.get(call.native.callId);
          if (
            !entry ||
            entry.redeemed ||
            JSON.stringify(entry.call) !== JSON.stringify(call)
          )
            return reject();
          signal.throwIfAborted();
          entry.redeemed = true;
          entry.revokedAt.removeEventListener('abort', entry.revoke);
          if (entry.account) {
            entry.deliveryStop = new AbortController();
            entry.observationStop = new AbortController();
          }
          const delivery = createLinkedAbortSignal([
            live,
            entry.scope.revoked,
            entry.route,
            signal,
            ...(entry.account?.assertManagedAttempt ? [entry.revokedAt] : []),
            ...(entry.deliveryStop ? [entry.deliveryStop.signal] : []),
          ]);
          if (delivery.signal.aborted) {
            entry.revoke();
            delivery.signal.throwIfAborted();
          }
          entry.delivery = delivery.signal;
          entry.releaseDelivery = delivery.dispose;
          delivery.signal.addEventListener('abort', entry.revoke, {
            once: true,
          });
        },
        async resolveSendRoute({ modelAdapterId, binding }, signal) {
          using activeLink = createLinkedAbortSignal([signal, live]);
          const active = activeLink.signal;
          if (!input.scoped?.applies(binding))
            await input.assertRouteCurrent(active);
          if (!modelAdapterId) throw new PersonVmError('RUNTIME_NOT_READY');
          active.throwIfAborted();
          return {
            provider: input.route.provider,
            model: input.route.model,
            revoked: live,
          };
        },
        async activity(binding, signal) {
          signal.throwIfAborted();
          let activeTurns = 0;
          for (const entry of calls.values())
            if (entry.redeemed && sameVmBinding(entry.call.vm, binding))
              activeTurns++;
          // Model streams alone cannot prove that the autonomous VM is idle.
          return {
            binding,
            observedAt: new Date().toISOString(),
            state: 'unknown',
            activeTurns,
            activeJobs: 0,
            activeSubtasks: 0,
            pendingApprovals: 0,
          };
        },
        close() {
          if (closing) return closing;
          stopped.abort();
          uninstall();
          uninstallPrompt();
          return (closing = (async () => {
            while (operations.size) await Promise.allSettled([...operations]);
            await Promise.all([...selected.keys()].map(forgetPrompt));
          })());
        },
      };
      installed = owner;
      const journal = host.account ?? host.startup;
      void run(live, (active) =>
        reconcileNativeRunTerminals(journal, active),
      ).catch(() => {});
      if (host.account) {
        const account = host.account;
        void run(live, (active) =>
          reconcileRetiredNativeGoalRuns(account, active),
        ).catch(() => {});
      }
      if (deliveryStorage)
        void run(live, (active) =>
          reconcileNativeDeliveries(journal, deliveryStorage, active),
        ).catch(() => {});
      return owner;
    },
  };
}
