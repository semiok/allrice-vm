import { randomUUID } from 'node:crypto';
import {
  accountModelSelectionEnabled,
  resolveAccountModelRoute,
} from '../account-model-selection.js';
import { reconcileAdoptedBrandMediaImage } from '../account-brand-media-image-meter.js';
import {
  DEntryDelegationOriginSchema,
  BrandMediaAiTicketSchema,
  sameDEntryAccountHost,
  sameDEntryEmployeeSessionTarget,
  type DEntryEmployeeSessionBinding,
  type DEntryEmployeeSessionTarget,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  assertDEntryAccountHostWriter,
  assertBrandMediaAiTicket,
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  dEntryBusinessRootDigest,
  dEntryTeamReturnRequestId,
  getDatabase,
  lockDEntryAccountModelSelection,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  requireCurrentWorkspaceWriteAuthority,
  withDatabaseShortRead,
  withDEntryEmployeeSessionAuthority,
  type DEntryTaskClaim,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { z } from 'zod';
import { isCertainNativePromptRejection } from '../../d-entry/principal-control.js';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import { createAccountTaskRuntime } from '../account-task-runtime.js';
import { prepareAccountTeamReturn } from '../account-team-return-authority.js';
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

async function lockPromptOrigin(
  tx: EmployeeInboxTransaction,
  binding: DEntryEmployeeSessionBinding,
) {
  const [current] = await tx`
    select 1 from allrice_d_entry_employee_sessions r
    join allrice_d_entry_employee_presets p on p.id=r.preset_id
    where r.vm_id=${binding.vmId} and r.native_session_id=${binding.nativeSessionId}
      and r.organization_id=${binding.organizationId} and r.person_id=${binding.personId}
      and r.workspace_id=${binding.workspaceId} and r.thread_id=${binding.threadId}
      and r.employee_instance_id=${binding.employeeInstanceId}
      and r.cwd=${binding.cwd} and r.native_workspace_id=${binding.nativeWorkspaceId}
      and r.parent_native_session_id is null and p.id=${binding.preset.agentPreset}
      and p.employee_revision=${binding.preset.employeeRevision}
      and p.employee_version_id=${binding.preset.employeeVersionId}
    for share of r,p`;
  if (!current) throw denied();
}

function presetControlFailedReply(error: unknown): error is PersonVmError {
  // This control port is the exact Guest over a local TCP forward. Its
  // empty 503 is sent after the command handler has returned an error.
  return (
    error instanceof PersonVmError &&
    error.code === 'PROVIDER_FAILED' &&
    error.cause instanceof Error &&
    error.cause.name === 'NativeAccountControlHttpError' &&
    'status' in error.cause &&
    error.cause.status === 503
  );
}

export function createAccountHostTaskRuntime(
  input: AccountHostInput,
  entries: ReadonlyMap<string, Entry>,
  native: AccountHostNative,
) {
  const {
    assertCarrier,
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
  ) {
    const origin = receiptOnly
      ? await readDEntryEmployeeSessionOrigin(
          address(entry, task.nativeSessionId),
        )
      : await currentOrigin(entry, task.nativeSessionId);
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
    const authority = createEmployeeSessionAuthority(
      guest.sessions,
      entry.host,
      true,
    );
    const verify = (signal: AbortSignal) => assertCarrier(entry, owner, signal);

    async function inspectPromptRoot(
      target: DEntryEmployeeSessionTarget,
      id: string,
      signal: AbortSignal,
    ) {
      const observed = await guest.sessions.inspect(
        id,
        target.nativeWorkspaceId,
        signal,
      );
      signal.throwIfAborted();
      if (
        observed.nativeSessionId !== id ||
        observed.parentNativeSessionId !== null ||
        observed.subagent ||
        observed.nativeWorkspaceId !== target.nativeWorkspaceId ||
        observed.cwd !== target.cwd
      )
        throw denied();
      return observed;
    }

    const prepareDispatch: typeof authority.prepareDispatch = (
      context,
      host,
      target,
      id,
      signal,
    ) => {
      async function writePreset(
        command: 'ensure-preset' | 'select-blank-preset',
        preset: string,
        args: object,
        active: AbortSignal,
      ) {
        let selectionFailure: PersonVmError | undefined;
        const pin = (
          active: AbortSignal,
          next: (checking: AbortSignal) => Promise<void>,
        ) =>
          withDEntryEmployeeSessionAuthority(
            context,
            host,
            target,
            active,
            async (tx, _current, checking) => {
              await assertDEntryAccountHostWriter(tx, entry.host, true);
              const origin = await readDEntryEmployeeSessionOrigin(
                { ...target, nativeSessionId: id },
                tx,
              );
              if (
                !origin ||
                !sameDEntryEmployeeSessionTarget(target, origin.binding) ||
                origin.binding.parentNativeSessionId !== null ||
                origin.binding.preset.agentPreset !== preset
              )
                throw denied();
              await lockPromptOrigin(tx, origin.binding);
              await requireCurrentWorkspaceWriteAuthority(
                context,
                target.workspaceId,
                tx,
              );
              checking.throwIfAborted();
              await next(checking);
            },
            undefined,
            true,
          );
        // These cold control calls can outlive a transport failure. Either
        // connection can fail while the other keeps the authority locked
        // until the Guest replies or the exact Job joins.
        await pin(active, (checking) =>
          pin(checking, async (checking) => {
            const job = entry.job;
            if (!job || job.jobId !== guest.jobId) throw unavailable();
            let offered = false;
            try {
              z.null().parse(
                await call(
                  entry,
                  command,
                  args,
                  checking,
                  owner,
                  async (current) => {
                    current.throwIfAborted();
                    entry.stop.signal.throwIfAborted();
                    owner.revoked.throwIfAborted();
                    if (
                      entry.job !== job ||
                      entry.owner !== owner ||
                      entries.get(entry.host.personId) !== entry
                    )
                      throw unavailable();
                  },
                  () => {
                    offered = true;
                  },
                ),
              );
            } catch (cause) {
              if (cause instanceof ApiSessionNotFound) throw cause;
              if (offered && presetControlFailedReply(cause)) {
                checking.throwIfAborted();
                if (command === 'select-blank-preset') {
                  selectionFailure = cause;
                  return;
                }
                throw cause;
              }
              if (offered)
                await joinFailedAccountPrompt({
                  async closeScope() {
                    throw cause;
                  },
                  async joinJob(active) {
                    await job.cancelAndWait(active);
                  },
                  quarantine(cause) {
                    const failure = new PersonVmError('CLEANUP_INCOMPLETE', {
                      cause,
                    });
                    entry.failure = failure;
                    entry.stop.abort(failure);
                  },
                  cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
                  exactStop: AbortSignal.any([
                    (entry.exactStop ??= new AbortController()).signal,
                    owner.jobExited,
                  ]),
                });
              throw cause;
            }
          }),
        );
        if (selectionFailure) {
          const observed = await inspectPromptRoot(target, id, active);
          if (
            observed.agentPreset === preset &&
            (observed.liveAgentPreset === undefined ||
              observed.liveAgentPreset === preset)
          )
            return;
          if (observed.started) throw denied();
          // A retained blank root can retry this known failed write.
          throw selectionFailure;
        }
      }

      let ready: Awaited<ReturnType<typeof inspectPromptRoot>> | undefined;
      return createEmployeeSessionAuthority(
        {
          ...guest.sessions,
          async ensurePreset(snapshot, active = signal) {
            const observed = await inspectPromptRoot(target, id, active);
            if (
              observed.agentPreset === snapshot.agentPreset &&
              observed.liveAgentPreset === snapshot.agentPreset
            ) {
              ready = observed;
              return;
            }
            if (
              observed.started &&
              observed.agentPreset !== snapshot.agentPreset
            )
              throw denied();
            await writePreset(
              'ensure-preset',
              snapshot.agentPreset,
              { preset: snapshot },
              active,
            );
          },
          async inspect(nativeSessionId, workspaceId, active) {
            // Consume the live observation within this prepare only.
            // The inbox authority callback always inspects again.
            if (
              ready &&
              nativeSessionId === id &&
              workspaceId === target.nativeWorkspaceId
            ) {
              active.throwIfAborted();
              const observed = ready;
              ready = undefined;
              return observed;
            }
            return guest.sessions.inspect(nativeSessionId, workspaceId, active);
          },
          async selectBlankPreset(nativeSessionId, preset, active = signal) {
            if (nativeSessionId !== id) throw denied();
            await writePreset(
              'select-blank-preset',
              preset,
              { id, preset },
              active,
            );
          },
        },
        entry.host,
        true,
      ).prepareDispatch(context, host, target, id, signal);
    };

    async function authorizePromptEnqueue(
      context: RequestContext,
      id: string,
      signal: AbortSignal,
    ) {
      const preparing = AbortSignal.any([
        signal,
        AbortSignal.timeout(nativePromptPreparationMs),
      ]);
      const stopReads = new AbortController();
      const reading = AbortSignal.any([preparing, stopReads.signal]);
      const checkWorkspace = (workspaceId: string) =>
        withDatabaseShortRead(reading, (tx) =>
          requireCurrentWorkspaceWriteAuthority(context, workspaceId, tx),
        );
      const reads = [
        currentOrigin(entry, id, reading),
        context.workspaceId === null
          ? undefined
          : checkWorkspace(context.workspaceId),
      ] as const;
      const [origin] = await Promise.all(reads).catch(
        async (error: unknown) => {
          stopReads.abort(error);
          await Promise.allSettled(reads);
          throw error;
        },
      );
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw denied();
      const { binding } = origin;
      if (context.workspaceId === null)
        await checkWorkspace(binding.workspaceId);
      else if (context.workspaceId !== binding.workspaceId) throw denied();
      const guestRoot = await inspectPromptRoot(binding, id, preparing);
      if (
        guestRoot.agentPreset === binding.preset.agentPreset &&
        guestRoot.liveAgentPreset === binding.preset.agentPreset
      )
        return binding;
      if (
        guestRoot.started &&
        guestRoot.agentPreset !== binding.preset.agentPreset
      )
        throw denied();
      await prepareDispatch(context, entry.host, binding, id, preparing);
      return binding;
    }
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
    async function observeTask(task: DEntryTaskClaim, signal: AbortSignal) {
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
    function requirePreparedPrompt(
      task: DEntryTaskClaim,
      authority: NonNullable<Parameters<DEntryTaskNativeInbox['send']>[2]>,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const { prepared } = authority;
      if (
        !prepared ||
        prepared.task !== task ||
        !sameDEntryAccountHost(prepared.host, entry.host) ||
        prepared.jobId !== guest.jobId
      )
        throw denied();
      const dispatchJob = entry.job;
      if (
        !dispatchJob ||
        dispatchJob.jobId !== prepared.jobId ||
        entries.get(entry.host.personId) !== entry ||
        entry.owner !== owner
      )
        throw unavailable();
      return { binding: prepared.binding, dispatchJob };
    }

    const nativeInbox: DEntryTaskNativeInbox = {
      prepareOutsideDispatchFence: true,
      dispatchJobId: guest.jobId,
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
          if (!owner.modelAdapterId || !authority?.withInboxAuthority)
            throw denied();
          if (
            source === 'delegation' &&
            task.input.nativeDispatchScopeId !== attempt.attemptId
          )
            throw denied();
          const withInboxAuthority = authority.withInboxAuthority;
          stage = 'session-origin';
          const { binding, dispatchJob } = requirePreparedPrompt(
            task,
            authority,
            preparing,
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
            },
            signal,
            async (scope, observer, markInboxAccepted) => {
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
              stage = 'inbox-authority';
              await withInboxAuthority(async (active, tx) => {
                if (
                  entry.job !== dispatchJob ||
                  entries.get(entry.host.personId) !== entry
                )
                  throw unavailable();
                await lockPromptOrigin(tx, binding);
                const job = entry.job;
                if (!job || entry.owner !== owner) throw unavailable();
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
                if (selected) {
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
                    async (current) => {
                      // PG pins the current physical VM and Host for this
                      // write. Reentering the pool here can deadlock behind DDL.
                      current.throwIfAborted();
                      entry.stop.signal.throwIfAborted();
                      owner.revoked.throwIfAborted();
                      if (
                        entries.get(entry.host.personId) !== entry ||
                        entry.owner !== owner
                      )
                        throw unavailable();
                    },
                  );
                }
                stage = 'inbox-authority';
                await readCurrentWorkspaceWriteContext(
                  authority.context,
                  binding.workspaceId,
                  tx,
                );
                active.throwIfAborted();
                stage = 'inbox-offer';
                offered = true;
                await scope
                  .invoke(invocation, active)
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
              });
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
              const fact = await readInbox(
                entry,
                task.nativeSessionId,
                {
                  requestId: task.requestId,
                  messageId,
                  source,
                  scopeId,
                },
                signal,
                owner,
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
          const retryable =
            !offered &&
            (timedOut ||
              retryAccountPromptPreparation(error) ||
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
      async resume(task, checkpointId, signal, markOffered) {
        const source = task.checkpoint?.source;
        if (
          !task.attempt ||
          task.attempt.operation !== 'resume' ||
          task.checkpoint?.checkpointId !== checkpointId ||
          !source?.messageId ||
          source.cursor === null
        )
          throw unavailable();
        const { binding } = await taskOrigin(entry, task);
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
              },
              signal,
              owner,
              undefined,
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
        sessionAuthority: { ...authority, prepareDispatch },
        sessionNative: guest.sessions,
        nativeInbox,
        recoveryAuthority: createAccountRecoveryAuthority(
          input.store,
          readStoredTeamPreference(entry, owner),
        ),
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
      authorizePrompt: authorizePromptEnqueue,
    });
    return entry.tasks;
  };
}
