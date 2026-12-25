import {
  lockMcpRuntimeConnections,
  mcpDisclosureKey,
  readMcpRuntimeDisclosure,
} from './mcp-services/runtime.ts';
import { isDeepStrictEqual } from 'node:util';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  DEntryTeamReturnAuthorizationSchema,
  readBuiltInDelegationEvidence,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type DEntryModelDisclosure,
} from '@allrice/contracts';
import { lockBrandMediaModelDisclosure } from './brand-media/server-wiring.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import { readDEntryReturnFileProofValidity } from './d-entry-operation-files.ts';
import { readDEntryMaterialHistory } from './d-entry-material-history.ts';
import { readDEntryTeamEpoch } from './team-task-plugin.ts';
import { DataAccessError } from './data.ts';
import { activeDEntryA2Write } from './d-entry-a2-write-activity.ts';
import { DEntryA2WriteFrozenError } from './d-entry-a2-write-revocation.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readDEntryLoginDispatchDeadlines } from './d-entry-account-model-selection.ts';
import {
  lockDEntryTeamEmployees,
  lockDEntryTeamHistoryDeliveryRoot,
  readDEntryActiveDelegationSessions,
  readDEntryDelegationRoots,
} from './d-entry-delegation.ts';
import {
  dEntryTeamReturnRequestId,
  type DEntryTeamReturn,
} from './d-entry-team-returns.ts';

export type DEntryTeamHistoryProof = {
  runId: string;
  preferenceRevision?: number;
  memberIds: readonly string[];
};

type HistoricalMember = Omit<
  DEntryTeamReturn['members'][number],
  'description'
>;
type HistoryAuthority = {
  deadline: number;
  loginSessionId: string;
  fileDeadline: number;
  fileProofIds: readonly string[];
};
const disclosedMemberIds = z.array(z.uuid());

