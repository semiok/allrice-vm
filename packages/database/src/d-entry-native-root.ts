import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import {
  createLinkedAbortSignal,
  type PersonVmBinding,
  type PersonVmWebRoster,
} from '@allrice/person-vm';
import {
  ChatSessionSchema,
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  type DEntrySessionChangeSchema,
  type DEntrySessionActivitySchema,
  UuidSchema,
  sameDEntryIdentity,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase, withDatabaseShortRead } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { dEntrySessionTitleChannel } from './d-entry-authority-channel.ts';
import {
  requireDEntryNativeIdentity,
  resolveDEntryIdentity,
} from './d-entry.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import {
  getEmployeeInstance,
  resolveEmployeeSessionInstance,
} from './employees/employee-instances.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readPersonVmWakeRoster } from './capabilities/person-vm-scheduled-wake.ts';
import {
  joinCallerSave,
  withDedicatedCallerTransaction,
} from './business-runtime/caller-transaction.ts';
import {
  EmployeeAccessBusyError,
  employeeAccessTransaction,
} from './employees/employee-access-cancellation.ts';
import {
  createAssignedChatSession,
  type SessionAuthorityRead,
} from './workspace/service.ts';
import { assertDEntryAccountHostWriter } from './d-entry-account-host.ts';

const hostSchema = z
  .object({
    binding: z
      .object({
        organizationId: UuidSchema,
        personId: UuidSchema,
        vmId: z.string().min(1),
        instanceId: z.string().min(1),
        leaseEpoch: z.number().int().positive(),
      })
      .strict(),
    bindingRef: z.string().min(1),
    rosterDigest: z.string().min(1),
  })
  .strict();
const claimSchema = z
  .object({
    schemaVersion: z.literal(1),
    identity: DEntryIdentitySchema.extend({ threadId: UuidSchema }),
    host: hostSchema,
    operationId: UuidSchema,
    releaseRevision: z.string().min(1),
    forkedFromNativeSessionId: z.string().min(1).optional(),
  })
  .strict();
const pinSchema = claimSchema.extend({ nativeSessionId: z.string().min(1) });
/** Trusted host invocation result, never HTTP JSON. The owner must issue it
 * only from the actual generated session/create reply on its exact profile.
 * Temporary binding is immutable birth provenance, not a current lease grant. */
export type DEntryNativeRootCreation = Readonly<{
  nativeSessionId: string;
  host: z.infer<typeof hostSchema>;
}>;
/** Current history authority with persistent birth provenance, not a live lease. */
export type DEntryHistoryRootPin = Readonly<{
  identity: DEntryIdentity;
  rootNativeSessionId: string;
  rootOriginDigest: string;
  rootBindingRef: string;
  vmId: string;
  forkedFromNativeSessionId?: string;
}>;
export type DEntryPageForkSource = Readonly<{
  nativeSessionId: string;
  root: DEntryHistoryRootPin;
}>;
const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};
type Sql = ReturnType<typeof getDatabase>;

export function projectPin(raw: unknown, identity: DEntryIdentity) {
  const pin = pinSchema.parse(raw);
  const birth = pin.identity;
  // Revision/version/release/instance/epoch at birth remain provenance. Current
  // employee authority is resolved separately; a restart never rewrites this
  // persistent employee-profile/native-root identity.
  if (
    !(
      [
        'organizationId',
        'workspaceId',
        'personId',
        'employeeInstanceId',
        'threadId',
      ] as const
    ).every((key) => birth[key] === identity[key]) ||
    pin.host.binding.organizationId !== identity.organizationId ||
    pin.host.binding.personId !== identity.personId
  )
    return deny();
  return {
    identity,
    rootNativeSessionId: pin.nativeSessionId,
    rootOriginDigest:
      'sha256:' +
      createHash('sha256').update(JSON.stringify(pin)).digest('hex'),
    rootBindingRef: pin.operationId,
    vmId: pin.host.binding.vmId,
    ...(pin.forkedFromNativeSessionId && {
      forkedFromNativeSessionId: pin.forkedFromNativeSessionId,
    }),
  };
}
async function readPin(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  history = false,
  lock = false,
  privateOnly = false,
) {
  const [row] = await sql`select d_entry_native_root from allrice_chat_sessions
    where id=${identity.threadId} and organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and (${history} or archived_at is null)
      and (not ${privateOnly} or visibility='private')
    ${lock ? sql`for share` : sql``}`;
  if (!row) return deny();
  return row.d_entry_native_root == null
    ? null
    : projectPin(row.d_entry_native_root, identity);
}

