import { randomUUID } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { deferred } from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  AccountToolLeaseUnconfirmedError,
  createAccountDelegationToolFence,
  createAccountToolLeases,
} from './team-lease.js';
import {
  accountSubagentGrantRevoked,
  accountToolLeaseClock,
  accountToolLeaseContent,
  accountToolLeaseInitialMs,
  type AccountToolLeaseFrame,
} from './team-lease-wire.js';

function fixture() {
  const id = randomUUID();
  const generation = randomUUID();
  const agent = { id, session: { header: { id } } } as Agent;
  const lifetime = new AbortController();
  const clock = performance.now();
  const binding = {
    nativeSessionId: id,
    parentNativeSessionId: null,
    cwd: '/work/test',
    preset: {
      employeeVersionId: randomUUID(),
      employeeRevision: 1,
      agentPreset: 'version-1',
    },
  };
  let wire!: ReadableStreamDefaultController;
  const observed = vi.fn();
  const open = vi.fn(async (_id: string, signal: AbortSignal) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        wire = controller;
        signal.addEventListener(
          'abort',
          () => controller.error(signal.reason),
          {
            once: true,
          },
        );
      },
    });
    return new Response(body, {
      headers: {
        'content-type': accountToolLeaseContent,
        [accountToolLeaseClock]: String(clock),
      },
    });
  });
  const leases = createAccountToolLeases({
    generation,
    lifetime: lifetime.signal,
    z,
    open,
    matches: (current, scope) =>
      current === agent &&
      scope.nativeSessionId === id &&
      scope.cwd === binding.cwd &&
      scope.preset.agentPreset === binding.preset.agentPreset,
    teamChanged: observed,
  });
  const snapshot: Extract<AccountToolLeaseFrame, { type: 'snapshot' }> = {
    type: 'snapshot',
    generation,
    binding,
    team: randomUUID(),
    subagent: randomUUID(),
    delegationActive: false,
    expiresAt: clock + 2_000,
  };
  const send = (frame: AccountToolLeaseFrame) =>
    wire.enqueue(new TextEncoder().encode(JSON.stringify(frame) + '\n'));
  leases.watch(agent);
  return {
    leases,
    agent,
    open,
    send,
    snapshot,
    observed,
    close: () => wire.close(),
  };
}

it('confirms Team availability during a stream gap without retaining withdrawn or unconfirmed authority', async () => {
  const f = fixture();
  const epoch = f.snapshot.team!;
  const grant = { epoch, teamAvailable: true };
  const observe = (load: Parameters<typeof f.leases.readTeamGrant>[1]) =>
    f.leases.readTeamGrant(f.agent, load).then((read) => read());
  try {
    f.send({ ...f.snapshot, teamAvailable: true });
    await vi.waitFor(() =>
      expect(f.leases.teamAvailable(f.agent, epoch)).toBe(true),
    );
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.teamAvailable(f.agent, epoch)).toBe(false),
    );
    await expect(observe(async () => grant)).resolves.toBe(epoch);
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(true);
    expect(f.leases.teamAvailable({ ...f.agent }, epoch)).toBe(false);
    expect(f.leases.teamAvailable(f.agent, randomUUID())).toBe(false);

    const lost = Error('Unconfirmed Host read');
    await expect(
      observe(async () => {
        throw lost;
      }),
    ).rejects.toBe(lost);
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(false);
    const stale = deferred<typeof grant>();
    const pending = observe(() => stale.promise);
    await expect(observe(async () => null)).resolves.toBeNull();
    expect(f.leases.teamGrantAbsent(f.agent)).toBe(true);
    stale.resolve(grant);
    await expect(pending).resolves.toBeNull();
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(false);

    f.leases.watch(f.agent);
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
    f.send({ ...f.snapshot, teamAvailable: true });
    await vi.waitFor(() =>
      expect(f.leases.teamAvailable(f.agent, epoch)).toBe(true),
    );
    const absentBeforeRenewal = deferred<null>();
    const staleDenial = f.leases.readTeamGrant(
      f.agent,
      () => absentBeforeRenewal.promise,
    );
    absentBeforeRenewal.resolve(null);
    const lateDenial = await staleDenial;
    const snapshots = f.observed.mock.calls.length;
    f.send({ ...f.snapshot, teamAvailable: true });
    await vi.waitFor(() =>
      expect(f.observed).toHaveBeenCalledTimes(snapshots + 1),
    );
    expect(lateDenial()).toBe(epoch);
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(true);
    expect(f.leases.teamGrantAbsent(f.agent)).toBe(false);
    const leasedPositive = await f.leases.readTeamGrant(
      f.agent,
      async () => grant,
    );
    await expect(observe(async () => null)).resolves.toBeNull();
    expect(leasedPositive()).toBeNull();
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(false);
    const beforeRevocation = deferred<typeof grant>();
    const staleRead = observe(() => beforeRevocation.promise);
    f.send({ ...f.snapshot, team: null });
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')?.epoch).toBeNull(),
    );
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')).toBeUndefined(),
    );
    beforeRevocation.resolve(grant);
    await expect(staleRead).resolves.toBeUndefined();
    expect(f.leases.teamAvailable(f.agent, epoch)).toBe(false);
  } finally {
    await f.leases.close();
  }
});

