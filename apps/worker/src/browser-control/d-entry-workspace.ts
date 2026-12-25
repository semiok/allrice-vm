import { inFlightHeartbeat } from '../cloud-runner/service-diagnostics.js';
import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { setTimeout as delay } from 'node:timers/promises';
import {
  sidebarBrowserEnabled,
  type BrowserObservation,
  type DEntryIdentity,
  type StoragePort,
} from '@allrice/contracts';
import {
  cloudStableId,
  createRuntimePolicyAdmission,
  finishDEntryBrowserAction,
  hasDEntryBrowserWorkspaceStopped,
  loadSidebarBrowserLogin,
  publishDEntryNativeData,
  recordDEntryBrowserObservation,
  requestDEntryBrowserClose,
  requestRuntimeActionApproval,
  stageDEntryNativeData,
  type createDEntryBrowserAction,
  type createDEntryBrowserRun,
  type DEntryDataAction,
  type getDatabase,
  type readDEntrySidebarBrowser,
} from '@allrice/database';
import {
  startBrowserControlDriver,
  type BrowserDriver,
  type BrowserDriverFactory,
} from './driver.js';
import { SidebarBrowserOwner } from './sidebar-owner.js';
import { createSidebarBrowserProof } from './sidebar-recovery.js';
import {
  dEntryBrowserApprovalClosed,
  runDEntryBrowserPhysicalOperation,
} from './d-entry-run.js';

type DB = ReturnType<typeof getDatabase>;
type Opening = Awaited<ReturnType<typeof createDEntryBrowserRun>>;
type Action = Awaited<ReturnType<typeof createDEntryBrowserAction>>;
type View = {
  workspaceId: string;
  profileId: string;
  fence: number;
  executionLocation: 'cloud';
  observation: BrowserObservation;
  trusted: false;
};
type Controller = {
  opening: Opening;
  ready: Promise<View>;
  driver: BrowserDriver | undefined;
  checkAction: (() => Promise<void>) | undefined;
  busy: boolean;
  closed: boolean;
  abort: AbortController;
  done: Promise<boolean>;
  live?: SidebarBrowserOwner;
};
const owned = new Map<string, Controller>();
export const ownsDEntryBrowserWorkspace = (id: string) => owned.has(id);
const unavailable = () => Error('BROWSER_CONTROLLER_UNAVAILABLE');
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function stageScreenshot(
  authority: DEntryDataAction,
  storage: StoragePort,
  screenshot: Buffer,
  db: DB,
) {
  const content = {
    bytes: screenshot,
    fileName: 'browser-screenshot.png',
    format: 'png' as const,
    mediaType: 'image/png',
  };
  await stageDEntryNativeData(
    authority,
    'browser.workspace',
    storage,
    [{ part: 'screenshot', content }],
    db,
  );
  return async (tx: Parameters<typeof publishDEntryNativeData>[0]) => {
    const artifact = await publishDEntryNativeData(
      tx,
      authority,
      'browser.workspace',
      storage,
      async () => content,
      undefined,
      'screenshot',
      true,
    );
    return artifact.object.id;
  };
}

function workspaceView(
  workspaceId: string,
  observation: BrowserObservation,
): View {
  return {
    workspaceId,
    profileId: observation.profileId,
    fence: observation.fence,
    executionLocation: 'cloud',
    observation,
    trusted: false,
  };
}

