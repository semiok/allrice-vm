import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  sameDEntryIdentity,
  ChatSessionSchema,
  type DEntryIdentity,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  DEntryAuthoritySetupCleanupUnknown,
  EmployeeInstanceError,
  getDEntryHistoryRootPin,
  getDEntryPageNativeRoot,
  isDEntryNativeTitleRetryable,
  registerDEntryPageNativeRoot,
  syncDEntryNativeRootTitle,
  resolveDEntryIdentity,
  runDEntryAdmittedActivity,
  watchDEntryNativeRosterAuthority,
  type DEntryHistoryRootPin,
  type DEntryNativeBirthArtifact,
  type DEntryPageForkSource,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { nativeSessionRoot } from '@allrice/d-entry-principal/policy';
import type {
  DEntryPageNativeCall,
  DEntryPrincipalActivity,
  DEntryPrincipalControlScope,
} from '@allrice/d-entry-principal/types';
import {
  currentDEntryRequest,
  dEntryHttpProblem,
  type DEntryHttpDependencies,
} from './http.js';
import { ownDEntryCatalog } from './native-data.js';
import {
  currentDEntryNativeOwner,
  DEntryNativeUnavailable,
  DEntryScheduleJoinUnknown,
  resolveDEntryNativeResource,
  sameDEntryVmBinding,
  type ResolvedDEntryNativeOwner,
} from './native-owner.js';
import type { DEntryFixedProfileSource } from './released-profile.js';
import { openFollowAuthority } from './follow-authority.js';
import { dEntryStartupTiming } from './startup-timing.js';
import { createDEntryScheduleReader } from './schedules.js';

type Selection = { organizationId: string; selection: DEntrySelectionInput };
export type DEntryPageDependencies = DEntryHttpDependencies & {
  historyIdentity: typeof resolveDEntryIdentity;
  historyRoot: typeof getDEntryHistoryRootPin;
  scheduleDirectory?: Parameters<typeof createDEntryScheduleReader>[2];
  watchTerminal?(
    ...args: Parameters<typeof watchDEntryNativeRosterAuthority>
  ): ReturnType<DEntryHttpDependencies['watch']>;
} & Partial<typeof pageRootStore>;
const pageRootStore = {
  findRoot: getDEntryPageNativeRoot,
  registerRoot: registerDEntryPageNativeRoot,
};
export const dEntryPageHistory = {
  historyIdentity: resolveDEntryIdentity,
  historyRoot: getDEntryHistoryRootPin,
};

const denied = () => new DataAccessError('authorization_denied');
export class DEntryPageSwitchUnavailable extends Error {}

/** Identifies an authority read denial or a business denial with proven cleanup. */
export class DEntryPageAuthorityDenied extends Error {
  constructor(readonly reason: unknown) {
    super('D entry page authority denied', { cause: reason });
  }
}

export function isDEntryPageAuthorityWithdrawal(reason: unknown) {
  if (reason instanceof DEntryPageAuthorityDenied) return true;
  const { status } = dEntryHttpProblem(reason);
  return (
    status === 401 ||
    status === 404 ||
    (reason instanceof EmployeeInstanceError &&
      reason.code === 'instance_archived') ||
    (reason instanceof PersonVmError && reason.code === 'LEASE_LOST')
  );
}

function pageAuthorityFailure(error: unknown) {
  return isDEntryPageAuthorityWithdrawal(error) &&
    !(error instanceof DEntryPageAuthorityDenied)
    ? new DEntryPageAuthorityDenied(error)
    : error;
}

