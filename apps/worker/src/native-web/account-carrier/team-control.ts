import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  DEntryPageRpcRequestSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  getDatabase,
  currentDEntryDelegationEvidence,
  subscribeDEntryScopedChanges,
  watchDEntryPrincipalAuthority,
  withDatabaseShortRead,
} from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
import { readTeamTaskPluginGrant } from '@allrice/database/team-task-plugin';
import { encodeResult } from '../../d-entry/principal-page-rpc.js';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';

import { denied, type AccountRoot, type NativeDocument } from './types.js';

import type { AccountSessionReads } from './session-reads.js';

import type { TeamCatalog } from './team-delegation.js';

import type { createAccountPrincipalScope } from './principal-scope.js';

const stopTurn = TYPERT_REMOTE.methods['session/cancel'];
const stopTurnInput = stopTurn.input({ strict: true }).create();
const stopTurnResult = stopTurn.result.create();
const stopRequestId = z.string().min(1).max(128);
const stopRequestLimit = 1024;

export function createAccountTurnStop({
  host,
  sessionId,
  requireSelection,
  teamCatalog,
  focusSignal,
  authorize,
  pin,
  use,
}: {
  host: NativeDocument['host'];
  sessionId: string | undefined;
  requireSelection(): AccountRoot;
  teamCatalog(): TeamCatalog | undefined;
  focusSignal(): AbortSignal;
  authorize: AccountSessionReads['authorize'];
  pin: AccountSessionReads['pin'];
  use: ReturnType<typeof createAccountPrincipalScope>;
}) {
  // The account document owns the RPC id across reconnects. An admitted
  // stop cannot be re-bound to another A4 occurrence, even after a lost
  // reply. Keep every marker until retirement instead of evicting old ids.
  const admittedStops = new Set<string>();
  async function cancelAccountTurn(
    context: RequestContext,
    payload: unknown,
    rpcId: string,
    signal: AbortSignal,
    teamThreadId?: string,
  ) {
    const selected = requireSelection();
    const loginId = context.sessionId;
    const selectedTeam = teamCatalog();
    const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(payload);
    const { allriceTurnStart, ...nativeArgs } = args;
    const { request } = stopTurnInput.parse(nativeArgs);
    stopRequestId.parse(rpcId);
    if (
      (teamThreadId
        ? teamThreadId !== selected.threadId ||
          request.sessionId === selected.nativeSessionId ||
          selectedTeam?.signal.aborted ||
          !selectedTeam?.sessions.has(request.sessionId)
        : request.sessionId !== selected.nativeSessionId) ||
      !loginId ||
      loginId !== sessionId ||
      context.actor.type !== 'user' ||
      context.actor.id !== selected.personId ||
      context.organizationId !== selected.organizationId ||
      context.workspaceId !== selected.workspaceId
    )
      throw denied();
    const boundary = z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .safeParse(allriceTurnStart);
    if (!boundary.success || (boundary.data === null && !teamThreadId))
      throw new RemoteError(
        'session/not-found',
        'The current turn could not be confirmed. Refresh the session status.',
        { sessionId: request.sessionId },
      );
    signal.throwIfAborted();
    if (admittedStops.has(rpcId))
      throw new RemoteError(
        'session/not-found',
        'The original stop request was already admitted. Refresh the session status.',
        { sessionId: request.sessionId },
      );
    if (admittedStops.size >= stopRequestLimit)
      throw new RemoteError(
        'gateway/service-unavailable',
        'Reopen the workbench to issue another stop request.',
        { endpoint: 'session/cancel' },
      );
    // Reserve the id before the first await. A concurrent copy must
    // never sample an A4 successor while the original is still in flight.
    admittedStops.add(rpcId);
    using focus = createLinkedAbortSignal([signal, focusSignal()]);
    const delegated = teamThreadId
      ? await authorize(context, request.sessionId, focus.signal, {
          teamThreadId,
        })
      : undefined;
    const teamLead =
      delegated?.teamPublication?.delegationTeam?.leadNativeSessionId;
    if (delegated && teamLead !== selected.nativeSessionId) throw denied();
    const target = delegated?.root ?? selected;
    const targetContext = { ...context, workspaceId: target.workspaceId };
    const facts =
      delegated?.proof ?? (await pin(context, target, focus.signal, true));
    return await use(
      targetContext,
      facts,
      focus.signal,
      async (scope, scopeId, active) => {
        const authority = await watchDEntryPrincipalAuthority(
          targetContext,
          {
            workspaceId: target.workspaceId,
            employeeInstanceId: target.employeeInstanceId,
            threadId: target.threadId,
          },
          facts.identity,
          'execute',
          active,
        );
        let leadAuthority: typeof authority | undefined;
        let teamChanges:
          Awaited<ReturnType<typeof subscribeDEntryScopedChanges>> | undefined;
        try {
          if (delegated?.teamIdentity)
            leadAuthority = await watchDEntryPrincipalAuthority(
              context,
              {
                workspaceId: selected.workspaceId,
                employeeInstanceId: selected.employeeInstanceId,
                threadId: selected.threadId,
              },
              delegated.teamIdentity,
              'execute',
              active,
            );
          const observation = authority.observation;
          const leadObservation = leadAuthority?.observation;
          if (!observation || (leadAuthority && !leadObservation))
            throw denied();
          const changed = new AbortController();
          if (delegated)
            teamChanges = await subscribeDEntryScopedChanges(
              selected,
              loginId,
              active,
              () => changed.abort(denied()),
              (error) => changed.abort(error),
              selected.threadId,
              false,
              true,
            );
          observation.subscribe(() => changed.abort(denied()));
          leadObservation?.subscribe(() => changed.abort(denied()));
          const current = AbortSignal.any([
            active,
            authority.revoked,
            changed.signal,
            ...(leadAuthority ? [leadAuthority.revoked] : []),
          ]);
          const occurrence = await awaitAccountVmShortRead(current, (reading) =>
            withDatabaseShortRead(
              reading,
              async (tx, checking) => {
                const [task] = await tx<
                  {
                    messageId: string;
                    memberAttemptId: string | null;
                    preProof: boolean;
                  }[]
                >`
              select not (q.input ? 'teamReturnAuthorization') as "preProof",
                q.native_message_id as "messageId",
                case when q.source='delegation' then q.input->>'nativeDispatchScopeId' end as "memberAttemptId"
              from allrice_d_entry_task_queue q
              where q.organization_id=${target.organizationId}
                and q.person_id=${target.personId} and q.workspace_id=${target.workspaceId}
                and q.vm_id=${host.vmId} and q.thread_id=${target.threadId}
                and q.employee_instance_id=${target.employeeInstanceId}
                and q.native_session_id=${request.sessionId}
                and q.claim_generation=${host.generation}
                and q.claim_instance_id=${host.instanceId}
                and q.claim_epoch=${host.leaseEpoch}
                and q.state='running' and q.login_session_id=${loginId}
                and q.native_generation=${host.generation}
                and q.native_message_id is not null and q.native_receipt_id is not null
                and (
                  (not ${Boolean(teamThreadId)} and q.source='prompt')
                  or (
                    q.source='delegation'
                    and q.input->>'teamReturnToLead' is distinct from 'true'
                    and ${currentDEntryDelegationEvidence(tx, selected)}
                    and q.native_instance_id=q.claim_instance_id
                    and q.native_epoch=q.claim_epoch
                    and q.native_operation in ('dispatch','resume')
                    and q.native_attempt_id=q.claim_id
                    and pg_input_is_valid(q.input->>'nativeDispatchScopeId','uuid')
                    and (q.native_operation='resume' or q.input->>'nativeDispatchScopeId'=q.native_attempt_id::text)
                    and q.native_receipt_id=q.native_message_id
                    and exists (
                      select 1 from allrice_d_entry_task_queue lead
                      where lead.id=case
                        when pg_input_is_valid(q.input->'delegation'->>'runId','uuid')
                        then (q.input->'delegation'->>'runId')::uuid
                      end
                        and lead.source='prompt' and lead.login_session_id=q.login_session_id
                        and lead.person_id=q.person_id and lead.organization_id=q.organization_id
                        and lead.vm_id=q.vm_id
                        and lead.native_session_id=q.input->'delegation'->>'nativeSessionId'
                        and (${teamLead ?? null}::text is null or lead.native_session_id=${teamLead ?? null})
                        and lead.native_session_id<>q.native_session_id
                        and lead.employee_instance_id<>q.employee_instance_id
                    )
                    and exists (
                      select 1 from allrice_d_entry_account_execution_fences f
                      where f.execution_id=q.id and f.generation=q.claim_generation
                        and f.person_id=q.person_id and f.organization_id=q.organization_id
                        and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
                        and f.message_id=q.native_message_id and f.cursor=q.native_cursor
                        and f.stage in ('accepted','streaming') and f.superseded_by is null
                    )
                  )
                )`;
                if (
                  delegated &&
                  task?.preProof &&
                  !(await readTeamTaskPluginGrant(tx, selected))
                )
                  throw denied();
                checking.throwIfAborted();
                return task;
              },
              getDatabase(),
            ),
          );
          if (!occurrence)
            throw new RemoteError(
              'session/not-found',
              'The current turn could not be confirmed. Refresh the session status.',
              { sessionId: request.sessionId },
            );
          // Observe commits made during the A4 read. A pending authority
          // recheck cannot let this already-pinned occurrence dispatch.
          await authority.assertCurrent(current);
          await observation.observeThroughCommit(current);
          await leadAuthority?.assertCurrent(current);
          await leadObservation?.observeThroughCommit(current);
          await teamChanges?.throughCommit(current);
          current.throwIfAborted();
          const result = await scope.invokePage(
            {
              kind: 'page',
              scopeId,
              endpoint: 'session/cancel',
              args: {
                request: { sessionId: request.sessionId },
                allriceOccurrence: occurrence.messageId,
                allriceTurnStart: boundary.data,
                ...(occurrence.memberAttemptId && {
                  allriceMemberAttemptId: occurrence.memberAttemptId,
                }),
              },
            },
            current,
          );
          current.throwIfAborted();
          const { accepted } = stopTurnResult.parse(result.value);
          if (accepted && result.accountStopBeforeFirstText) {
            recordThreadDiagnostic({
              key: occurrence.messageId + ':' + String(boundary.data),
              scope: { ...facts.identity, vmId: host.vmId },
              source: 'cancel',
              status: 'canceled',
              code: 'PRE_FIRST_TOKEN_CANCEL',
            });
          }
          return encodeResult(rpcId, { accepted }, []);
        } finally {
          teamChanges?.close();
          try {
            await leadAuthority?.close();
          } finally {
            await authority.close();
          }
        }
      },
      true,
    );
  }
  return cancelAccountTurn;
}
