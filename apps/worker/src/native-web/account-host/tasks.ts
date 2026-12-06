import { randomUUID } from 'node:crypto';
import {
  accountModelSelectionEnabled,
  resolveAccountModelRoute,
} from '../account-model-selection.js';
import { reconcileAdoptedBrandMediaImage } from '../account-brand-media-image-meter.js';
import {
  DEntryDelegationOriginSchema,
  BrandMediaAiTicketSchema,
  sameDEntryAccountVm,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  assertBrandMediaAiTicket,
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  dEntryBusinessRootDigest,
  dEntryTeamReturnRequestId,
  getDatabase,
  lockDEntryAccountModelSelection,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  type DEntryTaskClaim,
} from '@allrice/database';
import { PersonVmError, PostgresPersonVmStore } from '@allrice/person-vm';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
import { isCertainNativePromptRejection } from '../../d-entry/principal-control.js';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import { createAccountTaskRuntime } from '../account-task-runtime.js';
import {
  accountTeamReturnHistoryProof,
  prepareAccountTeamReturn,
} from '../account-team-return-authority.js';
import type { NativeDelegationInboxLookup } from '../account-guest-control.js';
import { createAccountTaskObserver } from '../account-task-observer.js';
import {
  joinFailedAccountPrompt,
  withAccountPromptScope,
} from '../account-prompt-scope.js';
import { accountControlDiagnostic } from '../startup-diagnostic.js';
import {
  createAccountRecoveryAuthority,
  readAccountRecoveryDecision,
} from '../production-account-recovery.js';
import {
  createEmployeeSessionAuthority,
  nativePromptPreparationMs,
  type EmployeeInboxTransaction,
} from '../employee-session-authority.js';
import {
  assertEmployeeInboxClaim,
  retryAccountPromptPreparation,
  type DEntryTaskNativeInbox,
} from '../employee-task-queue.js';
import type { NativeWebOwner } from '../owner.js';
import type { AccountHostNative } from './native.js';
import { delegationStatus, resolveAccountTeamReturn } from './delegation.js';
import { currentOrigin } from './sessions.js';
import {
  address,
  denied,
  unavailable,
  type AccountHostInput,
  type Entry,
} from './state.js';
import { inboxFacts, nativeId } from './wire.js';
import {
  notifyAccountToolGrantTaskWake,
  touchAccountToolGrants,
} from './team-lease.js';

export async function modelForRoot(
  entry: Entry,
  binding: DEntryEmployeeSessionBinding,
  tx?: EmployeeInboxTransaction,
) {
  const adapter = entry.adapter;
  const option = adapter?.accountModelSelection;
  if (
    !adapter ||
    !option ||
    binding.parentNativeSessionId !== null ||
    !accountModelSelectionEnabled(adapter, binding.nativeSessionId)
  )
    return null;
  if (tx) await lockDEntryAccountModelSelection(tx, binding);
  const route = await resolveAccountModelRoute(
    binding,
    option,
    {
      provider: adapter.provider,
      model: adapter.model,
      reasoningEffort: adapter.modelInfo.reasoning?.defaultEffort,
    },
    false,
    tx,
  );
  return route?.selected ?? null;
}

const projectedModel = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string(),
});
const modelSelection = z.object({
  lastUsed: projectedModel,
  next: projectedModel,
});

export async function readPromptModelSelection(
  scope: Pick<DEntryPrincipalControlScope, 'invoke'>,
  scopeId: string,
  sessionId: string,
  signal: AbortSignal,
) {
  const method = TYPERT_REMOTE.methods['session/projections'];
  const projection = await scope
    .invoke(
      {
        endpoint: 'session/projections',
        scopeId,
        args: method
          .input({ strict: true })
          .create()
          .parse({ request: { sessionId } }),
      },
      signal,
    )
    .catch((error: unknown) => {
      signal.throwIfAborted();
      if (
        error instanceof RemoteError &&
        error.code === 'session/projections-unavailable'
      )
        return null;
      throw error;
    });
  if (
    projection?.endpoint !== 'session/projections' ||
    projection.value?.kind !== 'sequenced'
  )
    return null;
  const observed = modelSelection.safeParse(
    projection.value.values.modelSelection,
  );
  return observed.success ? observed.data : null;
}