/** Private evidence reader. The caller supplies its already locked identity. */
export function readLockedDEntryNativeRootPin(
  tx: Sql | TransactionSql,
  identity: DEntryIdentity,
) {
  if (!identity.threadId) return deny();
  return readPin(tx, identity, false, true);
}

async function readScheduledPin(
  tx: Sql | TransactionSql,
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  lock: boolean,
) {
  const [vm] = await tx<{ published: boolean }[]>`
    select (phase='running' and lease_owner is null) as published
    from person_virtual_machines
    where person_id=${binding.personId} and organization_id=${binding.organizationId}
      and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
      and lease_epoch=${binding.leaseEpoch} and phase in ('starting','running')
      and disk_retained and egress_receipt is not null
    ${lock ? tx`for share nowait` : tx``}`;
  if (
    !vm ||
    !(await readPersonVmWakeRoster(
      tx as TransactionSql,
      binding,
      [employee],
      lock ? 'dispatch' : false,
    ))
  )
    return deny();
  const rows = await tx<{ id: string; root: unknown }[]>`
    select id, d_entry_native_root as root from allrice_chat_sessions
    where organization_id=${binding.organizationId} and workspace_id=${employee.workspaceId}
      and owner_id=${binding.personId} and execution_generation='4.0'
      and visibility='private' and archived_at is null
      and coalesce(employee_instance_id, employee_assignment_id)=${employee.employeeInstanceId}
      and d_entry_native_root->>'nativeSessionId'=${nativeSessionId}
    limit 2 ${lock ? tx`for share nowait` : tx``}`;
  if (rows.length !== 1) return deny();
  const pin = projectPin(rows[0]!.root, {
    workspaceId: employee.workspaceId,
    employeeInstanceId: employee.employeeInstanceId,
    employeeRevision: employee.employeeRevision,
    employeeVersionId: employee.employeeVersionId,
    organizationId: binding.organizationId,
    personId: binding.personId,
    threadId: rows[0]!.id,
  });
  if (pin.vmId !== binding.vmId) return deny();
  return vm.published ? pin : null;
}

/** Host-side resource gate for a proven DSH schedule delivery. The current
 * roster check is the same session-independent authority used by scheduled
 * wake. The immutable root pin belongs to the disk, not its original epoch. */
export async function getDEntryScheduledRootPin(
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  signal: AbortSignal,
  sql = getDatabase(),
): Promise<DEntryHistoryRootPin | null> {
  signal.throwIfAborted();
  const pin = await withDatabaseShortRead(
    signal,
    async (tx) => {
      await tx`set local statement_timeout = '2s'`;
      return readScheduledPin(tx, binding, employee, nativeSessionId, false);
    },
    sql,
    { repeatableRead: true },
  );
  signal.throwIfAborted();
  return pin;
}

/** Retain the current roster, running epoch and exact root through the bounded
 * first-write callback. A concurrent authority writer wins or waits. */
export function withDEntryScheduledRootAuthority(
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  nativeSessionId: string,
  signal: AbortSignal,
  send: (pin: DEntryHistoryRootPin, active: AbortSignal) => Promise<void>,
  {
    transaction,
    loginSessionId,
  }: { transaction?: Sql; loginSessionId?: string } = {},
) {
  async function run(tx: Sql) {
    signal.throwIfAborted();
    if (!transaction) {
      await tx`set local statement_timeout = '2s'`;
      await tx`set local lock_timeout = '500ms'`;
    }
    let active = signal;
    if (loginSessionId) {
      // Only a mixed human/scheduled delivery owns a real login. A logout
      // must either precede the fence or wait for the bounded first write.
      const started = performance.now();
      const [login] = await tx<{ remaining_ms: number }[]>`
        select least(5000, floor(extract(epoch from (expires_at-clock_timestamp()))*1000))::int as remaining_ms
        from allrice_sessions where id=${loginSessionId} and user_id=${binding.personId}
          and revoked_at is null and expires_at > clock_timestamp()
        for share nowait`;
      if (!login) return deny();
      const remaining = Math.floor(
        login.remaining_ms - (performance.now() - started),
      );
      if (remaining <= 0) return deny();
      active = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    }
    const pin = await readScheduledPin(
      tx,
      binding,
      employee,
      nativeSessionId,
      true,
    );
    if (!pin) return deny();
    active.throwIfAborted();
    await send(pin, active);
  }
  return transaction
    ? run(transaction)
    : withDedicatedCallerTransaction(getDatabase(), run, signal);
}

