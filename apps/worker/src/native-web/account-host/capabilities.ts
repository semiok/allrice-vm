import { TeamTaskPluginConflict } from '@allrice/database/team-task-plugin';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BrandMediaAiToolOutputSchema,
  brandMediaPluginPublished,
  DEntryDelegationOriginSchema,
  DEntryEmployeeSessionBindingSchema,
  DEntryGoalModelReceiptSchema,
  DEntryGoalRoundReceiptSchema,
  sameDEntryEmployeeSessionTarget,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  DEntryA2WriteFrozenError,
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostReader,
  assertDEntryAccountHostWriter,
  assertBrandMediaAiTicket,
  assertDEntryBusinessRunOrigin,
  authorizeAccountBrandMediaHistory,
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  finishDEntryA2Write,
  getDatabase,
  lockDEntryA2AttachmentOperation,
  lockBrandMediaAiSettlement,
  pinDEntryEmployeeSession,
  readAccountBrandMediaGrant,
  readAccountBrandMediaTool,
  readContentPrincipal,
  readCurrentPersonVmWakeEmployee,
  readDEntryLoginDispatchDeadline,
  readDEntryMaterialHistory,
  readLockedDEntryGoalModelAdmission,
  readLockedDEntryTaskModelAdmission,
  recordDEntryA2Write,
  withDatabaseShortRead,
  withDEntryAccountReadPublication,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';
import {
  accountTurnBindingPending,
  accountTurnProtocolHeader,
} from '../account-capabilities/turn-context-wire.js';
import {
  AccountModelSelectionError,
  accountModelReadFailureHeader,
} from '../account-capabilities/model-wire.js';
import { readAccountModelForGuest } from '../account-model-selection.js';
import { accountDelegationRolledBack } from '../account-capabilities/guest-control.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';

import {
  AccountDelegationAdmissionRetry,
  type AccountHostDelegate,
} from './delegation.js';
import type { AccountHostNative } from './native.js';
import {
  logBrandMediaAiFailure,
  logBrandMediaAiOutputFailure,
  logBrandMediaReadFailure,
  type AccountHostReverseCall,
  type AccountHostCapabilityHandler,
  type BrandMediaAiStage,
  type BrandMediaReadStage,
} from './reverse-envelope.js';
import {
  currentOrigin,
  hasActiveDelegation,
  readAccountGuestSession,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
} from './sessions.js';
import {
  denied,
  type AccountHostInput,
  type AccountHostUploads,
  type Entry,
} from './state.js';
import { readAccountTurnContext } from './turn-context.js';
import {
  streamAccountToolGrants,
  touchAccountToolGrants,
} from './team-lease.js';
import {
  accountScheduleRegistrationHeader,
  accountScheduleRegistrationMs,
  accountScheduleStartHeader,
  accountScheduleStartMs,
} from '../account-capabilities/schedule-wire.js';
import type { AccountScheduleWrite } from './wire.js';

async function readDispatchingBrandMediaPrompt(
  tx: BusinessTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
  kind: 'ai' | 'history',
) {
  const [row] = await tx<
    {
      id: string;
      login_session_id: string | null;
      request_id: string;
      source: 'prompt';
      input: {
        brandMediaAi?: unknown;
        delegation?: unknown;
        teamReturnToLead?: unknown;
      };
    }[]
  >`select id,login_session_id,request_id,source,input from allrice_d_entry_task_queue
    where organization_id=${binding.organizationId} and person_id=${binding.personId}
      and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
      and vm_id=${binding.vmId} and thread_id=${binding.threadId}
      and native_session_id=${binding.nativeSessionId} and request_id=${requestId}
      and source='prompt' and state='dispatching'
      and ((input ? 'brandMediaAi')=${kind === 'ai'})
      and input->>'teamReturnToLead' is distinct from 'true'
      and claim_generation=${host.generation} and claim_epoch=${host.leaseEpoch}
      and claim_instance_id=${host.instanceId} for share`;
  return row;
}

function sendAccountGuestWriteFrozen(response: ServerResponse) {
  response
    .writeHead(503, {
      'x-allrice-account-retry': 'a2-write-frozen',
      'cache-control': 'no-store',
    })
    .end();
}

function sendAccountModelReadFailure(
  response: ServerResponse,
  error: unknown,
  active: AbortSignal,
) {
  if (!(error instanceof AccountModelSelectionError)) return false;
  active.throwIfAborted();
  response
    .writeHead(error.kind === 'denied' ? 403 : 503, {
      [accountModelReadFailureHeader]: error.kind,
      'cache-control': 'no-store',
    })
    .end();
  return true;
}

const accountReadPublicationMs = 700;
const pendingTurnBindingPayload = JSON.stringify(accountTurnBindingPending);

