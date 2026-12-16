import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type postgres from 'postgres';
import { PersonVmError, type PersonVmBinding } from './contract.ts';
import { createLinkedAbortSignal } from './linked-abort-signal.ts';
import type {
  PersonVmAdmissionLease,
  PersonVmAdmissionParticipant,
} from './admission-contract.ts';
import { VmSqlSession, type PersonVmSqlFactory } from './store.ts';

export type AdmissionRound = {
  lease: PersonVmAdmissionLease;
  frozen: PersonVmAdmissionParticipant[];
  released: PersonVmAdmissionParticipant[];
  stop: 'none' | 'pending' | 'confirmed' | 'unknown';
  demand?: boolean;
};
export type AdmissionState = {
  sourceId: string;
  binding: PersonVmBinding;
  revoked: string | null;
  round: AdmissionRound | null;
  previous: AdmissionRound | null;
  history: AdmissionRound[];
  gateway: { revision: string; idleRevision: string };
  entry: { revision: string; idleRevision: string };
};
type AdmissionSql = {
  <T extends readonly (object | undefined)[] = postgres.Row[]>(
    template: TemplateStringsArray,
    ...parameters: readonly postgres.ParameterOrFragment<never>[]
  ): Promise<postgres.RowList<T>>;
  json: postgres.Sql['json'];
};
export type AdmissionBindingProjection = <Rows extends postgres.Row[]>(
  signal: AbortSignal,
  select: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
) => Promise<Rows> | undefined;
export type ObserveAdmissionLock = (
  waitingPid: number,
) => Promise<{ blockingPids: number[]; transactionAgeMs: number } | undefined>;
type PermitRelease<T> = {
  permitId: string;
  participant: PersonVmAdmissionParticipant;
  binding: PersonVmBinding;
  confirmTombstone(sql: AdmissionSql): Promise<T>;
};
export type AdmissionTransaction = {
  sql: AdmissionSql;
  row: Record<string, unknown>;
  state: AdmissionState;
  version: string;
  readonly revision: string;
  touch(participant?: PersonVmAdmissionParticipant, accepted?: boolean): void;
};
export const sameBinding = (a: PersonVmBinding, b: PersonVmBinding) =>
  a.personId === b.personId &&
  a.organizationId === b.organizationId &&
  a.vmId === b.vmId &&
  a.instanceId === b.instanceId &&
  a.leaseEpoch === b.leaseEpoch;
export const sameLease = (
  a: PersonVmAdmissionLease,
  b: PersonVmAdmissionLease,
) =>
  sameBinding(a.binding, b.binding) &&
  a.freezeId === b.freezeId &&
  a.version === b.version;
export const released = (round: AdmissionRound) =>
  round.released.length === 2 &&
  round.released.includes('gateway') &&
  round.released.includes('entry');
export function rowBinding(row: Record<string, unknown>): PersonVmBinding {
  if (!row.instance_id) throw new PersonVmError('RUNTIME_NOT_READY');
  return {
    personId: String(row.person_id),
    organizationId: String(row.organization_id),
    vmId: String(row.vm_id),
    instanceId: String(row.instance_id),
    leaseEpoch: Number(row.lease_epoch),
  };
}

/** Internal shared check for the producer and its service's ingress qualifier. */
export function checkAdmissionBinding(
  tx: Pick<AdmissionTransaction, 'row' | 'state'>,
  binding: PersonVmBinding,
) {
  if (!sameBinding(rowBinding(tx.row), binding))
    throw new PersonVmError('LEASE_LOST');
  if (tx.state.revoked) throw new PersonVmError('AUTHORIZATION_DENIED');
}

function readAdmissionState(
  row: Record<string, unknown>,
  binding: PersonVmBinding,
) {
  if (!('admission_state' in row)) throw new PersonVmError('PROVIDER_FAILED');
  const state = row.admission_state as AdmissionState;
  if (row.admission_version && !state.sourceId)
    throw new PersonVmError('PROVIDER_FAILED');
  const current = !!state.sourceId && sameBinding(state.binding, binding);
  if (
    !current &&
    state.round &&
    (!released(state.round) ||
      !['none', 'confirmed'].includes(state.round.stop))
  )
    throw new PersonVmError('LEASE_LOST');
  return { state, current };
}

/** Only this PG projection owns gate/permit facts. Local handles never count as authority. */
export class PostgresPersonVmAdmissionStore {
  private readonly mutations = new Map<string, Promise<void>>();

