import {
  lockDEntrySidebarFrameScopes,
  lockDEntrySidebarFrameTargets,
  type DEntrySidebarFrameProof,
  type DEntrySidebarFrameTarget,
} from './sidebar-browser.ts';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { addAbortListener } from 'node:events';
import { Client } from 'pg';
import type { Sql, TransactionSql } from 'postgres';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DEntrySelectionInputSchema,
  UuidSchema,
  sameDEntryIdentity,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  getDatabase,
  registerDatabaseCloseHook,
  withQueuedDatabaseRead,
} from './core/client.ts';
import { withDEntryAccountReadPublication } from './d-entry-account-host.ts';
import { IdentityError, readAccountDisabledLogin } from './identity.ts';
import { DataAccessError } from './data-access-error.ts';
import {
  dEntryAuthorityChannel,
  dEntryOfficialSkillChange,
  dEntrySessionTitleChannel,
  dEntryTeamTaskPluginChange,
} from './d-entry-authority-channel.ts';
import {
  requireDEntryNativeIdentity,
  resolveDEntryIdentity,
} from './d-entry.ts';
import { getSessionExecutionGeneration } from './workspace/service.ts';

export { dEntryAuthorityChannel } from './d-entry-authority-channel.ts';
const personVmAdmissionChannel = 'allrice_person_vm_admission';
const ticketFenceChannel = 'allrice_d_entry_ticket_fence';
const fenceTimeoutMs = 3_000;
const changeSchema = z.object({
  schema: z.string(),
  table: z.string(),
  id: z.string().nullable(),
  organizationId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  personId: z.string().nullable(),
  scopeKind: z.enum(['instance', 'assignment', 'member']).nullish(),
  subjectId: z.string().nullish(),
  officialSkillGrantOnly: z.boolean().optional(),
});
export type DEntryAuthorityChange = z.infer<typeof changeSchema>;
type Change = DEntryAuthorityChange;
type Subscription = {
  changed(change: Change): void;
  sessionTitleChanged?(change: Change): void;
  lost(error: unknown): void;
};
type CommitFence = {
  send(): Promise<void>;
  fail(error: unknown): void;
};

/** One process-owned notification connection, not a permission cache. The
 * public pg error/end events fence subscribers at disconnect, before reconnect
 * could hide a missed notification. A new request opens a new connection. */
