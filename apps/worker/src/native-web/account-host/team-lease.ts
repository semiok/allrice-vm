import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { ServerResponse } from 'node:http';
import { AccountAuthorityLeaseBusy } from '../../d-entry/account-stream-authority.js';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostReader,
  createDEntryAccountReadBudget,
  getDatabase,
  isDEntryAccountReadConflict,
  readCurrentPersonVmWakeEmployee,
  subscribeDEntryScopedChanges,
  withDEntryAccountReadPublication,
} from '@allrice/database';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import { readTeamTaskPluginGrant } from '@allrice/database/team-task-plugin';
import {
  accountToolLeaseClock,
  accountToolLeaseContent,
  accountToolLeaseHeartbeatMs,
  accountToolLeaseMs,
  accountToolLeaseRefreshMs,
  accountTeamHistoryExclusionLimit,
  accountTeamReturnNoticeLimit,
  type AccountTeamHistoryExclusion,
  type AccountToolLeaseFrame,
  type TeamReturnNotice,
} from '../account-capabilities/team-lease-wire.js';
import type { AccountHostReverseCall } from './reverse-envelope.js';
import { readActiveDelegationState } from './sessions.js';
import { denied, type Entry } from './state.js';

const activeWindowMs = 30_000;
const watching = new WeakMap<
  Entry,
  Map<
    string,
    {
      touch(delegationTask?: string): void;
      historyChanged(): void;
      taskChanged(taskId?: string): void;
      stop: AbortController;
    }
  >
>();
const pendingReads = new WeakMap<Entry, Map<string, Promise<unknown>>>();