  constructor(
    private readonly openSql: PersonVmSqlFactory,
    private readonly projectBinding?: AdmissionBindingProjection,
    private readonly observeLock?: ObserveAdmissionLock,
  ) {}
  async assertNotRevoked(personId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = new VmSqlSession(this.openSql());
    try {
      const [row] = await session.query(
        () =>
          session.client`select admission_state from person_virtual_machines where person_id=${personId}`,
      );
      if (row?.admission_state?.revoked)
        throw new PersonVmError('AUTHORIZATION_DENIED');
      signal.throwIfAborted();
    } finally {
      await session.end();
    }
  }
  /** Read behind any already-running row writer, sharing the model's
   * physical pin. Initialization and rollover use the writer path. */
  async readBinding(personId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const select = `select person_id,organization_id,vm_id,instance_id,lease_epoch,
      phase,admission_state,admission_version,disk_retained,egress_receipt
      from person_virtual_machines where person_id=`;
    const projected = this.projectBinding?.(signal, (sql) => {
      // Simple Query has no bind parameters. A hex encoding carries the UUID
      // as data through one wire message, including when the value is invalid.
      const id = Buffer.from(personId, 'utf8').toString('hex');
      return sql.unsafe(
        `${select}pg_catalog.convert_from(pg_catalog.decode('${id}', 'hex'), 'UTF8')::uuid for share`,
      );
    });
    if (projected) return admissionBinding((await projected)[0], signal);
    const session = new VmSqlSession(this.openSql());
    try {
      const [row] = await session.query(() =>
        session.client.unsafe(`${select}$1 for share`, [personId]),
      );
      return admissionBinding(row, signal);
    } finally {
      await session.end();
    }
  }
  async transaction<T>(
    personId: string,
    signal: AbortSignal,
    work: (tx: AdmissionTransaction) => Promise<T>,
    allowDeleted = false,
    bounded = false,
    retryInitialRowLock?: () => Promise<void>,
    permit?: true | PermitRelease<T>,
  ): Promise<T> {
    const attempt = () =>
      this.transactionAttempt(
        personId,
        signal,
        work,
        allowDeleted,
        bounded,
        retryInitialRowLock !== undefined,
        permit === true ? undefined : permit,
      );
    const result = permit
      ? await this.inPermitQueue(personId, signal, attempt)
      : await attempt();
    if ('value' in result) return result.value;
    // A busy initial row was rolled back and joined before reauthorization.
    signal.throwIfAborted();
    await retryInitialRowLock!();
    return this.transaction(
      personId,
      signal,
      work,
      allowDeleted,
      bounded,
      undefined,
      permit,
    );
  }

  private async inPermitQueue<T>(
    personId: string,
    signal: AbortSignal,
    attempt: () => Promise<T>,
  ): Promise<T> {
    // person_id is the VM row key, including when the physical epoch changes.
    // Serialize permits before opening a client. Lifecycle transactions still
    // arbitrate in PG, so a committed freeze is visible even if its ACK stalls.
    const key = personId.toLowerCase();
    signal.throwIfAborted();
    const previous = this.mutations.get(key);
    let resolve!: () => void;
    const turn = new Promise<void>((done) => {
      resolve = done;
    });
    this.mutations.set(key, turn);
    const release = () => {
      resolve();
      if (this.mutations.get(key) === turn) this.mutations.delete(key);
    };
    let waiting = Boolean(previous);
    try {
      if (previous) {
        let cancelled: Disposable | undefined;
        try {
          await Promise.race([
            previous,
            new Promise<never>((_, reject) => {
              cancelled = addAbortListener(signal, () => reject(signal.reason));
            }),
          ]);
          waiting = false;
        } finally {
          cancelled?.[Symbol.dispose]();
        }
      }
      return await attempt();
    } finally {
      // Cancellation of a queued call cannot advance its successor past an
      // already-running transaction.
      if (waiting) void previous!.then(release);
      else release();
    }
  }