export function createDEntryAuthorityFeed(
  databaseUrl: string,
  onClosed?: () => void,
) {
  const listeners = new Set<Subscription>();
  const waiting = new Set<CommitFence>();
  let inFlight: CommitFence | undefined;
  let witness: { marker: string; observed(): void } | undefined;
  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'allrice-d-entry-authority',
    connectionTimeoutMillis: 5000, // Same database connect budget as the pool.
    query_timeout: 5000,
  });
  let unavailable: unknown;
  let failed = false;
  let closing: Promise<void> | undefined;
  const closeConnection = () => (closing ??= client.end().then(onClosed));
  const lost = (error: unknown) => {
    if (failed) return;
    failed = true;
    unavailable = error;
    inFlight?.fail(error);
    for (const fence of waiting) fence.fail(error);
    for (const listener of listeners) {
      try {
        listener.lost(error);
      } catch {
        // A consumer cannot prevent the remaining listeners from retiring.
      }
    }
    listeners.clear();
    void closeConnection().catch(() => {}); // The process close hook joins this promise.
  };
  client.on('error', lost);
  client.on('end', () => lost(Error('D_ENTRY_AUTHORITY_DISCONNECTED')));
  client.on('notification', (message) => {
    if (failed) return;
    if (message.channel === ticketFenceChannel) {
      if (witness && witness.marker === message.payload) witness.observed();
      return;
    }
    const titleChanged = message.channel === dEntrySessionTitleChannel;
    if (
      !titleChanged &&
      message.channel !== dEntryAuthorityChannel &&
      message.channel !== personVmAdmissionChannel
    )
      return;
    try {
      const change =
        message.channel !== personVmAdmissionChannel
          ? changeSchema.parse(JSON.parse(message.payload ?? ''))
          : {
              schema: '*',
              table: 'person_virtual_machines',
              id: null,
              organizationId: null,
              workspaceId: null,
              personId: UuidSchema.parse(message.payload),
            };
      for (const listener of listeners) {
        if (titleChanged) listener.sessionTitleChanged?.(change);
        else listener.changed(change);
      }
    } catch (error) {
      if (!titleChanged) lost(error);
    }
  });
  const ready = (async () => {
    await client.connect();
    await client.query(`LISTEN ${dEntryAuthorityChannel}`);
    await client.query(`LISTEN ${dEntrySessionTitleChannel}`);
    await client.query(`LISTEN ${personVmAdmissionChannel}`);
    await client.query(`LISTEN ${ticketFenceChannel}`);
    if (failed) throw unavailable;
  })();
  void ready.catch(lost);

  let draining = false;
  async function drainFences() {
    if (draining) return;
    draining = true;
    try {
      await ready;
      while (!failed) {
        const fence = waiting.values().next().value;
        if (!fence) break;
        waiting.delete(fence);
        inFlight = fence;
        await fence.send();
        inFlight = undefined;
      }
    } catch (error) {
      lost(error);
    } finally {
      inFlight = undefined;
      draining = false;
    }
  }

  return {
    async observeThroughCommit(signal: AbortSignal) {
      signal.throwIfAborted();
      if (failed) throw unavailable;
      const marker = randomUUID();
      const expiresAt = performance.now() + fenceTimeoutMs;
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
        };
        const cancel = () => {
          if (waiting.delete(fence)) {
            cleanup();
            reject(signal.reason);
          }
        };
        const timeout = () => {
          const error = Error('D_ENTRY_AUTHORITY_FENCE_TIMEOUT');
          if (inFlight === fence) lost(error);
          else fence.fail(error);
        };
        let rejectWitness: ((error: unknown) => void) | undefined;
        const fence: CommitFence = {
          fail(error) {
            if (waiting.delete(fence)) {
              cleanup();
              reject(error);
            }
            rejectWitness?.(error);
          },
          async send() {
            try {
              signal.throwIfAborted();
              if (performance.now() >= expiresAt) {
                reject(Error('D_ENTRY_AUTHORITY_FENCE_TIMEOUT'));
                return;
              }
              const seen = new Promise<void>((observed, fail) => {
                witness = { marker, observed };
                rejectWitness = fail;
              });
              void seen.catch(() => {});
              try {
                // A distinct marker observes commits preceding this call. Keep
                // ownership until both the query and the notification settle,
                // even if its caller cancels after dispatch.
                await client.query('select pg_notify($1,$2)', [
                  ticketFenceChannel,
                  marker,
                ]);
                await seen;
              } catch (error) {
                lost(error);
                throw unavailable;
              }
              if (failed) throw unavailable;
              if (performance.now() >= expiresAt) {
                const error = Error('D_ENTRY_AUTHORITY_FENCE_TIMEOUT');
                lost(error);
                throw error;
              }
              signal.throwIfAborted();
              resolve();
            } catch (error) {
              reject(error);
            } finally {
              witness = undefined;
              cleanup();
            }
          },
        };
        const timer = setTimeout(timeout, fenceTimeoutMs).unref();
        signal.addEventListener('abort', cancel, { once: true });
        waiting.add(fence);
        void drainFences();
      });
    },
    async subscribe(
      listener: Subscription,
      signal: AbortSignal,
      setup?: AbortSignal,
    ) {
      signal.throwIfAborted();
      setup?.throwIfAborted();
      const cancel = () => listener.lost(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      let waiting: Disposable | undefined;
      try {
        if (setup) {
          // The process owns connect/LISTEN and joins the socket on shutdown.
          // A bounded scope can detach its candidate before LISTEN settles.
          await Promise.race([
            ready,
            new Promise<never>((_, reject) => {
              waiting = addAbortListener(setup, () => reject(setup.reason));
            }),
          ]);
          setup.throwIfAborted();
        } else await ready;
        signal.throwIfAborted();
        if (failed) throw unavailable;
        listeners.add(listener);
        return () => listeners.delete(listener);
      } finally {
        waiting?.[Symbol.dispose]();
        signal.removeEventListener('abort', cancel);
      }
    },
    get available() {
      return !failed;
    },
    close() {
      lost(Error('D_ENTRY_AUTHORITY_CLOSED'));
      return closeConnection();
    },
  };
}
type Feed = ReturnType<typeof createDEntryAuthorityFeed>;
const feeds = new Set<Feed>(); // Only connections to join at process shutdown.
let currentFeed: Feed | undefined;
function defaultFeed() {
  if (!currentFeed?.available) {
    const url = process.env.DATABASE_URL;
    if (!url) throw Error('DATABASE_URL is required');
    const feed: Feed = createDEntryAuthorityFeed(url, () => feeds.delete(feed));
    currentFeed = feed;
    feeds.add(feed);
  }
  return currentFeed;
}
/** Admission owns its subscription, while the process owns the PG socket.
 * A gap aborts every attached permit. A later request can use a fresh feed. */