export function openDEntryBrowserWorkspace(
  op: Opening,
  storage: StoragePort,
  signal: AbortSignal,
  db: DB,
  open: BrowserDriverFactory = startBrowserControlDriver,
) {
  const previous = owned.get(op.workspaceId);
  if (previous) {
    if (previous.opening.claim.witnessId !== op.claim.witnessId)
      throw unavailable();
    // The exact claim is rechecked by DB before returning an observation.
    return previous.ready.then(async (view) => {
      const admission = createRuntimePolicyAdmission(op.ledger.policyOptions);
      await db.begin((transaction) =>
        admission({
          transaction,
          binding: op.snapshot.binding,
          phase: 'replay',
          now: new Date(),
        }),
      );
      signal.throwIfAborted();
      if (previous.abort.signal.aborted) throw unavailable();
      if (!previous.live) return view;
      if (previous.live.mode !== 'agent' || !previous.live.latest)
        throw unavailable();
      return workspaceView(op.workspaceId, previous.live.latest);
    });
  }
  if (op.intent.kind !== 'd-entry-a5-browser-workspace') throw unavailable();
  signal.throwIfAborted();
  const ready = deferred<View>();
  const abort = new AbortController();
  const forward = () => abort.abort(signal.reason);
  signal.addEventListener('abort', forward, { once: true });
  const controller: Controller = {
    opening: op,
    ready: ready.promise,
    driver: undefined,
    checkAction: undefined,
    busy: false,
    closed: false,
    abort,
    done: Promise.resolve(false),
  };
  owned.set(op.workspaceId, controller);
  let proof: Awaited<ReturnType<typeof createSidebarBrowserProof>> | undefined;
  controller.done = runDEntryBrowserPhysicalOperation(op, abort.signal, db, {
    async run({
      signal: lifetime,
      capacity,
      leaseToken,
      assertCurrent,
      onStarting,
      onClosed,
    }) {
      const profileId = capacity.payload.profileId;
      const fence = capacity.payload.fence;
      const stopped = deferred<void>();
      let close: Promise<void> | undefined;
      const closeDriver = () => {
        if (controller.driver && !close)
          close = controller.driver.close().then(async () => {
            controller.closed = true;
            onClosed();
            await proof?.stop().catch(() => undefined);
          });
        return close;
      };
      const closeSignal = () => {
        void closeDriver()?.catch(() => undefined);
        stopped.resolve();
      };
      lifetime.addEventListener('abort', closeSignal, { once: true });
      if (lifetime.aborted) closeSignal();
      try {
        lifetime.throwIfAborted();
        const live = sidebarBrowserEnabled()
          ? new SidebarBrowserOwner(
              op,
              leaseToken,
              db,
              lifetime,
              (reason) => abort.abort(reason),
              assertCurrent,
            )
          : undefined;
        controller.live = live;
        if (live) proof = await createSidebarBrowserProof(op, leaseToken);
        const driver = await open({
          profileId,
          onStarting,
          onClosed,
          onIdle: live
            ? () => controller.abort.abort(Error('BROWSER_IDLE_TIMEOUT'))
            : undefined,
          live: live ? true : undefined,
          loginCookies:
            live && capacity.profile.allowHumanCredentials
              ? await loadSidebarBrowserLogin(
                  op.claim.session,
                  capacity.args.url,
                  db,
                ).catch(() => [])
              : undefined,
          assertHuman: live ? () => live.assertHuman(live.fence) : undefined,
          assertModelObservation: live
            ? (currentFence) => live.assertModelObservation(currentFence)
            : undefined,
          onAgentPoint: live ? (point) => live.point(point) : undefined,
          onChromiumProcess: proof?.bind,
          profile: {
            ...capacity.profile,
            allowDownloads: false,
            allowUploads: false,
            allowHumanCredentials: Boolean(
              live && capacity.profile.allowHumanCredentials,
            ),
          },
          assertCurrent: async () => {
            lifetime.throwIfAborted();
            await assertCurrent();
            await controller.checkAction?.();
            lifetime.throwIfAborted();
          },
          requestSent: () => {},
          requestStarted: () => () => {},
          requestApproval: async () => {
            throw Error('BROWSER_READ_ONLY');
          },
        });
        controller.driver = driver;
        if (live) {
          if (!('observeText' in driver)) throw unavailable();
          live.driver = driver;
        }
        lifetime.throwIfAborted();
        await driver.perform(capacity.payload.action, null);
        let observation: BrowserObservation;
        if (live) {
          try {
            const sampled = await live.driver!.observeText(fence);
            observation = await recordDEntryBrowserObservation(
              op,
              leaseToken,
              sampled,
              db,
            );
            live.latest = observation;
            live.mode = 'agent';
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== 'BROWSER_LOGIN_REQUIRED'
            )
              throw error;
            const waitingSince = performance.now();
            recordThreadDiagnostic({
              key: op.snapshot.binding.attempt.operationId,
              scope: op.claim.session,
              source: 'browser',
              status: 'observed',
              code: 'BROWSER_LOGIN_WAIT',
            });
            await live.pauseForLogin();
            observation = await live.waitForReturn();
            recordThreadDiagnostic({
              key: op.snapshot.binding.attempt.operationId,
              scope: op.claim.session,
              source: 'browser',
              status: 'recovered',
              code: 'BROWSER_LOGIN_WAIT',
              durationMs: performance.now() - waitingSince,
            });
          }
        } else {
          const frame = await driver.observe(fence);
          const publish = await stageScreenshot(
            {
              runId: op.snapshot.binding.task.runId,
              requestId: op.ctx.requestId,
              claim: op.claim,
              arguments: op.arguments,
              signal: lifetime,
            },
            storage,
            frame.screenshot,
            db,
          );
          observation = await recordDEntryBrowserObservation(
            op,
            leaseToken,
            frame.observation,
            db,
            publish,
          );
        }
        lifetime.throwIfAborted();
        signal.removeEventListener('abort', forward);
        ready.resolve(workspaceView(op.workspaceId, observation));
        await stopped.promise;
      } finally {
        lifetime.removeEventListener('abort', closeSignal);
        await closeDriver();
      }
    },
  })
    .then(
      ({ physicallyStopped }) => physicallyStopped,
      // A rejected start can already have committed a never-started stop.
      // Verify the exact durable stop before reporting or releasing its proof.
      () => hasDEntryBrowserWorkspaceStopped(op, db).catch(() => false),
    )
    .then(async (physicallyStopped) => {
      if (physicallyStopped) await proof?.release().catch(() => undefined);
      return physicallyStopped;
    })
    .finally(() => {
      signal.removeEventListener('abort', forward);
      ready.reject(unavailable());
      owned.delete(op.workspaceId);
    });
  return ready.promise;
}