  private async transactionAttempt<T>(
    personId: string,
    signal: AbortSignal,
    work: (tx: AdmissionTransaction) => Promise<T>,
    allowDeleted: boolean,
    bounded: boolean,
    retryInitialRowLock: boolean,
    permitRelease?: PermitRelease<T>,
  ): Promise<{ value: T } | { retry: true }> {
    signal.throwIfAborted();
    const session = new VmSqlSession(this.openSql(), retryInitialRowLock);
    let rollbackNeeded = false;
    let acquiringVmRow = false;
    let startedAt = 0;
    let waitingAt = 0;
    let waitingPid: number | undefined;
    let observed: Awaited<ReturnType<ObserveAdmissionLock>>;
    let lockSample: ReturnType<typeof setTimeout> | undefined;
    const report = (stage: 'first-lock-timeout' | 'first-lock-observed') => {
      if (!permitRelease) return;
      const { permitId, participant, binding } = permitRelease;
      console.warn('[person-vm.admission-release] VM row lock', {
        stage,
        permitPhase: 'release',
        permitId,
        participant,
        vmId: binding.vmId,
        leaseEpoch: binding.leaseEpoch,
        waitingPid,
        blockingPids: observed?.blockingPids ?? null,
        lockWaitMs: Math.round(performance.now() - waitingAt),
        transactionAgeMs:
          stage === 'first-lock-observed' && observed
            ? observed.transactionAgeMs
            : Math.round(performance.now() - startedAt),
      });
    };
    // One NEW max1 client owns this transaction. Every step goes through the
    // same fail-stop guard; postgres.begin's hidden post-close rollback is not used.
    const sql: AdmissionSql = Object.assign(
      <T extends readonly (object | undefined)[] = postgres.Row[]>(
        template: TemplateStringsArray,
        ...parameters: readonly postgres.ParameterOrFragment<never>[]
      ) => session.query(() => session.client<T>(template, ...parameters)),
      { json: session.client.json },
    );
    try {
      // Set session GUCs before BEGIN so they survive a statement error.
      // pg_settings provides the actual limits in ms, including role and URL
      // defaults. PG 17 disables the idle timer if it is >= the lifetime.
      const limits = await sql`with limits(name, cap_ms) as (
        values ('transaction_timeout', 5000),
          ('idle_in_transaction_session_timeout', 1000),
          ('lock_timeout', ${bounded ? 250 : 2_000}::int),
          ('statement_timeout', ${bounded ? 2_000 : 3_000}::int)
      ), capped as materialized (
        select name, least(nullif(setting::int, 0), cap_ms) as ms
        from pg_catalog.pg_settings join limits using (name)
      ), lifetime as (
        select ms from capped where name='transaction_timeout' and ms > 1
      )
      select pg_catalog.set_config(capped.name, (case
        when capped.name='idle_in_transaction_session_timeout'
          then least(capped.ms, lifetime.ms - 1)
        else capped.ms end)::text, false)
      from capped cross join lifetime`;
      if (limits.length !== 4)
        throw new Error('VM_ADMISSION_TIMEOUTS_UNAVAILABLE');
      signal.throwIfAborted();
      startedAt = performance.now();
      const begin = await session.query(() => session.client.unsafe('begin'));
      rollbackNeeded = true;
      signal.throwIfAborted();
      acquiringVmRow = true;
      waitingAt = performance.now();
      waitingPid = begin.state.pid;
      const observe = this.observeLock;
      if (permitRelease && observe && waitingPid) {
        const pid = waitingPid;
        // No diagnostic dependency in the transaction. The observer owns a
        // separate, bounded diagnostic pool and never locks application rows.
        lockSample = setTimeout(() => {
          void Promise.resolve()
            .then(() => observe(pid))
            .then((sample) => {
              observed = sample;
              if (sample?.blockingPids.length && acquiringVmRow)
                report('first-lock-observed');
            })
            .catch(() => {});
        }, 50).unref();
      }
      const [row] =
        await sql`select * from person_virtual_machines where person_id=${personId} for update`;
      acquiringVmRow = false;
      clearTimeout(lockSample);
      if (!row || (row.phase === 'deleted' && !allowDeleted))
        throw new PersonVmError('NOT_FOUND');
      // A purged VM keeps the parent row and its old admission metadata.
      // Check absence under the same row lock without projecting an instance.
      const value =
        allowDeleted &&
        row.phase === 'deleted' &&
        !row.instance_id &&
        permitRelease
          ? await permitRelease.confirmTombstone(sql)
          : await this.mutateLockedRow(sql, row, signal, work);
      const committed = await session.query(() => {
        signal.throwIfAborted();
        // Once COMMIT is sent, the same operation must never be replayed here.
        // If its outcome is unknown, close the dedicated connection.
        rollbackNeeded = false;
        return session.client.unsafe('commit');
      });
      if (committed.command !== 'COMMIT')
        throw new Error('VM_ADMISSION_COMMIT_NOT_CONFIRMED');
      return { value };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      clearTimeout(lockSample);
      if (acquiringVmRow && code === '55P03') report('first-lock-timeout');
      if (
        rollbackNeeded &&
        !session.connectionFailure &&
        code !== '25P03' && // idle-in-transaction termination
        code !== '25P04' // transaction timeout termination
      ) {
        try {
          const rolledBack = await session.query(() =>
            session.client.unsafe('rollback'),
          );
          if (rolledBack.command !== 'ROLLBACK')
            throw Error('VM_ADMISSION_ROLLBACK_NOT_CONFIRMED');
        } catch (rollback) {
          throw new AggregateError(
            [error, rollback],
            'VM_ADMISSION_ROLLBACK_FAILED',
            { cause: error },
          );
        }
      }
      if (
        !retryInitialRowLock ||
        !rollbackNeeded ||
        !acquiringVmRow ||
        session.connectionFailure ||
        code !== '55P03'
      ) {
        if (bounded && code === '55P03')
          throw new PersonVmError('LEASE_CONFLICT', { cause: error });
        throw error;
      }
    } finally {
      await session.end();
    }
    return { retry: true };
  }