it('waits for an unblocked lease when human work follows a delegation', async () => {
  const f = fixture();
  const signal = AbortSignal.timeout(2_000);
  try {
    f.send({ ...f.snapshot, delegationActive: true, subagent: null });
    await f.leases.ready(f.agent, signal);
    const resolved = vi.fn();
    const ready = f.leases.ready(f.agent, signal, true).then(resolved);
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    f.send(f.snapshot);
    await ready;
    expect(resolved).toHaveBeenCalledOnce();
  } finally {
    await f.leases.close();
  }
});

it('keeps independent proofs through a renewal and clears them on revocation, epoch change or EOF', async () => {
  const f = fixture();
  try {
    const returnNotices = Array.from({ length: 64 }, () => ({
      requestId: randomUUID().replaceAll('-', '').repeat(2),
      messageId: randomUUID(),
    }));
    f.send({ ...f.snapshot, returnNotices });
    await vi.waitFor(() => expect(f.observed).toHaveBeenCalledTimes(1));
    expect(f.leases.returnNotices(f.agent)).toEqual(returnNotices);
    const team = f.leases.read(f.agent, 'team')!;
    const subagent = f.leases.read(f.agent, 'subagent')!;
    f.leases.watch(f.agent);
    f.send({ ...f.snapshot, expiresAt: f.snapshot.expiresAt + 100 });
    await vi.waitFor(() => expect(f.observed).toHaveBeenCalledTimes(2));
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.leases.returnNotices(f.agent)).toEqual(returnNotices);
    expect(f.leases.read(f.agent, 'team')).toBe(team);
    const teamHistory = { subjects: [randomUUID()], returns: [] };
    f.send({ ...f.snapshot, teamHistory });
    await vi.waitFor(() => expect(team.signal.aborted).toBe(true));
    const restricted = f.leases.read(f.agent, 'team')!;
    expect(restricted.teamHistory).toEqual(teamHistory);
    expect(f.leases.read(f.agent, 'subagent')).toBe(subagent);
    f.send({ ...f.snapshot, team: undefined });
    await vi.waitFor(() => expect(f.observed).toHaveBeenCalledTimes(4));
    expect(f.leases.read(f.agent, 'team')).toBe(restricted);
    f.send({ ...f.snapshot, team: null });
    await vi.waitFor(() => expect(restricted.signal.aborted).toBe(true));
    expect(f.leases.read(f.agent, 'team')?.epoch).toBeNull();
    expect(f.leases.read(f.agent, 'subagent')).toBe(subagent);
    const replacement = randomUUID();
    f.send({ ...f.snapshot, team: replacement });
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')?.epoch).toBe(replacement),
    );
    expect(f.leases.read(f.agent, 'team')?.signal).not.toBe(team.signal);
    expect(f.leases.read(f.agent, 'subagent')).toBe(subagent);
    f.close();
    await vi.waitFor(() => expect(subagent.signal.aborted).toBe(true));
    expect(f.leases.read(f.agent, 'team')).toBeUndefined();
    expect(f.leases.returnNotices(f.agent)).toBeUndefined();
  } finally {
    await f.leases.close();
  }
});

it('retains a confirmed Subagent revocation across a later disconnect', async () => {
  const f = fixture();
  try {
    f.send(f.snapshot);
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'subagent')).toBeDefined(),
    );
    const granted = f.leases.read(f.agent, 'subagent')!;
    f.send({ ...f.snapshot, subagent: null });
    await vi.waitFor(() => expect(granted.revocation?.aborted).toBe(true));
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'subagent')).toBeUndefined(),
    );
    expect(granted.revocation?.reason).toMatchObject({
      message: accountSubagentGrantRevoked,
    });
  } finally {
    await f.leases.close();
  }
});