export async function readDEntryPageAuthority<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    throw pageAuthorityFailure(error);
  }
}
function sameRoot(a: DEntryHistoryRootPin, b: DEntryHistoryRootPin) {
  return (
    sameDEntryIdentity(a.identity, b.identity) &&
    a.rootNativeSessionId === b.rootNativeSessionId &&
    a.rootOriginDigest === b.rootOriginDigest &&
    a.rootBindingRef === b.rootBindingRef &&
    a.vmId === b.vmId
  );
}
function sameSelection(a: DEntrySelectionInput, b: DEntrySelectionInput) {
  return (
    a.workspaceId === b.workspaceId &&
    a.employeeInstanceId === b.employeeInstanceId &&
    a.threadId === b.threadId
  );
}
export type DEntryPageHandle = Readonly<{
  scope: DEntryPrincipalControlScope;
  bindingRef: string;
  fixedProfile?: DEntryFixedProfileSource;
  identity: DEntryIdentity;
  root: DEntryHistoryRootPin | null;
  sessionId: RequestContext['sessionId'];
  vmBinding: Awaited<
    ReturnType<typeof currentDEntryNativeOwner>
  >['view']['receipt']['binding'];
  signal: AbortSignal;
  schedule?: ReturnType<typeof createDEntryScheduleReader>;
  confirmThreadSwitch(
    requestId: string,
    threadId: string,
    direct?: boolean,
  ): (() => void) | undefined;
  reserveThreadSwitch(
    requestId: string,
    threadId: string,
    direct?: boolean,
  ): { drained: Promise<unknown>; release(): void } | undefined;
  runThreadWrite<T>(invoke: () => Promise<T>): Promise<T>;
  assertCurrent(signal: AbortSignal): Promise<void>;
  requestNativeTitle(nativeSessionId: string): void;
  syncNativeTitle(nativeSessionId: string, signal: AbortSignal): Promise<void>;
  subscribeDirectoryChanges?(notify: () => void): () => void;
  watchFollow(
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof openFollowAuthority>> | undefined>;
  authorizeFollow(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<(() => Promise<void>) | undefined>;
  authorizeHistory(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<{
    root: DEntryHistoryRootPin;
    resource: Awaited<ReturnType<typeof resolveDEntryNativeResource>>;
  }>;
  canReuseNativeSession(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  authorizeForkSource(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<DEntryPageForkSource>;
  readGuestBirthArtifact?(
    signal: AbortSignal,
  ): Promise<DEntryNativeBirthArtifact | undefined>;
  registerNativeSession(
    nativeSessionId: string,
    forkSource: DEntryPageForkSource | undefined,
    signal: AbortSignal,
    birthArtifact?: DEntryNativeBirthArtifact,
  ): Promise<
    Awaited<ReturnType<typeof registerDEntryPageNativeRoot>>['thread']
  >;
  invokeTerminal(
    call: DEntryPageNativeCall,
    signal: AbortSignal,
  ): ReturnType<DEntryPrincipalControlScope['invokePage']>;
  authorize(
    nativeSessionId: string,
    effect: 'read' | 'write',
    signal: AbortSignal,
  ): ReturnType<typeof resolveDEntryNativeResource>;
  invalidate(reason: unknown): void;
  use<T>(
    signal: AbortSignal,
    operation: (active: AbortSignal) => Promise<T>,
  ): Promise<T>;
}>;

export function createDEntryPageRequests(deps: DEntryPageDependencies) {
  const pages = new Map<
    string,
    {
      sessionId: RequestContext['sessionId'];
      selection: DEntrySelectionInput;
      page: DEntryPageHandle;
    }
  >();
  const terminalScopes = new Map<
    string,
    Promise<DEntryPrincipalControlScope>
  >();

  function terminalScope(
    context: RequestContext,
    pageIdentity: DEntryIdentity,
    pageOwner: ResolvedDEntryNativeOwner,
  ) {
    const identity = { ...pageIdentity, threadId: null };
    const key = JSON.stringify([
      context.sessionId,
      identity,
      pageOwner.bindingRef,
    ]);
    const existing = terminalScopes.get(key);
    if (existing) return existing;
    const opening = Promise.resolve().then(async () => {
      let authority: Awaited<ReturnType<typeof deps.watch>> | undefined;
      let activity: DEntryPrincipalActivity | undefined;
      let scope: DEntryPrincipalControlScope | undefined;
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= Promise.resolve().then(async () => {
          authority?.revoked.removeEventListener('abort', lost);
          scope?.revoked.removeEventListener('abort', lost);
          const results = await Promise.allSettled([
            activity?.close(),
            authority?.close(),
          ]);
          if (results.some((result) => result.status === 'rejected'))
            throw Error('D_ENTRY_TERMINAL_JOIN_UNKNOWN');
          if (terminalScopes.get(key) === opening) terminalScopes.delete(key);
        }));
      function lost() {
        void close().catch(() => {
          // Keep this exact binding fenced when native cleanup cannot be confirmed.
          console.error('[d-entry-terminal] D_ENTRY_TERMINAL_JOIN_UNKNOWN');
        });
      }
      try {
        // Authorization belongs to the login and employee, independent of the
        // browser page and its selected thread. This scope owns native PTYs.
        const current = await currentDEntryNativeOwner(
          deps.owners,
          context,
          identity,
          pageOwner.revoked,
        );
        if (
          current.view.bindingRef !== pageOwner.bindingRef ||
          !sameDEntryVmBinding(
            current.view.receipt.binding,
            pageOwner.receipt.binding,
          )
        )
          throw denied();
        const verifyOwner = async (signal: AbortSignal) => {
          await current.owner.assertCurrent(context, signal);
          if (
            current.owner.bindingRef !== current.view.bindingRef ||
            !sameDEntryVmBinding(
              current.owner.receipt.binding,
              current.view.receipt.binding,
            ) ||
            current.owner.receipt.rosterDigest !==
              current.view.receipt.rosterDigest
          )
            throw denied();
        };
        authority = await (
          deps.watchTerminal ?? watchDEntryNativeRosterAuthority
        )(
          context,
          {
            workspaceId: identity.workspaceId,
            employeeInstanceId: identity.employeeInstanceId,
          },
          identity,
          current.signal,
          { verifyBinding: verifyOwner, verifyRoster: verifyOwner },
        );
        const active = authority.revoked;
        active.throwIfAborted();
        authority.revoked.addEventListener('abort', lost, { once: true });
        activity = current.owner.acquirePrincipal(
          context,
          {
            scopeId: randomUUID(),
            identity,
            access: 'page',
            terminalOwner: true,
          },
          active,
        );
        scope = await activity.run(active);
        scope.revoked.addEventListener('abort', lost, { once: true });
        active.throwIfAborted();
        scope.revoked.throwIfAborted();
        return scope;
      } catch (error) {
        await close();
        throw error;
      }
    });
    terminalScopes.set(key, opening);
    return opening;
  }

  async function authenticate(
    token: string,
    input: Selection,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const context = await deps.authenticate(token, {
      organizationId: input.organizationId,
      workspaceId: input.selection.workspaceId,
    });
    signal.throwIfAborted();
    if (!context) throw new DataAccessError('authentication_required');
    return context;
  }

  async function currentHistory(
    context: RequestContext,
    input: Selection,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const identity = await deps.historyIdentity(
      context,
      input.selection,
      'history',
    );
    signal.throwIfAborted();
    return { context, identity };
  }

  async function history(token: string, input: Selection, signal: AbortSignal) {
    return currentHistory(
      await authenticate(token, input, signal),
      input,
      signal,
    );
  }

  async function own(
    token: string,
    input: Selection,
    signal: AbortSignal,
    stop: AbortSignal,
    opened: (page: DEntryPageHandle) => Promise<void>,
    revoked: (reason: unknown) => void,
    previous?: DEntryPageHandle,
    dispatchSwitch?: (requestId: string, threadId: string) => void,
    borrowable = true,
    reconnect?: {
      sessionId: string;
      identity: DEntryIdentity;
      bindingRef: string;
      priorScopeIsActive(): boolean;
    },
    onRetired?: () => void,
  ) {
    if (!borrowable && (previous || input.selection.threadId)) throw denied();
    // The explicit editor open may bind a new root on an existing Host.
    // This path never starts a VM to make a missing cold source exist.
    const timing = dEntryStartupTiming('page-open');
    // These reads precede the authority watcher and any admission. A peer
    // employee-wide open may already own the reconnect claim.
    async function readPreflight() {
      const original = await timing.run('history-authority', () =>
        readDEntryPageAuthority(() => history(token, input, signal)),
      );
      const existing = input.selection.threadId
        ? await timing.run('history-root', () =>
            readDEntryPageAuthority(() =>
              deps.historyRoot(original.context, input.selection),
            ),
          )
        : null;
      if (reconnect) {
        if (original.context.sessionId !== reconnect.sessionId)
          throw new DataAccessError('authentication_required');
        if (
          !sameDEntryIdentity(original.identity, {
            ...reconnect.identity,
            threadId: input.selection.threadId ?? null,
          }) ||
          (input.selection.threadId && !existing)
        )
          throw denied();
      }
      if (
        previous &&
        (!input.selection.threadId ||
          !existing ||
          !previous.root ||
          existing.rootNativeSessionId === previous.root.rootNativeSessionId ||
          original.context.sessionId !== previous.sessionId ||
          !sameDEntryIdentity(original.identity, {
            ...previous.identity,
            threadId: input.selection.threadId,
          }))
      )
        throw new DEntryPageSwitchUnavailable();
      signal.throwIfAborted();
      const data = deps.data();
      if (!data) throw new DEntryNativeUnavailable();
      if (existing && !sameDEntryIdentity(existing.identity, original.identity))
        throw denied();
      const auth = await timing.run('current-authority', () =>
        readDEntryPageAuthority(() =>
          currentDEntryRequest(deps, token, input, signal),
        ),
      );
      if (
        auth.context.sessionId !== original.context.sessionId ||
        !sameDEntryIdentity(auth.identity, original.identity)
      )
        throw denied();
      return { existing, data, auth };
    }
    const { existing, data, auth } = await readPreflight().catch(
      (error: unknown) => {
        onRetired?.();
        throw error;
      },
    );
    const authority = await timing
      .run('watch-authority', () =>
        readDEntryPageAuthority(() =>
          deps.watch(auth.context, input.selection, auth.identity, signal),
        ),
      )
      .catch((error: unknown) => {
        // The watcher joins failed setup before rethrowing the original
        // failure. Only its explicit cleanup receipt can leave a live join.
        if (!(error instanceof DEntryAuthoritySetupCleanupUnknown))
          onRetired?.();
        throw error;
      });
    let failure: { error: unknown } | undefined;
    let admissionSettled = true;
    try {
      const active = AbortSignal.any([signal, authority.revoked]);
      const current = await timing.run('host-owner-and-roster', () =>
        readDEntryPageAuthority(() =>
          currentDEntryNativeOwner(
            deps.owners,
            auth.context,
            auth.identity,
            active,
          ),
        ),
      );
      if (!current.owner.controlReady()) throw new DEntryNativeUnavailable();
      if (reconnect) {
        if (current.view.bindingRef !== reconnect.bindingRef) throw denied();
        // The client may name an old scope only as a waiting condition,
        // after its own session, selection and VM binding are verified.
        if (reconnect.priorScopeIsActive()) throw new DEntryNativeUnavailable();
      }
      if (
        previous &&
        (previous.signal.aborted ||
          current.view.bindingRef !== previous.bindingRef ||
          !sameDEntryVmBinding(
            current.view.receipt.binding,
            previous.vmBinding,
          ) ||
          existing?.vmId !== previous.vmBinding.vmId)
      )
        throw new DEntryPageSwitchUnavailable();
      async function assertHost(caller: AbortSignal) {
        const next = await currentDEntryRequest(deps, token, input, caller);
        if (
          next.context.sessionId !== auth.context.sessionId ||
          !sameDEntryIdentity(auth.identity, next.identity)
        )
          throw denied();
        await current.owner.assertCurrent(next.context, caller);
        if (
          current.owner.bindingRef !== current.view.bindingRef ||
          !sameDEntryVmBinding(
            current.owner.receipt.binding,
            current.view.receipt.binding,
          )
        )
          throw denied();
        if (!current.owner.controlReady()) throw new DEntryNativeUnavailable();
        caller.throwIfAborted();
        return next.context;
      }
      let root = existing;
      const prepareEditorRoot = data.prepareEditorRoot;
      if (!root && input.selection.threadId && prepareEditorRoot) {
        root = await timing.run('native-root', () => {
          return prepareEditorRoot({
            ...auth,
            owner: current.owner,
            async assertCurrent(caller) {
              await assertHost(caller);
            },
            signal: current.signal,
          });
        });
      }
      const pin = root;
      if (
        pin &&
        (!sameDEntryIdentity(pin.identity, auth.identity) ||
          pin.vmId !== current.view.receipt.binding.vmId)
      )
        throw denied();
      async function assertCurrent(caller: AbortSignal) {
        const next = await assertHost(caller);
        if (
          pin &&
          !sameRoot(
            await deps.root(next, input.selection, { signal: caller }),
            pin,
          )
        )
          throw denied();
        caller.throwIfAborted();
      }
      const operationId = randomUUID();
      const owner = await timing.run('admission-editor-proof', () =>
        readDEntryPageAuthority(() =>
          data.resolveAdmissionOwner({
            ...auth,
            owner: current.owner,
            operationId,
            signal: current.signal,
            access: borrowable ? 'page' : 'employee-streams',
          }),
        ),
      );
      if (
        owner.operationId !== operationId ||
        owner.context.sessionId !== auth.context.sessionId ||
        owner.context.workspaceId !== auth.context.workspaceId ||
        !sameDEntryVmBinding(owner.binding, current.view.receipt.binding)
      )
        throw denied();
      const finishAdmission = timing.begin('admission-activation');
      admissionSettled = false;
      await runDEntryAdmittedActivity(
        {
          ports: data.admission,
          signal: current.signal,
          mapSettledFailure: pageAuthorityFailure,
          onRetired() {
            admissionSettled = true;
          },
          owner: {
            ...owner,
            async assertCurrent(caller) {
              await assertCurrent(caller);
              await owner.assertCurrent(caller);
            },
          },
        },
        (admitted) => {
          finishAdmission();
          const catalog = ownDEntryCatalog(current.owner, admitted);
          const ended = new AbortController();
          const lifetime = AbortSignal.any([admitted, ended.signal]);
          const scopeId = randomUUID();
          const children = new Set<Promise<unknown>>();
          const threadWork = new Set<Promise<unknown>>();
          const registeredRoots = new Map<string, DEntryHistoryRootPin>();
          let switching = false;
          let switchProof:
            | {
                requestId: string;
                threadId: string;
                until: number;
                direct: boolean;
              }
            | undefined;
          let running: Promise<void> | undefined;
          let principal: DEntryPrincipalActivity | undefined;
          let scope: DEntryPrincipalControlScope | undefined;
          let closing: Promise<void> | undefined;
          let scheduleJoinFailure: DEntryScheduleJoinUnknown | undefined;
          const readSchedule = createDEntryScheduleReader(
            deps,
            {
              ...auth,
              binding: current.view.receipt.binding,
              assertCurrent,
              prepareOwner: data.prepareScheduleOwner,
              readSnapshot: current.owner.readScheduleSnapshot?.bind(
                current.owner,
              ),
            },
            deps.scheduleDirectory,
            deps.findRoot,
          );
          const lost = () => invalidate(admitted.reason);
          const principalLost = () => invalidate(scope?.revoked.reason);
          function fence(reason?: unknown) {
            if (!ended.signal.aborted)
              console.info('[d-entry.page-retirement]', {
                scopeId,
                operationId,
              });
            pages.delete(scopeId);
            ended.abort(reason);
          }
          function invalidate(reason: unknown) {
            if (ended.signal.aborted) return;
            fence(reason);
            revoked(reason);
          }
          function close() {
            if (closing) return closing;
            // Publish first so a stream/guard cancellation can reenter safely.
            closing = Promise.resolve().then(async () => {
              const results = await Promise.allSettled([
                principal?.close(),
                catalog.close(),
                running,
                ...children,
              ]);
              admitted.removeEventListener('abort', lost);
              scope?.revoked.removeEventListener('abort', principalLost);
              stop.removeEventListener('abort', stopPage);
              // The admitted callback preserves the business failure from run.
              const failures = results
                .slice(0, 2)
                .flatMap((result) =>
                  result.status === 'rejected' ? [result.reason] : [],
                );
              if (scheduleJoinFailure) failures.push(scheduleJoinFailure);
              if (failures.length) {
                console.warn('[d-entry.page-retirement]', {
                  scopeId,
                  operationId,
                  stage: 'child_join_unknown',
                  principal: results[0]?.status === 'rejected',
                  catalog: results[1]?.status === 'rejected',
                  schedule: Boolean(scheduleJoinFailure),
                });
                throw new AggregateError(failures, 'PRINCIPAL_JOIN_UNKNOWN');
              }
            });
            fence();
            return closing;
          }
          async function ownThreadWork<T>(invoke: () => Promise<T>) {
            lifetime.throwIfAborted();
            if (switching) throw denied();
            const task = Promise.resolve().then(invoke);
            threadWork.add(task);
            try {
              return await task;
            } finally {
              threadWork.delete(task);
            }
          }
          function stopPage() {
            fence(stop.reason);
          }
          admitted.addEventListener('abort', lost, { once: true });
          stop.addEventListener('abort', stopPage, { once: true });
          if (stop.aborted) stopPage();
          if (admitted.aborted) lost();
          return {
            run(caller) {
              const runningSignal = AbortSignal.any([caller, lifetime]);
              running = Promise.resolve().then(async () => {
                const authorize = async (
                  nativeSessionId: string,
                  effect: 'read' | 'write',
                  active: AbortSignal,
                  catalogLifetime?: AbortSignal,
                ) => {
                  if (!pin) throw denied();
                  const resource = await resolveDEntryNativeResource({
                    ...auth,
                    owner: catalog.owner,
                    nativeSessionId,
                    signal: active,
                    catalogLifetime,
                    root: deps.root,
                  });
                  if (
                    resource.rootNativeSessionId !== pin.rootNativeSessionId ||
                    (effect === 'write' &&
                      (resource.nativeSessionId !== pin.rootNativeSessionId ||
                        resource.parentNativeSessionId !== null))
                  )
                    throw denied();
                  return resource;
                };
                const readNativeRoot = async (
                  nativeSessionId: string,
                  active: AbortSignal,
                  catalogLifetime = active,
                ) => {
                  await assertCurrent(active);
                  active.throwIfAborted();
                  const sessions =
                    await catalog.owner.readSessions(catalogLifetime);
                  active.throwIfAborted();
                  if (!sessions.ok) throw denied();
                  const items = sessions.value.items;
                  const entries = new Map(
                    items.map((row) => [String(row.sessionId), row]),
                  );
                  const root = nativeSessionRoot(entries, nativeSessionId);
                  if (!root || entries.size !== items.length) throw denied();
                  return root;
                };
                const authorizeForkSource = async (
                  nativeSessionId: string,
                  active: AbortSignal,
                ): Promise<DEntryPageForkSource> => {
                  const root = await readNativeRoot(nativeSessionId, active);
                  const vmId = current.view.receipt.binding.vmId;
                  const registered = await (
                    deps.findRoot ?? pageRootStore.findRoot
                  )(auth.context, auth.identity, vmId, root.sessionId);
                  if (
                    !registered ||
                    registered.vmId !== vmId ||
                    registered.rootNativeSessionId !== root.sessionId ||
                    registered.forkedFromNativeSessionId !==
                      root.parentSessionId
                  )
                    throw denied();
                  active.throwIfAborted();
                  return { nativeSessionId, root: registered };
                };
                await timing.run('owned-vm-before-open', () =>
                  assertCurrent(runningSignal),
                );
                runningSignal.throwIfAborted();
                principal = catalog.owner.acquirePrincipal(
                  auth.context,
                  {
                    scopeId,
                    identity: auth.identity,
                    access: 'page',
                    ...(pin && {
                      root: {
                        nativeSessionId: pin.rootNativeSessionId,
                        rootOriginDigest: pin.rootOriginDigest,
                        rootBindingRef: pin.rootBindingRef,
                        ...(pin.forkedFromNativeSessionId && {
                          forkedFromNativeSessionId:
                            pin.forkedFromNativeSessionId,
                        }),
                      },
                    }),
                  },
                  runningSignal,
                );
                const startedPrincipal = principal;
                scope = await timing.run('guest-principal-open', () =>
                  startedPrincipal.run(runningSignal),
                );
                scope.revoked.addEventListener('abort', principalLost, {
                  once: true,
                });
                if (scope.revoked.aborted) principalLost();
                if (
                  scope.opened.scopeId !== scopeId ||
                  scope.opened.principal.scopeId !== scopeId ||
                  !sameDEntryIdentity(
                    scope.opened.principal.identity,
                    auth.identity,
                  ) ||
                  scope.opened.baseline.owner !== false
                )
                  throw denied();
                await timing.run('owned-vm-after-open', () =>
                  assertCurrent(runningSignal),
                );
                runningSignal.throwIfAborted();
                const titleRequests = new Map<string, boolean>();
                const directoryChanges = new Set<() => void>();
                let titleJob: Promise<void> | undefined;
                const page: DEntryPageHandle = {
                  scope,
                  bindingRef: current.view.bindingRef,
                  fixedProfile: current.owner.fixedProfile,
                  identity: auth.identity,
                  root: pin,
                  sessionId: auth.context.sessionId,
                  vmBinding: current.view.receipt.binding,
                  signal: lifetime,
                  confirmThreadSwitch(requestId, threadId, direct = false) {
                    lifetime.throwIfAborted();
                    if (switching || !pin || (direct && !dispatchSwitch))
                      throw denied();
                    switchProof = {
                      requestId,
                      threadId,
                      until: performance.now() + 10_000,
                      direct,
                    };
                    if (direct)
                      return () => dispatchSwitch?.(requestId, threadId);
                  },
                  reserveThreadSwitch(requestId, threadId, direct = false) {
                    if (
                      switching ||
                      switchProof?.requestId !== requestId ||
                      switchProof.threadId !== threadId ||
                      switchProof.direct !== direct ||
                      switchProof.until <= performance.now()
                    )
                      return;
                    switchProof = undefined;
                    switching = true;
                    return {
                      drained: Promise.allSettled(threadWork),
                      release() {
                        switching = false;
                      },
                    };
                  },
                  runThreadWrite: ownThreadWork,
                  async watchFollow(caller) {
                    if (!authority.observation) return;
                    return openFollowAuthority(
                      authority.observation,
                      AbortSignal.any([caller, lifetime]),
                      (signal) => page.assertCurrent(signal),
                    );
                  },
                  async assertCurrent(caller) {
                    const active = AbortSignal.any([lifetime, caller]);
                    try {
                      await assertCurrent(active);
                    } catch (error) {
                      // A canceled finite request cannot revoke a live page.
                      if (!caller.aborted) invalidate(error);
                      throw error;
                    }
                    active.throwIfAborted();
                  },
                  requestNativeTitle(nativeSessionId) {
                    if (lifetime.aborted || !pin) return;
                    titleRequests.set(nativeSessionId, true);
                    // A single page-owned writer keeps directory I/O off the
                    // native stream. Each hint may retry a transient failure.
                    titleJob ??= page.use(lifetime, async (signal) => {
                      for (const [id, retry] of titleRequests) {
                        if (signal.aborted) break;
                        titleRequests.delete(id);
                        try {
                          await page.syncNativeTitle(id, signal);
                        } catch (error) {
                          if (signal.aborted) break;
                          if (retry && isDEntryNativeTitleRetryable(error)) {
                            await delay(250, undefined, { signal }).catch(
                              () => {},
                            );
                            if (!titleRequests.has(id))
                              titleRequests.set(id, false);
                          } else
                            console.error(
                              '[d-entry] native session title projection failed',
                            );
                        }
                      }
                      titleRequests.clear();
                      titleJob = undefined;
                    });
                  },
                  subscribeDirectoryChanges(notify) {
                    directoryChanges.add(notify);
                    return () => directoryChanges.delete(notify);
                  },
                  async syncNativeTitle(nativeSessionId, active) {
                    if (!pin) return;
                    await page.assertCurrent(active);
                    const root =
                      nativeSessionId === pin.rootNativeSessionId
                        ? pin
                        : await (deps.findRoot ?? pageRootStore.findRoot)(
                            auth.context,
                            auth.identity,
                            page.vmBinding.vmId,
                            nativeSessionId,
                          );
                    // Registered create/fork may select a sibling in the same
                    // carrier. Native subagents and other employees have no such row.
                    if (
                      !root ||
                      root.vmId !== page.vmBinding.vmId ||
                      root.rootNativeSessionId !== nativeSessionId ||
                      !sameDEntryIdentity(root.identity, {
                        ...auth.identity,
                        threadId: root.identity.threadId,
                      })
                    )
                      return;
                    const titleChanged = await syncDEntryNativeRootTitle(
                      auth.context,
                      root,
                      page.vmBinding,
                      async (signal) => {
                        await page.assertCurrent(signal);
                        const result = await page.scope.invokePage(
                          {
                            kind: 'page',
                            scopeId,
                            endpoint: 'session/projections',
                            args: {
                              request: { sessionId: root.rootNativeSessionId },
                            },
                          },
                          signal,
                        );
                        await page.assertCurrent(signal);
                        const projection = TYPERT_REMOTE.methods[
                          'session/projections'
                        ].result
                          .create()
                          .parse(result.value);
                        const title =
                          projection?.kind === 'sequenced'
                            ? projection.values.title
                            : undefined;
                        return typeof title === 'string' ? title : undefined;
                      },
                      active,
                    );
                    if (titleChanged && !lifetime.aborted && !active.aborted)
                      directoryChanges.forEach((notify) => notify());
                  },
                  async authorizeHistory(nativeSessionId, active) {
                    const checking = AbortSignal.any([lifetime, active]);
                    return ownThreadWork(async () => {
                      checking.throwIfAborted();
                      // A native create/fork can keep the current page scope.
                      // Children must resolve through native ancestry to a
                      // durably registered root in that scope.
                      let registered = registeredRoots.get(nativeSessionId);
                      if (
                        !registered &&
                        registeredRoots.size &&
                        nativeSessionId !== pin?.rootNativeSessionId
                      ) {
                        const root = await readNativeRoot(
                          nativeSessionId,
                          checking,
                          lifetime,
                        );
                        registered = registeredRoots.get(root.sessionId);
                      }
                      const threadId = registered?.identity.threadId;
                      if (!registered || !threadId) {
                        if (!pin) throw denied();
                        const resource = await authorize(
                          nativeSessionId,
                          'read',
                          checking,
                          lifetime,
                        );
                        return { root: pin, resource };
                      }
                      const registeredPin = async (caller: AbortSignal) => {
                        await assertCurrent(caller);
                        const next = await deps.root(
                          auth.context,
                          { ...input.selection, threadId },
                          { signal: caller },
                        );
                        if (!sameRoot(next, registered)) throw denied();
                        caller.throwIfAborted();
                        return next;
                      };
                      const resource = await resolveDEntryNativeResource({
                        ...auth,
                        identity: registered.identity,
                        nativeSessionId,
                        owner: catalog.owner,
                        signal: checking,
                        catalogLifetime: lifetime,
                        root: (_context, _selection, options) =>
                          registeredPin(options?.signal ?? checking),
                      });
                      return { root: registered, resource };
                    });
                  },
                  async authorizeFollow(nativeSessionId, active) {
                    const { root } = await page.authorizeHistory(
                      nativeSessionId,
                      active,
                    );
                    if (root === pin) return;
                    const threadId = root.identity.threadId;
                    if (!threadId) throw denied();
                    return async () => {
                      await assertCurrent(active);
                      if (
                        !sameRoot(
                          await deps.root(
                            auth.context,
                            { ...input.selection, threadId },
                            { signal: active },
                          ),
                          root,
                        )
                      )
                        throw denied();
                    };
                  },
                  async canReuseNativeSession(nativeSessionId, active) {
                    await assertCurrent(active);
                    const binding = current.view.receipt.binding;
                    const pin = await (deps.findRoot ?? pageRootStore.findRoot)(
                      auth.context,
                      auth.identity,
                      binding.vmId,
                      nativeSessionId,
                    );
                    if (
                      !pin ||
                      pin.rootNativeSessionId !== nativeSessionId ||
                      pin.vmId !== binding.vmId
                    )
                      return false;
                    const sessions = await catalog.owner.readSessions(active);
                    active.throwIfAborted();
                    return (
                      sessions.ok &&
                      sessions.value.items.some(
                        (row) =>
                          row.sessionId === nativeSessionId &&
                          row.origin !== 'subagent',
                      )
                    );
                  },
                  authorizeForkSource,
                  async readGuestBirthArtifact(active) {
                    await assertCurrent(active);
                    const birth =
                      await current.owner.readGuestBirthArtifact?.(active);
                    if (!birth && process.env.ALLRICE_SERVICE_ROLE === 'worker')
                      throw denied();
                    return birth;
                  },
                  async registerNativeSession(
                    nativeSessionId,
                    forkSource,
                    active,
                    birthArtifact,
                  ) {
                    await assertCurrent(active);
                    if (forkSource) {
                      const confirmed = await authorizeForkSource(
                        forkSource.nativeSessionId,
                        active,
                      );
                      if (!sameRoot(forkSource.root, confirmed.root))
                        throw denied();
                    }
                    const registered = await (
                      deps.registerRoot ?? pageRootStore.registerRoot
                    )(
                      auth.context,
                      auth.identity,
                      {
                        nativeSessionId,
                        forkSource,
                        ...(birthArtifact && { birthArtifact }),
                        host: {
                          binding: current.view.receipt.binding,
                          bindingRef: current.view.bindingRef,
                          rosterDigest: current.view.receipt.rosterDigest,
                        },
                      },
                      active,
                    );
                    await assertCurrent(active);
                    const thread = ChatSessionSchema.parse(registered.thread);
                    if (thread.id !== registered.identity.threadId)
                      throw denied();
                    registeredRoots.set(nativeSessionId, registered);
                    // A fork can inherit a title before its SQL registration.
                    if (forkSource) page.requestNativeTitle(nativeSessionId);
                    return thread;
                  },
                  async invokeTerminal(call, active) {
                    active.throwIfAborted();
                    const terminal = await terminalScope(
                      auth.context,
                      auth.identity,
                      current.owner,
                    );
                    await assertCurrent(active);
                    return terminal.invokePage(
                      { ...call, scopeId: terminal.opened.scopeId },
                      active,
                    );
                  },
                  authorize,
                  invalidate,
                  schedule(endpoint, args, active) {
                    return readSchedule(endpoint, args, active).catch(
                      (error: unknown) => {
                        if (error instanceof DEntryScheduleJoinUnknown)
                          scheduleJoinFailure = error;
                        throw error;
                      },
                    );
                  },
                  use(signal, operation) {
                    const active = AbortSignal.any([signal, lifetime]);
                    active.throwIfAborted();
                    const child = Promise.resolve().then(() =>
                      operation(active),
                    );
                    children.add(child);
                    void child.then(
                      () => children.delete(child),
                      () => children.delete(child),
                    );
                    return child;
                  },
                };
                if (pages.has(scopeId)) throw denied();
                if (borrowable)
                  pages.set(scopeId, {
                    sessionId: auth.context.sessionId,
                    selection: input.selection,
                    page,
                  });
                // The send is part of run, even when the page closes mid-send.
                await timing.run('opened-reply', () => opened(page));
                timing.ready();
                if (!lifetime.aborted)
                  await new Promise<void>((resolve) =>
                    lifetime.addEventListener('abort', () => resolve(), {
                      once: true,
                    }),
                  );
              });
              return running;
            },
            close,
          };
        },
      );
    } catch (error) {
      failure = { error };
    }
    try {
      await authority.close();
    } catch (cleanupError) {
      // A failed join is never a business denial in the mux.
      throw new AggregateError(
        failure ? [failure.error, cleanupError] : [cleanupError],
        'PRINCIPAL_AUTHORITY_JOIN_UNKNOWN',
        { cause: cleanupError },
      );
    }
    if (admissionSettled) onRetired?.();
    if (failure) throw failure.error;
  }

  async function borrow<T>(
    token: string,
    input: Selection,
    scopeId: string,
    caller: AbortSignal,
    operation: (page: DEntryPageHandle, active: AbortSignal) => Promise<T>,
    failed?: (error: unknown, active: AbortSignal) => Promise<T>,
  ) {
    const context = await authenticate(token, input, caller);
    const record = pages.get(scopeId);
    if (
      !record ||
      record.sessionId !== context.sessionId ||
      record.page.identity.organizationId !== context.organizationId ||
      record.page.identity.organizationId !== input.organizationId ||
      !sameSelection(record.selection, input.selection)
    ) {
      await currentHistory(context, input, caller);
      throw denied();
    }
    return record.page.use(caller, async (active) => {
      try {
        const auth = await currentHistory(context, input, active);
        if (
          !sameDEntryIdentity(auth.identity, record.page.identity) ||
          pages.get(scopeId) !== record
        )
          throw denied();
        await record.page.assertCurrent(active);
        return await operation(record.page, active);
      } catch (error) {
        if (!failed) throw error;
        return failed(error, active);
      }
    });
  }

  return {
    async authorizeUpgrade(
      token: string,
      input: Selection,
      signal: AbortSignal,
      warm = false,
    ) {
      const auth = await history(token, input, signal);
      const data = deps.data();
      if (!data) throw new DEntryNativeUnavailable();
      const root =
        input.selection.threadId &&
        (await deps.historyRoot(auth.context, input.selection));
      if (warm) {
        if (!root || !data.confirmVerifiedEditor)
          throw new DEntryNativeUnavailable();
        const current = await currentDEntryRequest(deps, token, input, signal);
        if (
          current.context.sessionId !== auth.context.sessionId ||
          !sameDEntryIdentity(current.identity, root.identity)
        )
          throw denied();
        const ready = await data.confirmVerifiedEditor(
          current.context,
          current.identity,
          signal,
        );
        if (!ready || ready.binding.vmId !== root.vmId)
          throw new DEntryNativeUnavailable();
        ready.proof.throwIfAborted();
      } else if (!root) {
        // Qualification only. Opening the socket alone never creates a root.
        await currentDEntryRequest(deps, token, input, signal);
      }
      signal.throwIfAborted();
    },
    own,
    borrow,
  };
}