async function readHistoricalReturns(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  reports: readonly DEntryTeamHistoryProof[],
  signal: AbortSignal,
) {
  if (!reports.length) return [];
  const runIds = [...new Set(reports.map(({ runId }) => runId))];
  const requests = new Map(
    runIds.map((id) => [id, dEntryTeamReturnRequestId(id)]),
  );
  signal.throwIfAborted();
  // Lead and receipt rows share the queue table. Pin both in primary-key
  // order, then pair only rows from the same original authenticated login.
  const rows = await tx<
    {
      id: string;
      source: 'prompt' | 'delegation';
      requestId: string;
      loginSessionId: string | null;
      authorization: unknown;
      input: Record<string, unknown>;
      disclosed: unknown;
    }[]
  >`
    select q.id, q.input, q.source, q.request_id as "requestId", q.login_session_id as "loginSessionId",
      q.input->'teamReturnAuthorization' as authorization,
      q.input->'teamReturnDisclosedMemberIds' as disclosed
    from allrice_d_entry_task_queue q
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.workspace_id=${root.workspaceId}
      and q.employee_instance_id=${root.employeeInstanceId}
      and q.thread_id=${root.threadId} and q.native_session_id=${root.nativeSessionId}
      and q.native_message_id is not null
      and (
        (q.id=any(${runIds}::uuid[]) and q.source='prompt'
          and q.state in ('succeeded','failed')
          and q.input->>'teamReturnDismissed' is distinct from 'true')
        or (q.request_id=any(${[...requests.values()]}::text[]) and q.source='delegation'
          and q.input->>'teamReturnToLead'='true')
      )
    order by q.id for share of q nowait`;
  signal.throwIfAborted();
  const leads = new Map<string, (typeof rows)[number]>();
  const receipts = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.source === 'prompt') leads.set(row.id, row);
    else receipts.set(row.requestId, row);
  }
  const sealed = reports.flatMap((report) => {
    const lead = leads.get(report.runId);
    const receipt = receipts.get(requests.get(report.runId)!);
    if (
      !receipt?.loginSessionId ||
      lead?.loginSessionId !== receipt.loginSessionId
    )
      return [];
    const authorization = DEntryTeamReturnAuthorizationSchema.safeParse(
      receipt.authorization,
    );
    const disclosed = disclosedMemberIds.safeParse(receipt.disclosed);
    const supplied = new Set(report.memberIds);
    if (
      !authorization.success ||
      !disclosed.success ||
      authorization.data.grantEpoch !== epoch ||
      authorization.data.preferenceRevision !== report.preferenceRevision ||
      supplied.size !== report.memberIds.length ||
      supplied.size !== disclosed.data.length ||
      new Set(disclosed.data).size !== supplied.size ||
      disclosed.data.some((id) => !supplied.has(id))
    )
      return [];
    if (
      authorization.data.kind === 'built-in' &&
      !readBuiltInDelegationEvidence(lead.input, root, lead)
    )
      return [];
    return [
      {
        report,
        authorization: authorization.data,
        loginSessionId: receipt.loginSessionId,
      },
    ];
  });
  const memberIds = [
    ...new Set(sealed.flatMap(({ report }) => report.memberIds)),
  ];
  // Member receipts are terminal. Pin their mutable roster and root rows
  // below; member provenance still uses the lead's original login.
  const members = memberIds.length
    ? await tx<
        (HistoricalMember & { runId: string; loginSessionId: string })[]
      >`
      select id, workspace_id as "workspaceId", employee_instance_id as "employeeInstanceId",
        thread_id as "threadId", native_session_id as "nativeSessionId", state,
        login_session_id as "loginSessionId", input->'delegation'->>'runId' as "runId",
        input->'teamReturnAuthorization' as authorization,
        input->'returnFileProofIds' as "returnFileProofIds"
      from allrice_d_entry_task_queue
      where id=any(${memberIds}::uuid[]) and person_id=${host.personId}
        and organization_id=${host.organizationId} and vm_id=${host.vmId}
        and source='delegation' and state in ('succeeded','failed','cancelled')
        and input->'delegation'->>'nativeSessionId'=${root.nativeSessionId}`
    : [];
  signal.throwIfAborted();
  const byId = new Map(members.map((member) => [member.id, member]));
  return sealed.flatMap(({ report, authorization, loginSessionId }) => {
    const selected: HistoricalMember[] = [];
    for (const id of report.memberIds) {
      const member = byId.get(id);
      if (
        !member ||
        member.runId !== report.runId ||
        member.loginSessionId !== loginSessionId ||
        !isDeepStrictEqual(member.authorization, authorization)
      )
        return [];
      selected.push(member);
    }
    return [{ report, loginSessionId, members: selected }];
  });
}