it('awaits the replacement Team mount before reporting its lease ready', async () => {
  const f = fixture();
  const stale = deferred<void>();
  const current = deferred<void>();
  f.observed
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(current.promise);
  try {
    f.send(f.snapshot);
    await vi.waitFor(() => expect(f.observed).toHaveBeenCalledOnce());
    const ready = vi.fn();
    const waiting = f.leases
      .ready(f.agent, AbortSignal.timeout(2_000))
      .then(ready);
    const teamHistory = { subjects: [randomUUID()], returns: [] };
    f.send({ ...f.snapshot, teamHistory });
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')?.teamHistory).toEqual(teamHistory),
    );
    expect(f.observed).toHaveBeenCalledOnce();
    stale.resolve();
    await vi.waitFor(() => expect(f.observed).toHaveBeenCalledTimes(2));
    expect(ready).not.toHaveBeenCalled();
    current.resolve();
    await waiting;
    expect(ready).toHaveBeenCalledOnce();
  } finally {
    stale.resolve();
    current.resolve();
    await f.leases.close();
  }
});

it.each(['generation', 'root', 'age'] as const)(
  'fences a stream proof with mismatched %s',
  async (mismatch) => {
    const f = fixture();
    try {
      f.send(f.snapshot);
      await vi.waitFor(() => expect(f.observed).toHaveBeenCalledTimes(1));
      const proof = f.leases.read(f.agent, 'team')!;
      const forged: typeof f.snapshot = { ...f.snapshot };
      if (mismatch === 'generation') forged.generation = randomUUID();
      if (mismatch === 'root')
        forged.binding = { ...forged.binding, nativeSessionId: randomUUID() };
      if (mismatch === 'age') forged.expiresAt = 0;
      f.send(forged);
      await vi.waitFor(() => expect(proof.signal.aborted).toBe(true));
      expect(f.observed).toHaveBeenCalledTimes(1);
      expect(f.leases.read(f.agent, 'team')).toBeUndefined();
    } finally {
      await f.leases.close();
    }
  },
);

it('waits for a new snapshot and mount after an authenticated turn resumes a lost stream', async () => {
  const f = fixture();
  try {
    f.send(f.snapshot);
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')).toBeDefined(),
    );
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')).toBeUndefined(),
    );
    f.leases.watch(f.agent);
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
    const ready = vi.fn();
    const warm = f.leases
      .ready(f.agent, AbortSignal.timeout(2_000))
      .then(ready);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    f.send(f.snapshot);
    await warm;
    expect(f.leases.read(f.agent, 'team')?.epoch).toBe(f.snapshot.team);
  } finally {
    await f.leases.close();
  }
});

it('blocks only the exact A4 delegated turn even when it claims more input', () => {
  const fence = createAccountDelegationToolFence();
  const agent = { id: randomUUID() } as Agent;
  const otherRoot = { id: randomUUID() } as Agent;
  const scopeId = randomUUID();
  const requestId = randomUUID() as SessionRequestId;
  const input = (scope: string, request = requestId) =>
    createUserMessage({
      content: [{ type: 'text', text: 'fixture' }],
      source: {
        kind: 'user',
        principal: { kind: 'allrice-d-entry', scopeId: scope },
        rpcId: request,
      },
    });
  fence.prepare(agent.id, scopeId, requestId);
  fence.claimed(otherRoot, input(scopeId), 1);
  expect(fence.blocks(otherRoot)).toBe(false);
  fence.claimed(agent, input(randomUUID()), 1);
  fence.claimed(agent, input(scopeId, randomUUID() as SessionRequestId), 1);
  expect(fence.blocks(agent)).toBe(false);

  fence.claimed(agent, input(scopeId), 2);
  fence.claimed(agent, input(randomUUID()), 2);
  expect(fence.blocks(agent)).toBe(true);
  fence.claimed(agent, input(scopeId), 3);
  expect(fence.blocks(agent)).toBe(false);

  fence.prepare(agent.id, scopeId, requestId);
  fence.discarded(agent, input(scopeId));
  fence.claimed(agent, input(scopeId), 4);
  expect(fence.blocks(agent)).toBe(false);

  const recovered = input(scopeId);
  fence.recover(agent.id, recovered.id);
  fence.discarded(agent, recovered);
  fence.claimed(agent, input(scopeId), 5);
  expect(fence.blocks(agent)).toBe(false);
  fence.claimed(agent, recovered, 5);
  expect(fence.blocks(agent)).toBe(true);
  fence.finished(agent, 4);
  expect(fence.blocks(agent)).toBe(true);
  fence.finished(agent, 5);
  expect(fence.blocks(agent)).toBe(false);
});

