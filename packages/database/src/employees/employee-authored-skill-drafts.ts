import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ChecksumSchema,
  EmployeeAuthoredSkillPreviewSchema,
  PersonalSkillConfirmResponseSchema,
  PersonalSkillPreviewAttestationSchema,
  UuidSchema,
  personalSkillLimits,
  vocationalManagedTools,
  employeeSkillAuthorRef,
  type DEntryEmployeeSessionBinding,
  type EmployeeAuthoredSkillPreview,
  type PersonalSkillItem,
  type RequestContext,
} from '@allrice/contracts';
import { z } from 'zod';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { readLiveEmployeePanelIdentity } from '../employee-panels-access.ts';
import { readOfficialSkillSources } from '../platform-content/vocational-skill-sources.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import { skillBytesChecksum } from '../skill-bundles.ts';
import type { ContentTx } from './employee-content-model.ts';
import {
  getEmployeeInstance,
  listEmployeeInstances,
  readCurrentEmployeeBindingTargets,
  resolveEmployeeSessionInstance,
} from './employee-instances.ts';
import { personalSkillItems, owner } from './personal-skill-model.ts';
import { personalSkillUpdateImpact } from './personal-skill-versions.ts';

const descriptor = EmployeeAuthoredSkillPreviewSchema.pick({
  name: true,
  description: true,
  card: true,
  employeeName: true,
  changeSummary: true,
  previousVersion: true,
  attachmentCount: true,
}).extend({
  definitionDigest: ChecksumSchema,
  target: PersonalSkillPreviewAttestationSchema.shape.target,
});
type DraftPreview = z.infer<typeof descriptor>;
export class EmployeeSkillDraftError extends Error {
  constructor(
    readonly code:
      | 'name_conflict'
      | 'target_changed'
      | 'version_not_increased'
      | 'limit'
      | 'expired',
  ) {
    super(code);
  }
}

function increasedVersion(current: string, next: string) {
  const old = current.split('.').map(Number);
  const updated = next.split('.').map(Number);
  const first = updated.findIndex((value, i) => value !== old[i]);
  return first !== -1 && updated[first]! > old[first]!;
}

let cachedOfficialSkillNames: Promise<ReadonlySet<string>> | null = null;

function waitForAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Load the static official vocational skill names once per process so
 * advisory-locked transactions never perform disk JSON reads while holding locks.
 */
export function loadOfficialAuthoredSkillNames(
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  signal?.throwIfAborted();
  if (!cachedOfficialSkillNames) {
    const load = readOfficialSkillSources(
      undefined,
      vocationalManagedTools,
    ).then(
      ({ skills }) =>
        new Set(skills.map((skill) => skill.name)) as ReadonlySet<string>,
      (error) => {
        if (cachedOfficialSkillNames === load) cachedOfficialSkillNames = null;
        throw error;
      },
    );
    cachedOfficialSkillNames = load;
  }
  return waitForAbort(cachedOfficialSkillNames, signal);
}