  /** Join the caller's bounded authority transaction in VM -> permit order. */
  async withLockedVm<T>(
    sql: postgres.TransactionSql,
    personId: string,
    signal: AbortSignal,
    work: (tx: AdmissionTransaction) => Promise<T>,
  ) {
    signal.throwIfAborted();
    const [row] = await sql`select * from person_virtual_machines
      where person_id=${personId} for update nowait`;
    if (!row || row.phase === 'deleted') throw new PersonVmError('LEASE_LOST');
    return this.mutateLockedRow(sql, row, signal, work);
  }

  private async mutateLockedRow<T>(
    sql: AdmissionSql,
    row: Record<string, unknown>,
    signal: AbortSignal,
    work: (tx: AdmissionTransaction) => Promise<T>,
  ) {
    const binding = rowBinding(row);
    const { state: prior, current } = readAdmissionState(row, binding);
    let state = prior;
    let version = row.admission_version as string | null;
    let dirty = false;
    if (!current) {
      state = {
        sourceId: randomUUID(),
        binding,
        revoked: state.revoked ?? null,
        previous: state.round ?? state.previous ?? null,
        history: [
          ...(state.history ?? []),
          ...(state.round && state.previous ? [state.previous] : []),
        ],
        round: null,
        gateway: { revision: '0', idleRevision: '0' },
        entry: { revision: '0', idleRevision: '0' },
      };
      version = randomUUID();
      dirty = true;
    }
    state.history ??= [];
    const tx: AdmissionTransaction = {
      sql,
      row,
      state,
      version: version!,
      get revision() {
        return String(
          BigInt(String(row.admission_revision)) +
            (dirty || tx.version !== version ? 1n : 0n),
        );
      },
      touch: (participant, accepted = false) => {
        dirty = true;
        if (participant) {
          const cursor = state[participant];
          cursor.revision = String(BigInt(cursor.revision) + 1n);
          if (accepted)
            cursor.idleRevision = String(BigInt(cursor.idleRevision) + 1n);
        }
      },
    };
    const value = await work(tx);
    signal.throwIfAborted();
    if (dirty || tx.version !== version)
      await sql`update person_virtual_machines set admission_version=${tx.version},
          admission_state=${sql.json(state as unknown as postgres.JSONValue)},admission_revision=admission_revision+1
          where person_id=${binding.personId}`;
    return value;
  }

  async counts(
    tx: AdmissionTransaction,
    participant: PersonVmAdmissionParticipant,
  ) {
    const rows =
      await tx.sql`select disposition,count(*)::int as count from person_vm_admission_permits
      where person_id=${tx.state.binding.personId} and participant=${participant}
      group by disposition`;
    const counts = { active: 0, queued: 0, deferred: 0 };
    for (const row of rows)
      counts[row.disposition as keyof typeof counts] = Number(row.count);
    return counts;
  }

  /** Own one listener client. Unexpected close is a gap, never transparent recovery.
   * Notifications are hints; the consumer performs a fresh authoritative read. */
  async listen(personId: string, changed: () => void, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = new VmSqlSession(this.openSql());
    let closing: Promise<void> | undefined;
    let listener: Awaited<ReturnType<postgres.Sql['listen']>> | undefined;
    const gap = new AbortController();
    const subscription = createLinkedAbortSignal([session.signal, gap.signal]);
    let connections = 0;
    const changedIfOpen = () => {
      if (!closing) changed();
    };
    const lost = changedIfOpen;
    session.signal.addEventListener('abort', lost, { once: true });
    const close = () =>
      (closing ??= (async () => {
        session.signal.removeEventListener('abort', lost);
        // unlisten issues SQL on the owned notification connection. Join it
        // before ending that connection; preserve the first cleanup failure.
        let failure: unknown;
        try {
          await listener?.unlisten();
        } catch (error) {
          failure = error;
        }
        try {
          await session.end();
        } catch (error) {
          failure ??= error;
        } finally {
          subscription.dispose();
        }
        if (failure) throw failure;
      })());
    try {
      await session.query(() => session.client`select 1`); // Real owner liveness, separate from LISTEN hints.
      listener = await session.query(() =>
        session.client.listen(
          'allrice_person_vm_admission',
          (id) => {
            if (id === personId) changedIfOpen();
          },
          () => {
            if (++connections > 1) {
              gap.abort(new PersonVmError('LEASE_LOST'));
              changedIfOpen();
            }
          },
        ),
      );
      signal.throwIfAborted();
      if (session.signal.aborted) throw session.signal.reason;
      return { signal: subscription.signal, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
}

function admissionBinding(row: postgres.Row | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!row || row.phase === 'deleted') throw new PersonVmError('NOT_FOUND');
  return { row, ...readAdmissionState(row, rowBinding(row)) };
}