export async function watchPersonVmEntryAdmission(
  personId: string,
  changed: () => void,
  signal: AbortSignal,
  source = defaultFeed(),
) {
  const lost = new AbortController();
  const detach = await source.subscribe(
    {
      changed(change) {
        if (
          change.table === 'person_virtual_machines' &&
          change.schema === '*' &&
          change.personId === personId
        )
          changed();
      },
      lost(error) {
        lost.abort(error);
      },
    },
    signal,
  );
  return {
    signal: lost.signal,
    async close() {
      detach();
    },
  };
}

/** The route cache shares the process listener. A schema with the VM trigger
 * supplies semantic hints. During migration overlap a raw person hint is
 * ambiguous and is passed through for conservative invalidation. */
export async function subscribeDEntryAccountRouteChanges(
  signal: AbortSignal,
  changed: (change: DEntryAuthorityChange) => void,
  lost: (error: unknown) => void,
  sql = getDatabase(),
  source?: Feed,
) {
  const row = await readAuthorityHintSchema(sql, signal, true);
  const feed = source ?? defaultFeed();
  const close = await feed.subscribe(
    {
      changed(change) {
        if (
          !signal.aborted &&
          (change.schema === row.schema ||
            (!row.scoped_vm && change.schema === '*'))
        )
          changed(change);
      },
      lost,
    },
    signal,
  );
  return { close, throughCommit: feed.observeThroughCommit };
}

async function readAuthorityHintSchema(
  sql: Sql,
  signal: AbortSignal,
  semanticVm: boolean,
) {
  signal.throwIfAborted();
  const [row] = semanticVm
    ? await sql<{ schema: string; scoped_vm: boolean }[]>`
        select current_schema() schema, exists (
          select 1 from pg_catalog.pg_trigger t
          where t.tgrelid=to_regclass(format('%I.person_virtual_machines', current_schema()))
            and t.tgname='allrice_d_entry_vm_route_changed'
            and t.tgfoid=to_regprocedure(format('%I.allrice_d_entry_authority_changed()', current_schema()))
            and t.tgtype=29 -- AFTER INSERT OR UPDATE OR DELETE FOR EACH ROW
            and t.tgnargs=0 and t.tgqual is null and not t.tgisinternal
            and t.tgenabled in ('O','A')
            and (t.tgattr=''::int2vector or array[
              'person_id','organization_id','vm_id','instance_id','lease_epoch','phase',
              'disk_retained','native_created','lease_owner','lease_expires_at',
              'egress_receipt','gateway_ports','holds','admission_state'
            ] <@ array(
              select a.attname::text from pg_catalog.pg_attribute a
              where a.attrelid=t.tgrelid and a.attnum=any(t.tgattr)
            ))
        ) scoped_vm`
    : await sql<{ schema: string; scoped_vm?: boolean }[]>`
        select current_schema() schema`;
  signal.throwIfAborted();
  if (!row?.schema) throw new DataAccessError('authorization_denied');
  return row;
}

export function matchesDEntryA2AuthorityHint(
  change: DEntryAuthorityChange,
  scope: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    employeeInstanceId: string;
    employeeId?: string | null;
  },
  accountTeam = false,
) {
  if (
    change.organizationId !== scope.organizationId ||
    (!accountTeam &&
      change.workspaceId &&
      change.workspaceId !== scope.workspaceId)
  )
    return false;
  switch (change.scopeKind) {
    case 'member':
      return change.subjectId === scope.personId;
    case 'instance':
      return accountTeam || change.subjectId === scope.employeeInstanceId;
    case 'assignment':
      // Some legacy callers have only an instance and prove the employee at
      // the sink. Conservatively dirty that workspace until they recheck.
      return (
        accountTeam ||
        !scope.employeeId ||
        change.subjectId === scope.employeeId
      );
    default:
      return true;
  }
}

async function lockCurrentDEntryLogins(
  tx: TransactionSql,
  logins: readonly { personId: string; loginSessionId: string }[],
) {
  const live = await tx<{ id: string }[]>`
      with people as materialized (
        select id from allrice_users
        where id=any(${[...new Set(logins.map((login) => login.personId))]}::uuid[]) and status='active'
        order by id for share
      )
      select s.id from unnest(
        ${logins.map((login) => login.loginSessionId)}::uuid[], ${logins.map((login) => login.personId)}::uuid[]
      ) principal(session_id,user_id)
      join people u on u.id=principal.user_id
      join allrice_sessions s on s.id=principal.session_id and s.user_id=u.id
      where s.revoked_at is null and s.expires_at>clock_timestamp()
      order by s.id for share of s`;
  return new Set(live.map(({ id }) => id));
}