async function findAuthorizedExistingDraft(
  tx: ContentTx,
  params: {
    organizationId: string;
    workspaceId: string;
    account: string;
    employeeInstanceId: string;
    employeeVersionId: string;
    employeeRevision: number;
    threadId: string;
    loginSessionId: string;
    nativeSessionId: string;
    evidence: { runId: string; witnessId: string; callId: string };
    digest: string;
    preview: DraftPreview;
  },
): Promise<string | null> {
  const [existing] = await tx<
    {
      id: string;
      organization_id: string;
      workspace_id: string;
      owner_id: string;
      employee_instance_id: string;
      employee_version_id: string;
      employee_revision: number;
      thread_id: string;
      login_session_id: string;
      run_id: string;
      native_call_id: string;
      digest: string;
      preview: unknown;
    }[]
  >`select d.id,d.organization_id,d.workspace_id,d.owner_id,
      d.employee_instance_id,d.employee_version_id,d.employee_revision,
      d.thread_id,d.login_session_id,d.run_id,d.native_call_id,d.digest,d.preview
    from allrice_employee_authored_skill_drafts d
    where exists (
      select 1 from allrice_run_events witness
      join allrice_runs run on run.id=witness.run_id
        and run.organization_id=witness.organization_id
        and run.workspace_id=witness.workspace_id
      where witness.id=${params.evidence.witnessId}
        and witness.run_id=${params.evidence.runId}
        and witness.organization_id=${params.organizationId}
        and witness.workspace_id=${params.workspaceId}
        and witness.event_type='harness.native'
        and run.owner_id=${params.account}
        and run.state='running'
        and witness.payload @> ${tx.json({
          kind: 'witness',
          source: 'dsh-native-tool-operation-v1',
          tool: employeeSkillAuthorRef,
          nativeSessionId: params.nativeSessionId,
          callId: params.evidence.callId,
        })}
    )
      and (
        (d.run_id=${params.evidence.runId} and d.native_call_id=${params.evidence.callId})
        or d.witness_id=${params.evidence.witnessId}
      )
    for share of d`;
  if (!existing) return null;
  const parsedPreview = descriptor.safeParse(existing.preview);
  const normalizedExpectedPreview = JSON.parse(JSON.stringify(params.preview));
  if (
    existing.organization_id !== params.organizationId ||
    existing.workspace_id !== params.workspaceId ||
    existing.owner_id !== params.account ||
    existing.employee_instance_id !== params.employeeInstanceId ||
    existing.employee_version_id !== params.employeeVersionId ||
    existing.employee_revision !== params.employeeRevision ||
    existing.thread_id !== params.threadId ||
    existing.login_session_id !== params.loginSessionId ||
    existing.run_id !== params.evidence.runId ||
    existing.native_call_id !== params.evidence.callId ||
    existing.digest !== params.digest ||
    !parsedPreview.success ||
    !isDeepStrictEqual(parsedPreview.data, normalizedExpectedPreview)
  )
    throw new DataAccessError('authorization_denied');
  return existing.id;
}