/** Cold, owner-only persistent read. Missing/claim-only never creates or wakes. */
export async function getDEntryHistoryRootPin(
  context: RequestContext,
  input: unknown,
): Promise<DEntryHistoryRootPin | null> {
  const selection = DEntrySelectionInputSchema.extend({
    threadId: UuidSchema,
  }).parse(input);
  const identity = await resolveDEntryIdentity(context, selection, 'history');
  return readPin(getDatabase(), identity, true);
}

/** Pure current-authority read; no catalog root selection, boot or repair. */
export async function getDEntryNativeRootPin(
  context: RequestContext,
  input: unknown,
  options?: { runningSnapshot?: boolean; signal?: AbortSignal },
) {
  const read = async (proof?: SessionAuthorityRead) => {
    const identity = await requireDEntryNativeIdentity(context, input, proof);
    if (!identity.threadId) return deny();
    const sql = proof?.tx ?? getDatabase();
    const pin = await readPin(sql, identity);
    if (!pin) throw Error('NATIVE_QUERY_BINDING_UNAVAILABLE');
    if (options?.runningSnapshot) {
      const [running] = await sql<{ active: boolean }[]>`
      select exists (
        select 1 from person_virtual_machines
        where person_id=${identity.personId} and organization_id=${identity.organizationId}
          and vm_id=${pin.vmId} and phase='running' and lease_owner is null
      ) as active`;
      if (!running?.active) throw Error('NATIVE_QUERY_BINDING_UNAVAILABLE');
    }
    return pin;
  };
  if (!options?.signal) return read();
  let auditDenied: (() => Promise<void>) | undefined;
  try {
    return await withDatabaseShortRead(
      options.signal,
      (tx) =>
        read({
          tx,
          deferDenialAudit(record) {
            auditDenied = record;
          },
        }),
      getDatabase(),
    );
  } finally {
    // Keep the existing denial audit on its writer after the reader is free.
    await auditDenied?.();
  }
}

/** An active employee can manage its owned historical roots without opening
 * an archived thread or granting that thread execution. */
export async function requireDEntrySessionChangeRoot(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
) {
  const { threadId, ...employee } = selection;
  const identity = await requireDEntryNativeIdentity(context, employee);
  const sql = getDatabase();
  const pin = await readPin(sql, { ...identity, threadId }, true, false, true);
  if (!pin) return deny();
  const [vm] = await sql`select vm_id from person_virtual_machines
    where organization_id=${identity.organizationId} and person_id=${identity.personId}
      and vm_id=${pin.vmId}`;
  if (!vm) return deny();
  return pin;
}

async function readAccountSessionChangePin(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  host: DEntryAccountHostKey,
): Promise<DEntryHistoryRootPin> {
  if (
    identity.organizationId !== host.organizationId ||
    identity.personId !== host.personId
  )
    return deny();
  const [origin] = await sql<
    {
      native_session_id: string;
      native_workspace_id: string;
      preset_id: string;
    }[]
  >`
    select o.native_session_id,o.native_workspace_id,o.preset_id
    from allrice_d_entry_employee_sessions o
    join allrice_chat_sessions s on s.id=o.thread_id and s.organization_id=o.organization_id
      and s.workspace_id=o.workspace_id and s.owner_id=o.person_id
      and s.employee_instance_id=o.employee_instance_id
    where o.thread_id=${identity.threadId} and o.vm_id=${host.vmId}
      and o.organization_id=${identity.organizationId} and o.workspace_id=${identity.workspaceId}
      and o.person_id=${identity.personId} and o.employee_instance_id=${identity.employeeInstanceId}
      and o.parent_native_session_id is null and s.visibility='private' and s.execution_generation='4.0'`;
  if (!origin || !identity.threadId) return deny();
  return {
    identity,
    rootNativeSessionId: origin.native_session_id,
    rootOriginDigest:
      'sha256:' +
      createHash('sha256').update(JSON.stringify(origin)).digest('hex'),
    rootBindingRef: identity.threadId,
    vmId: host.vmId,
  };
}