/** Lock person and then session rows in the order used by account freeze. */
export async function publishCurrentDEntryLogins(
  logins: readonly { personId: string; loginSessionId: string }[],
  signal: AbortSignal,
  enqueue: (current: ReadonlySet<string>, check: () => void) => void,
) {
  if (!logins.length) return;
  await withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, publication) => {
      const current = await lockCurrentDEntryLogins(tx, logins);
      publication.publish(() => enqueue(current, publication.check));
    },
  );
}

export async function publishDEntrySidebarFrames(
  frames: readonly DEntrySidebarFrameTarget[],
  signal: AbortSignal,
  enqueue: (
    current: ReadonlySet<string>,
    proof: DEntrySidebarFrameProof,
    check: () => void,
  ) => void,
) {
  if (!frames.length) return;
  await withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, publication) => {
      const workspaces = await lockDEntrySidebarFrameScopes(tx, frames);
      const current = await lockCurrentDEntryLogins(tx, frames);
      const proof = await lockDEntrySidebarFrameTargets(
        tx,
        frames,
        current,
        workspaces,
      );
      publication.publish(() => enqueue(current, proof, publication.check));
    },
  );
}

/** Filter commit hints to the active resource. Callers still verify the full
 * authority before releasing data or adopting changes. */
export async function subscribeDEntryScopedChanges(
  identity: Pick<
    DEntryIdentity,
    'organizationId' | 'workspaceId' | 'personId' | 'employeeInstanceId'
  >,
  loginId: string | undefined,
  signal: AbortSignal,
  changed: (change?: DEntryAuthorityChange) => void,
  lost: (error: unknown) => void,
  threadId?: DEntryIdentity['threadId'],
  includeOfficialSkillChanges = false,
  accountTeam = false,
  setup?: AbortSignal,
  semanticVm = setup !== undefined,
  browser?: {
    browserId?: string;
    grantId: string;
    targetId: string;
    ignoreOfficialSkillGrants?: true;
    checkVm?: () => void;
  },
) {
  const row = semanticVm
    ? await withQueuedDatabaseRead(setup ?? signal, () =>
        readAuthorityHintSchema(getDatabase(), setup ?? signal, true),
      )
    : await readAuthorityHintSchema(getDatabase(), signal, false);
  const feed = defaultFeed();
  const close = await feed.subscribe(
    {
      changed(change) {
        if (signal.aborted) return;
        if (
          change.table === 'person_virtual_machines' &&
          change.schema === '*'
        ) {
          // Verified 0275 observers receive semantic changes on the scoped
          // channel. Keep the raw fence during migration overlap.
          if (
            (!semanticVm || !row.scoped_vm) &&
            change.personId === identity.personId
          ) {
            if (browser?.checkVm) browser.checkVm();
            else changed(change);
          }
          return;
        }
        if (change.schema !== row.schema) return;
        if (
          change.table === 'allrice_browser_workspaces' ||
          change.table === 'allrice_browser_control_grants' ||
          change.table === 'allrice_execution_targets'
        ) {
          const selected =
            change.table === 'allrice_browser_workspaces'
              ? browser?.browserId
              : change.table === 'allrice_browser_control_grants'
                ? browser?.grantId
                : browser?.targetId;
          if (selected && change.id === selected) changed(change);
          return;
        }
        if (change.table === 'allrice_d_entry_a2_revocation_freezes') {
          if (matchesDEntryA2AuthorityHint(change, identity, accountTeam))
            changed(change);
          return;
        }
        if (change.table === 'allrice_sessions') {
          if (change.id === loginId) changed(change);
          return;
        }
        if (change.table === 'allrice_users') {
          if (change.id === identity.personId) changed(change);
          return;
        }
        if (change.table === 'allrice_organizations') {
          if (change.id === identity.organizationId) changed(change);
          return;
        }
        if (
          change.organizationId &&
          change.organizationId !== identity.organizationId
        )
          return;
        if (change.personId && change.personId !== identity.personId) return;
        if (change.table === 'person_virtual_machines' && browser?.checkVm) {
          browser.checkVm();
          return;
        }
        if (change.table === dEntryTeamTaskPluginChange) {
          if (accountTeam) changed(change);
          return;
        }
        // A delegated read can depend on the lead as well as the selected
        // employee and recipient. Their workspaces are independently revocable.
        if (!accountTeam) {
          if (change.workspaceId && change.workspaceId !== identity.workspaceId)
            return;
          if (
            change.table === dEntryOfficialSkillChange &&
            (!includeOfficialSkillChanges ||
              (browser?.ignoreOfficialSkillGrants &&
                change.officialSkillGrantOnly) ||
              (change.id && change.id !== identity.employeeInstanceId))
          )
            return;
          if (
            change.table === 'allrice_chat_sessions' &&
            (includeOfficialSkillChanges
              ? !threadId || change.id !== threadId
              : threadId && change.id !== threadId)
          )
            return;
          if (
            (change.table === 'allrice_employee_instances' ||
              change.table === 'allrice_employee_content_sets') &&
            change.id !== identity.employeeInstanceId
          )
            return;
        }
        changed(change);
      },
      lost,
    },
    signal,
    setup,
  );
  return { close, throughCommit: feed.observeThroughCommit };
}

