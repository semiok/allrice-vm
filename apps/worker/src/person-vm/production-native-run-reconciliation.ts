import { setTimeout as wait } from 'node:timers/promises';
import type { StoragePort } from '@allrice/contracts';
import { z } from 'zod';
import {
  isDEntryNativeRunJournalCurrent,
  isDEntryRetiredGoalJournalCurrent,
  assertDEntryNativeDeliveryRun,
  createDedicatedDatabase,
  getDatabase,
  DEntryNativeDeliveryClaimSchema,
  DEntryNativeDeliveryCaptureSchema,
  publishCapturedDEntryDelivery,
  ScienceCitationGateError,
  ScienceReviewBoardError,
  sweepDEntryNativeDeliveryReservations,
  type DEntryNativeRunCandidate,
  type DEntryNativeRunJournalOwner,
  listDEntryNativeRunCandidates,
  listDEntryRetiredGoalRunCandidates,
  publishDEntryNativeRunTerminal,
  withRetryableTransaction,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  PostgresPersonVmStore,
  withLinkedAbortSignal,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { NativeWebOwner } from '../native-web/owner.js';
import { warmPublishedOfficePreview } from '../office/published-preview.js';
import type { ProductionAccountModelOwner } from './production-account-model.js';
import { dEntryNativeRunJournalSelection } from './retained-native-run-reader.js';
import {
  createDeliveryScienceGateEvaluator,
  type DeliveryScienceGateEvaluator,
} from '../science/delivery-science-gate.js';

type JournalOwner = Pick<
  NativeWebOwner,
  | 'modelAdapterId'
  | 'nativeInstanceId'
  | 'readPersistedRunTerminalFor'
  | 'exchangeNativeDeliveryFor'
> &
  Partial<Pick<NativeWebOwner, 'nativeActivityRevision'>>;
export type NativeRunJournalOwners = {
  runJournalOwners(): readonly {
    owner: JournalOwner;
    receipt: { binding: PersonVmBinding };
    endpoint: {
      workspaceId: string;
      employeeInstanceId: string;
      employeeVersionId: string;
    };
    revoked: AbortSignal;
  }[];
};
function ownerScope(
  location: ReturnType<NativeRunJournalOwners['runJournalOwners']>[number],
) {
  const { binding } = location.receipt;
  return {
    organizationId: binding.organizationId,
    workspaceId: location.endpoint.workspaceId,
    personId: binding.personId,
    vmId: binding.vmId,
    vmInstanceId: binding.instanceId,
    leaseEpoch: binding.leaseEpoch,
    employeeInstanceId: location.endpoint.employeeInstanceId,
    employeeRelease: location.endpoint.employeeVersionId,
  };
}

const pendingDeliveries = z.array(DEntryNativeDeliveryClaimSchema).max(4);
const SETTLED_BLOCKED_TICKET_TTL_MS = 120_000;
const SETTLED_BLOCKED_TICKET_MAX = 256;

function pruneBlockedTickets(tickets: Map<string, number>, nowMs: number) {
  for (const [ticket, expiresAt] of tickets) {
    if (expiresAt <= nowMs) tickets.delete(ticket);
  }
  while (tickets.size > SETTLED_BLOCKED_TICKET_MAX) {
    const oldest = tickets.keys().next().value;
    if (oldest === undefined) break;
    tickets.delete(oldest);
  }
}

async function reconcileDeliveries(
  owner: JournalOwner,
  scope: DEntryNativeRunJournalOwner,
  storage: StoragePort,
  signal: AbortSignal,
  sql: ReturnType<typeof getDatabase>,
  scienceGate: DeliveryScienceGateEvaluator,
  settledBlockedTickets: Map<string, number>,
) {
  const offers = pendingDeliveries.parse(
    await owner.exchangeNativeDeliveryFor(
      { action: 'delivery-pending' },
      signal,
    ),
  );
  pruneBlockedTickets(settledBlockedTickets, Date.now());
  for (const offer of offers) {
    signal.throwIfAborted();
    if (settledBlockedTickets.has(offer.ticket)) continue;
    using budget = createLinkedAbortSignal([signal], { timeoutMs: 45_000 });
    const active = budget.signal;
    try {
      const { candidates } = await listDEntryNativeRunCandidates(
        scope,
        undefined,
        64,
        offer,
        sql,
      );
      const candidate = candidates
        .reverse()
        .find(
          ({ attempt, prompt, accountAttributed }) =>
            attempt.nativeInstanceId === owner.nativeInstanceId &&
            attempt.profile === owner.modelAdapterId &&
            (accountAttributed || prompt.adapterId === owner.modelAdapterId) &&
            attempt.sessionId === offer.sessionId &&
            attempt.turn === offer.turn &&
            attempt.cursor === offer.cursor &&
            attempt.attemptId === offer.attemptId &&
            attempt.leaseEpoch === scope.leaseEpoch &&
            attempt.vmInstanceId === scope.vmInstanceId,
        );
      if (!candidate) continue;
      await withRetryableTransaction(
        sql,
        (tx) => assertDEntryNativeDeliveryRun(tx, candidate, scope, active),
        { site: 'native-delivery.pre-read', signal: active },
      );
      active.throwIfAborted();
      const result = await owner.exchangeNativeDeliveryFor(
        { ...offer, action: 'delivery-read' },
        active,
      );
      active.throwIfAborted();
      const capture = DEntryNativeDeliveryCaptureSchema.parse(result);
      if (
        capture.ticket !== offer.ticket ||
        capture.sessionId !== offer.sessionId ||
        capture.turn !== offer.turn ||
        capture.callId !== offer.callId ||
        capture.callSequence !== offer.callSequence ||
        capture.cursor !== offer.cursor ||
        capture.attemptId !== offer.attemptId
      )
        continue;
      const published = await publishCapturedDEntryDelivery(
        candidate,
        capture,
        storage,
        (tx) => assertDEntryNativeDeliveryRun(tx, candidate, scope, active),
        active,
        sql,
        async (checking) => {
          if (
            (await owner.exchangeNativeDeliveryFor(
              { ...offer, action: 'delivery-live' },
              checking,
            )) !== true
          )
            throw new PersonVmError('LEASE_LOST');
        },
        {
          onPublished: ({ path, object }) =>
            warmPublishedOfficePreview(path, object, storage),
          evaluateScienceGate: ({
            candidate: currentCandidate,
            files,
            signal: evalSignal,
          }) =>
            scienceGate({
              candidate: currentCandidate,
              scope,
              files,
              sql,
              signal: evalSignal,
            }),
        },
      );
      if (published.outcome === 'blocked') {
        // Hard-blocked citations are persisted as private drafts + immutable
        // blocked receipts (deliverable_version_id IS NULL) and NEVER acked as
        // official deliverables. Immediately return a structured negative-ack
        // (delivery-reject) so Guest `present` fails fast with actionable
        // SCIENCE_CITATION_BLOCKED feedback instead of stalling for 60s.
        const blockedItems = published.blockedError.blockedCitations
          .slice(0, 10)
          .map((item) => {
            const detail = [
              item.status,
              ...item.reasons.slice(0, 3),
              ...(item.retractionNoticeDoi
                ? [`notice:${item.retractionNoticeDoi}`]
                : []),
            ].join(', ');
            return `${item.doi} (${detail})`;
          });
        const rejectMessage =
          `[SCIENCE_CITATION_BLOCKED] ${published.blockedError.message}` +
          (blockedItems.length > 0
            ? ` Blocked citations: ${blockedItems.join('; ')}.`
            : '') +
          ' Remove or replace the retracted/fabricated citation(s) before presenting again.';
        await owner.exchangeNativeDeliveryFor(
          {
            ...offer,
            action: 'delivery-reject',
            message: rejectMessage.slice(0, 1_800),
          },
          active,
        );
        settledBlockedTickets.set(
          offer.ticket,
          Date.now() + SETTLED_BLOCKED_TICKET_TTL_MS,
        );
        pruneBlockedTickets(settledBlockedTickets, Date.now());
        continue;
      }
      await owner.exchangeNativeDeliveryFor(
        { ...offer, action: 'delivery-ack' },
        active,
      );
    } catch (error) {
      const rejection =
        error instanceof ScienceReviewBoardError &&
        error.code === 'invalid_annotation_state'
          ? '修订清单无法匹配。请从当前会话最新版本重新生成批注草稿，核对 seriesId、parentVersionId 和 replacesFeedbackIds，再将一份修订产物和同目录 manifest.json 一起交付。'
          : error instanceof ScienceCitationGateError &&
              error.code === 'pack_not_enabled'
            ? '当前员工的材料科研能力已停用或变更，本次科研成果无法发布。请确认材料科研能力后重新交付。'
            : undefined;
      if (rejection) {
        // A deterministic rejection is safe to report. Never disclose whether a foreign ID exists.
        await owner
          .exchangeNativeDeliveryFor(
            { ...offer, action: 'delivery-reject', message: rejection },
            active,
          )
          .catch(() => {});
        continue;
      }
      // A lost response or a transient write retries the original in-memory
      // offer. No persisted journal or fresh pathname can recreate it.
    }
  }
}

/** Delivery traffic has its own short poll and one in-flight request per
 * owner. A slow terminal scan or a busy peer cannot hold another owner. */
export async function reconcileNativeDeliveries(
  startup: NativeRunJournalOwners,
  storage: StoragePort,
  signal: AbortSignal,
  options?: {
    readonly scienceGate?: DeliveryScienceGateEvaluator;
  },
) {
  if (signal.aborted) return;
  const scienceGate =
    options?.scienceGate ?? createDeliveryScienceGateEvaluator();
  const settledBlockedTickets = new Map<string, number>();
  const sql = createDedicatedDatabase(getDatabase(), {
    max: 4,
    lockTimeoutMs: 2_000,
    statementTimeoutMs: 5_000,
  });
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= sql.end({ timeout: 1 });
    void closed.catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  const active = new Map<JournalOwner, Map<string, Promise<void>>>();
  let sweeping: Promise<void> | undefined;
  let nextSweep = 0;
  try {
    while (!signal.aborted) {
      for (const location of startup.runJournalOwners()) {
        const { owner, revoked } = location;
        if (!owner.modelAdapterId || revoked.aborted) continue;
        const scope = ownerScope(location);
        const activeScopes =
          active.get(owner) ?? new Map<string, Promise<void>>();
        if (activeScopes.has(scope.employeeInstanceId)) continue;
        active.set(owner, activeScopes);
        activeScopes.set(
          scope.employeeInstanceId,
          withLinkedAbortSignal([signal, revoked], (current) =>
            reconcileDeliveries(
              owner,
              scope,
              storage,
              current,
              sql,
              scienceGate,
              settledBlockedTickets,
            ),
          )
            .catch(() => {})
            .finally(() => {
              activeScopes.delete(scope.employeeInstanceId);
              if (!activeScopes.size) active.delete(owner);
            }),
        );
      }
      if (!sweeping && Date.now() >= nextSweep) {
        nextSweep = Date.now() + 60_000;
        sweeping = sweepDEntryNativeDeliveryReservations(storage, signal, sql)
          .catch(() => {})
          .finally(() => {
            sweeping = undefined;
          });
      }
      await wait(2_000, undefined, { signal, ref: false });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', close);
    close();
    await Promise.allSettled([
      ...Array.from(active.values()).flatMap((scopes) => [...scopes.values()]),
      sweeping,
      closed,
    ]);
  }
}

async function reconcileRunTerminal(
  owner: JournalOwner,
  scope: DEntryNativeRunJournalOwner,
  candidate: DEntryNativeRunCandidate,
  signal: AbortSignal,
  sql: ReturnType<typeof getDatabase>,
) {
  const { attempt, prompt } = candidate;
  if (
    (!candidate.accountAttributed &&
      prompt.adapterId !== owner.modelAdapterId) ||
    attempt.profile !== owner.modelAdapterId ||
    attempt.nativeInstanceId !== owner.nativeInstanceId ||
    attempt.vmInstanceId !== scope.vmInstanceId ||
    attempt.leaseEpoch !== scope.leaseEpoch ||
    attempt.turn === null
  )
    return false;
  const end = await owner.readPersistedRunTerminalFor(
    dEntryNativeRunJournalSelection(candidate),
    async (reading) => {
      if (
        !(await isDEntryNativeRunJournalCurrent(
          candidate,
          scope,
          reading,
          undefined,
          sql,
        ))
      )
        throw new PersonVmError('LEASE_LOST');
    },
    signal,
  );
  return end
    ? publishDEntryNativeRunTerminal(
        candidate,
        end,
        signal,
        { owner: scope },
        sql,
      )
    : false;
}

/** Poll only the in-memory activity revision between scans. A slow proof
 * from one profile cannot delay a completed turn on another. Keep retrying
 * unresolved Runs even when the Guest has no more visible activity. */
export async function reconcileNativeRunTerminals(
  startup: NativeRunJournalOwners,
  signal: AbortSignal,
) {
  if (signal.aborted) return;
  let sql: ReturnType<typeof getDatabase> | undefined;
  type Scan = {
    after?: Parameters<typeof listDEntryNativeRunCandidates>[1];
    revision?: number | undefined;
    nextAt: number;
    inFlight: boolean;
  };
  const scans = new WeakMap<JournalOwner, Map<string, Scan>>();
  const pending = new Set<Promise<void>>();
  try {
    while (!signal.aborted) {
      for (const location of startup.runJournalOwners()) {
        const { owner, revoked } = location;
        if (!owner.modelAdapterId || signal.aborted || revoked.aborted)
          continue;
        const scope = ownerScope(location);
        const profiles = scans.get(owner) ?? new Map<string, Scan>();
        scans.set(owner, profiles);
        const scan: Scan = profiles.get(scope.employeeInstanceId) ?? {
          nextAt: 0,
          inFlight: false,
        };
        profiles.set(scope.employeeInstanceId, scan);
        const revision = owner.nativeActivityRevision?.();
        if (
          scan.inFlight ||
          (scan.revision === revision && Date.now() < scan.nextAt)
        )
          continue;
        scan.revision = revision;
        scan.inFlight = true;
        const observation = createLinkedAbortSignal([signal, revoked]);
        const active = observation.signal;
        const task = (async () => {
          scan.nextAt = Date.now() + 1_000;
          const database = (sql ??= createDedicatedDatabase(getDatabase(), {
            max: 4,
            lockTimeoutMs: 1_000,
            statementTimeoutMs: 2_000,
          }));
          const page = await listDEntryNativeRunCandidates(
            scope,
            scan.after,
            64,
            undefined,
            database,
          );
          for (const candidate of page.candidates) {
            if (active.aborted) break;
            try {
              await reconcileRunTerminal(
                owner,
                scope,
                candidate,
                active,
                database,
              );
            } catch {
              // Another positive journal read can still settle this Run.
            }
          }
          scan.after = page.next;
          const retry = page.candidates.length > 0 || page.next !== undefined;
          scan.nextAt = Date.now() + (retry ? 1_000 : 10_000);
        })()
          .catch(() => {
            // A transient PostgreSQL read gets a new attempt at the same cursor.
          })
          .finally(() => {
            observation.dispose();
            scan.inFlight = false;
            pending.delete(task);
          });
        pending.add(task);
      }
      await wait(250, undefined, { signal, ref: false });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    const closed = sql?.end({ timeout: 1 });
    await Promise.allSettled([...pending, closed]);
  }
}

/** The successor can read the same account's sealed disk. Only positive
 * retirement and a physical journal terminal can settle the original Run. */
export async function reconcileRetiredNativeGoalRuns(
  account: Pick<ProductionAccountModelOwner, 'currentModel'>,
  signal: AbortSignal,
) {
  let cursor: Awaited<
    ReturnType<typeof listDEntryRetiredGoalRunCandidates>
  >['next'];
  while (!signal.aborted) {
    const page = await listDEntryRetiredGoalRunCandidates(cursor).catch(
      () => null,
    );
    if (page) {
      cursor = page.next;
      for (const { candidate, owner } of page.candidates) {
        if (signal.aborted) break;
        try {
          using budget = createLinkedAbortSignal([signal], {
            timeoutMs: 5_000,
          });
          const deadline = budget.signal;
          const { key, guest } = await PostgresPersonVmStore.withDedicatedReads(
            () =>
              account.currentModel(
                {
                  organizationId: owner.organizationId,
                  personId: owner.personId,
                  vmId: owner.vmId,
                  instanceId: owner.vmInstanceId,
                  leaseEpoch: owner.leaseEpoch,
                },
                deadline,
              ),
          );
          if (!guest.readPersistedRunTerminalFor) continue;
          using observation = createLinkedAbortSignal([
            deadline,
            guest.revoked,
          ]);
          const active = observation.signal;
          const reader = { host: key, jobId: guest.nativeInstanceId };
          const end = await guest.readPersistedRunTerminalFor(
            dEntryNativeRunJournalSelection(candidate),
            async (reading) => {
              if (
                !(await isDEntryRetiredGoalJournalCurrent(
                  candidate,
                  owner,
                  reader,
                  reading,
                ))
              )
                throw new PersonVmError('LEASE_LOST');
            },
            active,
            true,
          );
          if (end)
            await publishDEntryNativeRunTerminal(candidate, end, active, {
              owner,
              retiredGoalReader: reader,
            });
        } catch {
          // The positive stop receipt remains available for the next scan.
        }
      }
    }
    await wait(10_000, undefined, { signal, ref: false }).catch(
      (error: unknown) => {
        if (!signal.aborted) throw error;
      },
    );
  }
}
