import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { z as Zod } from 'zod';
import type { readAccountGuestTeamGrantReceipt } from './guest-control.js';
import { matchesNativeRequest } from './native-proof.js';
import type { TeamHistoryReturnProof } from './team-history.js';
import {
  accountSubagentGrantRevoked,
  accountToolLeaseClock,
  accountToolLeaseContent,
  accountToolLeaseFrameLimit,
  accountToolLeaseFrameSchema,
  accountToolLeaseHeartbeatMs,
  accountToolLeaseInitialMs,
  accountToolLeaseMs,
  type AccountTeamHistoryExclusion,
  type AccountToolGrantKind,
  type AccountToolLeaseBinding,
  type TeamReturnNotice,
} from './team-lease-wire.js';

type Grant = Readonly<{
  epoch: string | null;
  blocked: boolean;
  teamHistory?: AccountTeamHistoryExclusion;
  teamAvailable?: boolean;
  retainedHistory?: true;
  signal: AbortSignal;
  revocation?: AbortSignal;
  mounting?: () => boolean;
}>;
export type AccountToolLeaseQuery =
  AccountToolGrantKind | 'team-last-history' | 'return-subagent';
export type ReadAccountToolLease = (
  agent: Agent,
  grant: AccountToolLeaseQuery,
) => Grant | undefined;

export function createAccountDelegationToolFence() {
  const pending = new Map<
    string,
    ({ scopeId: string; requestId: string } | { messageId: string }) & {
      teamReturn?: TeamHistoryReturnProof;
    }
  >();
  const delegatedTurns = new WeakMap<
    Agent,
    { turn: number; notice: UserMessage; teamReturn?: TeamHistoryReturnProof }
  >();

  function pendingInput(agent: Agent, message: UserMessage) {
    const dispatch = pending.get(agent.id);
    return dispatch &&
      ('messageId' in dispatch
        ? message.id === dispatch.messageId
        : matchesNativeRequest(message.source, dispatch))
      ? dispatch
      : undefined;
  }

  function take(
    agent: Agent,
    message: UserMessage,
    action: 'claim' | 'discard',
  ) {
    const dispatch = pendingInput(agent, message);
    if (!dispatch) return;
    // Native recovery first removes, then reinserts the exact retained message.
    if ('messageId' in dispatch && action !== 'claim') return;
    pending.delete(agent.id);
    return dispatch;
  }

  return {
    pendingInput(agent: Agent, message: UserMessage) {
      return pendingInput(agent, message) !== undefined;
    },
    failClaim(agent: Agent, turn: number) {
      const current = delegatedTurns.get(agent);
      if (current?.turn !== turn) return;
      // RC.4 can return a failed claim to the native inbox before agent/error.
      // Retire this exact input so a later wake cannot execute it again.
      if (
        agent.inbox.nextTurn.some(({ id }) => id === current.notice.id) ||
        agent.inbox.nextStep.some(({ id }) => id === current.notice.id)
      )
        agent.inbox.remove(current.notice.id);
    },
    prepare(
      id: string,
      scopeId: string,
      requestId: string,
      teamReturn?: TeamHistoryReturnProof,
    ) {
      pending.set(id, { scopeId, requestId, teamReturn });
    },
    recover(
      id: string,
      messageId: string,
      teamReturn?: TeamHistoryReturnProof,
    ) {
      const recovery = { messageId, teamReturn };
      pending.set(id, recovery);
      return () => {
        if (pending.get(id) === recovery) pending.delete(id);
      };
    },
    claimed(agent: Agent, message: UserMessage, turn: number) {
      const delegated = take(agent, message, 'claim');
      if (delegated)
        delegatedTurns.set(agent, {
          turn,
          notice: message,
          teamReturn: delegated.teamReturn,
        });
      else if (delegatedTurns.get(agent)?.turn !== turn)
        delegatedTurns.delete(agent);
    },
    discarded(agent: Agent, message: UserMessage) {
      take(agent, message, 'discard');
    },
    finished(agent: Agent, turn: number) {
      if (delegatedTurns.get(agent)?.turn === turn)
        delegatedTurns.delete(agent);
    },
    blocks(agent: Agent) {
      return delegatedTurns.has(agent);
    },
    matchesReturn(agent: Agent, messageId: string, turn: number) {
      const current = delegatedTurns.get(agent);
      return (
        current?.teamReturn !== undefined &&
        current.turn === turn &&
        current.notice.id === messageId
      );
    },
    returnHistory(agent: Agent) {
      const current = delegatedTurns.get(agent);
      if (current?.teamReturn) {
        const { teamEpoch, ...entry } = current.teamReturn;
        return {
          claims: { teamEpoch, teamReturns: [entry] },
          notice: current.notice,
        };
      }
    },
  };
}