it('wakes a sleeping reconnect in ready(), throws AccountToolLeaseUnconfirmedError on bounded outage, and stops immediately on 403/404', async () => {
  const callerAfterLeaseDeadline = () =>
    AbortSignal.timeout(accountToolLeaseInitialMs + 1_500);
  const f = fixture();
  try {
    f.send(f.snapshot);
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')?.epoch).toBe(f.snapshot.team),
    );
    // Transient EOF puts the watcher into its 3000ms idle backoff.
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')).toBeUndefined(),
    );
    // ready() immediately wakes reconnect without requiring another watch().
    const recovered = f.leases.ready(f.agent, AbortSignal.timeout(2_000));
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
    f.send({ ...f.snapshot, expiresAt: performance.now() + 2_500 });
    await recovered;
    expect(f.leases.read(f.agent, 'team')?.epoch).toBe(f.snapshot.team);

    // Explicit 403 terminates the stream and ready() resolves without throwing unconfirmed.
    f.open.mockResolvedValueOnce(new Response(null, { status: 403 }));
    f.close();
    await vi.waitFor(() =>
      expect(f.leases.read(f.agent, 'team')).toBeUndefined(),
    );
    await expect(
      f.leases.ready(f.agent, AbortSignal.timeout(2_000)),
    ).resolves.toBeUndefined();
    expect(f.leases.read(f.agent, 'team')).toBeUndefined();
  } finally {
    await f.leases.close();
  }

  // Persistent transient 503 outage exceeds ready()'s bounded window and throws unconfirmed.
  const outage = fixture();
  try {
    outage.open.mockResolvedValue(new Response(null, { status: 503 }));
    outage.close();
    await expect(
      outage.leases.ready(outage.agent, callerAfterLeaseDeadline()),
    ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
  } finally {
    await outage.leases.close();
  }

  // Partial frames with one capability omitted (undefined) do NOT advance the
  // missing capability's readyThrough window; ready() throws unconfirmed instead
  // of silently treating it as revoked/absent.
  for (const omitted of ['subagent', 'team'] as const) {
    const partial = fixture();
    try {
      const frame = { ...partial.snapshot };
      delete frame[omitted];
      partial.send(frame);
      const present = omitted === 'team' ? 'subagent' : 'team';
      await vi.waitFor(() =>
        expect(partial.leases.read(partial.agent, present)?.epoch).toBe(
          partial.snapshot[present],
        ),
      );
      expect(partial.leases.read(partial.agent, omitted)).toBeUndefined();
      await expect(
        partial.leases.ready(partial.agent, callerAfterLeaseDeadline()),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
      // Sending a complete frame confirms both capabilities immediately.
      partial.send({
        ...partial.snapshot,
        expiresAt: performance.now() + 2_500,
      });
      await expect(
        partial.leases.ready(partial.agent, AbortSignal.timeout(2_000)),
      ).resolves.toBeUndefined();
      expect(partial.leases.read(partial.agent, omitted)?.epoch).toBe(
        partial.snapshot[omitted],
      );
    } finally {
      await partial.leases.close();
    }
  }

  // P1 #3: When a valid Team frame arrives while async mountTeam is still
  // pending past ready()'s bounded window, mounting() reports true and ready()
  // throws AccountToolLeaseUnconfirmedError; if mountTeam rejects, the Team
  // lease is invalidated instead of falsely reporting ready.
  {
    const slowMount = fixture();
    try {
      let releaseMount!: () => void;
      slowMount.observed.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseMount = resolve;
          }),
      );
      slowMount.send(slowMount.snapshot);
      await vi.waitFor(() => expect(slowMount.observed).toHaveBeenCalledOnce());
      expect(slowMount.leases.read(slowMount.agent, 'team')?.mounting?.()).toBe(
        true,
      );
      await expect(
        slowMount.leases.ready(slowMount.agent, callerAfterLeaseDeadline()),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
      // Renew frame freshness before releasing mount so readyThrough is still live.
      slowMount.send({
        ...slowMount.snapshot,
        expiresAt: performance.now() + 2_500,
      });
      releaseMount();
      await expect(
        slowMount.leases.ready(slowMount.agent, AbortSignal.timeout(2_000)),
      ).resolves.toBeUndefined();
      expect(slowMount.leases.read(slowMount.agent, 'team')?.mounting?.()).toBe(
        false,
      );

      // Rejected mountTeam invalidates the team lease so ready() stays unconfirmed.
      slowMount.observed.mockRejectedValueOnce(
        Error('transient store failure'),
      );
      slowMount.send({
        ...slowMount.snapshot,
        team: randomUUID(),
        expiresAt: performance.now() + 2_500,
      });
      await vi.waitFor(() =>
        expect(slowMount.leases.read(slowMount.agent, 'team')).toBeUndefined(),
      );
    } finally {
      await slowMount.leases.close();
    }
  }

  // P1-1: If a newer Team grant (G2) replaces G1 while G1's mountTeam is
  // still in flight and G1's mount rejects (e.g. ANT_COLLAB_UNAVAILABLE
  // after leasedEpoch sees G2 !== G1), G2 must NOT be invalidated and
  // mountTeam must automatically run for G2.
  {
    const replaceMount = fixture();
    try {
      const epoch1 = randomUUID();
      const epoch2 = randomUUID();
      let rejectMount1!: (error: Error) => void;
      let resolveMount2!: () => void;
      const mount2Started = new Promise<void>((resolve) => {
        replaceMount.observed
          .mockImplementationOnce(
            () =>
              new Promise<void>((_res, reject) => {
                rejectMount1 = reject;
              }),
          )
          .mockImplementationOnce(() => {
            resolve();
            return new Promise<void>((res) => {
              resolveMount2 = res;
            });
          });
      });
      replaceMount.send({
        ...replaceMount.snapshot,
        team: epoch1,
      });
      await vi.waitFor(() =>
        expect(
          replaceMount.leases.read(replaceMount.agent, 'team')?.epoch,
        ).toBe(epoch1),
      );
      // Frame #2 replaces G1 with G2 before mount1 settles.
      replaceMount.send({
        ...replaceMount.snapshot,
        team: epoch2,
      });
      await vi.waitFor(() =>
        expect(
          replaceMount.leases.read(replaceMount.agent, 'team')?.epoch,
        ).toBe(epoch2),
      );
      // G1's stale mount rejects; G2 must stay intact and trigger mount2.
      rejectMount1(Error('ANT_COLLAB_UNAVAILABLE'));
      await mount2Started;
      expect(replaceMount.leases.read(replaceMount.agent, 'team')?.epoch).toBe(
        epoch2,
      );
      expect(
        replaceMount.leases.read(replaceMount.agent, 'team')?.mounting?.(),
      ).toBe(true);
      resolveMount2();
      await expect(
        replaceMount.leases.ready(
          replaceMount.agent,
          AbortSignal.timeout(2_000),
        ),
      ).resolves.toBeUndefined();
      expect(replaceMount.leases.read(replaceMount.agent, 'team')?.epoch).toBe(
        epoch2,
      );
      expect(
        replaceMount.leases.read(replaceMount.agent, 'team')?.mounting?.(),
      ).toBe(false);
    } finally {
      await replaceMount.leases.close();
    }
  }

  // P2 #2: Concurrent ready() callers during active 503 exponential backoff
  // do NOT repeatedly abort the active backoff timer and flood open().
  {
    const storm = fixture();
    try {
      storm.open.mockResolvedValue(new Response(null, { status: 503 }));
      storm.close();
      const beforeCalls = storm.open.mock.calls.length;
      const waiters: Promise<void>[] = [];
      for (let i = 0; i < 8; i++) {
        waiters.push(
          storm.leases
            .ready(storm.agent, AbortSignal.timeout(450))
            .catch(() => {}),
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await Promise.all(waiters);
      // 1st waiter wakes idle sleep immediately; subsequent waiters arrive
      // during active 100ms-500ms exponential backoff and must NOT abort it
      // (so total reconnect attempts stay <= 4, never 8+ storm bursts).
      const attempts = storm.open.mock.calls.length - beforeCalls;
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(attempts).toBeLessThanOrEqual(4);
    } finally {
      await storm.leases.close();
    }
  }

  // Round 5 P1-1: invalidate() zeroes readyThrough[kind] so ready() NEVER
  // returns resolved while read(agent, kind) returns undefined (e.g. after
  // binding mismatch or early expiry timer firing).
  {
    const invalidated = fixture();
    try {
      invalidated.send(invalidated.snapshot);
      await invalidated.leases.ready(
        invalidated.agent,
        AbortSignal.timeout(2_000),
      );
      expect(invalidated.leases.read(invalidated.agent, 'team')?.epoch).toBe(
        invalidated.snapshot.team,
      );
      // Trigger invalidate() via binding mismatch while expiresAt is still in
      // the future; readyThrough.team MUST be zeroed so ready() does not
      // falsely report ready with a missing team grant.
      (invalidated.snapshot.binding as { cwd: string }).cwd = '/work/other';
      expect(
        invalidated.leases.read(invalidated.agent, 'team'),
      ).toBeUndefined();
      await expect(
        invalidated.leases.ready(invalidated.agent, callerAfterLeaseDeadline()),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);
    } finally {
      await invalidated.leases.close();
    }
  }

  // Round 6 P1-1: After delegation ends (delegationActive: false), a partial
  // frame omitting team/subagent MUST invalidate any stale blocked: true or
  // absent grant and zero readyThrough[kind] so ready() waits/throws
  // AccountToolLeaseUnconfirmedError instead of silently stripping history/tools.
  for (const kind of ['team', 'subagent'] as const) {
    const postDelegation = fixture();
    try {
      // Frame 1: Delegation active with a blocked grant on `kind`.
      postDelegation.send({
        ...postDelegation.snapshot,
        delegationActive: true,
      });
      await postDelegation.leases.ready(
        postDelegation.agent,
        AbortSignal.timeout(2_000),
      );
      expect(
        postDelegation.leases.read(postDelegation.agent, kind)?.blocked,
      ).toBe(true);

      // Frame 2: Delegation ended (delegationActive: false), but `kind` read
      // transiently failed (`kind: undefined`). Must invalidate stale blocked
      // grant and zero readyThrough[kind].
      const partialUnblocked = {
        ...postDelegation.snapshot,
        delegationActive: false,
      };
      delete partialUnblocked[kind];
      postDelegation.send(partialUnblocked);
      await vi.waitFor(() =>
        expect(
          postDelegation.leases.read(postDelegation.agent, kind),
        ).toBeUndefined(),
      );
      await expect(
        postDelegation.leases.ready(
          postDelegation.agent,
          callerAfterLeaseDeadline(),
        ),
      ).rejects.toBeInstanceOf(AccountToolLeaseUnconfirmedError);

      // Frame 3: Complete unblocked frame arrives -> ready() resolves cleanly!
      postDelegation.send({
        ...postDelegation.snapshot,
        delegationActive: false,
        expiresAt: performance.now() + 2_500,
      });
      await expect(
        postDelegation.leases.ready(
          postDelegation.agent,
          AbortSignal.timeout(2_000),
        ),
      ).resolves.toBeUndefined();
      expect(
        postDelegation.leases.read(postDelegation.agent, kind)?.blocked,
      ).toBe(false);
    } finally {
      await postDelegation.leases.close();
    }
  }

  // Round 9 P2-2 + Round 10 P1-2: Retain the latest confirmed teamHistory
  // exclusion set across transient SSE disconnects/gaps via read(agent,
  // 'team-last-history') so plain arrow-function wrappers like
  // account-guest-control.ts:942-945 forward it without dropping properties,
  // while binding mismatch, delegation fence, explicit revocation (`team: null`),
  // and terminal 403/404 clear or block it.
  {
    const retained = fixture();
    const revokedSubject = randomUUID();
    const historyExclusion = { subjects: [revokedSubject], returns: [] };
    const epoch = retained.snapshot.team!;
    let delegationBlocked = false;
    const wrappedRead: Parameters<
      typeof retained.leases.read
    >[1] extends infer Kind
      ? (
          agent: typeof retained.agent,
          kind: Kind,
        ) => ReturnType<typeof retained.leases.read>
      : never = (agent, kind) =>
      delegationBlocked ? undefined : retained.leases.read(agent, kind);
    try {
      retained.send({
        ...retained.snapshot,
        teamHistory: historyExclusion,
      });
      await retained.leases.ready(retained.agent, AbortSignal.timeout(2_000));
      expect(wrappedRead(retained.agent, 'team')?.teamHistory).toEqual(
        historyExclusion,
      );

      // Simulate transient SSE disconnect (closes stream, clears root.binding
      // and grants, reconnect returns 503 during gap).
      retained.open.mockResolvedValue(new Response(null, { status: 503 }));
      retained.close();
      await vi.waitFor(() =>
        expect(wrappedRead(retained.agent, 'team')).toBeUndefined(),
      );
      // Same-epoch retained history survives SSE disconnect through the plain
      // arrow-function wrapper!
      const duringGap = wrappedRead(retained.agent, 'team-last-history');
      expect(duringGap?.retainedHistory).toBe(true);
      expect(duringGap?.epoch).toBe(epoch);
      expect(duringGap?.teamHistory).toEqual(historyExclusion);

      // Delegation fence still blocks 'team-last-history' through the wrapper.
      delegationBlocked = true;
      expect(wrappedRead(retained.agent, 'team-last-history')).toBeUndefined();
      delegationBlocked = false;

      // Binding mismatch rejects 'team-last-history'.
      const originalCwd = retained.snapshot.binding.cwd;
      (retained.snapshot.binding as { cwd: string }).cwd = '/work/mismatch';
      expect(wrappedRead(retained.agent, 'team-last-history')).toBeUndefined();
      (retained.snapshot.binding as { cwd: string }).cwd = originalCwd;
      expect(
        wrappedRead(retained.agent, 'team-last-history')?.teamHistory,
      ).toEqual(historyExclusion);

      // SSE reconnects and delivers explicit revocation (`team: null`) -> clears.
      let reconnectStream!: ReadableStreamDefaultController<Uint8Array>;
      retained.open.mockImplementationOnce(
        async (_id: string, signal: AbortSignal) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                reconnectStream = controller;
                signal.addEventListener(
                  'abort',
                  () => {
                    try {
                      controller.error(signal.reason);
                    } catch {
                      // Already closed.
                    }
                  },
                  { once: true },
                );
              },
            }),
            {
              headers: {
                'content-type': accountToolLeaseContent,
                [accountToolLeaseClock]: '0',
              },
            },
          ),
      );
      void retained.leases
        .ready(retained.agent, AbortSignal.timeout(1_500))
        .catch(() => {});
      await vi.waitFor(() => expect(reconnectStream).toBeDefined());
      reconnectStream.enqueue(
        new TextEncoder().encode(
          `${JSON.stringify({
            ...retained.snapshot,
            team: null,
            expiresAt: 2_000,
          })}\n`,
        ),
      );
      await vi.waitFor(() =>
        expect(wrappedRead(retained.agent, 'team')?.epoch).toBeNull(),
      );
      expect(wrappedRead(retained.agent, 'team-last-history')).toBeUndefined();
    } finally {
      await retained.leases.close();
    }
  }
}, 45_000);

