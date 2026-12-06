import { TeamTaskPluginConflict } from '@allrice/database/team-task-plugin';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import { createHmac, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { deliverAccountBrandMedia } from '../account-brand-media-result.js';
import {
  DEntryDelegationOriginSchema,
  DEntryEmployeeSessionBindingSchema,
  sameDEntryEmployeeSessionTarget,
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
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  finishDEntryA2Write,
  getDatabase,
  lockDEntryA2AttachmentOperation,
  lockBrandMediaAiSettlement,
  pinDEntryEmployeeSession,
  readAccountBrandMediaTool,
  readCurrentPersonVmWakeEmployee,
  readLockedDEntryTaskModelAdmission,
  recordDEntryA2Write,
  waitForDEntryAccountRead,
  withDEntryAccountReadPublication,
  withDEntryBusinessAuthority,
  withDatabaseShortRead,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import {
  AccountModelReadTimeout,
  createAccountModelReadBudget,
  readAccountModelForGuest,
} from '../account-model-selection.js';
import { accountTurnPrepFallback } from '../account-capabilities/turn-context-wire.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';
import type { AccountHostDelegate } from './delegation.js';
import type { AccountHostNative } from './native.js';
import {
  logBrandMediaReadFailure,
  type AccountHostCapabilityHandler,
  type BrandMediaReadStage,
} from './reverse-envelope.js';
import {
  currentOrigin,
  hasActiveDelegation,
  prepareAccountGuestVocationalRead,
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
import {
  AccountTurnPrepUnavailable,
  readAccountTurnContext,
} from './turn-context.js';
import {
  streamAccountToolGrants,
  touchAccountToolGrants,
} from './team-lease.js';

function sendAccountGuestWriteFrozen(response: ServerResponse) {
  response
    .writeHead(503, {
      'x-allrice-account-retry': 'a2-write-frozen',
      'cache-control': 'no-store',
    })
    .end();
}

class AccountOptionalReadTimeout extends Error {}

async function readOptionalGuestSql<T>(
  active: AbortSignal,
  read: () => Promise<T>,
) {
  try {
    return await read();
  } catch (error) {
    active.throwIfAborted();
    if (
      error instanceof Error &&
      (error.message === 'DATABASE_SHORT_READ_DEADLINE' ||
        ('code' in error && (error.code === '57014' || error.code === '25P04')))
    )
      throw new AccountOptionalReadTimeout(
        'D_ENTRY_ACCOUNT_GUEST_PROJECTION_UNAVAILABLE',
        { cause: error },
      );
    throw error;
  }
}

function sendReadTimeout(response: ServerResponse) {
  response.writeHead(503, { 'cache-control': 'no-store' }).end();
}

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
  const terminalRegistrationMs = 120_000;
  const terminalClockSkewMs = 30_000;
  function terminalAdmissions(entry: Entry) {
    const terminals = (entry.terminalAdmission ??= {
      pending: new Map(),
      discarded: new Map(),
    });
    const now = Date.now();
    for (const [operationId, until] of terminals.discarded)
      if (until <= now) terminals.discarded.delete(operationId);
    return terminals;
  }
  function assertTerminalRegistrationFresh(issuedAt: number) {
    const age = Date.now() - issuedAt;
    if (age >= terminalRegistrationMs || age < -terminalClockSkewMs)
      throw denied();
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
        await waitForDEntryAccountRead(
          readWithCurrentHost(checking, (proof) =>
            assertExact(entry, proof, true, job.jobId, { shortRead: true }),
          ),
          checking,
        );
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
                  )
                : await readAccountGuestSubagentGrant(
                    origin.binding,
                    tx,
                    locked,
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
      if (!origin) throw denied();
      using modelBudget = createAccountModelReadBudget();
      const value = await withLinkedAbortSignal(
        [active, modelBudget.signal],
        (caller) =>
          readWithCurrentHost(caller, async (checking) => {
            const assertCurrent = () =>
              assertExact(entry, checking, true, job.jobId, {
                shortRead: true,
              });
            await assertCurrent();
            const projection = await readAccountTurnContext(
              entry,
              origin.binding,
              body,
              context.requestId,
              checking,
              (modelSignal) =>
                assertExact(entry, modelSignal, true, job.jobId, {
                  shortRead: true,
                }),
              body.command === 'read-turn-dispatch'
                ? modelBudget.start
                : undefined,
            );
            // If delivery must retry, re-read the domain facts for that attempt.
            await assertCurrent();
            return projection;
          }),
      ).catch((error: unknown) => {
        if (error instanceof DEntryA2WriteFrozenError) return null;
        if (error instanceof AccountTurnPrepUnavailable)
          return accountTurnPrepFallback;
        if (error instanceof AccountModelReadTimeout) return error;
        logGuestReadFailure('projection', error, active);
        throw guestReadFailure(error);
      });
      entry.stop.signal.throwIfAborted();
      active.throwIfAborted();
      if (entries.get(personId) !== entry || entry.job !== job) throw denied();
      if (value instanceof AccountModelReadTimeout || modelBudget.expired()) {
        sendReadTimeout(response);
        return;
      }
      if (!value) {
        sendAccountGuestWriteFrozen(response);
        return;
      }
      if (value === accountTurnPrepFallback) {
        response
          .writeHead(503, {
            'x-allrice-account-retry': accountTurnPrepFallback,
            'cache-control': 'no-store',
          })
          .end();
        return;
      }
      touchAccountToolGrants(entry, id);
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(value));
      return;
    }
    if (body.command === 'read-session') {
      if (!origin) throw denied();
      let stage: 'exact-host' | 'projection' | 'delivery' = 'exact-host';
      let projectionFailure: unknown;
      const projection = await readWithCurrentHost(active, async (checking) => {
        stage = 'exact-host';
        await assertExact(entry, checking, true, job.jobId, {
          shortRead: true,
        });
        stage = 'projection';
        const wanted = {
          session: origin.binding,
          request: body.args,
          adapter: entry.adapter,
          requestId: context.requestId,
          signal: checking,
        };
        const read = async () => {
          if (!body.args.vocational) return readAccountGuestSession(wanted);
          const readVocational = await prepareAccountGuestVocationalRead(
            entry.adapter,
            checking,
          );
          return readOptionalGuestSql(checking, () =>
            withDatabaseShortRead(
              checking,
              (tx, signal) =>
                readAccountGuestSession(
                  { ...wanted, signal, readVocational },
                  tx,
                ),
              undefined,
              { repeatableRead: true },
            ),
          );
        };
        const result = await read().catch((error: unknown) => {
          if (error instanceof DEntryA2WriteFrozenError) return null;
          if (error !== checking.reason) projectionFailure = error;
          throw error;
        });
        stage = 'delivery';
        await assertExact(entry, checking, true, job.jobId, {
          shortRead: true,
        });
        return result;
      }).catch((error: unknown) => {
        if (projectionFailure !== undefined && projectionFailure !== error)
          logGuestReadFailure('projection', projectionFailure, active);
        logGuestReadFailure(stage, error, active);
        if (error instanceof AccountOptionalReadTimeout) return error;
        throw guestReadFailure(error);
      });
      entry.stop.signal.throwIfAborted();
      active.throwIfAborted();
      if (projection instanceof AccountOptionalReadTimeout) {
        sendReadTimeout(response);
        return;
      }
      if (!projection) {
        sendAccountGuestWriteFrozen(response);
        return;
      }
      touchAccountToolGrants(entry, id);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(projection));
      return;
    }
    if (body.command === 'read-brand-media-grant') {
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw denied();
      const value = await readWithCurrentHost(active, async (checking) => {
        const assertCurrent = () =>
          assertExact(entry, checking, true, job.jobId, { shortRead: true });
        await assertCurrent();
        const assertRoot = (
          renewed: Awaited<ReturnType<typeof currentOrigin>>,
        ) => {
          if (
            !renewed ||
            renewed.binding.parentNativeSessionId !== null ||
            !sameDEntryEmployeeSessionTarget(renewed.binding, origin.binding)
          )
            throw denied();
          return renewed.binding;
        };
        const grant = await readOptionalGuestSql(checking, () =>
          withDatabaseShortRead(checking, async (tx, signal) => {
            const binding = assertRoot(
              await currentOrigin(entry, id, signal, { transaction: tx }),
            );
            return readGuestBrandMediaGrant(tx, binding);
          }),
        );
        await assertCurrent();
        assertRoot(
          await readOptionalGuestSql(checking, () =>
            currentOrigin(entry, id, checking),
          ),
        );
        return grant;
      }).catch((error: unknown) => {
        if (error instanceof AccountOptionalReadTimeout) return error;
        throw guestReadFailure(error);
      });
      entry.stop.signal.throwIfAborted();
      active.throwIfAborted();
      if (value instanceof AccountOptionalReadTimeout) {
        sendReadTimeout(response);
        return;
      }
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(value));
      return;
    }
    await verify(active);
    if (body.command === 'brand-media-ai') {
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw denied();
      const binding = origin.binding;
      const { args } = body;
      const current: Parameters<typeof deliverAccountBrandMedia>[0] = async (
        tx,
        apply,
      ) => {
        await assertDEntryAccountHostWriter(tx, entry.host, true);
        active.throwIfAborted();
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
          (args.output
            ? undefined
            : (
                await tx<
                  {
                    id: string;
                    login_session_id: string | null;
                    request_id: string;
                    input: { brandMediaAi?: unknown };
                  }[]
                >`select id,login_session_id,request_id,input from allrice_d_entry_task_queue
                  where organization_id=${binding.organizationId} and person_id=${binding.personId}
                    and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
                    and vm_id=${binding.vmId} and thread_id=${binding.threadId}
                    and native_session_id=${binding.nativeSessionId} and request_id=${args.requestId}
                    and source='prompt' and state='dispatching' and input ? 'brandMediaAi'
                    and claim_generation=${entry.host.generation} and claim_epoch=${entry.host.leaseEpoch}
                    and claim_instance_id=${entry.host.instanceId} for share`
              )[0]);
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
        if (args.output) await lockBrandMediaAiSettlement(tx, task.id);
        const ticket = await assertBrandMediaAiTicket(
          tx,
          context,
          task.input.brandMediaAi,
          active,
          binding,
          task.id,
        );
        const source = { kind: 'human', context } as const;
        if (args.output) {
          await withDEntryBusinessAuthority(
            { address: binding, host: entry.host, source },
            active,
            (scope, locked) =>
              assertDEntryBusinessRunOrigin(locked, scope, task.id, source),
            (use) => use(tx),
          );
        }
        const result = await apply(context, ticket, task.id);
        active.throwIfAborted();
        return result;
      };
      const result = args.output
        ? await deliverAccountBrandMedia(current, args.output, active)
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
      await verify(active);
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify({ result }));
      return;
    }
    if (body.command === 'brand-media') {
      const wanted = body.args;
      const read = wanted.read;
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
            (await readAdmission('delegation'));
          if (!task?.login_session_id || task.request_id !== wanted.requestId)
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
        await goals.recordMutation(body.args.scope, body.args.receipt, active);
      await verify(active);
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
        );
        if (request.operation === 'list') await verify(active);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(receipt));
      } catch (error) {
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
        if (error instanceof TeamTaskPluginConflict) throw denied();
        throw error;
      }
      return;
    }
    if (selectingModel) {
      checking.throwIfAborted();
      if (
        !origin ||
        !sameDEntryEmployeeSessionTarget(origin.binding, value) ||
        origin.binding.parentNativeSessionId !== value.parentNativeSessionId
      )
        throw denied();
      const selected = await readAccountModelForGuest(
        value,
        entry.adapter,
        checking,
        (modelSignal) =>
          assertExact(entry, modelSignal, true, job.jobId, { shortRead: true }),
      );
      await verify(checking, true);
      checking.throwIfAborted();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(selected));
      return;
    }
    if (body.command === 'begin-terminal-a2-write') {
      const { operationId, issuedAt } = body.args;
      assertTerminalRegistrationFresh(issuedAt);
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
    if (body.command === 'begin-a2-write') {
      if (uploads.has(body.args.operationId)) throw denied();
      await input.store.withWriter(entry.host, ({ tx }) =>
        recordDEntryA2Write(
          tx,
          entry.host,
          job.jobId,
          value,
          body.args.operationId,
        ),
      );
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