export async function stageEmployeeAuthoredSkill(
  tx: ContentTx,
  context: RequestContext,
  session: DEntryEmployeeSessionBinding,
  evidence: { runId: string; witnessId: string; callId: string },
  input: Pick<
    DraftPreview,
    | 'name'
    | 'description'
    | 'card'
    | 'definitionDigest'
    | 'changeSummary'
    | 'attachmentCount'
  > & {
    operation: 'create' | 'update';
    installationId?: string | null;
    archive: Uint8Array;
  },
  signal: AbortSignal,
  options?: { officialSkillNames?: ReadonlySet<string> },
) {
  if (
    !context.sessionId ||
    context.actor.type !== 'user' ||
    context.actor.id !== session.personId ||
    context.organizationId !== session.organizationId ||
    context.workspaceId !== session.workspaceId ||
    session.parentNativeSessionId !== null
  )
    throw new DataAccessError('authorization_denied');
  const { organizationId, workspaceId, employeeInstanceId, threadId } = session;
  const account = owner(context);
  // Resolve official skill names before taking the advisory lock so no disk
  // JSON read ever executes while holding authored-skill-drafts.
  const officialSkillNames =
    options?.officialSkillNames ??
    (await loadOfficialAuthoredSkillNames(signal));
  // Serialize draft quotas before pinning the live assignment and profile.
  await tx`select pg_advisory_xact_lock(hashtextextended(${'authored-skill-drafts:' + organizationId + ':' + account},0))`;
  const { assignmentId } = await getEmployeeInstance(
    context,
    employeeInstanceId,
    tx,
  );
  const employee = await resolveEmployeeSessionInstance(
    context,
    assignmentId,
    employeeInstanceId,
    tx,
    'read',
  );
  const [employeeVersion] = await tx<{ name: string }[]>`
    select manifest->>'name' name from allrice_employee_versions where id=${employee.source.employeeVersionId}`;
  if (officialSkillNames.has(input.name))
    throw new EmployeeSkillDraftError('name_conflict');
  const [row] = await tx<
    {
      id: string;
      state: string;
      revision: number;
      current_version_id: string;
      origin: string | null;
      employee_id: string | null;
      version_label: string | null;
    }[]
  >`select i.id,i.state,i.revision,i.current_version_id,v.source->>'kind' origin,
    v.source->>'employeeInstanceId' employee_id,v.definition#>>'{card,version}' version_label
    from allrice_personal_skill_installations i
    join allrice_personal_skill_versions v on v.id=i.current_version_id
    where i.organization_id=${organizationId} and i.owner_id=${account}
      and i.name=${input.name}`;
  let target: DraftPreview['target'] = {
    operation: 'install',
    expectedInstallation: null,
  };
  if (input.operation === 'update') {
    if (
      !row ||
      row.state !== 'installed' ||
      row.origin !== 'employee_authored' ||
      row.employee_id !== employeeInstanceId ||
      !row.version_label ||
      (input.installationId && row.id !== input.installationId)
    )
      throw new EmployeeSkillDraftError('target_changed');
    if (!increasedVersion(row.version_label, input.card.version))
      throw new EmployeeSkillDraftError('version_not_increased');
    const bindings = await personalSkillUpdateImpact(
      tx,
      context,
      row.id,
      false,
      true,
    );
    target = {
      operation: 'update',
      installationId: row.id,
      expectedRevision: row.revision,
      expectedVersionId: row.current_version_id,
      bindingsDigest: runtimePolicyDigest(bindings),
    };
  } else if (row) {
    throw new EmployeeSkillDraftError('name_conflict');
  }
  const preview = descriptor.parse({
    name: input.name,
    description: input.description,
    card: input.card,
    employeeName: employee.profile.name ?? employeeVersion?.name,
    ...(input.changeSummary && { changeSummary: input.changeSummary }),
    ...(target.operation === 'update' && {
      previousVersion: row!.version_label,
    }),
    attachmentCount: input.attachmentCount,
    definitionDigest: input.definitionDigest,
    target,
  });
  await tx`delete from allrice_employee_authored_skill_drafts where organization_id=${organizationId}
    and owner_id=${account} and archive is not null and expires_at<=clock_timestamp()`;
  const digest = skillBytesChecksum(input.archive);
  const draftIdentity = {
    organizationId,
    workspaceId,
    account,
    employeeInstanceId,
    employeeVersionId: employee.source.employeeVersionId,
    employeeRevision: employee.revision,
    threadId,
    loginSessionId: context.sessionId,
    nativeSessionId: session.nativeSessionId,
    evidence,
    digest,
    preview,
  };
  const existingId = await findAuthorizedExistingDraft(tx, draftIdentity);
  if (existingId) {
    signal.throwIfAborted();
    return existingId;
  }
  const [count] = await tx<{ total: number }[]>`select count(*)::int total
    from allrice_employee_authored_skill_drafts where organization_id=${organizationId}
    and owner_id=${account} and archive is not null`;
  if (!count || count.total >= personalSkillLimits.installations)
    throw new EmployeeSkillDraftError('limit');
  signal.throwIfAborted();
  const id = randomUUID();
  // Targetless ON CONFLICT DO NOTHING arbitrates all three unique constraints
  // (pkey, (run_id, native_call_id), witness_id) without surfacing 23505.
  const [saved] = await tx<
    { id: string }[]
  >`insert into allrice_employee_authored_skill_drafts
    (id,organization_id,workspace_id,owner_id,employee_instance_id,employee_version_id,employee_revision,
      thread_id,login_session_id,run_id,witness_id,native_call_id,archive,digest,preview)
    select ${id},${organizationId},${workspaceId},${account},${employeeInstanceId},${employee.source.employeeVersionId},
      ${employee.revision},${threadId},${context.sessionId},${evidence.runId},${evidence.witnessId},
      ${evidence.callId},${Buffer.from(input.archive)},${digest},${tx.json(preview)}
    from allrice_run_events witness
    join allrice_runs run on run.id=witness.run_id and run.organization_id=witness.organization_id
      and run.workspace_id=witness.workspace_id
    where witness.id=${evidence.witnessId} and witness.run_id=${evidence.runId}
      and witness.organization_id=${organizationId} and witness.workspace_id=${workspaceId}
      and witness.event_type='harness.native' and run.owner_id=${account} and run.state='running'
      and witness.payload @> ${tx.json({
        kind: 'witness',
        source: 'dsh-native-tool-operation-v1',
        tool: employeeSkillAuthorRef,
        nativeSessionId: session.nativeSessionId,
        callId: evidence.callId,
      })}
    on conflict do nothing
    returning id`;
  signal.throwIfAborted();
  if (saved) return saved.id;
  const racedId = await findAuthorizedExistingDraft(tx, draftIdentity);
  if (racedId) return racedId;
  throw new DataAccessError('authorization_denied');
}

export type EmployeeSkillDraftScope = {
  instanceId: string;
  employeeVersionId: string;
  employeeRevision: number;
  threadId: string;
};

/** The write has already committed. Compare the entire visible receipt at
 * response time without touching its idempotency record or installed version. */