type Snapshot = {
  grant: Grant;
  stop: AbortController;
  expiresAt: number;
  timer: NodeJS.Timeout;
};

export const accountToolLeaseUnconfirmed =
  'D_ENTRY_ACCOUNT_TOOL_LEASE_UNCONFIRMED';

export class AccountToolLeaseUnconfirmedError extends Error {
  readonly code = accountToolLeaseUnconfirmed;

  constructor() {
    super(
      'Account tool authorization could not be confirmed within the bounded wait. Retry once the Host connection recovers.',
    );
    this.name = 'AccountToolLeaseUnconfirmedError';
  }
}

/** Join the exact Agent's lease before admitting work to native ToolStep. */
export async function prepareAccountTeamTools(
  leases: Pick<ReturnType<typeof createAccountToolLeases>, 'watch' | 'ready'>,
  agent: Agent,
  signal: AbortSignal,
  requireUnblocked = true,
) {
  leases.watch(agent);
  await leases.ready(agent, signal, requireUnblocked);
  signal.throwIfAborted();
}

export function createAccountToolLeases(input: {
  lifetime: AbortSignal;
  generation: string;
  z: typeof Zod;
  open(id: string, signal: AbortSignal): Promise<Response>;
  matches(agent: Agent, binding: AccountToolLeaseBinding): boolean;
  teamChanged(agent: Agent): Promise<void> | void;
}) {
  const schema = accountToolLeaseFrameSchema(input.z);
  const roots = new Map<
    Agent,
    {
      stop: AbortController;
      changed: AbortController;
      readyThrough: Record<AccountToolGrantKind, number>;
      delegationActive: boolean;
      terminal: boolean;
      waiters: number;
      transientFailures: number;
      mounting?: Promise<void>;
      reconnect?: { stop: AbortController; idle: boolean };
      binding?: AccountToolLeaseBinding;
      returnNotices?: TeamReturnNotice[];
      lastTeamHistory?: {
        binding: AccountToolLeaseBinding;
        epoch: string;
        history: AccountTeamHistoryExclusion | undefined;
      };
      teamReadRevision: number;
      teamShortRead?: {
        revision: number;
        expiresAt?: number;
        epoch?: string | null;
        available?: boolean;
        forExecution?: true;
      };
      subagentAuthority?: { epoch: string | null; stop: AbortController };
      returnSubagent?: Snapshot;
      grants: Partial<Record<AccountToolGrantKind, Snapshot>>;
    }
  >();
  type Root = NonNullable<ReturnType<typeof roots.get>>;
  const kinds = ['team', 'subagent'] as const;
  const lost = () => Error('D_ENTRY_ACCOUNT_TOOL_LEASE_LOST');
  const observers = new Set<Promise<void>>();

  function isReady(root: Root, requireUnblocked: boolean) {
    const now = performance.now();
    return (
      !root.mounting &&
      (!requireUnblocked || !root.delegationActive) &&
      root.readyThrough.team > now &&
      root.readyThrough.subagent > now
    );
  }

  function wake(root: Root) {
    const current = root.changed;
    root.changed = new AbortController();
    current.abort();
  }

  function invalidateReturnSubagent(root: Root) {
    const current = root.returnSubagent;
    if (!current) return;
    root.returnSubagent = undefined;
    clearTimeout(current.timer);
    current.stop.abort(lost());
  }

  function invalidate(root: Root, kind: AccountToolGrantKind) {
    root.readyThrough[kind] = 0;
    if (kind === 'subagent') invalidateReturnSubagent(root);
    const current = root.grants[kind];
    if (!current) return;
    delete root.grants[kind];
    clearTimeout(current.timer);
    current.stop.abort(lost());
  }

  function read(agent: Agent, kind: AccountToolLeaseQuery): Grant | undefined {
    const root = roots.get(agent);
    if (!root || root.stop.signal.aborted || input.lifetime.aborted) return;
    if (kind === 'team-last-history') {
      if (
        root.terminal ||
        !root.lastTeamHistory ||
        !input.matches(agent, root.lastTeamHistory.binding)
      )
        return;
      return {
        epoch: root.lastTeamHistory.epoch,
        blocked: false,
        teamHistory: root.lastTeamHistory.history,
        retainedHistory: true,
        signal: root.stop.signal,
      };
    }
    if (kind === 'return-subagent') {
      const current = root.returnSubagent;
      if (!current) return;
      if (
        performance.now() >= current.expiresAt ||
        !root.binding ||
        !input.matches(agent, root.binding)
      ) {
        invalidateReturnSubagent(root);
        return;
      }
      return current.grant;
    }
    const current = root.grants[kind];
    if (!current) return;
    if (
      performance.now() >= current.expiresAt ||
      !root.binding ||
      !input.matches(agent, root.binding)
    ) {
      invalidate(root, kind);
      return;
    }
    return current.grant;
  }

  function mountTeam(agent: Agent, root: Root) {
    if (root.mounting) return;
    const grant = read(agent, 'team');
    const mounting = input.teamChanged(agent);
    if (!mounting) return;
    root.mounting = mounting;
    const settled = (failed: boolean) => {
      if (roots.get(agent) !== root || root.mounting !== mounting) return;
      root.mounting = undefined;
      const current = read(agent, 'team');
      if (failed && current === grant) {
        invalidate(root, 'team');
        root.readyThrough.team = 0;
      }
      // A replacement proof must complete its own mount before ready().
      try {
        if (current !== grant && (!failed || current !== undefined))
          mountTeam(agent, root);
      } finally {
        wake(root);
      }
    };
    void mounting.then(
      () => settled(false),
      () => settled(true),
    );
  }

  async function observe(agent: Agent, root: Root, lifetime: AbortSignal) {
    const connection = new AbortController();
    const signal = AbortSignal.any([lifetime, connection.signal]);
    const openedAt = performance.now();
    let timeout: NodeJS.Timeout | undefined;
    function armTimeout(waitMs: number) {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(() => connection.abort(lost()), waitMs).unref();
    }
    armTimeout(accountToolLeaseInitialMs);
    try {
      const response = await input.open(agent.id, signal);
      if (
        !response.ok ||
        !response.body ||
        response.headers.get('content-type') !== accountToolLeaseContent
      ) {
        await response.body?.cancel().catch(() => {});
        return response.status !== 403 && response.status !== 404;
      }
      const clockHeader = response.headers.get(accountToolLeaseClock);
      const clock = Number(clockHeader);
      if (!clockHeader || !Number.isFinite(clock) || clock < 0) throw lost();
      // The server generated its clock value after we opened the request.
      // Mapping it to local request start charges all handshake time against
      // freshness. A queued or delayed frame cannot renew an expired proof.
      const toLocal = (remote: number) => openedAt + (remote - clock);
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      try {
        for (;;) {
          const chunk = await reader.read();
          signal.throwIfAborted();
          if (chunk.done) return true;
          pending += decoder.decode(chunk.value, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop()!;
          if (pending.length > accountToolLeaseFrameLimit) throw lost();
          for (const line of lines) {
            if (!line || line.length > accountToolLeaseFrameLimit) throw lost();
            const frame = schema.parse(JSON.parse(line));
            armTimeout(accountToolLeaseHeartbeatMs + accountToolLeaseMs);
            if (frame.type === 'heartbeat') continue;
            const expiresAt = toLocal(frame.expiresAt);
            if (
              frame.generation !== input.generation ||
              !input.matches(agent, frame.binding) ||
              (root.binding &&
                !isDeepStrictEqual(root.binding, frame.binding)) ||
              expiresAt <= performance.now() ||
              expiresAt > performance.now() + accountToolLeaseMs
            )
              throw lost();
            if (!root.binding) root.returnNotices = frame.returnNotices;
            root.binding = frame.binding;
            if (expiresAt <= performance.now()) {
              for (const kind of kinds) invalidate(root, kind);
              throw lost();
            }
            root.delegationActive = frame.delegationActive;
            if (frame.team !== undefined || frame.delegationActive)
              root.teamShortRead = {
                revision: ++root.teamReadRevision,
              };
            const subagentEpoch = frame.delegationActive
              ? null
              : frame.subagent;
            if (
              subagentEpoch !== undefined &&
              root.subagentAuthority?.epoch !== subagentEpoch
            ) {
              // A later stream gap must not erase an observed revocation.
              root.subagentAuthority?.stop.abort(
                Error(accountSubagentGrantRevoked),
              );
              root.subagentAuthority = {
                epoch: subagentEpoch,
                stop: new AbortController(),
              };
            }
            for (const kind of kinds) {
              const epoch = frame[kind];
              if (epoch === undefined) {
                // A failed renewal keeps at most the old proof's remaining
                // lifetime and never advances this capability's ready window.
                // A confirmed delegation suspends it immediately; once
                // delegation ends, a stale blocked, absent, or expired grant
                // must not keep readyThrough alive while the unblocked read failed.
                if (frame.delegationActive) {
                  invalidate(root, kind);
                  root.readyThrough[kind] = expiresAt;
                } else if (
                  !root.grants[kind] ||
                  root.grants[kind].grant.blocked ||
                  root.grants[kind].expiresAt <= performance.now()
                ) {
                  invalidate(root, kind);
                }
                continue;
              }
              const blocked = frame.delegationActive;
              const teamAvailable =
                kind === 'team' ? frame.teamAvailable : undefined;
              const teamHistory =
                kind === 'team' ? frame.teamHistory : undefined;
              if (kind === 'team') {
                // Retain the latest confirmed teamHistory exclusion set across
                // transient SSE renewal gaps for the same epoch so coalesced
                // fallback neither leaks excluded history nor trips false drift.
                root.lastTeamHistory =
                  epoch !== null
                    ? { binding: frame.binding, epoch, history: teamHistory }
                    : undefined;
              }
              let current = root.grants[kind];
              if (
                current &&
                (current.grant.epoch !== epoch ||
                  current.grant.blocked !== blocked ||
                  current.grant.teamAvailable !== teamAvailable ||
                  !isDeepStrictEqual(current.grant.teamHistory, teamHistory) ||
                  current.expiresAt <= performance.now())
              ) {
                invalidate(root, kind);
                current = undefined;
              }
              const stop = current?.stop ?? new AbortController();
              const revocation =
                kind === 'subagent'
                  ? root.subagentAuthority?.stop.signal
                  : undefined;
              if (current) clearTimeout(current.timer);
              root.grants[kind] = {
                stop,
                grant: current?.grant ?? {
                  epoch,
                  blocked,
                  teamHistory,
                  teamAvailable,
                  signal: stop.signal,
                  ...(revocation && { revocation }),
                  ...(kind === 'team' && {
                    mounting: () => Boolean(root.mounting),
                  }),
                },
                expiresAt,
                timer: setTimeout(
                  () => invalidate(root, kind),
                  Math.ceil(Math.max(0, expiresAt - performance.now())),
                ).unref(),
              };
              root.readyThrough[kind] = expiresAt;
            }
            if (frame.delegationActive && frame.returnSubagent !== undefined) {
              let current = root.returnSubagent;
              if (
                current &&
                (current.grant.epoch !== frame.returnSubagent ||
                  current.expiresAt <= performance.now())
              ) {
                invalidateReturnSubagent(root);
                current = undefined;
              }
              const stop = current?.stop ?? new AbortController();
              if (current) clearTimeout(current.timer);
              root.returnSubagent = {
                stop,
                grant: current?.grant ?? {
                  epoch: frame.returnSubagent,
                  blocked: true,
                  signal: stop.signal,
                },
                expiresAt,
                timer: setTimeout(
                  () => invalidateReturnSubagent(root),
                  Math.ceil(Math.max(0, expiresAt - performance.now())),
                ).unref(),
              };
            } else {
              invalidateReturnSubagent(root);
            }
            mountTeam(agent, root);
            root.transientFailures = 0;
            wake(root);
          }
        }
      } finally {
        connection.abort();
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      connection.abort();
      root.binding = undefined;
      root.returnNotices = undefined;
      root.readyThrough.team = 0;
      root.readyThrough.subagent = 0;
      invalidateReturnSubagent(root);
      for (const kind of kinds) invalidate(root, kind);
      wake(root);
    }
  }

  function retire(agent: Agent) {
    const root = roots.get(agent);
    if (!root) return;
    roots.delete(agent);
    root.stop.abort();
    root.lastTeamHistory = undefined;
    root.subagentAuthority?.stop.abort(lost());
    invalidateReturnSubagent(root);
    for (const kind of kinds) invalidate(root, kind);
  }

  function currentTeamShortRead(agent: Agent) {
    const proof = roots.get(agent)?.teamShortRead;
    if (
      !input.lifetime.aborted &&
      proof?.expiresAt !== undefined &&
      proof.expiresAt > performance.now()
    )
      return proof;
  }

  return {
    read,
    teamAvailable(agent: Agent, epoch: string) {
      const grant = read(agent, 'team');
      if (grant?.blocked) return false;
      const proof = currentTeamShortRead(agent);
      if (
        proof?.epoch !== undefined &&
        (proof.available !== undefined || proof.epoch === null)
      )
        return proof.epoch === epoch && proof.available === true;
      return grant?.epoch === epoch && grant.teamAvailable === true;
    },
    teamGrantAbsent(agent: Agent) {
      const grant = read(agent, 'team');
      if (grant?.blocked) return false;
      const proof = currentTeamShortRead(agent);
      return (proof?.epoch === undefined ? grant?.epoch : proof.epoch) === null;
    },
    async readTeamGrant(
      agent: Agent | undefined,
      load: () => ReturnType<typeof readAccountGuestTeamGrantReceipt>,
      forExecution?: true,
    ) {
      const root = agent && roots.get(agent);
      const revision = root ? ++root.teamReadRevision : 0;
      const expiresAt = performance.now() + accountToolLeaseMs;
      let receipt: Awaited<ReturnType<typeof load>> | undefined;
      let epoch: string | null | undefined;
      try {
        receipt = await load();
        epoch = receipt?.delegationActive
          ? undefined
          : (receipt?.epoch ?? null);
      } finally {
        if (
          root &&
          !root.stop.signal.aborted &&
          !input.lifetime.aborted &&
          revision > (root.teamShortRead?.revision ?? 0)
        )
          root.teamShortRead = {
            revision,
            expiresAt,
            epoch,
            available: receipt?.teamAvailable,
            forExecution,
          };
      }
      // A newer lease can arrive after this read resolves but before its
      // caller consumes the result and changes the mounted definitions.
      return () => {
        if (input.lifetime.aborted || root?.stop.signal.aborted) return;
        const newer = root?.teamShortRead;
        if (agent && newer && revision < newer.revision) {
          if (newer.expiresAt !== undefined) {
            if (
              newer.expiresAt > performance.now() &&
              (!forExecution || newer.forExecution)
            )
              return newer.epoch;
            return;
          }
          const grant = read(agent, 'team');
          if (grant)
            return grant.blocked && forExecution ? undefined : grant.epoch;
          return;
        }
        if (performance.now() < expiresAt) return epoch;
      };
    },
    returnNotices(agent: Agent) {
      const root = roots.get(agent);
      if (root?.binding && input.matches(agent, root.binding))
        return root.returnNotices;
    },
    retire,
    async close() {
      for (const agent of roots.keys()) retire(agent);
      await Promise.all(observers);
    },
    async ready(agent: Agent, caller: AbortSignal, requireUnblocked = false) {
      caller.throwIfAborted();
      input.lifetime.throwIfAborted();
      const root = roots.get(agent);
      if (
        !root ||
        root.terminal ||
        root.stop.signal.aborted ||
        isReady(root, requireUnblocked)
      )
        return;
      const windowMs = accountToolLeaseInitialMs;
      const deadline = AbortSignal.any([
        AbortSignal.timeout(windowMs),
        caller,
        input.lifetime,
        root.stop.signal,
      ]);
      root.waiters += 1;
      if (root.reconnect?.idle) root.reconnect.stop.abort();
      try {
        // Timed-out calls detach from the state change signal immediately.
        while (!deadline.aborted) {
          if (root.terminal || isReady(root, requireUnblocked)) return;
          await delay(windowMs, undefined, {
            signal: AbortSignal.any([deadline, root.changed.signal]),
            ref: false,
          }).catch(() => {});
        }
      } finally {
        root.waiters -= 1;
      }
      caller.throwIfAborted();
      input.lifetime.throwIfAborted();
      if (
        root.stop.signal.aborted ||
        root.terminal ||
        isReady(root, requireUnblocked)
      )
        return;
      throw new AccountToolLeaseUnconfirmedError();
    },
    watch(agent: Agent) {
      if (
        input.lifetime.aborted ||
        agent.session.header.parentSession !== undefined
      )
        return;
      const existing = roots.get(agent);
      if (existing) {
        if (existing.reconnect?.idle) existing.reconnect.stop.abort();
        return;
      }
      const root: Root = {
        stop: new AbortController(),
        changed: new AbortController(),
        readyThrough: { team: 0, subagent: 0 },
        delegationActive: false,
        terminal: false,
        waiters: 0,
        transientFailures: 0,
        teamReadRevision: 0,
        grants: {},
      };
      roots.set(agent, root);
      const signal = AbortSignal.any([input.lifetime, root.stop.signal]);
      const observation = (async () => {
        try {
          while (!signal.aborted) {
            const reconnect = await observe(agent, root, signal).catch(
              () => true,
            );
            if (!reconnect) {
              root.terminal = true;
              wake(root);
              return;
            }
            root.transientFailures += 1;
            const idle = root.waiters === 0;
            const retryMs = idle
              ? accountToolLeaseMs
              : Math.min(
                  500,
                  100 * 2 ** Math.min(root.transientFailures - 1, 3),
                );
            const retry = new AbortController();
            root.reconnect = { stop: retry, idle };
            try {
              await delay(retryMs, undefined, {
                signal: AbortSignal.any([signal, retry.signal]),
                ref: false,
              });
            } catch {
              signal.throwIfAborted();
            } finally {
              if (root.reconnect?.stop === retry) root.reconnect = undefined;
            }
          }
        } finally {
          if (roots.get(agent) === root) retire(agent);
        }
      })().catch(() => {});
      observers.add(observation);
      void observation.then(() => observers.delete(observation));
    },
  };
}