export function subscribeDEntrySkillChanges(
  identity: Pick<
    DEntryIdentity,
    | 'organizationId'
    | 'workspaceId'
    | 'personId'
    | 'employeeInstanceId'
    | 'threadId'
  >,
  loginId: string | undefined,
  signal: AbortSignal,
  changed: () => void,
  lost: (error: unknown) => void,
  setup = signal,
) {
  return subscribeDEntryScopedChanges(
    identity,
    loginId,
    signal,
    changed,
    lost,
    identity.threadId,
    true,
    false,
    setup,
  );
}

export async function closeDEntryAuthorityFeeds() {
  const results = await Promise.allSettled(
    [...feeds].map((feed) => feed.close()),
  );
  feeds.clear();
  currentFeed = undefined;
  const errors = results.flatMap((r) =>
    r.status === 'rejected' ? [r.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(errors, 'Authority connection close is unknown');
}
registerDatabaseCloseHook(closeDEntryAuthorityFeeds);

/** Host-only notification hint. The receiver still proves a committed archive
 * for its precise employee before taking any action on a native owner. */
export async function subscribeDEntryEmployeeArchive(
  scope: Pick<DEntryIdentity, 'organizationId' | 'personId'>,
  changed: (employeeInstanceId: string | null) => Promise<void>,
  signal: AbortSignal,
  rosterChanged?: () => void | Promise<void>,
  titleChanged?: () => void | Promise<void>,
) {
  const pending = new Set<Promise<void>>();
  let unsubscribe: (() => void) | undefined;
  let retry: NodeJS.Timeout | undefined;
  let closing = false;
  const stopped = () => closing || signal.aborted;
  const notify = (callback?: () => void | Promise<void>) => {
    if (callback) tracked(async () => callback());
  };
  function tracked(run: () => Promise<void>) {
    const operation = Promise.resolve().then(run);
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => {
        pending.delete(operation);
        recover();
      },
    );
  }
  function recover() {
    if (retry || stopped()) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (!stopped())
        tracked(async () => {
          await attach();
          if (!stopped()) {
            await rosterChanged?.();
            await changed(null); // Reconcile commits missed on the old feed.
          }
        });
    }, 2000);
    retry.unref();
  }
  async function attach() {
    const stop = await defaultFeed().subscribe(
      {
        changed(change) {
          if (stopped()) return;
          if (
            affectsRoster(change, scope) ||
            (change.organizationId === scope.organizationId &&
              (change.table === 'allrice_organization_industry_packs' ||
                (change.table === 'allrice_chat_sessions' &&
                  change.personId === scope.personId)))
          )
            notify(rosterChanged);
          if (
            change.table === 'allrice_employee_instances' &&
            change.organizationId === scope.organizationId &&
            change.personId === scope.personId &&
            change.id
          ) {
            const id = change.id;
            tracked(() => changed(id));
          }
        },
        sessionTitleChanged(change) {
          if (
            !stopped() &&
            change.organizationId === scope.organizationId &&
            change.personId === scope.personId
          )
            notify(titleChanged);
        },
        lost: recover,
      },
      signal,
    );
    unsubscribe?.();
    if (stopped()) stop();
    else unsubscribe = stop;
  }
  await attach();
  return async () => {
    closing = true;
    clearTimeout(retry);
    unsubscribe?.();
    await Promise.allSettled([...pending]);
  };
}

export async function confirmDEntryEmployeeArchive(
  identity: Omit<DEntryIdentity, 'threadId' | 'employeeVersionId'>,
  sql: Sql | TransactionSql = getDatabase(),
) {
  const [row] = await sql<{ archived: boolean }[]>`
    select exists (
      select 1 from allrice_employee_instances i
      join allrice_employee_instance_revisions r on r.instance_id=i.id
      where i.id=${identity.employeeInstanceId}
        and i.organization_id=${identity.organizationId}
        and i.workspace_id=${identity.workspaceId}
        and i.owner_id=${identity.personId}
        and r.revision > ${identity.employeeRevision}
        and r.operation='archive'
    ) as archived`;
  return row?.archived === true;
}