export async function actDEntryBrowserWorkspace(
  op: Action,
  authority: DEntryDataAction,
  storage: StoragePort,
  db: DB,
) {
  const controller = owned.get(op.command.workspaceId);
  const { binding } = op.snapshot;
  const { operationId } = binding.attempt;
  const { scope } = binding.task;
  if (
    !controller?.driver ||
    controller.closed ||
    controller.busy ||
    controller.opening.workerId !== op.workerId
  ) {
    await op.ledger.cancelDEntryOperation(
      scope,
      operationId,
      cloudStableId(operationId + ':act-no-owner'),
    );
    throw unavailable();
  }
  const driver = controller.driver;
  const live = controller.live;
  let endAgent: (() => void) | undefined;
  const signal = AbortSignal.any([
    authority.signal,
    controller.abort.signal,
    AbortSignal.timeout(
      Math.max(1, Date.parse(op.claim.expiresAt) - Date.now()),
    ),
  ]);
  const admission = createRuntimePolicyAdmission(op.ledger.policyOptions);
  controller.busy = true;
  let stopRenewal: (() => Promise<void>) | undefined;
  let loginWaitSince: number | undefined;
  let answer: BrowserObservation | null = null;
  try {
    endAgent = live?.beginAgent(op.command.fence);
    if (op.snapshot.status === 'waiting_user')
      await requestRuntimeActionApproval(
        op.ledger.policyOptions,
        binding,
        undefined,
        db,
      );
    let leaseToken: string;
    for (;;) {
      signal.throwIfAborted();
      try {
        ({ leaseToken } = await op.ledger.dispatch({
          scope,
          operationId,
          leaseOwner: op.workerId,
          leaseMs: 15_000,
        }));
        break;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !['approval_required', 'approval_invalid_or_stale'].includes(
            error.message,
          )
        )
          throw error;
        if (await dEntryBrowserApprovalClosed(db, operationId))
          throw unavailable();
        await delay(250, undefined, { signal });
      }
    }
    const receipt = {
      scope,
      operationId,
      leaseToken,
      attempt: binding.attempt,
    };
    const started = await op.ledger.startOperation({
      ...receipt,
      receiptId: cloudStableId(operationId + ':start'),
    });
    if (!started.mayExecute) throw unavailable();
    const renewLease = inFlightHeartbeat(async () => {
      signal.throwIfAborted();
      await op.ledger.heartbeat({ ...receipt, leaseMs: 15_000 });
    });
    let pendingRenewal: Promise<unknown> | undefined;
    let committing = false;
    const timer = setInterval(() => {
      pendingRenewal = renewLease().catch(() => {
        if (!committing && (!live || live.canView(op.command.fence)))
          controller.abort.abort(Error('BROWSER_ACTION_WITHDRAWN'));
      });
    }, 2_000);
    timer.unref();
    stopRenewal = async () => {
      clearInterval(timer);
      await pendingRenewal;
    };
    controller.checkAction = async () => {
      signal.throwIfAborted();
      if (live && !live.canView(op.command.fence)) throw unavailable();
      await db.begin(async (transaction) => {
        const [current] =
          await transaction`select id from allrice_runtime_operations
          where id=${operationId} and run_id=${binding.task.runId}
            and snapshot->'binding'=${transaction.json(binding)}
            and snapshot->>'status'='running' and snapshot->>'cancelRequestId' is null
            and lease_expires_at>clock_timestamp()`;
        if (!current) throw unavailable();
        await admission({
          transaction,
          binding,
          phase: 'replay',
          now: new Date(),
        });
      });
      signal.throwIfAborted();
      if (live && !live.canView(op.command.fence)) throw unavailable();
    };
    let observation: BrowserObservation | null = null;
    let screenshot: Buffer | undefined;
    try {
      await controller.checkAction();
      await driver.perform(op.command.action, op.observation);
      if (live) {
        observation = await live.driver!.observeText(op.command.fence);
      } else {
        const frame = await driver.observe(op.command.fence);
        observation = frame.observation;
        screenshot = frame.screenshot;
      }
      await controller.checkAction();
    } catch (error) {
      observation = null;
      screenshot = undefined;
      const needsObservation =
        !live &&
        error instanceof Error &&
        error.message === 'BROWSER_OBSERVATION_STALE';
      if (
        live &&
        live.canView(op.command.fence) &&
        error instanceof Error &&
        error.message === 'BROWSER_LOGIN_REQUIRED'
      ) {
        recordThreadDiagnostic({
          key: operationId,
          scope: op.claim.session,
          source: 'browser',
          status: 'observed',
          code: 'BROWSER_LOGIN_WAIT',
        });
        loginWaitSince = performance.now();
        await live.pauseForLogin();
      } else if (
        !needsObservation &&
        (!live || live.canView(op.command.fence))
      ) {
        controller.abort.abort(Error('BROWSER_ACTION_WITHDRAWN'));
      }
    }
    let publish: Awaited<ReturnType<typeof stageScreenshot>> | undefined;
    if (screenshot) {
      try {
        publish = await stageScreenshot(
          { ...authority, signal },
          storage,
          screenshot,
          db,
        );
      } catch {
        // The browser already executed the action. Settle its stopped receipt
        // and usage even when the screenshot could not be staged.
        observation = null;
      }
    }
    committing = true;
    const latest = await finishDEntryBrowserAction(
      op,
      leaseToken,
      observation,
      db,
      publish,
    );
    await stopRenewal();
    stopRenewal = undefined;
    signal.throwIfAborted();
    if (!latest && loginWaitSince === undefined) throw unavailable();
    if (live && latest && live.canView(op.command.fence)) live.latest = latest;
    if (latest && live && !live.canView(op.command.fence)) throw unavailable();
    answer = latest;
  } catch (error) {
    await op.ledger.cancelDEntryOperation(
      scope,
      operationId,
      cloudStableId(operationId + ':act-cancel'),
    );
    throw error;
  } finally {
    await stopRenewal?.();
    controller.checkAction = undefined;
    controller.busy = false;
    endAgent?.();
  }
  if (loginWaitSince !== undefined) {
    try {
      answer = await live!.waitForReturn(signal);
    } catch (error) {
      if (
        !authority.signal.aborted &&
        signal.reason instanceof DOMException &&
        signal.reason.name === 'TimeoutError'
      )
        recordThreadDiagnostic({
          key: operationId,
          scope: op.claim.session,
          source: 'browser',
          status: 'failed',
          code: 'BROWSER_LOGIN_REQUIRED',
          durationMs: performance.now() - loginWaitSince,
        });
      throw error;
    }
    recordThreadDiagnostic({
      key: operationId,
      scope: op.claim.session,
      source: 'browser',
      status: 'recovered',
      code: 'BROWSER_LOGIN_WAIT',
      durationMs: performance.now() - loginWaitSince,
    });
  }
  if (!answer) throw unavailable();
  return workspaceView(op.command.workspaceId, answer);
}