export function createAccountHostCapabilityHandler(
  input: AccountHostInput,
  {
    entries,
    uploads,
  }: { entries: ReadonlyMap<string, Entry>; uploads: AccountHostUploads },
  native: AccountHostNative,
  delegate: AccountHostDelegate,
): AccountHostCapabilityHandler {
  const { assertExact, withAccountSessionAuthority, goalRuntime } = native;

  async function publishAccountRead(
    request: AccountHostReverseCall,
    active: AbortSignal,
    binding: DEntryEmployeeSessionBinding | undefined,
    write: (frozen: boolean) => void,
    bindingCheck: 'write-open' | 'report-frozen' | 'model-read' = 'write-open',
  ) {
    const { entry, job, personId, logGuestReadFailure } = request;
    active.throwIfAborted();
    const owner = new AbortController();
    using cancel = addAbortListener(active, () => owner.abort(active.reason));
    using deadline = createLinkedAbortSignal(
      [owner.signal, entry.stop.signal],
      {
        timeoutMs: accountReadPublicationMs,
      },
    );
    const startedAt = performance.now();
    let published = false;
    let rejected: { error: unknown } | undefined;
    try {
      await withDatabaseShortRead(
        deadline.signal,
        async (tx, locked) => {
          let frozen = false;
          try {
            const [settings] = await tx<{ lifetime_ms: number }[]>`
              select min(setting::integer) as lifetime_ms from pg_catalog.pg_settings
              where name in ('transaction_timeout', 'idle_in_transaction_session_timeout')`;
            const lifetime = Math.min(
              accountReadPublicationMs,
              settings?.lifetime_ms ?? 0,
            );
            await assertDEntryAccountHostReader(
              tx,
              entry.host,
              job.jobId,
              locked,
            );
            if (binding) {
              try {
                await assertDEntryA2WriteOpen(tx, binding, {
                  pinRoot: true,
                  publication:
                    bindingCheck === 'model-read' ? 'model-read' : true,
                  signal: locked,
                });
              } catch (error) {
                if (
                  bindingCheck !== 'report-frozen' ||
                  !(error instanceof DEntryA2WriteFrozenError)
                )
                  throw error;
                frozen = true;
              }
            }
            active.throwIfAborted();
            locked.throwIfAborted();
            if (performance.now() >= startedAt + lifetime)
              throw new DOMException('Account read deadline', 'TimeoutError');
            if (entries.get(personId) !== entry || entry.job !== job)
              throw denied();
          } catch (error) {
            // Preserve the proof's decision if the short-read deadline wins
            // while the driver is still rolling back the transaction.
            rejected = { error };
            throw error;
          }
          // Ending an HTTP reply closes its signal. Once queued, let this
          // transaction release its locks normally without retiring the slot.
          cancel[Symbol.dispose]();
          published = true;
          write(frozen);
        },
        undefined,
        { publication: true },
      );
    } catch (error) {
      if (!published) {
        active.throwIfAborted();
        throw rejected ? rejected.error : error;
      }
      logGuestReadFailure('delivery', error, active);
    }
  }
  const terminalRegistrationMs = 120_000;
  const terminalClockSkewMs = 30_000;
  const toolWriteAdmissions = new WeakMap<
    Entry,
    NonNullable<Entry['terminalAdmission']>
  >();
  function toolAdmissions(entry: Entry) {
    let current = toolWriteAdmissions.get(entry);
    if (!current) {
      current = { pending: new Map(), discarded: new Map() };
      toolWriteAdmissions.set(entry, current);
    }
    expireDiscarded(current);
    return current;
  }
  function terminalAdmissions(entry: Entry) {
    const terminals = (entry.terminalAdmission ??= {
      pending: new Map(),
      discarded: new Map(),
    });
    expireDiscarded(terminals);
    return terminals;
  }
  function expireDiscarded(
    admissions: NonNullable<Entry['terminalAdmission']>,
  ) {
    const now = Date.now();
    for (const [operationId, until] of admissions.discarded)
      if (until <= now) admissions.discarded.delete(operationId);
  }
  function assertWriteRegistrationFresh(issuedAt: number) {
    const age = Date.now() - issuedAt;
    if (age >= terminalRegistrationMs || age < -terminalClockSkewMs)
      throw denied();
  }

  function scheduleCallId(
    binding: DEntryEmployeeSessionBinding,
    cursor: number,
  ) {
    const hex = createHash('sha256')
      .update(
        JSON.stringify([
          'schedule-tool-call',
          binding.organizationId,
          binding.workspaceId,
          binding.personId,
          binding.vmId,
          binding.nativeSessionId,
          cursor,
        ]),
      )
      .digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  async function scheduleLogin(
    tx: BusinessTransaction,
    entry: Entry,
    jobId: string,
    binding: DEntryEmployeeSessionBinding,
    { source, callCursor }: AccountScheduleWrite,
  ): Promise<string | null> {
    if (binding.parentNativeSessionId !== null || source.cursor >= callCursor)
      throw denied();
    if (source.kind === 'goal') {
      const [candidate] = await tx<{ round: unknown; attempts: unknown }[]>`
        select q.input->'goal'->'rounds'->(-1) as round,
          q.input->'goal'->'modelAttempts' as attempts
        from allrice_d_entry_task_queue q
        where q.person_id=${binding.personId} and q.organization_id=${binding.organizationId}
          and q.vm_id=${binding.vmId} and q.workspace_id=${binding.workspaceId}
          and q.thread_id=${binding.threadId} and q.native_session_id=${binding.nativeSessionId}
          and q.source='goal' and q.state='running' and q.claim_generation=${entry.host.generation}
        limit 1`;
      const round = DEntryGoalRoundReceiptSchema.safeParse(candidate?.round);
      if (
        !round.success ||
        round.data.messageId !== source.messageId ||
        round.data.cursor !== source.cursor ||
        round.data.goalId !== source.goalId ||
        round.data.revision !== source.revision ||
        round.data.round !== source.round ||
        round.data.nativeTurn !== source.turn ||
        round.data.nativeTurnStartSequence !== source.turnStart ||
        !Array.isArray(candidate?.attempts)
      )
        throw denied();
      const attempt = candidate.attempts.findLast((value: unknown) => {
        const parsed = DEntryGoalModelReceiptSchema.pick({
          nativeAttemptId: true,
          nativeAttemptCursor: true,
          nativeInstanceId: true,
          round: true,
        }).safeParse(value);
        return (
          parsed.success &&
          parsed.data.round === source.round &&
          parsed.data.nativeAttemptCursor < callCursor &&
          parsed.data.nativeInstanceId === jobId
        );
      });
      if (!attempt) throw denied();
      const proof = DEntryGoalModelReceiptSchema.parse({
        ...round.data,
        ...attempt,
      });
      const task = await readLockedDEntryGoalModelAdmission(
        tx,
        entry.host,
        binding,
        proof,
        true,
      );
      if (!task?.loginSessionId) throw denied();
      return task.loginSessionId;
    }
    const task = await readLockedDEntryTaskModelAdmission(
      tx,
      entry.host,
      binding,
      source.kind === 'human' ? 'prompt' : 'schedule',
      source.messageId,
      source.cursor,
    );
    if (!task) throw denied();
    if (source.kind === 'schedule') {
      if (task.login_session_id !== null) throw denied();
      return null;
    }
    if (
      !task.login_session_id ||
      task.request_id !== source.requestId ||
      task.native_attempt_id !== source.scopeId
    )
      throw denied();
    return task.login_session_id;
  }

  async function publishScheduleWrite(
    request: AccountHostReverseCall,
    binding: DEntryEmployeeSessionBinding,
    schedule: AccountScheduleWrite,
    registrationStarted: number,
    isDiscarded: () => boolean,
    response: ServerResponse,
    active: AbortSignal,
  ) {
    const { entry, personId, organizationId, job, context } = request;
    const started = performance.now();
    // A queued A3 writer can stand ahead of this reader while the previous
    // occurrence holds its persistence window. Wait for that bounded
    // window before claiming our own fresh proof.
    await getDatabase().begin(async (tx) => {
      await tx`select set_config('lock_timeout', '900ms', true),
        set_config('statement_timeout', '1000ms', true),
        set_config('transaction_timeout', '2500ms', true),
        set_config('idle_in_transaction_session_timeout', '2500ms', true)`;
      await assertDEntryAccountHostReader(tx, entry.host, job.jobId, active);
      await assertDEntryA2WriteOpen(tx, binding, {
        pinRoot: true,
        publication: true,
        signal: active,
      });
      const login = await scheduleLogin(
        tx,
        entry,
        job.jobId,
        binding,
        schedule,
      );
      let deadline = started + 2_000;
      if (login !== null) {
        const principal = {
          ...context,
          sessionId: login,
          workspaceId: binding.workspaceId,
        };
        if (!(await readContentPrincipal(principal, tx, true))?.writable)
          throw denied();
        deadline = Math.min(
          deadline,
          await readDEntryLoginDispatchDeadline(tx, principal),
        );
      }
      active.throwIfAborted();
      if (
        isDiscarded() ||
        entries.get(personId) !== entry ||
        entry.job !== job ||
        entry.host.organizationId !== organizationId
      )
        throw denied();
      const publishing = performance.now();
      const milliseconds = Math.min(
        accountScheduleStartMs,
        Math.floor(deadline - publishing),
      );
      const registration = Math.floor(publishing - registrationStarted);
      if (milliseconds <= 0 || registration >= accountScheduleRegistrationMs)
        throw denied();
      // Both durations are measured after the same authenticated request
      // arrived. The Guest anchors them to its send, counting network time
      // against the deadline while excluding the time spent registering.
      response
        .writeHead(204, {
          [accountScheduleStartHeader]: String(milliseconds),
          [accountScheduleRegistrationHeader]: String(registration),
        })
        .end();
      await delay(milliseconds, undefined, { ref: false });
    });
  }

  // A restarted Worker loses upload grants. The trusted Guest's finish
  // receipt can still address only the corresponding attachment write.
  function attachmentWriteId(
    entry: Entry,
    sessionId: string,
    operationId: string,
  ) {
    const hex = createHmac('sha256', entry.secret)
      .update(JSON.stringify(['attachment', sessionId, operationId]))
      .digest('hex');
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      '8' + hex.slice(13, 16),
      'a' + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join('-');
  }

  return async function dispatchCapability(request, response, active) {
    if (request.body.command === 'watch-tool-grants')
      return streamAccountToolGrants(request, response, active);
    const {
      entry,
      job,
      body,
      origin,
      batchSessions,
      context,
      id,
      personId,
      organizationId,
      grantBudget,
      readWithCurrentHost,
      logGuestReadFailure,
      guestReadFailure,
      verify,
    } = request;
    if (grantBudget) {
      if (!origin) throw denied();
      let stage: 'exact-host' | 'projection' | 'delivery' = 'exact-host';
      let projectionFailure: { error: unknown; elapsedMs: number } | undefined;
      using proofLink = createLinkedAbortSignal([active, grantBudget.signal]);
      const checking = proofLink.signal;
      const deliver = async () => {
        stage = 'projection';
        const transactionStarted = performance.now();
        await withDEntryAccountReadPublication(
          getDatabase(),
          checking,
          async (tx, { signal: locked, publish }) => {
            await assertDEntryAccountHostReader(
              tx,
              entry.host,
              job.jobId,
              locked,
            );
            const employee = await readCurrentPersonVmWakeEmployee(
              tx,
              origin.binding,
              origin.binding.employeeInstanceId,
              'publication',
              locked,
            );
            if (employee?.workspaceId !== origin.binding.workspaceId)
              throw denied();
            const grant =
              body.command === 'read-ant-collab-grant'
                ? await readAccountGuestTeamGrant(
                    origin.binding,
                    body.args.forExecution,
                    tx,
                    locked,
                    body.args.withTeamAvailability,
                  )
                : await readAccountGuestSubagentGrant(
                    origin.binding,
                    tx,
                    locked,
                    body.command === 'read-subagent-grant'
                      ? body.args.returnProjection
                      : undefined,
                  );
            const payload = JSON.stringify(grant);
            if (entries.get(personId) !== entry || entry.job !== job)
              throw denied();
            // Queue the reply under the shared physical and Host fence.
            publish(() => {
              stage = 'delivery';
              response.writeHead(200, {
                'content-type': 'application/json',
                'cache-control': 'no-store',
              });
              response.end(payload);
            });
          },
          { budget: grantBudget, waitForHost: verify },
        ).catch((error: unknown) => {
          const elapsedMs = Math.round(performance.now() - transactionStarted);
          if (response.headersSent) {
            if (error !== checking.reason)
              logGuestReadFailure('delivery', error, checking, {
                elapsedMs,
                deadlineMs: 1_500,
              });
            return;
          }
          if (error !== checking.reason)
            projectionFailure = { error, elapsedMs };
          throw error;
        });
      };
      await deliver().catch((error: unknown) => {
        // Egress closes its per-request signal after a delivered reply.
        if (
          response.writableFinished &&
          active.aborted &&
          error === active.reason
        )
          return;
        if (error instanceof DEntryA2WriteFrozenError) {
          checking.throwIfAborted();
          sendAccountGuestWriteFrozen(response);
          return;
        }
        if (projectionFailure)
          logGuestReadFailure(
            projectionFailure.error === error ? stage : 'projection',
            projectionFailure.error,
            active,
            {
              elapsedMs: projectionFailure.elapsedMs,
              deadlineMs: 1_500,
            },
          );
        if (projectionFailure?.error !== error)
          logGuestReadFailure(stage, error, active);
        throw guestReadFailure(error);
      });
      return;
    }
    if (
      body.command === 'read-turn-prep' ||
      body.command === 'read-turn-dispatch'
    ) {
      // Mark requests understood by this Host even when projection or
      // publication fails. No timing data or partial reply is sent.
      response.setHeader(accountTurnProtocolHeader, '1');
      let stage: 'projection' | 'delivery' = 'projection';
      const deliver = async (checking: AbortSignal) => {
        stage = 'projection';
        const assertCurrent = (
          signal: AbortSignal,
          transaction?: BusinessTransaction,
        ) =>
          assertExact(entry, signal, true, job.jobId, {
            shortRead: true,
            transaction,
          });
        // Resolution permits an absent origin only when its probe blocked.
        // Egress and the exact Host still have to admit this empty receipt.
        const value = origin
          ? await readAccountTurnContext(
              entry,
              origin.binding,
              body,
              context.requestId,
              checking,
              assertCurrent,
              request.receivedAt,
            )
          : accountTurnBindingPending;
        if (!origin)
          await (body.args.model
            ? readWithCurrentHost(checking, assertCurrent)
            : assertCurrent(checking));
        const granted = !('status' in value);
        const payload = JSON.stringify(value);
        stage = 'delivery';
        const publish = (sending: AbortSignal) =>
          publishAccountRead(
            request,
            sending,
            granted ? origin?.binding : undefined,
            (frozen) => {
              if (granted && !frozen) touchAccountToolGrants(entry, id);
              response
                .writeHead(200, {
                  'content-type': 'application/json',
                  'cache-control': 'no-store',
                })
                .end(frozen ? pendingTurnBindingPayload : payload);
            },
            body.args.model ? 'write-open' : 'report-frozen',
          );
        // The selected route and payload stay outside publication retries.
        if (granted && !body.args.model) await publish(checking);
        else await readWithCurrentHost(checking, publish);
      };
      // A pure binding read can retry under bounded short transactions.
      // Model decisions can only retry the publication above.
      await (
        body.args.model
          ? withLinkedAbortSignal([active, entry.stop.signal], deliver)
          : readWithCurrentHost(active, deliver)
      ).catch((error: unknown) => {
        if (response.headersSent) return;
        if (
          body.args.model &&
          sendAccountModelReadFailure(response, error, active)
        )
          return;
        logGuestReadFailure(stage, error, active);
        throw guestReadFailure(error);
      });
      return;
    }
    if (body.command === 'read-session') {
      if (!origin) throw denied();
      let stage: 'exact-host' | 'projection' | 'delivery' = 'exact-host';
      let projectionFailure: unknown;
      const projection = await readWithCurrentHost(active, async (checking) => {
        const input = {
          session: origin.binding,
          request: body.args,
          adapter: entry.adapter,
          requestId: context.requestId,
          signal: checking,
        };
        const read = async (
          transaction?: BusinessTransaction,
          signal = checking,
        ) => {
          stage = 'exact-host';
          await assertExact(entry, signal, true, job.jobId, {
            shortRead: true,
            transaction,
          });
          stage = 'projection';
          return readAccountGuestSession({ ...input, signal }, transaction);
        };
        const separateProjection =
          body.args.vocational || body.args.peers?.length;
        const result = await (
          separateProjection
            ? read()
            : withDatabaseShortRead(checking, read, getDatabase(), {
                repeatableRead: true,
              })
        ).catch((error: unknown) => {
          if (error instanceof DEntryA2WriteFrozenError) return null;
          if (error !== checking.reason) projectionFailure = error;
          throw error;
        });
        stage = 'delivery';
        // Check the binding again in the delivery snapshot. Goal commands
        // can reenter this endpoint while their Host writer owns the row.
        return withDatabaseShortRead(
          checking,
          async (tx, active) => {
            await assertExact(entry, active, true, job.jobId, {
              shortRead: true,
              transaction: tx,
            });
            if (result) await assertDEntryA2WriteOpen(tx, origin.binding);
            return result;
          },
          getDatabase(),
          { repeatableRead: true },
        ).catch((error: unknown) => {
          if (error instanceof DEntryA2WriteFrozenError) return null;
          throw error;
        });
      }).catch((error: unknown) => {
        if (projectionFailure !== undefined && projectionFailure !== error)
          logGuestReadFailure('projection', projectionFailure, active);
        logGuestReadFailure(stage, error, active);
        throw guestReadFailure(error);
      });
      entry.stop.signal.throwIfAborted();
      active.throwIfAborted();
      if (!projection) {
        sendAccountGuestWriteFrozen(response);
        return;
      }
      touchAccountToolGrants(entry, id);
      response
        .writeHead(200, {
          'content-type': 'application/json',
          [accountTurnProtocolHeader]: '1',
        })
        .end(JSON.stringify(projection));
      return;
    }
    if (body.command === 'read-sessions') {
      // These IDs describe the exact Host's projection in the request's
      // short snapshot. The report writer rechecks all member disclosures.
      active.throwIfAborted();
      entry.stop.signal.throwIfAborted();
      if (
        !batchSessions ||
        entries.get(personId) !== entry ||
        entry.job !== job
      )
        throw denied();
      response
        .writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        .end(JSON.stringify(batchSessions));
      return;
    }
    if (body.command !== 'read-model') await verify(active);
    if (body.command === 'read-brand-media-grant') {
      if (!brandMediaPluginPublished) {
        response.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ grant: null }));
        return;
      }
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw denied();
      const binding = origin.binding;
      // Final BrandMedia disclosure uses the existing independent authority
      // transaction, including its lock budget.
      const value = await getDatabase().begin((tx) =>
        readGuestBrandMediaGrant(tx, binding),
      );
      await verify(active);
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(value));
      return;
    }
    if (body.command === 'brand-media-ai') {
      if (!brandMediaPluginPublished) throw denied();
      const { BrandMediaAiOutputMismatch, deliverAccountBrandMedia } =
        await import('../account-brand-media-result.js');
      if (!origin || origin.binding.parentNativeSessionId !== null) {
        logBrandMediaAiFailure('root-origin');
        throw denied();
      }
      const binding = origin.binding;
      const { args } = body;
      const output =
        args.output === undefined
          ? undefined
          : BrandMediaAiToolOutputSchema.safeParse(args.output);
      if (output && !output.success) {
        logBrandMediaAiOutputFailure(output.error);
        await verify(active);
        response.writeHead(422, { 'cache-control': 'no-store' }).end();
        return;
      }
      let stage: BrandMediaAiStage = 'host-pin';
      const current: Parameters<typeof deliverAccountBrandMedia>[0] = async (
        tx,
        apply,
      ) => {
        stage = 'host-pin';
        await assertDEntryAccountHostWriter(tx, entry.host, true);
        active.throwIfAborted();
        stage = 'accepted-prompt';
        const accepted = await readLockedDEntryTaskModelAdmission(
          tx,
          entry.host,
          binding,
          'prompt',
          args.messageId,
          args.cursor,
        );
        // Prompt assembly can precede the ACK commit. This fallback
        // only projects a schema. Delivery still needs A4 acceptance
        // and an A5 Run under the same message and current Host.
        const task =
          accepted ??
          (output
            ? undefined
            : await readDispatchingBrandMediaPrompt(
                tx,
                entry.host,
                binding,
                args.requestId,
                'ai',
              ));
        if (
          !task?.login_session_id ||
          task.request_id !== args.requestId ||
          !task.input.brandMediaAi
        )
          throw denied();
        const context: RequestContext = {
          requestId: task.id,
          sessionId: task.login_session_id,
          actor: { type: 'user', id: personId },
          organizationId,
          workspaceId: binding.workspaceId,
          memberships: [],
          authenticatedAt: new Date().toISOString(),
        };
        stage = 'ticket';
        if (output) await lockBrandMediaAiSettlement(tx, task.id);
        const ticket = await assertBrandMediaAiTicket(
          tx,
          context,
          task.input.brandMediaAi,
          active,
          binding,
          task.id,
        );
        const source = { kind: 'human', context } as const;
        if (output) {
          stage = 'accepted-run';
          await withDEntryBusinessAuthority(
            { address: binding, host: entry.host, source },
            active,
            (scope, locked) =>
              assertDEntryBusinessRunOrigin(locked, scope, task.id, source),
            (use) => use(tx),
          );
        }
        stage = 'settlement';
        const result = await apply(context, ticket, task.id);
        active.throwIfAborted();
        return result;
      };
      try {
        const result = output
          ? await deliverAccountBrandMedia(current, output.data, active)
          : await getDatabase().begin((tx) =>
              current(tx, async (_context, ticket, id) => ({
                operation: (await readBrandMediaAiReceipt(
                  tx,
                  brandMediaAiScope(ticket),
                  id,
                ))
                  ? null
                  : ticket.input.operation,
              })),
            );
        stage = 'delivery';
        await verify(active);
        response.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ result }));
      } catch (error) {
        logBrandMediaAiFailure(stage, error);
        if (error instanceof BrandMediaAiOutputMismatch) {
          await verify(active);
          response.writeHead(422, { 'cache-control': 'no-store' }).end();
          return;
        }
        throw error;
      }
      return;
    }
    if (body.command === 'brand-media') {
      const wanted = body.args;
      const read = wanted.read;
      if (
        !brandMediaPluginPublished &&
        (read.grant || !('history' in read.input))
      )
        throw denied();
      let stage: BrandMediaReadStage = 'root-origin';
      try {
        if (!origin || origin.binding.parentNativeSessionId !== null)
          throw denied();
        const value = await getDatabase().begin(async (tx) => {
          // This command never changes the Host. The exact shared
          // pin can coexist with a concurrent model first write.
          stage = 'host-pin';
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          await assertDEntryAccountHostWriter(tx, entry.host, true);
          active.throwIfAborted();
          stage = 'accepted-prompt';
          const readAdmission = (source: 'prompt' | 'delegation') =>
            readLockedDEntryTaskModelAdmission(
              tx,
              entry.host,
              origin.binding,
              source,
              wanted.messageId,
              wanted.cursor,
            );
          const task =
            (await readAdmission('prompt')) ??
            (await readAdmission('delegation')) ??
            // Only the projection can run ahead of the inbox ACK. It returns
            // nominated identifiers, and model reference/first write still
            // need the exact accepted A4 message and claim.
            ('history' in read.input
              ? await readDispatchingBrandMediaPrompt(
                  tx,
                  entry.host,
                  origin.binding,
                  wanted.requestId,
                  'history',
                )
              : undefined);
          if (!task?.login_session_id || task.request_id !== wanted.requestId)
            throw denied();
          if (
            !read.grant &&
            (task.source !== 'prompt' ||
              task.input.brandMediaAi ||
              task.input.teamReturnToLead === true)
          )
            throw denied();
          const context: RequestContext = {
            requestId: randomUUID(),
            sessionId: task.login_session_id,
            actor: { type: 'user', id: personId },
            organizationId,
            workspaceId: origin.binding.workspaceId,
            memberships: [],
            authenticatedAt: new Date().toISOString(),
          };
          stage = 'business-authority';
          return withDEntryBusinessAuthority(
            {
              address: origin.binding,
              host: entry.host,
              source:
                task.source === 'delegation'
                  ? {
                      kind: 'delegation',
                      issuer: DEntryDelegationOriginSchema.parse(
                        task.input.delegation,
                      ),
                      loginSessionId: task.login_session_id,
                      executionId: task.id,
                    }
                  : { kind: 'human', context },
            },
            active,
            async (scope, locked, checked) => {
              stage = 'records';
              const binding = scope.origin.session;
              if ('history' in read.input) {
                if (!read.grant) {
                  const material = await readDEntryMaterialHistory(
                    locked,
                    context,
                    binding.threadId,
                    read.input.history,
                    false,
                  );
                  checked.throwIfAborted();
                  return read.input.history.filter(material.allows);
                }
                if (
                  (await readAccountBrandMediaGrant(locked, binding)) !==
                  read.grant
                )
                  throw denied();
                const history = await authorizeAccountBrandMediaHistory(
                  locked,
                  scope.principal,
                  binding,
                  read.input.history,
                  false,
                );
                checked.throwIfAborted();
                return history.allowed;
              }
              if (!read.grant) throw denied();
              const result = await readAccountBrandMediaTool(
                locked,
                scope,
                context.requestId,
                read.grant,
                read.input,
              );
              checked.throwIfAborted();
              return result;
            },
            (use) => use(tx),
          );
        });
        stage = 'delivery';
        await verify(active);
        response.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ result: value }));
      } catch (error) {
        logBrandMediaReadFailure(stage, error);
        throw error;
      }
      return;
    }
    if (
      body.command === 'authorize-goal' ||
      body.command === 'authorize-goal-round' ||
      body.command === 'record-goal-mutation'
    ) {
      const owner = entry.owner;
      try {
        if (
          !owner ||
          !entry.goalAvailable ||
          (body.command !== 'record-goal-mutation' &&
            !input.configuration.nativeGoalEnabled)
        )
          throw denied();
        const goals = goalRuntime(entry, owner);
        if (body.command === 'authorize-goal')
          await goals.authorize(body.args.scope, body.args.mutation, active);
        else if (body.command === 'authorize-goal-round')
          await goals.authorizeRound(body.args.scope, active);
        else
          await goals.recordMutation(
            body.args.scope,
            body.args.receipt,
            active,
          );
        await verify(active);
      } catch (error) {
        throw body.command === 'authorize-goal-round'
          ? guestReadFailure(error)
          : error;
      }
      response.writeHead(204).end();
      return;
    }
    if (body.command === 'discard-terminal-a2-write') {
      const { operationId } = body.args;
      const terminals = terminalAdmissions(entry);
      const pending = terminals.pending.get(operationId);
      if (
        !pending &&
        !terminals.discarded.has(operationId) &&
        terminals.discarded.size >= 1024
      )
        throw denied();
      terminals.discarded.set(
        operationId,
        Date.now() + terminalRegistrationMs + terminalClockSkewMs,
      );
      if (pending) await Promise.allSettled([pending]);
      await getDatabase().begin((tx) =>
        finishDEntryA2Write(
          tx,
          entry.host,
          job.jobId,
          id,
          operationId,
          'possibly-committed',
        ),
      );
      active.throwIfAborted();
      response.writeHead(204).end();
      return;
    }
    if (body.command === 'discard-tool-a2-write') {
      const { operationId } = body.args;
      const tools = toolAdmissions(entry);
      const pending = tools.pending.get(operationId);
      if (
        !pending &&
        !tools.discarded.has(operationId) &&
        tools.discarded.size >= 1024
      )
        throw denied();
      // Remember a discard that arrives before the original request reaches
      // dispatch. The SQL lock also orders against an ambiguous COMMIT.
      tools.discarded.set(
        operationId,
        Date.now() + terminalRegistrationMs + terminalClockSkewMs,
      );
      if (pending) await Promise.allSettled([pending]);
      await getDatabase().begin((tx) =>
        finishDEntryA2Write(
          tx,
          entry.host,
          job.jobId,
          id,
          operationId,
          'possibly-committed',
        ),
      );
      active.throwIfAborted();
      response.writeHead(204).end();
      return;
    }
    if (
      body.command === 'finish-a2-write' ||
      body.command === 'finish-ant-collab' ||
      body.command === 'finish-attachment'
    ) {
      const attachment = body.command === 'finish-attachment';
      const grant = uploads.get(body.args.operationId);
      if (attachment) {
        if (grant && (grant.entry !== entry || grant.sessionId !== id))
          throw denied();
        if (grant) {
          grant.settling = true;
          if (grant.begin) await Promise.allSettled([grant.begin]);
        }
        await getDatabase().begin((tx) =>
          finishDEntryA2Write(
            tx,
            entry.host,
            job.jobId,
            id,
            attachmentWriteId(entry, id, body.args.operationId),
            'possibly-committed',
          ),
        );
        if (grant) grant.finished = true;
        uploads.delete(body.args.operationId);
      } else {
        if (grant) throw denied();
        await getDatabase().begin((tx) =>
          finishDEntryA2Write(
            tx,
            entry.host,
            job.jobId,
            id,
            body.args.operationId,
            body.command === 'finish-ant-collab'
              ? 'possibly-committed'
              : undefined,
          ),
        );
      }
      active.throwIfAborted();
      response.writeHead(204).end();
      return;
    }
    if (
      body.command === 'begin-attachment' ||
      body.command === 'publish-attachment'
    ) {
      const { operationId } = body.args;
      const grant = uploads.get(operationId);
      if (
        !grant ||
        grant.settling ||
        grant.entry !== entry ||
        grant.sessionId !== id
      )
        throw denied();
      using uploadLink = createLinkedAbortSignal([active, grant.lifetime]);
      const upload = uploadLink.signal;
      const register = body.command === 'begin-attachment';
      if (register && grant.begin) throw denied();
      if (!register) {
        if (!grant.begin) throw denied();
        await grant.begin;
      }
      const authorized = withAccountSessionAuthority(
        entry,
        grant.context,
        id,
        upload,
        async ({ origin }, tx) => {
          upload.throwIfAborted();
          if (grant.settling) throw denied();
          if (register) {
            const writeId = attachmentWriteId(entry, id, operationId);
            await lockDEntryA2AttachmentOperation(tx, writeId);
            upload.throwIfAborted();
            await recordDEntryA2Write(
              tx,
              entry.host,
              job.jobId,
              origin.session,
              writeId,
            );
          } else {
            await assertDEntryA2WriteOpen(tx, origin.session);
          }
        },
      );
      if (register) grant.begin = authorized;
      await authorized;
      await verify(upload);
      if (!register) grant.published = true;
      response.writeHead(204).end();
      return;
    }
    const selectingModel = body.command === 'read-model';
    using checkingLink = selectingModel
      ? createLinkedAbortSignal([active, entry.stop.signal])
      : undefined;
    const checking = checkingLink?.signal ?? active;
    const latest = await (selectingModel
      ? awaitAccountVmShortRead(checking, () =>
          currentOrigin(entry, id, checking),
        )
      : currentOrigin(entry, id));
    if (!latest) throw denied();
    let value = latest.binding;
    if (body.command === 'delegate') {
      const {
        callId,
        messageId,
        grantEpoch,
        preferenceRevision,
        request,
        history,
      } = body.args;
      const publish = (receipt: unknown, assertCurrent?: () => void) => {
        active.throwIfAborted();
        if (response.destroyed || response.writableEnded) throw denied();
        const bytes = JSON.stringify(receipt);
        assertCurrent?.();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(bytes);
      };
      try {
        const receipt = await delegate(
          entry,
          id,
          callId,
          messageId,
          grantEpoch,
          preferenceRevision,
          request,
          active,
          history,
          request.operation === 'list' ? publish : undefined,
        );
        // Team list queues its reply synchronously under the roster locks.
        if (request.operation !== 'list') publish(receipt);
      } catch (error) {
        if (
          error instanceof AccountDelegationAdmissionRetry &&
          !response.headersSent
        ) {
          active.throwIfAborted();
          if (!response.destroyed && !response.writableEnded)
            response
              .writeHead(503, {
                'x-allrice-account-retry': accountDelegationRolledBack,
              })
              .end();
          return;
        }
        console.warn('[person-vm] delegation control refused', {
          stage: request.operation === 'list' ? 'roster' : 'admission',
          reason:
            error instanceof TeamTaskPluginConflict
              ? 'SESSION_CHANGING'
              : error instanceof DataAccessError
                ? 'AUTHORITY_DENIED'
                : error instanceof PersonVmError
                  ? error.code
                  : active.aborted
                    ? 'ABORTED'
                    : 'DEPENDENCY_UNAVAILABLE',
        });
        if (response.headersSent) return;
        if (error instanceof TeamTaskPluginConflict) throw denied();
        throw error;
      }
      return;
    }
    if (selectingModel) {
      checking.throwIfAborted();
      const assertBinding = (current: typeof latest | null) => {
        if (
          !current ||
          !sameDEntryEmployeeSessionTarget(current.binding, value) ||
          current.binding.parentNativeSessionId !== value.parentNativeSessionId
        )
          throw denied();
      };
      assertBinding(origin);
      // The legacy reverse read can wait in egress admission after the
      // origin lookup. Verify the live job at the start of model selection.
      await readWithCurrentHost(checking, (active) =>
        assertExact(entry, active, true, job.jobId, { shortRead: true }),
      );
      let selected: Awaited<ReturnType<typeof readAccountModelForGuest>>;
      try {
        selected = await readAccountModelForGuest(
          value,
          entry.adapter,
          checking,
          async (signal, tx) => {
            await assertExact(entry, signal, true, job.jobId, {
              transaction: tx,
            });
            assertBinding(
              await currentOrigin(entry, id, signal, { transaction: tx }),
            );
          },
        );
      } catch (error) {
        if (sendAccountModelReadFailure(response, error, active)) return;
        throw guestReadFailure(error);
      }
      const payload = JSON.stringify(selected);
      // Retry a transient lock on delivery under the caller's model deadline.
      // The resolved route belongs to this one legacy read.
      await readWithCurrentHost(checking, (sending) =>
        publishAccountRead(
          request,
          sending,
          value,
          () =>
            response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(payload),
          'model-read',
        ),
      ).catch((error: unknown) => {
        if (response.headersSent) return;
        throw guestReadFailure(error);
      });
      return;
    }
    if (body.command === 'begin-terminal-a2-write') {
      const { operationId, issuedAt } = body.args;
      assertWriteRegistrationFresh(issuedAt);
      const terminals = terminalAdmissions(entry);
      if (
        uploads.has(operationId) ||
        terminals.pending.has(operationId) ||
        terminals.pending.size >= 32 ||
        terminals.discarded.has(operationId) ||
        terminals.discarded.size >= 1024
      )
        throw denied();
      const begin = input.store.withWriter(entry.host, async ({ tx }) => {
        active.throwIfAborted();
        await lockDEntryA2AttachmentOperation(tx, operationId);
        active.throwIfAborted();
        if (terminals.discarded.has(operationId)) throw denied();
        await recordDEntryA2Write(
          tx,
          entry.host,
          job.jobId,
          value,
          operationId,
          'page-terminal',
        );
      });
      terminals.pending.set(operationId, begin);
      try {
        await begin;
        await verify(active);
        if (terminals.discarded.has(operationId)) throw denied();
        response.writeHead(204).end();
      } finally {
        terminals.pending.delete(operationId);
      }
      return;
    }
    if (body.command === 'begin-tool-a2-write') {
      const registrationStarted = performance.now();
      const { operationId, issuedAt, schedule } = body.args;
      assertWriteRegistrationFresh(issuedAt);
      const tools = toolAdmissions(entry);
      const isDiscarded = () => tools.discarded.has(operationId);
      if (
        uploads.has(operationId) ||
        isDiscarded() ||
        tools.pending.has(operationId) ||
        tools.pending.size >= 32 ||
        tools.discarded.size >= 1024
      )
        throw denied();
      const occurrenceId =
        schedule && scheduleCallId(value, schedule.callCursor);
      const begin = input.store.withWriter(entry.host, async (writer) => {
        const { tx } = writer;
        active.throwIfAborted();
        await lockDEntryA2AttachmentOperation(tx, operationId);
        assertWriteRegistrationFresh(issuedAt);
        active.throwIfAborted();
        if (isDiscarded()) throw denied();
        if (occurrenceId) {
          // The stable native event fence blocks replay. The independently
          // minted attempt is the only row an unstarted report can settle.
          await lockDEntryA2AttachmentOperation(
            tx,
            JSON.stringify([value.vmId, value.nativeSessionId, 'schedule']),
          );
          const [pendingWrite] = await tx`
            select 1 from allrice_d_entry_a2_write_operations
            where organization_id=${value.organizationId} and person_id=${value.personId}
              and vm_id=${value.vmId} and native_session_id=${id}
              and finished_at is null and not page_terminal
            limit 1`;
          if (isDiscarded() || pendingWrite) throw denied();
          await writer.recordScheduleWrite(
            job.jobId,
            value,
            occurrenceId,
            operationId,
          );
        } else {
          await recordDEntryA2Write(
            tx,
            entry.host,
            job.jobId,
            value,
            operationId,
          );
        }
        active.throwIfAborted();
      });
      tools.pending.set(operationId, begin);
      try {
        await begin;
        if (schedule) {
          await publishScheduleWrite(
            request,
            value,
            schedule,
            registrationStarted,
            isDiscarded,
            response,
            active,
          );
        } else {
          await verify(active);
          if (isDiscarded()) throw denied();
          response.writeHead(204).end();
        }
      } finally {
        tools.pending.delete(operationId);
      }
      return;
    }
    if (body.command === 'begin-a2-write') {
      if (uploads.has(body.args.operationId)) throw denied();
      await input.store.withWriter(entry.host, async ({ tx }) => {
        active.throwIfAborted();
        await recordDEntryA2Write(
          tx,
          entry.host,
          job.jobId,
          value,
          body.args.operationId,
        );
        active.throwIfAborted();
      });
      await verify(active);
      response.writeHead(204).end();
      return;
    }
    if (body.command === 'register-child') {
      // The Guest registration request comes from agent/created, but
      // the independently persisted native ancestry still has to agree.
      const guest = entry.guest;
      if (!guest || body.args.id === body.args.parent) throw denied();
      const fact = await guest.sessions.inspect(
        body.args.id,
        value.nativeWorkspaceId,
        active,
      );
      if (
        !fact ||
        fact.parentNativeSessionId !== value.nativeSessionId ||
        fact.nativeSessionId !== body.args.id ||
        fact.cwd !== value.cwd ||
        fact.agentPreset !== value.preset.agentPreset
      )
        throw denied();
      const epoch = body.args.subagentGrantEpoch;
      value = await input.store.withWriter(entry.host, async ({ tx }) => {
        if (
          epoch &&
          (value.parentNativeSessionId !== null ||
            (await hasActiveDelegation(tx, value)) ||
            (await readSubagentPluginGrant(tx, value, true)) !== epoch)
        )
          throw denied();
        return pinDEntryEmployeeSession(
          tx,
          DEntryEmployeeSessionBindingSchema.parse({
            ...value,
            nativeSessionId: fact.nativeSessionId,
            parentNativeSessionId: fact.parentNativeSessionId,
          }),
        );
      });
    }
    await verify(active);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
}