function affects(
  change: Change,
  context: RequestContext,
  identity: DEntryIdentity,
) {
  if (change.table === 'allrice_settings') return true; // Rollout or cutover.
  if (change.table === 'allrice_d_entry_a2_revocation_freezes')
    return matchesDEntryA2AuthorityHint(change, identity);
  if (change.table === 'allrice_users') return change.id === identity.personId;
  if (change.table === 'allrice_sessions')
    return change.id === context.sessionId;
  if (change.table === 'allrice_organizations')
    return change.id === identity.organizationId;
  if (change.table === 'allrice_workspaces')
    return change.id === identity.workspaceId;
  if (
    change.organizationId &&
    change.organizationId !== identity.organizationId
  )
    return false;
  if (change.workspaceId && change.workspaceId !== identity.workspaceId)
    return false;
  if (change.personId && change.personId !== identity.personId) return false;
  if (change.table === 'allrice_employee_instances')
    return change.id === identity.employeeInstanceId;
  if (change.table === 'allrice_chat_sessions')
    return change.id === identity.threadId;
  return true;
}

function affectsRoster(
  change: Change,
  identity: Pick<DEntryIdentity, 'organizationId' | 'personId'>,
) {
  const { table, id, organizationId, personId } = change;
  switch (table) {
    case 'allrice_settings': // Rollout or cutover.
      return true;
    case 'allrice_users':
      return id === identity.personId;
    case 'allrice_organizations':
      return id === identity.organizationId;
    case 'allrice_workspaces':
    case 'allrice_platform_employee_tenant_assignments':
    case 'allrice_employee_version_sources':
    case 'allrice_employees':
      return organizationId === identity.organizationId;
    case 'allrice_memberships':
    case 'allrice_employee_assignments':
    case 'allrice_employee_instances':
      // Whole VM rosters cover eligible sibling workspaces. Older writers may
      // publish only the workspace during a deployment overlap.
      return (
        organizationId === identity.organizationId &&
        (!personId || personId === identity.personId)
      );
    case 'allrice_platform_employee_revisions':
      // These rows are platform-wide. Their current sources are rechecked
      // with each affected roster because the change has no tenant column.
      return true;
    default:
      return false;
  }
}

export type DEntryAuthorityObservation = Readonly<{
  // A hint fences delivery synchronously. Only the caller's full check can
  // qualify the same subscription again.
  subscribe(invalidate: () => void): () => void;
  observeThroughCommit(signal: AbortSignal): Promise<void>;
}>;

/** The original ticket observer was closed, independent of current authority. */
export class DEntryTicketObserverClosed extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

export class DEntryAuthoritySetupCleanupUnknown extends AggregateError {
  constructor(error: unknown, cleanupError: unknown) {
    super([error, cleanupError], 'D entry authority cleanup unknown', {
      cause: error,
    });
  }
}

export type DEntryAuthoritySubscription = Readonly<{
  revoked: AbortSignal;
  readonly expiresAt: string;
  readonly observation?: DEntryAuthorityObservation;
  close(): Promise<void>;
}>;

export type DEntryPrincipalAuthoritySubscription = DEntryAuthoritySubscription &
  Readonly<{ assertCurrent(signal: AbortSignal): Promise<void> }>;

type ObservedAuthority = DEntryPrincipalAuthoritySubscription &
  Readonly<{
    assertObserved(signal: AbortSignal): Promise<void>;
    assertObservedNow(): void;
    assertTicketThread?: (signal: AbortSignal) => Promise<void>;
  }>;
type NativeRosterChecks = Readonly<{
  verifyRoster(signal: AbortSignal): Promise<void>;
  verifyBinding(signal: AbortSignal): Promise<void>;
}>;

/** LISTEN is ready and the callback registered BEFORE this authoritative read.
 * A commit during setup either aborts the registered subscription or is seen
 * by the recheck. Never uses RequestContext's old membership/createdAt as TTL. */