export async function assertEmployeeAuthoredSkillReceiptCurrent(
  context: RequestContext,
  scope: EmployeeSkillDraftScope,
  draftId: string,
  receipt: PersonalSkillItem,
) {
  await getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const identity = await readLiveEmployeePanelIdentity(tx, context, {
        workspaceId: context.workspaceId,
        employeeInstanceId: scope.instanceId,
        threadId: scope.threadId,
      });
      if (
        identity.employeeVersionId !== scope.employeeVersionId ||
        identity.employeeRevision !== scope.employeeRevision ||
        receipt.source.kind !== 'employee_authored' ||
        receipt.source.draftId !== draftId ||
        receipt.source.employeeInstanceId !== scope.instanceId
      )
        throw new DataAccessError('authorization_denied');
      const [current] = await personalSkillItems(context, tx, receipt.id);
      if (
        current?.state !== 'installed' ||
        current.versionId !== receipt.versionId ||
        current.revision !== receipt.revision ||
        !isDeepStrictEqual(current.bindings, receipt.bindings)
      )
        throw new DataAccessError('authorization_denied');
    },
  );
}

export async function readEmployeeAuthoredSkillDraft(
  context: RequestContext,
  scope: EmployeeSkillDraftScope,
  draftId: string,
  { archive = false } = {},
) {
  if (!context.sessionId || context.actor.type !== 'user')
    throw new DataAccessError('authorization_denied');
  const db = getDatabase();
  // The route pins current employee and thread access before reading and
  // again before delivery. The draft's login remains execution provenance.
  const [row] = await db<
    {
      archive: Uint8Array | null;
      pending: boolean;
      digest: string;
      native_call_id: string;
      expires_at: Date;
      expired: boolean;
      preview: unknown;
      response: unknown;
      enabled_employee_ids: unknown;
    }[]
  >`select ${archive ? db`d.archive` : db`null`} archive,d.archive is not null pending,
    d.digest,d.native_call_id,d.expires_at,d.expires_at<=clock_timestamp() expired,d.preview,r.response,
    r.request_input->'enabledEmployeeIds' enabled_employee_ids
    from allrice_employee_authored_skill_drafts d
    left join allrice_personal_skill_receipts r on r.request_id=d.id
      and r.organization_id=d.organization_id and r.owner_id=d.owner_id
      and r.request_input->>'purpose'='d-entry-authored-skill-confirm-v1'
    join allrice_sessions login on login.id=${context.sessionId} and login.user_id=d.owner_id
      and login.revoked_at is null and login.expires_at>clock_timestamp()
    where d.id=${UuidSchema.parse(draftId)} and d.organization_id=${context.organizationId}
      and d.workspace_id=${context.workspaceId} and d.owner_id=${owner(context)}
      and d.employee_instance_id=${scope.instanceId} and d.thread_id=${scope.threadId}
      and d.employee_version_id=${scope.employeeVersionId}
      and d.employee_revision=${scope.employeeRevision}`;
  if (!row) throw new DataAccessError('not_found');
  const preview = descriptor.parse(row.preview);
  const receipt = row.response
    ? PersonalSkillConfirmResponseSchema.parse(row.response)
    : undefined;
  const employees =
    !archive && row.pending && !row.expired
      ? await listEmployeeInstances(context, context.workspaceId!)
      : [];
  const current =
    employees.length && preview.target.operation === 'update'
      ? (
          await personalSkillItems(context, db, preview.target.installationId)
        )[0]
      : undefined;
  const bound = receipt?.skill.bindings ?? current?.bindings ?? [];
  const target = preview.target;
  const otherWorkspaceBindings =
    !archive && row.pending && !row.expired && target.operation === 'update'
      ? await db.begin(async (tx) => {
          const bindings = await personalSkillUpdateImpact(
            tx,
            context,
            target.installationId,
            false,
            true,
          );
          if (runtimePolicyDigest(bindings) !== target.bindingsDigest)
            throw new DataAccessError('not_found');
          return bindings
            .filter(
              (binding) =>
                binding.enabled && binding.workspaceId !== context.workspaceId,
            )
            .map(({ id, workspaceLabel, label }) => ({
              id,
              workspaceLabel,
              employeeLabel: label,
            }));
        })
      : [];
  const employeeVersionIds = [
    ...new Set(employees.map(({ source }) => source.employeeVersionId)),
  ];
  const names = employeeVersionIds.length
    ? await db<
        { id: string; name: string }[]
      >`select id,manifest->>'name' name from allrice_employee_versions
      where id in ${db(employeeVersionIds)} and organization_id=${context.organizationId}`
    : [];
  const labels = new Map(names.map(({ id, name }) => [id, name]));
  const status: EmployeeAuthoredSkillPreview['status'] = receipt
    ? preview.target.operation === 'install'
      ? 'installed'
      : 'upgraded'
    : row.expired
      ? 'expired'
      : 'pending';
  const recheckImpact =
    !archive && status === 'pending'
      ? () =>
          db.begin('isolation level repeatable read read only', async (tx) => {
            const identity = await readLiveEmployeePanelIdentity(tx, context, {
              workspaceId: context.workspaceId,
              employeeInstanceId: scope.instanceId,
              threadId: scope.threadId,
            });
            if (
              identity.employeeVersionId !== scope.employeeVersionId ||
              identity.employeeRevision !== scope.employeeRevision
            )
              throw new DataAccessError('authorization_denied');
            const candidates = await readCurrentEmployeeBindingTargets(
              context,
              employees.map((employee) => ({
                instanceId: employee.id,
                workspaceId: employee.workspaceId,
              })),
              tx,
            );
            const currentCandidates = new Map(
              candidates.map((employee) => [employee.id, employee]),
            );
            if (
              employees.some((employee) => {
                const current = currentCandidates.get(employee.id);
                return (
                  current?.revision !== employee.revision ||
                  current.source.employeeVersionId !==
                    employee.source.employeeVersionId
                );
              })
            )
              throw new DataAccessError('authorization_denied');
            const [current] = await tx`select d.id
              from allrice_employee_authored_skill_drafts d
              where d.id=${draftId} and d.organization_id=${context.organizationId}
                and d.owner_id=${owner(context)}
                and d.workspace_id=${context.workspaceId} and d.employee_instance_id=${scope.instanceId}
                and d.thread_id=${scope.threadId} and d.employee_version_id=${scope.employeeVersionId}
                and d.employee_revision=${scope.employeeRevision} and d.digest=${row.digest}
                and d.archive is not null and d.expires_at>clock_timestamp()
                ${
                  target.operation === 'update'
                    ? tx`and exists (
                  select 1 from allrice_personal_skill_installations s
                  where s.id=${target.installationId} and s.organization_id=d.organization_id
                    and s.owner_id=d.owner_id and s.state='installed'
                    and s.revision=${target.expectedRevision} and s.current_version_id=${target.expectedVersionId})`
                    : tx``
                }`;
            if (!current) throw new DataAccessError('not_found');
            if (target.operation !== 'update') return;
            const bindings = await personalSkillUpdateImpact(
              tx,
              context,
              target.installationId,
              false,
              true,
            );
            if (runtimePolicyDigest(bindings) !== target.bindingsDigest)
              throw new DataAccessError('not_found');
          })
      : undefined;
  return {
    bytes: row.archive,
    digest: row.digest,
    target: preview.target,
    definitionDigest: preview.definitionDigest,
    receipt,
    recheckImpact,
    enabledEmployeeIds: receipt
      ? z.array(UuidSchema).parse(row.enabled_employee_ids)
      : undefined,
    view: EmployeeAuthoredSkillPreviewSchema.parse({
      id: draftId,
      callId: row.native_call_id,
      operation: preview.target.operation,
      name: preview.name,
      description: preview.description,
      card: preview.card,
      employeeName: preview.employeeName,
      changeSummary: preview.changeSummary,
      previousVersion: preview.previousVersion,
      attachmentCount: preview.attachmentCount,
      ...(otherWorkspaceBindings.length && { otherWorkspaceBindings }),
      expiresAt: row.expires_at.toISOString(),
      status,
      employees: employees.flatMap((employee) => {
        const name =
          employee.profile.name ??
          labels.get(employee.source.employeeVersionId);
        return name
          ? [
              {
                id: employee.id,
                name,
                enabled: bound.some(
                  (binding) =>
                    binding.instanceId === employee.id && binding.enabled,
                ),
              },
            ]
          : [];
      }),
      ...(receipt && {
        receipt: {
          installationId: receipt.skill.id,
          versionId: receipt.skill.versionId,
          revision: receipt.skill.revision,
        },
      }),
    }),
  };
}