export function currentSidebarBrowserOwner(
  identity: DEntryIdentity,
  loginSessionId: string,
  authorized: NonNullable<Awaited<ReturnType<typeof readDEntrySidebarBrowser>>>,
) {
  const owner = owned.get(authorized.view.id)?.live;
  const claim = owner?.opening.claim;
  if (
    !owner ||
    owner.signal.aborted ||
    !claim ||
    owner.opening.snapshot.binding.policy?.snapshotId !==
      authorized.opening.claimId ||
    claim.session.vmId !== authorized.opening.vmId ||
    claim.session.nativeSessionId !== authorized.opening.nativeSessionId ||
    claim.session.preset.agentPreset !== authorized.opening.presetId ||
    claim.loginSessionId !== loginSessionId ||
    identity.personId !== claim.session.personId ||
    identity.organizationId !== claim.session.organizationId ||
    identity.workspaceId !== claim.session.workspaceId ||
    identity.threadId !== claim.session.threadId ||
    identity.employeeInstanceId !== claim.session.employeeInstanceId ||
    identity.employeeVersionId !== claim.session.preset.employeeVersionId ||
    claim.session.parentNativeSessionId !== null
  )
    throw unavailable();
  return owner;
}

export function assertSidebarBrowserHandoff(
  view: { workspaceId: string; fence: number; observation: BrowserObservation },
  workerId: string,
) {
  const owner = owned.get(view.workspaceId)?.live;
  if (
    !owner ||
    owner.opening.workerId !== workerId ||
    owner.mode !== 'agent' ||
    !owner.canView(view.fence) ||
    owner.latest?.id !== view.observation.id
  )
    throw unavailable();
}

export async function closeDEntryBrowserWorkspace(
  authority: Parameters<typeof requestDEntryBrowserClose>[0],
  db: DB,
) {
  const request = await requestDEntryBrowserClose(authority, db);
  const controller = owned.get(request.workspaceId);
  controller?.abort.abort(Error('BROWSER_CLOSE_REQUESTED'));
  const confirmedStopped = request.stopped || (await controller?.done) === true;
  return {
    requested: true,
    confirmedStopped,
    executionLocation: 'cloud' as const,
  };
}

export async function stopDEntryBrowserWorkspaces() {
  const workspaces = [...owned.values()];
  for (const controller of workspaces)
    controller.abort.abort(Error('BROWSER_WORKER_SHUTDOWN'));
  const results = await Promise.all(workspaces.map(({ done }) => done));
  if (results.some((stopped) => !stopped))
    throw Error('BROWSER_CLOSE_UNCONFIRMED');
}