async function watchDEntryAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  signal: AbortSignal,
  access: 'native' | 'history' | 'identity',
  feed?: Feed,
  nativeChecks?: NativeRosterChecks,
  verifyRevision?: (signal: AbortSignal) => Promise<void>,
): Promise<ObservedAuthority> {
  const selection = (
    access === 'history'
      ? DEntrySelectionInputSchema.extend({ threadId: UuidSchema })
      : DEntrySelectionInputSchema
  ).parse(input);
  signal.throwIfAborted();
  const source = feed ?? defaultFeed();
  const abort = new AbortController();
  const lifecycle = createLinkedAbortSignal([signal, abort.signal]);
  const revoked = lifecycle.signal;
  let schema: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => unknown) | undefined;
  let stopped = false;
  let expiresAt = '';
  let checks = Promise.resolve();
  const observers = new Set<() => void>();
  const ticketThread = verifyRevision && expected.threadId;
  const invalidate = (error: unknown) => abort.abort(error);
  const recheck = async (roster: boolean) => {
    if (stopped) return;
    revoked.throwIfAborted();
    const identity =
      access === 'native'
        ? await requireDEntryNativeIdentity(context, selection)
        : await resolveDEntryIdentity(context, selection, 'history');
    if (
      access === 'history' &&
      (!identity.threadId ||
        (await getSessionExecutionGeneration(
          context,
          identity.workspaceId,
          identity.threadId,
        )) !== '4.0')
    )
      throw new DataAccessError('authorization_denied');
    const [session] = await getDatabase()<
      {
        schema: string;
        expires_at: Date;
      }[]
    >`select current_schema() as schema,s.expires_at
      from allrice_sessions s where s.id=${context.sessionId} and s.user_id=${identity.personId}
        and s.revoked_at is null and s.expires_at>clock_timestamp()`;
    if (!session || !sameDEntryIdentity(identity, expected))
      throw new DataAccessError('authorization_denied');
    schema = session.schema;
    await verifyRevision?.(revoked);
    if (roster) await nativeChecks?.verifyRoster(revoked);
    revoked.throwIfAborted();
    expiresAt = session.expires_at.toISOString();
    if (timer) clearTimeout(timer);
    // Actual session deadline, never session.created_at or an invented TTL.
    const deadline = session.expires_at.getTime();
    const expire = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        invalidate(new DataAccessError('authentication_required'));
      else {
        timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
        timer.unref();
      }
    };
    expire();
  };
  let authorityPending = false;
  let rosterPending = false;
  let unsettled = 0;
  const enqueue = (roster: boolean) => {
    if (stopped) return;
    rosterPending ||= roster;
    if (authorityPending) return;
    authorityPending = true;
    unsettled++;
    checks = checks
      .then(async () => {
        authorityPending = false;
        const recheckRoster = rosterPending;
        rosterPending = false;
        await recheck(recheckRoster);
      })
      .catch(async (error: unknown) => {
        if (
          !revoked.aborted &&
          context.sessionId &&
          error instanceof DataAccessError
        ) {
          const login = await readAccountDisabledLogin({
            loginSessionId: context.sessionId,
            personId: expected.personId,
          }).catch(() => undefined);
          if (login)
            return invalidate(new IdentityError('account_disabled', login));
        }
        invalidate(error);
      })
      .finally(() => {
        unsettled--;
      });
  };
  let bindingPending = false;
  const enqueueBinding = () => {
    if (!nativeChecks || stopped || bindingPending) return;
    bindingPending = true;
    unsettled++;
    checks = checks
      .then(async () => {
        bindingPending = false;
        if (stopped) return;
        revoked.throwIfAborted();
        await nativeChecks.verifyBinding(revoked);
        revoked.throwIfAborted();
      })
      .catch(invalidate)
      .finally(() => {
        unsettled--;
      });
  };
  const joinChecks = async () => {
    // A notification can append another real read while the preceding read is
    // settling. Join the whole chain, not only its first captured Promise.
    while (true) {
      const pending = checks;
      await pending;
      if (pending === checks) return;
    }
  };
  const close = async () => {
    try {
      stopped = true;
      detach?.();
      detach = undefined;
      observers.clear();
      if (timer) clearTimeout(timer);
      await joinChecks();
    } finally {
      if (timer) clearTimeout(timer); // A read already in flight may have armed it.
      lifecycle.dispose();
    }
  };
  try {
    detach = await source.subscribe(
      {
        changed(change) {
          if (
            change.table === 'person_virtual_machines' ||
            change.table === 'allrice_d_entry_account_hosts'
          ) {
            if (
              (change.schema === '*' || !schema || change.schema === schema) &&
              change.personId === expected.personId &&
              (!change.organizationId ||
                change.organizationId === expected.organizationId)
            ) {
              for (const observer of observers) observer();
              enqueueBinding();
            }
            return;
          }
          // NOTIFY is only a hint. Never grants/revokes authority from payload;
          // current SQL decides, including a permission change during setup.
          if (schema && change.schema !== schema) return;
          if (
            change.table === dEntryOfficialSkillChange ||
            change.table === 'allrice_personal_skill_bindings' ||
            change.table === 'allrice_personal_skill_installations' ||
            change.table === 'allrice_employee_dsh_skill_bindings' ||
            change.table === 'allrice_dsh_skills' ||
            change.table === 'allrice_platform_dsh_skills'
          )
            return;
          if (
            ticketThread &&
            change.table === 'allrice_chat_sessions' &&
            change.id === ticketThread &&
            affects(change, context, expected)
          ) {
            // This trigger names only authority fields, not title, pin or
            // native-root metadata. A restored thread needs a new ticket.
            invalidate(new DataAccessError('authorization_denied'));
            return;
          }
          const roster = !!nativeChecks && affectsRoster(change, expected);
          if (roster || affects(change, context, expected)) {
            for (const observer of observers) observer();
            enqueue(roster);
          }
        },
        lost: invalidate,
      },
      revoked,
    );
    enqueue(!!nativeChecks);
    await joinChecks();
    revoked.throwIfAborted();
    return {
      revoked,
      observation: {
        subscribe(invalidate) {
          revoked.throwIfAborted();
          if (stopped) throw new DataAccessError('authorization_denied');
          observers.add(invalidate);
          return () => observers.delete(invalidate);
        },
        observeThroughCommit(active) {
          return withLinkedAbortSignal([active, revoked], (current) =>
            source.observeThroughCommit(current),
          );
        },
      },
      ...(ticketThread && {
        async assertTicketThread(active: AbortSignal) {
          if (stopped) throw new DEntryTicketObserverClosed();
          await withLinkedAbortSignal([active, revoked], (current) =>
            source.observeThroughCommit(current),
          );
          if (stopped) throw new DEntryTicketObserverClosed();
        },
      }),
      get expiresAt() {
        return expiresAt;
      },
      async assertObserved(active: AbortSignal) {
        active.throwIfAborted();
        await joinChecks();
        active.throwIfAborted();
        revoked.throwIfAborted();
        if (stopped) throw new DataAccessError('authorization_denied');
      },
      assertObservedNow() {
        revoked.throwIfAborted();
        if (stopped || unsettled > 0)
          throw new DataAccessError('authorization_denied');
      },
      async assertCurrent(active: AbortSignal) {
        active.throwIfAborted();
        revoked.throwIfAborted();
        if (stopped) throw new DataAccessError('authorization_denied');
        enqueue(!!nativeChecks);
        await joinChecks();
        active.throwIfAborted();
        revoked.throwIfAborted();
        if (stopped) throw new DataAccessError('authorization_denied');
      },
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new DEntryAuthoritySetupCleanupUnknown(error, cleanupError);
    }
    throw error;
  }
}