export async function readAccountToolLease<T>(
  entry: Entry,
  id: string,
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  signal.throwIfAborted();
  let reads = pendingReads.get(entry);
  if (!reads) pendingReads.set(entry, (reads = new Map()));
  const pending = reads;
  // The disconnected caller has already stopped waiting. Retry the new
  // request after the old pool operation releases this root's read slot.
  if (pending.has(id)) throw new AccountAuthorityLeaseBusy();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  void stopped.catch(() => {});
  try {
    const operation = read();
    pending.set(id, operation);
    const release = () => {
      if (pending.get(id) === operation) pending.delete(id);
    };
    void operation.then(release, release);
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const excludedHistory = new WeakMap<
  Entry,
  Map<string, { epoch: string; excluded: AccountTeamHistoryExclusion }>
>();

export function noteAccountTeamHistoryRevoked(
  entry: Entry,
  id: string,
  epoch: string,
  kind: 'subjects' | 'returns',
  reference: string,
) {
  if (entry.stop.signal.aborted) return;
  let history = excludedHistory.get(entry);
  if (!history) excludedHistory.set(entry, (history = new Map()));
  let current = history.get(id);
  if (current?.epoch !== epoch) {
    current = { epoch, excluded: { subjects: [], returns: [] } };
    history.set(id, current);
  }
  const excluded = current.excluded;
  const all = kind === 'subjects' ? 'allSubjects' : 'allReturns';
  if (excluded[all]) {
    const verified =
      kind === 'subjects' ? 'verifiedSubjects' : 'verifiedReturns';
    if (!excluded[verified]?.includes(reference)) return;
    excluded[verified] = excluded[verified].filter((id) => id !== reference);
  } else {
    if (excluded[kind].includes(reference)) return;
    if (excluded[kind].length >= accountTeamHistoryExclusionLimit) {
      excluded[kind] = [];
      excluded[all] = true;
    } else excluded[kind].push(reference);
  }
  watching.get(entry)?.get(id)?.historyChanged();
}

export function noteAccountTeamReturnVerified(
  entry: Entry,
  id: string,
  epoch: string,
  runId: string,
) {
  if (entry.stop.signal.aborted) return;
  const history = excludedHistory.get(entry)?.get(id);
  if (history?.epoch !== epoch || !history.excluded.allReturns) return;
  const verified = history.excluded.verifiedReturns ?? [];
  if (verified.includes(runId)) return;
  history.excluded.verifiedReturns = [runId, ...verified].slice(
    0,
    accountTeamHistoryExclusionLimit,
  );
  watching.get(entry)?.get(id)?.historyChanged();
}

export function noteAccountTeamRosterVerified(
  entry: Entry,
  id: string,
  epoch: string,
  verified: readonly string[],
) {
  if (entry.stop.signal.aborted) return;
  const history = excludedHistory.get(entry)?.get(id);
  if (history?.epoch !== epoch) return;
  const excluded = history.excluded;
  if (excluded.allSubjects) {
    const current = [...new Set(verified)]
      .sort()
      .slice(0, accountTeamHistoryExclusionLimit);
    if (
      current.length === excluded.verifiedSubjects?.length &&
      current.every((id, i) => id === excluded.verifiedSubjects?.[i])
    )
      return;
    excluded.verifiedSubjects = current;
  } else {
    const remaining = excluded.subjects.filter((id) => !verified.includes(id));
    if (remaining.length === excluded.subjects.length) return;
    excluded.subjects = remaining;
  }
  watching.get(entry)?.get(id)?.historyChanged();
}

// A2 reads already happen when the native Agent accepts work. They wake an
// idle observer without a new Guest request or idle authorization read loop.
export function touchAccountToolGrants(
  entry: Entry,
  id: string,
  delegationTask?: string,
) {
  watching.get(entry)?.get(id)?.touch(delegationTask);
}

export function notifyAccountToolGrantTaskWake(entry: Entry, taskId?: string) {
  for (const observer of watching.get(entry)?.values() ?? [])
    observer.taskChanged(taskId);
}

export async function streamAccountToolGrants(
  { entry, job, origin, id, receivedAt, verify }: AccountHostReverseCall,
  response: ServerResponse,
  active: AbortSignal,
) {
  const binding = origin?.binding;
  if (binding?.nativeSessionId !== id || binding.parentNativeSessionId !== null)
    throw denied();
  const stop = new AbortController();
  using signalLink = createLinkedAbortSignal([
    active,
    entry.stop.signal,
    stop.signal,
  ]);
  const signal = signalLink.signal;
  let revision = 0;
  let initialized = false;
  let wake: AbortController | undefined;
  let delegationTaskId: string | undefined;
  let activeUntil = performance.now() + activeWindowMs;
  let publishedUntil = 0;
  let peers = watching.get(entry);
  if (!peers) {
    peers = new Map();
    watching.set(entry, peers);
  }
  const observer = {
    stop,
    historyChanged() {
      activeUntil = performance.now() + activeWindowMs;
      changed();
    },
    taskChanged(taskId?: string) {
      if (!delegationTaskId || (taskId && taskId !== delegationTaskId)) return;
      activeUntil = Math.max(
        activeUntil,
        performance.now() + accountToolLeaseMs,
      );
      changed();
    },
    touch(delegationTask?: string) {
      const now = performance.now();
      if (delegationTask !== undefined) {
        delegationTaskId = delegationTask;
        changed();
      } else if (now >= activeUntil || publishedUntil === activeUntil) {
        changed();
      }
      activeUntil = now + activeWindowMs;
    },
  };
  peers.get(id)?.stop.abort();
  peers.set(id, observer);
  const send = (frame: string) => {
    signal.throwIfAborted();
    if (!response.write(frame))
      stop.abort(Error('D_ENTRY_ACCOUNT_TOOL_LEASE_BACKPRESSURE'));
    signal.throwIfAborted();
  };
  const changed = () => {
    // The notifications are account-wide hints. Re-read the exact root
    // before changing either grant, so other employees keep their proofs.
    revision++;
    wake?.abort();
  };
  let scoped:
    Awaited<ReturnType<typeof subscribeDEntryScopedChanges>> | undefined;
  const optionalProjection = (error: unknown): undefined => {
    if (isDEntryAccountReadConflict(error)) throw error;
    return undefined;
  };
  try {
    await readAccountToolLease(entry, id, signal, async () => {
      const subscription = await subscribeDEntryScopedChanges(
        binding,
        undefined,
        signal,
        changed,
        (error) => stop.abort(error),
        binding.threadId,
        false,
        true,
        undefined,
        true,
      );
      if (signal.aborted) subscription.close();
      else scoped = subscription;
      signal.throwIfAborted();
    });
    signal.throwIfAborted();
    response.writeHead(200, {
      'content-type': accountToolLeaseContent,
      'cache-control': 'no-store',
      [accountToolLeaseClock]: String(receivedAt),
    });
    response.flushHeaders();
    async function sleep(ms: number) {
      wake = new AbortController();
      using sleepingLink = createLinkedAbortSignal([signal, wake.signal]);
      const sleeping = sleepingLink.signal;
      try {
        await delay(ms, undefined, { signal: sleeping, ref: false });
      } catch (error) {
        if (!sleeping.aborted) throw error;
      } finally {
        wake = undefined;
      }
    }
    while (!signal.aborted) {
      const before = revision;
      const began = performance.now();
      if (began >= activeUntil) {
        send('{"type":"heartbeat"}\n');
        await sleep(accountToolLeaseHeartbeatMs);
        continue;
      }
      using currentLink = createLinkedAbortSignal([signal], {
        timeoutMs: accountToolLeaseMs,
      });
      const current = currentLink.signal;
      using budget = createDEntryAccountReadBudget(current);
      // Drain already-committed hints before taking any row locks. The
      // publication below still pins the Host, root, and grants through send.
      await scoped!.throughCommit(budget.signal);
      budget.remaining();
      if (before !== revision) continue;
      await withDEntryAccountReadPublication(
        getDatabase(),
        current,
        async (tx, { signal: locked, check, publish }) => {
          await assertDEntryAccountHostReader(
            tx,
            entry.host,
            job.jobId,
            locked,
          );
          // Pin the rows the A2 revokers lock before publishing a freeze:
          // employee instance, deployment, and organization membership.
          const employee = await readCurrentPersonVmWakeEmployee(
            tx,
            binding,
            binding.employeeInstanceId,
            'publication',
            locked,
          );
          if (employee?.workspaceId !== binding.workspaceId) throw denied();
          await assertDEntryA2WriteOpen(tx, binding, {
            pinRoot: true,
            signal: locked,
          });
          const delegation = await readActiveDelegationState(tx, binding);
          const delegated = delegation.taskId;
          check();
          const delegationActive = delegated !== undefined;
          const project = <T>(read: (source: typeof tx) => Promise<T>) =>
            tx
              .savepoint((source) => {
                check();
                return read(source);
              })
              .catch(optionalProjection);
          const team = await project((read) =>
            readTeamTaskPluginGrant(read, binding, true),
          );
          check();
          const subagent = delegationActive
            ? null
            : await project((read) =>
                readSubagentPluginGrant(read, binding, 'bounded', locked),
              );
          check();
          const returnSubagent = delegation.teamReturnOnly
            ? await project((read) =>
                readSubagentPluginGrant(read, binding, 'bounded', locked),
              )
            : undefined;
          check();
          // Cold clients recover legacy report origins in this opening
          // snapshot under the same Host pin used for their grants.
          const returnNotices = initialized
            ? undefined
            : await project(
                (read) => read<TeamReturnNotice[]>`
                    select request_id as "requestId", native_message_id as "messageId"
                    from allrice_d_entry_task_queue
                    where person_id=${binding.personId} and organization_id=${binding.organizationId}
                      and vm_id=${binding.vmId} and workspace_id=${binding.workspaceId}
                      and employee_instance_id=${binding.employeeInstanceId}
                      and thread_id=${binding.threadId}
                      and native_session_id=${binding.nativeSessionId}
                      and source='delegation' and input->>'teamReturnToLead'='true'
                      and native_message_id is not null
                      and request_id ~ '^[a-f0-9]{64}$'
                    order by position desc limit ${accountTeamReturnNoticeLimit + 1}`,
              );
          check();
          // An observer that stops refreshing must not leave a usable
          // positive proof beyond its last active window.
          const expiresAt = Math.min(began + accountToolLeaseMs, activeUntil);
          if (before !== revision || expiresAt <= performance.now()) return;
          const history = excludedHistory.get(entry)?.get(id);
          const frame = {
            type: 'snapshot',
            generation: entry.host.generation,
            binding: {
              nativeSessionId: binding.nativeSessionId,
              parentNativeSessionId: null,
              cwd: binding.cwd,
              preset: binding.preset,
            },
            expiresAt,
            team,
            subagent,
            ...(returnSubagent !== undefined && { returnSubagent }),
            ...(team &&
              history?.epoch === team && { teamHistory: history.excluded }),
            delegationActive,
            ...(returnNotices &&
              returnNotices.length <= accountTeamReturnNoticeLimit && {
                returnNotices,
              }),
          } satisfies AccountToolLeaseFrame;
          const bytes = JSON.stringify(frame) + '\n';
          if (entry.job !== job || entry.unpublished) throw denied();
          if (before !== revision || expiresAt <= performance.now()) return;
          publish(() => send(bytes));
          delegationTaskId = delegated;
          publishedUntil = expiresAt;
          initialized = true;
        },
        {
          budget,
          // Each transaction owns the root slot through driver settlement.
          // A busy Host then rechecks through its usual per-root reader
          // before spending the single restart.
          runTransaction: (start) =>
            readAccountToolLease(entry, id, budget.signal, start),
          waitForHost: verify,
        },
      );
      current.throwIfAborted();
      if (before !== revision) continue;
      await sleep(
        Math.max(0, began + accountToolLeaseRefreshMs - performance.now()),
      );
    }
  } finally {
    stop.abort();
    if (peers.get(id) === observer) peers.delete(id);
    scoped?.close();
    if (response.headersSent && !response.destroyed) response.end();
  }
}