export async function requireDEntryAccountSessionChangeRoot(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
  host: DEntryAccountHostKey,
  checkCarrier?: (tx: TransactionSql) => Promise<void>,
) {
  const current = await requireDEntryNativeIdentity(context, {
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
  });
  return getDatabase().begin(async (tx) => {
    await assertDEntryAccountHostWriter(tx, host, true);
    await checkCarrier?.(tx);
    return readAccountSessionChangePin(
      tx,
      { ...current, threadId: selection.threadId },
      host,
    );
  });
}

/** The account generation, current employee authority and session row stay
 * locked through the native metadata acknowledgement and its projection. */
export async function writeDEntryAccountSessionMetadata(
  context: RequestContext,
  selection: z.infer<typeof DEntrySelectionInputSchema> & { threadId: string },
  host: DEntryAccountHostKey,
  change: z.infer<typeof DEntrySessionChangeSchema>,
  signal: AbortSignal,
  invoke: (
    nativeSessionId: string,
    signal: AbortSignal,
    beforeNativeWrite: () => Promise<void>,
  ) => Promise<
    | { title: string }
    | { archived: boolean }
    | { activity: z.infer<typeof DEntrySessionActivitySchema>[] }
  >,
) {
  const identity = await requireDEntryNativeIdentity(context, {
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
  });
  const scope = { ...context, workspaceId: identity.workspaceId };
  // Own and join the Guest call even if the SQL connection closes before it
  // returns. A lost commit or projection must fail this request without replay.
  const transactionEnded = new AbortController();
  using link = createLinkedAbortSignal([signal, transactionEnded.signal]);
  const active = link.signal;
  async function mutate(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    await assertDEntryAccountHostWriter(tx, host, true);
    const employee = await getEmployeeInstance(
      scope,
      selection.employeeInstanceId,
      tx,
    );
    const locked = await resolveEmployeeSessionInstance(
      scope,
      employee.assignmentId,
      employee.id,
      tx,
    );
    if (
      locked.revision !== identity.employeeRevision ||
      locked.source.employeeVersionId !== identity.employeeVersionId
    )
      return deny();
    const { released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    const [session] = await tx<{ archived_at: Date | null; title: string }[]>`
    select archived_at, title from allrice_chat_sessions
    where id=${selection.threadId} and organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and employee_instance_id=${identity.employeeInstanceId} and execution_generation='4.0' and visibility='private'
    for no key update`;
    if (!session || ('title' in change && session.archived_at !== null))
      return deny();
    const root = await readAccountSessionChangePin(
      tx,
      { ...identity, threadId: selection.threadId },
      host,
    );
    active.throwIfAborted();
    const result = await invoke(root.rootNativeSessionId, active, async () => {
      active.throwIfAborted();
      // Recheck the connection that owns the locks after any native read.
      await tx`select 1`;
      active.throwIfAborted();
    });
    active.throwIfAborted();
    if ('activity' in result) return result;
    const update =
      'title' in change && 'title' in result
        ? tx`title=${ChatSessionSchema.shape.title.parse(result.title)}`
        : 'archived' in change && 'archived' in result
          ? tx`archived_at=case when ${result.archived} then coalesce(archived_at, clock_timestamp()) else null end,
           pinned_at=case when ${result.archived} then null else pinned_at end`
          : deny();
    await tx`update allrice_chat_sessions set ${update} where id=${selection.threadId}`;
    if ('title' in result && result.title !== session.title) {
      // The directory re-reads on commit. Authority observers only receive
      // the original identity/archive trigger, because a title grants no access.
      await tx`select pg_notify(${dEntrySessionTitleChannel}, jsonb_build_object(
        'schema', current_schema(), 'table', 'allrice_chat_sessions',
        'id', ${selection.threadId}::uuid, 'organizationId', ${identity.organizationId}::uuid,
        'workspaceId', ${identity.workspaceId}::uuid, 'personId', ${identity.personId}::uuid
      )::text)`;
    }
    return null;
  }
  let joined: ReturnType<typeof mutate> | undefined;
  const transaction = getDatabase()
    .begin((tx) => (joined = mutate(tx)))
    .catch((error: unknown) => {
      transactionEnded.abort(error);
      throw error;
    });
  return await joinCallerSave(transaction, () => joined);
}

async function lockRunningVm(
  tx: TransactionSql,
  binding: Omit<
    z.infer<typeof hostSchema>['binding'],
    'personId' | 'organizationId'
  >,
  identity: Pick<DEntryIdentity, 'personId' | 'organizationId'>,
) {
  const [vm] = await tx`select vm_id from person_virtual_machines
    where person_id=${identity.personId} and organization_id=${identity.organizationId}
      and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
      and lease_epoch=${binding.leaseEpoch} and phase='running' for share`;
  if (!vm) return deny();
}

export function isDEntryNativeTitleRetryable(error: unknown) {
  return (
    error instanceof EmployeeAccessBusyError ||
    (error instanceof Error &&
      'code' in error &&
      (error.code === '57014' ||
        error.code === '55P03' ||
        error.code === '40P01' ||
        error.code === 'CONNECTION_CLOSED'))
  );
}

/** Copy the current native projection into the registered business thread.
 * A row-version compare-and-swap prevents a late read from reverting a newer
 * native rename across pages. Never hold DB locks while reading the Guest. */
type MetadataBinding = Pick<
  z.infer<typeof hostSchema>['binding'],
  'instanceId' | 'leaseEpoch'
>;

export function syncDEntryNativeRootTitle(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  readTitle: (signal: AbortSignal) => Promise<string | undefined>,
  signal: AbortSignal,
  includeArchived = false,
) {
  return syncDEntryNativeRootMetadata(
    context,
    root,
    binding,
    'title',
    includeArchived,
    async (active) => {
      const title = ChatSessionSchema.shape.title
        .optional()
        .parse(await readTitle(active));
      return title ? { title } : undefined;
    },
    signal,
  );
}

export async function syncDEntryNativeRootArchive(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  readArchived: (signal: AbortSignal) => Promise<boolean>,
  signal: AbortSignal,
) {
  await syncDEntryNativeRootMetadata(
    context,
    root,
    binding,
    'archive',
    true,
    async (active) => ({
      archived: await readArchived(active),
    }),
    signal,
  );
}

async function syncDEntryNativeRootMetadata(
  context: RequestContext,
  root: DEntryHistoryRootPin,
  binding: MetadataBinding,
  field: 'title' | 'archive',
  includeArchived: boolean,
  readMetadata: (
    signal: AbortSignal,
  ) => Promise<{ title: string } | { archived: boolean } | undefined>,
  signal: AbortSignal,
) {
  const { identity } = root;
  if (
    !identity.threadId ||
    context.organizationId !== identity.organizationId ||
    (context.workspaceId !== null &&
      context.workspaceId !== identity.workspaceId) ||
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId
  )
    return deny();
  const scope = { ...context, workspaceId: identity.workspaceId };
  const sql = getDatabase();
  const row = (db: Sql | TransactionSql, lock = false) => db<
    {
      version: string;
      title: string;
      employee_assignment_id: string;
      d_entry_native_root: unknown;
    }[]
  >`select xmin::text as version, title, employee_assignment_id, d_entry_native_root
    from allrice_chat_sessions where id=${identity.threadId}
      and organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
      and owner_id=${identity.personId}
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and visibility='private'
      and (${includeArchived} or archived_at is null)
    ${lock ? db`for no key update` : db``}`;
  const ensureRoot = (value: unknown) => {
    const pin = projectPin(value, identity);
    if (
      pin.rootOriginDigest !== root.rootOriginDigest ||
      pin.rootNativeSessionId !== root.rootNativeSessionId ||
      pin.rootBindingRef !== root.rootBindingRef ||
      pin.vmId !== root.vmId
    )
      deny();
  };

  while (true) {
    signal.throwIfAborted();
    const [before] = await sql.begin('read only', async (tx) => {
      await tx`set local lock_timeout = '500ms'`;
      await tx`set local statement_timeout = '1500ms'`;
      signal.throwIfAborted();
      return row(tx);
    });
    signal.throwIfAborted();
    if (!before) return deny();
    ensureRoot(before.d_entry_native_root);
    const metadata = await readMetadata(signal);
    signal.throwIfAborted();
    if (!metadata) return false;

    const applied = await employeeAccessTransaction(
      sql,
      async (tx) => {
        signal.throwIfAborted();
        // A title is a projection. Its locks must not hold page handoff open.
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        const employee = await resolveEmployeeSessionInstance(
          scope,
          before.employee_assignment_id,
          identity.employeeInstanceId,
          tx,
        );
        if (
          employee.revision !== identity.employeeRevision ||
          employee.source.employeeVersionId !== identity.employeeVersionId
        )
          return deny();
        const [locked] = await row(tx, true);
        if (!locked) return deny();
        ensureRoot(locked.d_entry_native_root);
        if (locked.version !== before.version) return false;
        const { released } = await readDEntryOrganizationRelease(
          identity,
          tx,
          true,
        );
        if (!released) return deny();
        await lockRunningVm(tx, { ...binding, vmId: root.vmId }, identity);
        signal.throwIfAborted();
        // Even a rename back to the stored title fences older observations.
        const update =
          'title' in metadata
            ? tx`title=${metadata.title}`
            : tx`archived_at=case when ${metadata.archived} then coalesce(archived_at, clock_timestamp()) else null end,
               pinned_at=case when ${metadata.archived} then null else pinned_at end`;
        const [written] = await tx`update allrice_chat_sessions set ${update}
          where id=${identity.threadId} returning id`;
        if (!written) return deny();
        signal.throwIfAborted();
        return {
          titleChanged: 'title' in metadata && metadata.title !== before.title,
        };
      },
      {
        retryLockBusy: () => !signal.aborted,
        retryDeadlock: true,
        retrySite:
          field === 'title' ? 'd_entry_native_title' : 'd_entry_native_archive',
      },
    ).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
    if (applied) return applied.titleChanged;
  }
}

async function findPageRoot(
  sql: Sql | TransactionSql,
  identity: DEntryIdentity,
  vmId: string,
  nativeSessionId: string,
  includeTitle = false,
) {
  const [row] =
    await sql`select id,d_entry_native_root ${includeTitle ? sql`,title` : sql``} from allrice_chat_sessions
    where organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
      and owner_id=${identity.personId} and visibility='private'
      and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
      and execution_generation='4.0' and archived_at is null and d_entry_native_root is not null
      and d_entry_native_root#>>'{host,binding,vmId}'=${vmId}
      and d_entry_native_root->>'nativeSessionId'=${nativeSessionId}`;
  return (
    row && {
      ...projectPin(row.d_entry_native_root, { ...identity, threadId: row.id }),
      ...(includeTitle &&
        typeof row.title === 'string' && { sessionTitle: row.title }),
    }
  );
}

/** Resolve a registered native root for page reuse or prompt admission. */
export async function getDEntryPageNativeRoot(
  context: RequestContext,
  identity: DEntryIdentity,
  vmId: string,
  nativeSessionId: string,
  options?: { includeTitle?: boolean },
): Promise<
  | (Awaited<ReturnType<typeof getDEntryNativeRootPin>> & {
      sessionTitle?: string;
    })
  | undefined
> {
  const current = await requireDEntryNativeIdentity(context, {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    ...(identity.threadId && { threadId: identity.threadId }),
  });
  if (!sameDEntryIdentity(identity, current)) return deny();
  const registered = await findPageRoot(
    getDatabase(),
    identity,
    vmId,
    nativeSessionId,
    options?.includeTitle,
  );
  if (!registered) return;
  const currentPin = await getDEntryNativeRootPin(context, {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    threadId: registered.identity.threadId,
  });
  if (!options?.includeTitle) return currentPin;
  if (currentPin.rootOriginDigest !== registered.rootOriginDigest)
    return deny();
  return { ...currentPin, sessionTitle: registered.sessionTitle };
}

/** Store a confirmed native create/fork reply against the same existing owner
 * records. Both the claim and its result commit with the new private thread. */
export async function registerDEntryPageNativeRoot(
  context: RequestContext,
  identity: DEntryIdentity,
  receipt: DEntryNativeRootCreation & { forkSource?: DEntryPageForkSource },
  signal: AbortSignal,
) {
  const host = hostSchema.parse(receipt.host);
  const { binding } = host;
  const { forkSource } = receipt;
  const nativeSessionId = z
    .string()
    .min(1)
    .max(256)
    .parse(receipt.nativeSessionId);
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId ||
    context.organizationId !== identity.organizationId ||
    context.workspaceId !== identity.workspaceId ||
    binding.personId !== identity.personId ||
    binding.organizationId !== identity.organizationId ||
    forkSource?.nativeSessionId === nativeSessionId
  )
    return deny();
  signal.throwIfAborted();
  return getDatabase().begin(async (tx) => {
    if (!(await readContentPrincipal(context, tx, 'update_user'))?.writable)
      return deny();
    const employee = await getEmployeeInstance(
      context,
      identity.employeeInstanceId,
      tx,
    );
    const instance = await resolveEmployeeSessionInstance(
      context,
      employee.assignmentId,
      employee.id,
      tx,
    );
    if (
      instance.revision !== identity.employeeRevision ||
      instance.source.employeeVersionId !== identity.employeeVersionId
    )
      return deny();
    if (
      identity.threadId &&
      !(
        await tx`select id from allrice_chat_sessions
      where id=${identity.threadId} and owner_id=${identity.personId}
        and organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
        and coalesce(employee_instance_id,employee_assignment_id)=${instance.id}
        and execution_generation='4.0' and archived_at is null for share`
      ).length
    )
      return deny();
    const { policy, released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    await lockRunningVm(tx, binding, identity);
    signal.throwIfAborted();
    if (forkSource) {
      const expected = forkSource.root;
      const [row] =
        await tx`select d_entry_native_root from allrice_chat_sessions
        where id=${expected.identity.threadId} and organization_id=${identity.organizationId}
          and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
          and coalesce(employee_instance_id,employee_assignment_id)=${instance.id}
          and visibility='private' and execution_generation='4.0' and archived_at is null
          and d_entry_native_root is not null for share`;
      if (!row) return deny();
      const current = projectPin(row.d_entry_native_root, {
        ...identity,
        threadId: expected.identity.threadId,
      });
      if (
        current.vmId !== binding.vmId ||
        current.rootNativeSessionId !== expected.rootNativeSessionId ||
        current.rootOriginDigest !== expected.rootOriginDigest ||
        current.rootBindingRef !== expected.rootBindingRef
      )
        return deny();
    }
    const forkedFromNativeSessionId = forkSource?.nativeSessionId;
    const existing = await findPageRoot(
      tx,
      identity,
      binding.vmId,
      nativeSessionId,
    );
    if (existing) {
      if (
        forkSource &&
        forkedFromNativeSessionId !== existing.forkedFromNativeSessionId
      )
        return deny();
      const [row] =
        await tx`select id,employee_assignment_id,employee_version_id,title,
        created_at,updated_at,pinned_at from allrice_chat_sessions
        where id=${existing.identity.threadId} and organization_id=${identity.organizationId}
          and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
          and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
          and execution_generation='4.0' and visibility='private' and archived_at is null for share`;
      if (!row) return deny();
      const thread = ChatSessionSchema.parse({
        id: row.id,
        ownerId: identity.personId,
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
        employeeInstanceId: identity.employeeInstanceId,
        employeeAssignmentId: row.employee_assignment_id,
        employeeVersionId: row.employee_version_id,
        title: row.title,
        visibility: 'private',
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        archivedAt: null,
        pinnedAt: row.pinned_at?.toISOString() ?? null,
      });
      return { ...existing, thread };
    }
    const thread = await createAssignedChatSession(
      context,
      {
        workspaceId: identity.workspaceId,
        employeeInstanceId: instance.id,
        employeeAssignmentId: instance.assignmentId,
        title: '新建对话',
      },
      { executionGeneration: '4.0' },
      tx,
    );
    const claim = claimSchema.parse({
      schemaVersion: 1,
      identity: { ...identity, threadId: thread.id },
      host,
      operationId: randomUUID(),
      releaseRevision: policy.revision,
      ...(forkedFromNativeSessionId && { forkedFromNativeSessionId }),
    });
    const pin = pinSchema.parse({ ...claim, nativeSessionId });
    await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(claim)} where id=${thread.id}`;
    await tx`update allrice_chat_sessions set d_entry_native_root=${tx.json(pin)} where id=${thread.id}`;
    await tx`insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${identity.organizationId},${identity.workspaceId},${identity.personId},'d_entry_root.bind',
        'chat_session',${thread.id},'recorded',${forkSource ? 'host_native_fork' : 'host_native_create'},
        ${context.requestId},${tx.json({ operationId: claim.operationId, releaseRevision: policy.revision })})`;
    signal.throwIfAborted();
    return { ...projectPin(pin, claim.identity), thread };
  });
}

/** Host-only storage producer. Commit an immutable at-most-once claim BEFORE
 * dispatch. A missing result is unknown, never permission to create again,
 * including the same operationId after a lost commit/reply ACK. No Agent
 * lifecycle, retry, TTL, Run/Job or recovery policy is introduced. */
export async function ensureDEntryNativeRoot(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  creation: {
    operationId: string;
    host: DEntryNativeRootCreation['host'];
    signal: AbortSignal;
    create(signal: AbortSignal): Promise<DEntryNativeRootCreation>;
  },
) {
  const selection = DEntrySelectionInputSchema.extend({
    threadId: UuidSchema,
  }).parse(input);
  const operationId = UuidSchema.parse(creation.operationId);
  const host = hostSchema.parse(creation.host);
  const scope = { ...context, workspaceId: selection.workspaceId };
  const current = await requireDEntryNativeIdentity(scope, selection);
  if (
    !sameDEntryIdentity(current, expected) ||
    host.binding.organizationId !== current.organizationId ||
    host.binding.personId !== current.personId
  )
    return deny();
  const active = creation.signal;
  active.throwIfAborted();
  const identity = await requireDEntryNativeIdentity(scope, selection);
  if (!sameDEntryIdentity(identity, expected)) return deny();
  const existing = await readPin(getDatabase(), identity);
  if (existing) {
    if (existing.vmId !== host.binding.vmId) return deny();
    return existing;
  }
  // Current identity → assignment → instance → Session → release locks.
  // Both short transactions recheck authority; neither holds a business
  // pool slot/identity lock across the native call or its real close join.
  const lockCurrent = async (tx: TransactionSql) => {
    const [before] =
      await tx`select employee_assignment_id from allrice_chat_sessions
  where id=${identity.threadId} and organization_id=${identity.organizationId}
    and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}`;
    if (!before) return deny();
    const instance = await resolveEmployeeSessionInstance(
      scope,
      before.employee_assignment_id,
      identity.employeeInstanceId,
      tx,
    );
    if (
      instance.revision !== identity.employeeRevision ||
      instance.source.employeeVersionId !== identity.employeeVersionId
    )
      return deny();
    const [thread] =
      await tx`select id,d_entry_native_root_claim,d_entry_native_root from allrice_chat_sessions
  where id=${identity.threadId} and organization_id=${identity.organizationId}
    and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
    and employee_assignment_id=${instance.assignmentId}
    and coalesce(employee_instance_id,employee_assignment_id)=${identity.employeeInstanceId}
    and execution_generation='4.0' and native_root_origin is null and archived_at is null
  for update`;
    if (!thread) return deny();
    const { policy, released } = await readDEntryOrganizationRelease(
      identity,
      tx,
      true,
    );
    if (!released) return deny();
    active.throwIfAborted();
    return { thread, policy };
  };
  // A begin/COMMIT rejection is not proof of rollback. Never dispatch
  // unless this very transaction's success ACK has reached the caller.
  const claim = await getDatabase().begin(async (tx) => {
    const { thread, policy } = await lockCurrent(tx);
    if (thread.d_entry_native_root_claim != null)
      throw Error('D_ENTRY_ROOT_CREATION_UNCONFIRMED');
    const value = claimSchema.parse({
      schemaVersion: 1,
      identity,
      host,
      operationId,
      releaseRevision: policy.revision,
    });
    const [written] =
      await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(value)}
      where id=${identity.threadId} and d_entry_native_root_claim is null returning id`;
    if (!written) return deny();
    return value;
  });
  active.throwIfAborted();
  // Only this original callback can supply the actual host creation fact.
  // An equal JSON claim on a later request is NOT a creation receipt.
  const receipt = await creation.create(active);
  active.throwIfAborted();
  if (
    JSON.stringify(hostSchema.parse(receipt.host)) !==
    JSON.stringify(claim.host)
  )
    return deny();
  return getDatabase().begin(async (tx) => {
    const { thread, policy } = await lockCurrent(tx);
    if (thread.d_entry_native_root != null) return deny();
    const pin = pinSchema.parse({
      ...claim,
      nativeSessionId: receipt.nativeSessionId,
    });
    projectPin(pin, identity); // Also binds the receipt's person/organization.
    const [written] =
      await tx`update allrice_chat_sessions set d_entry_native_root=${tx.json(pin)}
  where id=${identity.threadId} and d_entry_native_root is null
    and d_entry_native_root_claim=${tx.json(claim)} returning id`;
    if (!written) return deny();
    await tx`insert into allrice_audit_events
  (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
  values(${identity.organizationId},${identity.workspaceId},${identity.personId},'d_entry_root.bind',
    'chat_session',${identity.threadId},'recorded','host_native_create',${context.requestId},
    ${tx.json({ operationId, releaseRevision: policy.revision })})`;
    return projectPin(pin, identity);
  });
}