/** VM-live eligibility retains the execute and published-4.0 verifier. */
export function watchDEntryNativeAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  signal: AbortSignal,
  feed?: Feed,
  verifyRevision?: (signal: AbortSignal) => Promise<void>,
): Promise<
  DEntryAuthoritySubscription & Pick<ObservedAuthority, 'assertTicketThread'>
> {
  return watchDEntryAuthority(
    context,
    input,
    expected,
    signal,
    'native',
    feed,
    undefined,
    verifyRevision,
  );
}

/** Whole VM roster joins the same current-login observation. Notification
 * coverage includes sibling employees/workspaces, not other chat threads. */
export function watchDEntryNativeRosterAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  signal: AbortSignal,
  nativeChecks: NativeRosterChecks,
  feed?: Feed,
) {
  return watchDEntryAuthority(
    context,
    input,
    expected,
    signal,
    'native',
    feed,
    nativeChecks,
  );
}

/** History-only current identity; close joins this subscription's reads, not
 * the shared feed, attachment ACL owner or any long-lived native job. */
export function watchDEntryHistoryAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  signal: AbortSignal,
  feed?: Feed,
): Promise<DEntryAuthoritySubscription> {
  return watchDEntryAuthority(
    context,
    input,
    expected,
    signal,
    'history',
    feed,
  );
}

/** Selected business identity only; no thread/4.0, resource or execute grant. */
export function watchDEntryIdentityAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  signal: AbortSignal,
  feed?: Feed,
): Promise<DEntryPrincipalAuthoritySubscription> {
  return watchDEntryAuthority(
    context,
    input,
    expected,
    signal,
    'identity',
    feed,
  );
}

/** Same original readers and notification queue; no added authorization source.
 * The trusted server caller fixes access, never a browser-supplied permission. */
export function watchDEntryPrincipalAuthority(
  context: RequestContext,
  input: unknown,
  expected: DEntryIdentity,
  access: 'history' | 'execute',
  signal: AbortSignal,
  feed?: Feed,
): Promise<DEntryPrincipalAuthoritySubscription> {
  return watchDEntryAuthority(
    context,
    input,
    expected,
    signal,
    access === 'execute' ? 'native' : 'history',
    feed,
  );
}