async function lockHistoricalDisclosures(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  members: readonly HistoricalMember[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const decisions = new Map<string, 'allowed' | 'frozen'>();
  if (!members.length) return decisions;
  // Only the login varies across reports. Its live row is pinned separately.
  const principal = await readContentPrincipal(
    {
      actor: { type: 'user', id: host.personId },
      organizationId: host.organizationId,
      workspaceId: root.workspaceId,
    },
    tx,
    true,
  );
  if (!principal?.writable) return decisions;

  const workspaces = [
    ...new Set(members.map(({ workspaceId }) => workspaceId)),
  ];
  await tx`select id from allrice_memberships where organization_id=${host.organizationId}
    and user_id=${host.personId} and active
    and (workspace_id is null or workspace_id=any(${workspaces}::uuid[]))
    order by id for share nowait`;
  const nativeIds = [
    ...new Set(members.map(({ nativeSessionId }) => nativeSessionId)),
  ];
  const roots = await readDEntryDelegationRoots(
    tx,
    host,
    nativeIds,
    'team',
    true,
  );
  const { allowedIds, frozenIds } = await readDEntryActiveDelegationSessions(
    tx,
    host,
    nativeIds,
    signal,
  );
  const allowed = new Set(allowedIds);
  const frozen = new Set(frozenIds);
  for (const member of members) {
    const bound = roots.get(member.nativeSessionId);
    if (
      bound?.threadId !== member.threadId ||
      bound.workspaceId !== member.workspaceId ||
      bound.employeeInstanceId !== member.employeeInstanceId
    )
      continue;
    if (allowed.has(member.nativeSessionId))
      decisions.set(member.id, 'allowed');
    else if (frozen.has(member.nativeSessionId))
      decisions.set(member.id, 'frozen');
  }
  return decisions;
}

export async function pinDEntryHistoricalTeamAuthority(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  reports: readonly DEntryTeamHistoryProof[],
  subjectIds: readonly string[],
  signal: AbortSignal,
  currentLoginSessionId: string | undefined,
  deny: () => never,
  pinnedLoginDeadline?: number,
) {
  signal.throwIfAborted();
  let currentLoginDeadline = pinnedLoginDeadline;
  if (
    currentLoginDeadline === undefined &&
    reports.length &&
    currentLoginSessionId
  ) {
    const deadlines = await readDEntryLoginDispatchDeadlines(
      tx,
      host.personId,
      [currentLoginSessionId],
    );
    currentLoginDeadline = deadlines.get(currentLoginSessionId);
    // A revoked caller cannot revoke otherwise sound historical provenance.
    if (currentLoginDeadline === undefined) return deny();
  }
  const proven = await readHistoricalReturns(
    tx,
    host,
    root,
    epoch,
    reports,
    signal,
  );
  const roster = await lockDEntryTeamEmployees(
    tx,
    host,
    [
      ...subjectIds.filter((id) => id !== root.employeeInstanceId),
      ...proven.flatMap(({ members }) =>
        members.map(({ employeeInstanceId }) => employeeInstanceId),
      ),
    ],
    signal,
    true,
  );
  const subjects = subjectIds.flatMap((id) => {
    const workspaceId =
      id !== root.employeeInstanceId && roster.get(id)?.workspaceId;
    return workspaceId ? [{ id, workspaceId }] : [];
  });
  const frozenSubjects = await readFrozenRosterSubjects(tx, root, subjects);

  const eligible = proven.filter(({ members }) =>
    members.every(
      ({ employeeInstanceId, workspaceId }) =>
        roster.get(employeeInstanceId)?.workspaceId === workspaceId,
    ),
  );
  const deadlines =
    currentLoginDeadline === undefined
      ? await readDEntryLoginDispatchDeadlines(
          tx,
          host.personId,
          eligible.map(({ loginSessionId }) => loginSessionId),
        )
      : undefined;
  const candidates = eligible.flatMap((item) => {
    const deadline =
      currentLoginDeadline ?? deadlines?.get(item.loginSessionId);
    return deadline === undefined
      ? []
      : [
          {
            ...item,
            deadline,
            loginSessionId: currentLoginSessionId ?? item.loginSessionId,
          },
        ];
  });
  const decisions = await lockHistoricalDisclosures(
    tx,
    host,
    root,
    candidates.flatMap(({ members }) => members),
    signal,
  );
  const fileDeadlines = new Map(
    (
      await readDEntryReturnFileProofValidity(
        tx,
        root,
        [
          ...new Set(
            candidates.flatMap(({ members }) =>
              members.flatMap(
                ({ returnFileProofIds }) => returnFileProofIds ?? [],
              ),
            ),
          ),
        ],
        true,
      )
    ).map(({ id, deadline }) => [id, deadline]),
  );
  const authorized = new Map<DEntryTeamHistoryProof, HistoryAuthority>();
  const frozen = new Set<DEntryTeamHistoryProof>();
  for (const { report, members, deadline, loginSessionId } of candidates) {
    const verdicts = members.map(({ id }) => decisions.get(id));
    if (verdicts.includes(undefined)) continue;
    const fileProofIds = [
      ...new Set(members.flatMap((member) => member.returnFileProofIds ?? [])),
    ];
    const fileDeadline = Math.min(
      ...fileProofIds.map((id) => fileDeadlines.get(id) ?? -Infinity),
    );
    if (Date.now() >= fileDeadline) continue;
    if (verdicts.includes('frozen')) frozen.add(report);
    else
      authorized.set(report, {
        deadline,
        loginSessionId,
        fileDeadline,
        fileProofIds,
      });
  }
  signal.throwIfAborted();
  return {
    currentLoginDeadline,
    authorized,
    frozen,
    frozenSubject: frozenSubjects.size > 0,
    frozenSubjects,
    subjects,
  };
}

async function readFrozenRosterSubjects(
  tx: TransactionSql,
  root: DEntryEmployeeSessionBinding,
  subjects: readonly { id: string; workspaceId: string }[],
) {
  if (subjects.length === 0) return new Set<string>();
  const ids = subjects.map(({ id }) => id);
  const workspaceIds = subjects.map(({ workspaceId }) => workspaceId);
  // The dispatch roster read already pins all three revocation writers.
  // A roster member need not have opened a native conversation.
  const frozen = await tx<{ id: string }[]>`
    select distinct i.id
    from unnest(${ids}::uuid[], ${workspaceIds}::uuid[]) as s(id, workspace_id)
    join allrice_employee_instances i on i.id=s.id and i.workspace_id=s.workspace_id
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_d_entry_a2_revocation_freezes f on f.organization_id=i.organization_id
    where i.organization_id=${root.organizationId} and i.owner_id=${root.personId}
      and (
        (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
        or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
        or (f.scope_kind='member' and f.subject_id=i.owner_id
          and (f.workspace_id is null or f.workspace_id=i.workspace_id))
      )
      and (
        f.retry_until>clock_timestamp() or exists (
          select 1 from allrice_d_entry_a2_write_operations w
          where w.organization_id=f.organization_id and ${activeDEntryA2Write(tx, 'w')}
            and w.registration_seq<=f.cutoff
            and (
              (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
              or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
              or (f.scope_kind='member' and w.person_id=f.subject_id
                and (f.workspace_id is null or w.workspace_id=f.workspace_id))
            )
        )
      )
    `;
  return new Set(frozen.map(({ id }) => id));
}

/** Check only the proofs attached to this exact native page. One lost source
 * removes its dependent records while the other records can still publish. */
export async function lockDEntryModelDisclosure(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  loginSessionId: string,
  source: {
    employeeInstanceId: string;
    workspaceId: string;
    threadId: string;
    nativeSessionId: string;
  },
  disclosure: DEntryModelDisclosure,
  signal: AbortSignal,
  loginDeadline: number,
) {
  const origin = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: source.nativeSessionId },
    tx,
  );
  const root = origin?.binding;
  const deny = (): never => {
    throw new DataAccessError('authorization_denied');
  };
  if (
    !root ||
    root.parentNativeSessionId !== null ||
    root.threadId !== source.threadId ||
    root.workspaceId !== source.workspaceId ||
    root.employeeInstanceId !== source.employeeInstanceId
  )
    return deny();

  const open = await lockDEntryTeamHistoryDeliveryRoot(tx, root).catch(
    (error: unknown) => {
      if (error instanceof DEntryA2WriteFrozenError) return false;
      throw error;
    },
  );
  if (!open) return () => disclosure.proofs.map(() => false);
  const hasTeam = disclosure.proofs.some(
    ({ teamGrantEpoch }) => teamGrantEpoch,
  );
  const epoch = hasTeam ? await readDEntryTeamEpoch(tx, root, true) : undefined;
  const applicable = disclosure.proofs.filter(
    ({ teamGrantEpoch, unconfirmed }) =>
      !unconfirmed && (!teamGrantEpoch || teamGrantEpoch === epoch),
  );
  const liveIds = [
    ...new Set(applicable.flatMap(({ liveLoginIds }) => liveLoginIds ?? [])),
  ].filter((id) => id !== loginSessionId);
  const liveDeadlines = await readDEntryLoginDispatchDeadlines(
    tx,
    host.personId,
    liveIds,
  );
  liveDeadlines.set(loginSessionId, loginDeadline);
  const subjects = applicable.flatMap(
    ({ teamHistorySubjects }) => teamHistorySubjects ?? [],
  );
  const returns = applicable.flatMap(
    ({ teamHistoryReturns }) => teamHistoryReturns ?? [],
  );
  const team =
    epoch && (subjects.length || returns.length)
      ? await pinDEntryHistoricalTeamAuthority(
          tx,
          host,
          root,
          epoch,
          returns,
          subjects,
          signal,
          loginSessionId,
          deny,
          loginDeadline,
        )
      : undefined;
  const currentSubjects = new Set(team?.subjects.map(({ id }) => id));
  const files = [
    ...new Set(
      applicable.flatMap(({ returnFileProofIds }) => returnFileProofIds ?? []),
    ),
  ];
  const currentFiles = new Map(
    (await readDEntryReturnFileProofValidity(tx, root, files, true)).map(
      ({ id, deadline }) => [id, deadline],
    ),
  );
  const materialHistory = [
    ...new Map(
      applicable.flatMap(({ materialHistory }) =>
        (materialHistory ?? []).map(
          (pin) => [JSON.stringify(pin), pin] as const,
        ),
      ),
    ).values(),
  ];
  const materials = materialHistory.length
    ? await readDEntryMaterialHistory(
        tx,
        {
          actor: { type: 'user', id: root.personId },
          organizationId: root.organizationId,
          workspaceId: root.workspaceId,
          sessionId: loginSessionId,
        },
        root.threadId,
        materialHistory,
        true,
      )
    : undefined;

  const brandProofs = applicable.flatMap(({ brandMedia }) =>
    brandMedia ? [brandMedia] : [],
  );
  const brand = brandProofs.length
    ? await lockBrandMediaModelDisclosure(
        tx,
        {
          actor: { type: 'user', id: root.personId },
          organizationId: root.organizationId,
          workspaceId: root.workspaceId,
          sessionId: loginSessionId,
        },
        root,
        brandProofs,
        signal,
      )
    : undefined;

  const mcpPins = applicable.flatMap(({ mcpHistory }) => mcpHistory ?? []);
  const mcpScope = {
    organizationId: root.organizationId,
    workspaceId: root.workspaceId,
    personId: root.personId,
    loginSessionId,
  };
  if (mcpPins.length)
    await lockMcpRuntimeConnections(
      tx,
      mcpScope,
      [...new Set(mcpPins.map(({ employeeInstanceId }) => employeeInstanceId))],
      [...new Set(mcpPins.map(({ appKey }) => appKey))],
      false,
      [...new Set(mcpPins.map((pin) => pin.workspaceId))],
    );
  const mcpAllowed = await readMcpRuntimeDisclosure(tx, mcpScope, mcpPins);

  return () => {
    const now = performance.now();
    const wallTime = Date.now();
    const loginCurrent =
      team?.currentLoginDeadline === undefined ||
      now < team.currentLoginDeadline;
    return disclosure.proofs.map(
      (proof) =>
        applicable.includes(proof) &&
        (proof.liveLoginIds ?? []).every(
          (id) => now < (liveDeadlines.get(id) ?? -Infinity),
        ) &&
        (!proof.teamGrantEpoch || loginCurrent) &&
        (proof.teamHistorySubjects ?? []).every(
          (id) => currentSubjects.has(id) && !team?.frozenSubjects.has(id),
        ) &&
        (proof.teamHistoryReturns ?? []).every(
          (report) =>
            wallTime <
            (team?.authorized.get(report)?.fileDeadline ?? -Infinity),
        ) &&
        (proof.returnFileProofIds ?? []).every(
          (id) => wallTime < (currentFiles.get(id) ?? -Infinity),
        ) &&
        (proof.materialHistory ?? []).every((pin) => materials?.allows(pin)) &&
        (!proof.brandMedia || brand?.(proof.brandMedia) === true) &&
        (proof.mcpHistory ?? []).every((pin) =>
          mcpAllowed.has(mcpDisclosureKey(pin)),
        ),
    );
  };
}