it('keeps same-employee roots independently leased until each sees real grant withdrawal', async () => {
  const a = fixture();
  const b = fixture();
  try {
    await vi.waitFor(() => {
      expect(a.open).toHaveBeenCalledOnce();
      expect(b.open).toHaveBeenCalledOnce();
    });
    const epoch = a.snapshot.team;
    const other = { ...b.snapshot, team: epoch };
    a.send(a.snapshot);
    b.send(other);
    await Promise.all([
      a.leases.ready(a.agent, AbortSignal.timeout(1000)),
      b.leases.ready(b.agent, AbortSignal.timeout(1000)),
    ]);
    const first = a.leases.read(a.agent, 'team')!;
    const second = b.leases.read(b.agent, 'team')!;
    // A new local preference does not change a lease frame. A heartbeat
    // on one socket must preserve both original grant signals.
    a.send({ type: 'heartbeat' });
    b.send(other);
    expect(first.signal.aborted || second.signal.aborted).toBe(false);
    a.send({ ...a.snapshot, team: null });
    await vi.waitFor(() => expect(first.signal.aborted).toBe(true));
    expect(second.signal.aborted).toBe(false);
    b.send({ ...other, team: null });
    await vi.waitFor(() => expect(second.signal.aborted).toBe(true));
  } finally {
    await Promise.all([a.leases.close(), b.leases.close()]);
  }
});