export function promptModelMatches(
  observed: Awaited<ReturnType<typeof readPromptModelSelection>>,
  selected: z.infer<typeof projectedModel>,
) {
  return (
    observed !== null &&
    [observed.lastUsed, observed.next].every(
      (choice) =>
        choice.provider === selected.provider &&
        choice.model === selected.model &&
        choice.reasoningEffort === selected.reasoningEffort,
    )
  );
}

/** An open transaction fences revocation, but the login can expire while
 * the Guest prepares the delegation. Read the same login again at the offer. */
export async function prepareDelegatedInboxPrompt(
  context: RequestContext,
  workspaceId: string,
  tx: EmployeeInboxTransaction,
  active: AbortSignal,
  prepare: () => Promise<unknown>,
) {
  await prepare();
  await readCurrentWorkspaceWriteContext(context, workspaceId, tx);
  active.throwIfAborted();
}

export function createAccountHostTaskRuntime(
  input: AccountHostInput,
  entries: ReadonlyMap<string, Entry>,
  native: AccountHostNative,
) {
  const {
    assertCarrier,
    assertExact,
    call,
    readInbox,
    antActivity,
    goalRuntime,
    readStoredTeamPreference,
  } = native;
  async function taskOrigin(
    entry: Entry,
    task: DEntryTaskClaim,
    receiptOnly = false,
    transaction?: EmployeeInboxTransaction,
    active?: AbortSignal,
  ) {
    const origin = receiptOnly
      ? await readDEntryEmployeeSessionOrigin(
          address(entry, task.nativeSessionId),
        )
      : await currentOrigin(
          entry,
          task.nativeSessionId,
          active,
          transaction ? { transaction } : undefined,
        );
    if (!origin) throw denied();
    const { binding } = origin;
    if (
      binding.threadId !== task.threadId ||
      binding.employeeInstanceId !== task.employeeInstanceId ||
      binding.workspaceId !== task.workspaceId ||
      binding.parentNativeSessionId
    )
      throw denied();
    return origin;
  }

  return function taskRuntime(
    entry: Entry,
    guest: StageAAccountGuestControl,
    owner: NativeWebOwner,
  ) {
    owner.revoked.throwIfAborted();
    if (entry.owner !== owner) throw unavailable();
    if (entry.tasks) return entry.tasks;
    const job = entry.job;
    if (!job) throw unavailable();
    const assertAttached = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      entry.stop.signal.throwIfAborted();
      owner.revoked.throwIfAborted();
      owner.jobExited.throwIfAborted();
      if (
        entries.get(entry.host.personId) !== entry ||
        entry.owner !== owner ||
        entry.job !== job
      )
        throw unavailable();
    };
    const authority = createEmployeeSessionAuthority(
      guest.sessions,
      entry.host,
      true,
      { jobId: job.jobId, readHost: input.store.read, assertAttached },
    );
    const assertRecoveryHostCurrent = (
      active: AbortSignal,
      tx: EmployeeInboxTransaction,
    ) => assertExact(entry, active, true, undefined, { transaction: tx });
    const verify = (signal: AbortSignal) => assertCarrier(entry, owner, signal);
    async function readCheckpoint(
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
      acceptance: { messageId: string; cursor: number },
      signal: AbortSignal,
      teamReturn = false,
    ) {
      const proof = z
        .object({ checkpointId: z.hex().length(64) })
        .nullable()
        .parse(
          await call(
            entry,
            'read-resume',
            {
              binding,
              nativeSessionId: binding.nativeSessionId,
              requestId,
              messageId: acceptance.messageId,
              cursor: acceptance.cursor,
              ...(teamReturn && { teamReturn: true }),
            },
            signal,
            owner,
          ),
        );
      return proof?.checkpointId ?? null;
    }
    const observeCurrentTask = createAccountTaskObserver({
      host: entry.host,
      readInbox: (root, wanted, signal) =>
        readInbox(entry, root, wanted, signal, owner),
      async readCheckpoint(task, acceptance, signal) {
        if (!(await readAccountRecoveryDecision(entry.host, task))) return null;
        const teamReturn = task.input.teamReturnToLead === true;
        const { binding } = await taskOrigin(
          entry,
          task,
          teamReturn || Boolean(task.input.brandMediaAi),
        );
        return readCheckpoint(
          binding,
          task.requestId,
          acceptance,
          signal,
          teamReturn,
        );
      },
      readTeam: (root, signal) => antActivity(entry, owner, signal, root),
      readActivity: (root, signal, purpose) =>
        owner.readNativeActivity(verify, signal, root, purpose),
    });
    async function observeNativeTask(
      task: DEntryTaskClaim,
      signal: AbortSignal,
    ) {
      const attempt = task.attempt;
      if (task.input.brandMediaAi)
        await reconcileAdoptedBrandMediaImage(entry.host, task, signal);
      if (
        task.source === 'delegation' &&
        (task.state === 'uncertain' ||
          task.state === 'dispatching' ||
          task.state === 'recovering') &&
        attempt &&
        !attempt.messageId
      ) {
        const resumed = task.checkpoint?.source;
        const requestId = task.requestId;
        let wanted: NativeDelegationInboxLookup;
        if (attempt.operation === 'resume') {
          if (!resumed?.messageId || resumed.cursor === null)
            return { kind: 'unknown' } as const;
          wanted = {
            requestId,
            messageId: resumed.messageId,
            cursor: resumed.cursor,
          };
        } else if (task.input.nativeDispatchScopeId === undefined) {
          // Earlier Workers used a random scope independent of the A4 attempt.
          wanted = { requestId, legacy: true };
        } else {
          if (task.input.nativeDispatchScopeId !== attempt.attemptId)
            return { kind: 'unknown' } as const;
          wanted = { requestId, scopeId: attempt.attemptId };
        }
        const { binding } = await taskOrigin(entry, task, true);
        const recovered = inboxFacts
          .extend({
            claimed: z.boolean(),
            recoveryCut: z
              .strictObject({
                kind: z.enum(['pending', 'discarded']),
                checkpointId: z.hex().length(64),
              })
              .optional(),
          })
          .nullable()
          .parse(
            await call(
              entry,
              'recover-delegation-inbox',
              {
                id: task.nativeSessionId,
                ...wanted,
                ...(task.input.teamReturnToLead === true && {
                  teamReturn: true,
                }),
              },
              signal,
              owner,
            ),
          );
        if (
          task.input.teamReturnToLead === true &&
          attempt.operation === 'resume' &&
          task.checkpoint &&
          recovered?.recoveryCut?.checkpointId ===
            task.checkpoint.checkpointId &&
          resumed?.messageId === recovered.messageId &&
          resumed.cursor === recovered.cursor
        ) {
          const receiptId = recovered.messageId;
          if (recovered.recoveryCut.kind === 'pending')
            return {
              kind: 'team-return-pending' as const,
              executionId: task.id,
              attemptId: attempt.attemptId,
              receiptId,
              checkpointId: recovered.recoveryCut.checkpointId,
            };
          return {
            kind: 'failed' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId,
            acceptance: {
              receiptId,
              messageId: receiptId,
              cursor: recovered.cursor,
            },
          };
        }
        if (
          recovered &&
          (attempt.operation === 'dispatch' ||
            (recovered.claimed &&
              resumed?.messageId === recovered.messageId &&
              resumed.cursor === recovered.cursor))
        ) {
          const checkpointId =
            attempt.operation === 'dispatch' &&
            !recovered.claimed &&
            attempt.generation !== entry.host.generation
              ? await readCheckpoint(
                  binding,
                  task.requestId,
                  recovered,
                  signal,
                  task.input.teamReturnToLead === true,
                )
              : null;
          return {
            kind: 'delegation-receipt' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId: recovered.messageId,
            messageId: recovered.messageId,
            cursor: recovered.cursor,
            terminal: recovered.terminal !== null,
            claimed: recovered.claimed,
            ...(checkpointId && { checkpointId }),
          };
        }
      }
      if (task.state === 'running' && task.input.brandMediaAi) {
        const scope = brandMediaAiScope(
          BrandMediaAiTicketSchema.parse(task.input.brandMediaAi),
        );
        const receipt = await getDatabase().begin((tx) =>
          readBrandMediaAiReceipt(tx, scope, task.id),
        );
        if (receipt?.state === 'cancelled') {
          const observed = await observeCurrentTask(task, signal);
          if (observed.kind === 'failed' || observed.kind === 'succeeded')
            return observed;
          try {
            const { binding } = await taskOrigin(entry, task, true);
            await call(
              entry,
              'cancel-brand-media',
              { binding, requestId: task.requestId },
              signal,
              owner,
            );
          } catch {
            // A denied or lost stop reply cannot seal a paid turn. Continue
            // reading the durable native terminal even after assignment loss.
            signal.throwIfAborted();
          }
        }
      }
      return observeCurrentTask(task, signal);
    }
    const observeTask = (task: DEntryTaskClaim, signal: AbortSignal) =>
      task.state === 'recovering'
        ? PostgresPersonVmStore.withDedicatedReads(() =>
            observeNativeTask(task, signal),
          )
        : observeNativeTask(task, signal);
    const nativeInbox: DEntryTaskNativeInbox = {
      prepareOutsideDispatchFence: true,
      async send(task, signal, authority) {
        const { attempt, source } = task;
        if ((source !== 'prompt' && source !== 'delegation') || !attempt)
          throw unavailable();
        const noAcceptance = (retryable: boolean) => ({
          kind: 'not-accepted' as const,
          executionId: task.id,
          attemptId: attempt.attemptId,
          receiptId: randomUUID(),
          retryable,
        });
        let offered = false;
        let rejected = false;
        let stage = 'authority';
        const started = performance.now();
        const preparing = AbortSignal.any([
          signal,
          AbortSignal.timeout(nativePromptPreparationMs),
        ]);
        try {
          if (
            !owner.modelAdapterId ||
            !authority?.withInboxAuthority ||
            !authority.binding
          )
            throw denied();
          if (
            source === 'delegation' &&
            task.input.nativeDispatchScopeId !== attempt.attemptId
          )
            throw denied();
          const withInboxAuthority = authority.withInboxAuthority;
          const { binding } = authority;
          if (
            !sameDEntryAccountVm(entry.host, { ...task, ...attempt }) ||
            binding.threadId !== task.threadId ||
            binding.employeeInstanceId !== task.employeeInstanceId ||
            binding.workspaceId !== task.workspaceId ||
            binding.nativeSessionId !== task.nativeSessionId ||
            binding.parentNativeSessionId !== null
          )
            throw denied();
          touchAccountToolGrants(
            entry,
            binding.nativeSessionId,
            source === 'delegation' ? task.id : undefined,
          );
          const prompt = TYPERT_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse(
              source === 'delegation' || task.input.brandMediaAi
                ? { request: task.input.request }
                : task.input,
            );
          const files = prompt.request.content.filter(
            (part) => part.type === 'file',
          );
          if (files.length) {
            stage = 'attachment-receipts';
            const receipts = [
              ...new Set(files.map(({ receiptId }) => receiptId)),
            ];
            // Native staged receipts are one-use and live-Session scoped. Loss
            // during queueing requires a fresh upload. No prompt was dispatched.
            let staged = true;
            let retryable = false;
            try {
              // Bound each control request without limiting the native prompt
              // to one batch of attachments.
              for (let offset = 0; offset < receipts.length; offset += 32) {
                staged = z.boolean().parse(
                  await call(
                    entry,
                    'has-attachment-receipts',
                    {
                      binding,
                      receipts: receipts.slice(offset, offset + 32),
                    },
                    preparing,
                    owner,
                    assertAttached,
                  ),
                );
                if (!staged) break;
              }
            } catch {
              // The read cannot have offered anything to the native inbox.
              // Preserve the ticket for the existing A4 delayed retry.
              staged = false;
              retryable = true;
            }
            if (!staged) return noAcceptance(retryable);
          }
          const readTeamPreference = readStoredTeamPreference(entry, owner);
          stage = 'team-return-preparation';
          const report =
            task.input.teamReturnToLead === true
              ? await prepareAccountTeamReturn(
                  withInboxAuthority,
                  entry.host,
                  binding,
                  task,
                  readTeamPreference,
                  preparing,
                )
              : undefined;
          stage = 'prompt-scope';
          const scopeId = attempt.attemptId;
          return await withAccountPromptScope(
            owner,
            {
              scopeId,
              access: 'execute',
              identity: {
                organizationId: binding.organizationId,
                workspaceId: binding.workspaceId,
                personId: binding.personId,
                employeeInstanceId: binding.employeeInstanceId,
                employeeRevision: authority.employeeRevision,
                employeeVersionId: authority.employeeVersionId,
                threadId: binding.threadId,
              },
              root: {
                nativeSessionId: binding.nativeSessionId,
                rootOriginDigest: dEntryBusinessRootDigest(binding),
                rootBindingRef: binding.preset.agentPreset,
              },
            },
            authority.context,
            task.requestId,
            {
              memory: input.configuration.nativeMemoryEnabled,
              vocational: Boolean(entry.adapter?.vocationalTools?.length),
              allowPreStepCompaction:
                source === 'prompt' && task.input.brandMediaAi === undefined,
            },
            signal,
            async (scope, observer, markInboxAccepted, beginInboxOffer) => {
              const invocation = {
                endpoint: 'session/prompt',
                scopeId,
                args: report
                  ? {
                      ...prompt,
                      request: {
                        ...prompt.request,
                        content: [{ type: 'text' as const, text: report.text }],
                      },
                    }
                  : prompt,
              } as const;
              // Compare a read-only observation with the route pinned at
              // offer time. A changed route still takes the sync path.
              const observedModel =
                authority.sessionStarted === true &&
                source === 'prompt' &&
                task.input.brandMediaAi === undefined &&
                accountModelSelectionEnabled(
                  entry.adapter,
                  binding.nativeSessionId,
                ) &&
                prompt.request.content.every((part) => part.type === 'text')
                  ? await readPromptModelSelection(
                      scope,
                      scopeId,
                      binding.nativeSessionId,
                      preparing,
                    ).catch((error: unknown) => {
                      signal.throwIfAborted();
                      // A slow optional projection still has the original
                      // model synchronization path under current authority.
                      if (
                        error === preparing.reason &&
                        error instanceof DOMException &&
                        error.name === 'TimeoutError'
                      )
                        return null;
                      throw error;
                    })
                  : null;
              stage = 'inbox-authority';
              await withInboxAuthority(async (active, tx) => {
                await assertEmployeeInboxClaim(tx, entry.host, task, active);
                if (task.input.brandMediaAi)
                  await assertBrandMediaAiTicket(
                    tx,
                    authority.context,
                    task.input.brandMediaAi,
                    active,
                    binding,
                    task.id,
                  );
                if (report) {
                  stage = 'team-return-authority';
                  await report.assertBeforeOffer(tx, active);
                }
                stage = 'model-route';
                const selected = await modelForRoot(entry, binding, tx);
                active.throwIfAborted();
                // The model policy and selection stay under this same writer
                // fence. Text admission uses the authorized model again at
                // A5. Attachments can inspect the live model during admission
                // and continue to receive a synchronized selection.
                if (selected && !promptModelMatches(observedModel, selected)) {
                  stage = 'sync-model';
                  await readCurrentWorkspaceWriteContext(
                    authority.context,
                    binding.workspaceId,
                    tx,
                  );
                  active.throwIfAborted();
                  await call(
                    entry,
                    'sync-model',
                    { id: binding.nativeSessionId, selected },
                    active,
                    owner,
                    assertAttached,
                  );
                }
                stage = 'inbox-authority';
                await readCurrentWorkspaceWriteContext(
                  authority.context,
                  binding.workspaceId,
                  tx,
                );
                active.throwIfAborted();
                if (
                  source === 'delegation' &&
                  binding.parentNativeSessionId === null
                ) {
                  // A4 delegation is a native user prompt too. Mark this exact
                  // offer before the Guest can use a pre-delegation lease.
                  stage = 'delegated-tool-prompt';
                  await prepareDelegatedInboxPrompt(
                    authority.context,
                    binding.workspaceId,
                    tx,
                    active,
                    () =>
                      call(
                        entry,
                        'prepare-delegated-tool-prompt',
                        {
                          binding: {
                            nativeSessionId: binding.nativeSessionId,
                            parentNativeSessionId: null,
                            cwd: binding.cwd,
                            preset: binding.preset,
                          },
                          scopeId,
                          requestId: task.requestId,
                          ...(report && { teamReturn: report.history }),
                        },
                        active,
                        owner,
                        assertAttached,
                      ),
                  );
                }
                stage = 'inbox-offer';
                await assertAttached(active);
                const offering = beginInboxOffer(active);
                offered = true;
                await scope
                  .invoke(invocation, offering)
                  .catch(async (error: unknown) => {
                    rejected =
                      !!error &&
                      typeof error === 'object' &&
                      'code' in error &&
                      typeof error.code === 'string' &&
                      isCertainNativePromptRejection(invocation, error.code);
                    // A failed scope close can outlive the local control
                    // callback. Quarantine this exact runtime until native exit.
                    if (!rejected) {
                      await joinFailedAccountPrompt({
                        closeScope: () => scope.close(),
                        async joinJob(signal) {
                          await job.cancelAndWait(signal);
                        },
                        quarantine(cause) {
                          stage = 'inbox-join';
                          const failure = new PersonVmError(
                            'CLEANUP_INCOMPLETE',
                            { cause },
                          );
                          entry.failure = failure;
                          entry.stop.abort(failure);
                          console.warn(
                            '[person-vm] native inbox scope close unconfirmed',
                            {
                              executionId: task.id,
                              ...accountControlDiagnostic(cause),
                            },
                          );
                        },
                        cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
                        exactStop: AbortSignal.any([
                          (entry.exactStop ??= new AbortController()).signal,
                          owner.jobExited,
                        ]),
                      });
                    }
                    throw error;
                  });
                markInboxAccepted();
              }, 'exact-job');
              stage = 'inbox-receipt';
              const messageId = await observer
                .readInsertedMessageId(signal)
                .catch((error: unknown) => {
                  signal.throwIfAborted();
                  console.warn(
                    '[person-vm] native prompt insertion receipt unavailable',
                    {
                      executionId: task.id,
                      ...accountControlDiagnostic(error, signal),
                    },
                  );
                  return undefined;
                });
              // This fact only reconciles the already offered attempt. Its
              // durable acceptance still goes through the current A3/A4
              // writer. The private read needs the exact original Guest.
              const fact = inboxFacts.nullable().parse(
                await call(
                  entry,
                  'read-inbox',
                  {
                    id: task.nativeSessionId,
                    requestId: task.requestId,
                    messageId,
                    source,
                    scopeId,
                  },
                  signal,
                  owner,
                  assertAttached,
                ),
              );
              if (
                !fact ||
                (messageId !== undefined && fact.messageId !== messageId)
              )
                throw unavailable();
              return {
                kind: 'accepted',
                executionId: task.id,
                attemptId: attempt.attemptId,
                receiptId: fact.messageId,
                messageId: fact.messageId,
                cursor: fact.cursor,
              };
            },
            preparing,
          );
        } catch (error) {
          if (offered && !rejected) {
            console.warn(
              '[person-vm] account native inbox result unconfirmed',
              {
                executionId: task.id,
                stage,
                elapsedMs: Math.round(performance.now() - started),
                ...accountControlDiagnostic(error, signal),
              },
            );
            throw error;
          }
          const timedOut = [error, signal.reason, preparing.reason].some(
            (reason) =>
              reason instanceof DOMException && reason.name === 'TimeoutError',
          );
          const diagnostic = accountControlDiagnostic(error, signal);
          // A joined shutdown before a native offer leaves the original
          // ticket eligible for the next Host. A lost ACK took the branch above.
          const retryable =
            !offered &&
            (timedOut ||
              retryAccountPromptPreparation(error, signal) ||
              (task.input.teamReturnToLead === true &&
                error instanceof DEntryA2WriteFrozenError));
          // The scope is still tracked independently if its join failed.
          // There is no inbox effect to hold this task's slot for.
          console.warn('[person-vm] native prompt preparation failed', {
            executionId: task.id,
            stage,
            elapsedMs: Math.round(performance.now() - started),
            ...diagnostic,
            code:
              error instanceof PersonVmError
                ? error.code
                : timedOut
                  ? 'TIMEOUT'
                  : 'PROMPT_PREPARATION_FAILED',
          });
          return noAcceptance(retryable);
        }
      },
      observe: observeTask,
      async discardTeamReturn(task, checkpoint, signal) {
        const issuer = DEntryDelegationOriginSchema.parse(
          task.input.delegation,
        );
        const { messageId, cursor } = checkpoint.source;
        if (
          task.input.teamReturnToLead !== true ||
          task.requestId !== dEntryTeamReturnRequestId(issuer.runId) ||
          task.checkpoint?.checkpointId !== checkpoint.checkpointId ||
          task.attempt?.operation !== 'resume' ||
          !messageId ||
          cursor === null
        )
          throw denied();
        const { binding, preset } = await taskOrigin(entry, task, true);
        const proof = z
          .strictObject({ messageId: nativeId, cursor: z.int().nonnegative() })
          .parse(
            await call(
              entry,
              'discard-team-return',
              {
                binding,
                preset,
                checkpointId: checkpoint.checkpointId,
                nativeSessionId: binding.nativeSessionId,
                requestId: task.requestId,
                messageId,
                cursor,
              },
              signal,
              owner,
            ),
          );
        if (proof.messageId !== messageId || proof.cursor !== cursor)
          throw unavailable();
        return {
          kind: 'failed',
          executionId: task.id,
          attemptId: task.attempt.attemptId,
          receiptId: messageId,
          acceptance: { receiptId: messageId, ...proof },
        };
      },
      async resume(task, checkpointId, signal, markOffered, tx) {
        const source = task.checkpoint?.source;
        if (
          !task.attempt ||
          task.attempt.operation !== 'resume' ||
          task.checkpoint?.checkpointId !== checkpointId ||
          !source?.messageId ||
          source.cursor === null
        )
          throw unavailable();
        const { binding } = await taskOrigin(entry, task, false, tx, signal);
        const moved = z
          .strictObject({
            messageId: nativeId,
            cursor: z.number().int().nonnegative(),
          })
          .parse(
            await call(
              entry,
              'resume',
              {
                binding,
                checkpointId,
                nativeSessionId: binding.nativeSessionId,
                requestId: task.requestId,
                messageId: source.messageId,
                cursor: source.cursor,
                ...(task.source === 'delegation' && { delegated: true }),
                ...(task.input.teamReturnToLead === true && {
                  teamReturn: accountTeamReturnHistoryProof(task),
                }),
              },
              signal,
              owner,
              tx
                ? (active) => assertRecoveryHostCurrent(active, tx)
                : undefined,
              markOffered,
            ),
          );
        if (
          moved.messageId !== source.messageId ||
          moved.cursor !== source.cursor
        )
          throw unavailable();
        return {
          kind: 'accepted',
          executionId: task.id,
          attemptId: task.attempt.attemptId,
          receiptId: moved.messageId,
          ...moved,
        };
      },
    };
    const goalQueue = createDEntryTaskQueue(undefined, input.store, {
      requireCutover: true,
    });
    let inspectPriorGoals = true;
    entry.tasks = createAccountTaskRuntime({
      host: entry.host,
      store: input.store,
      lifetime: owner.revoked,
      onTaskWake: (taskId) => notifyAccountToolGrantTaskWake(entry, taskId),
      resolveTeamReturn: (delivery, signal) =>
        resolveAccountTeamReturn(
          entry.host,
          delivery,
          signal,
          (context, id) =>
            delegationStatus(native, entry, owner, context, id, signal, true),
          (active) =>
            readStoredTeamPreference(entry, owner)(
              delivery.nativeSessionId,
              delivery.authorization.grantEpoch,
              active,
            ),
        ),
      async observeGoalWork(signal) {
        try {
          if (entry.goalAvailable)
            await goalRuntime(entry, owner).observe(
              signal,
              input.configuration.nativeGoalEnabled === true,
            );
          else if (inspectPriorGoals) {
            await goalQueue.settleRetiredGoals(entry.host, signal);
            const tasks = await goalQueue.listGoalActivations(entry.host, {
              previousGenerations: true,
            });
            inspectPriorGoals = tasks.length > 0;
          }
        } catch (error) {
          // Missing family-join evidence leaves A3/A4 fenced. The same
          // observer retries while this Host still serves the account.
          if (signal.aborted || error instanceof DEntryAccountHostFenceError)
            throw error;
        }
      },
      ports: {
        sessionAuthority: authority,
        sessionNative: guest.sessions,
        nativeInbox,
        recoveryAuthority: createAccountRecoveryAuthority(
          input.store,
          readStoredTeamPreference(entry, owner),
        ),
        assertRecoveryHostCurrent,
      },
      businessProof: {
        async assertSource() {
          throw denied();
        },
        async assertScheduleAdmission() {
          throw denied();
        },
        async assertBuiltinModule() {
          throw denied();
        },
      },
      authorizePrompt: (context, id, signal) =>
        authority.authorizeEnqueue(context, entry.host, id, signal),
    });
    return entry.tasks;
  };
}
