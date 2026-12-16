import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/types';
import type { JobView } from '@deepseek-ai/dsh-api-job-controller/types';
import type { GoalView } from '@deepseek-ai/dsh-goal/types';
import {
  isNativeActivityProjection,
  readNativeProfileActivity,
} from './activity.js';

type Reader = Parameters<typeof readNativeProfileActivity>[0];
const root: SessionSummary = {
  sessionId: 'root' as SessionSummary['sessionId'],
  agentAvailable: true,
  updatedAt: 1,
  running: false,
  blank: false,
};
const signal = new AbortController().signal;
const emptyView = {
  kind: 'sequenced' as const,
  asOfSeq: 1,
  values: { inbox: { 'next-turn': [], 'next-step': [] } },
};
const reads = (override: Partial<Reader> = {}): Reader => ({
  sessions: async () => [root],
  jobs: async () => ({ type: 'rows', jobs: [] }),
  projections: async () => emptyView,
  goal: async () => undefined,
  ...override,
});

describe('public DSH activity sightings', () => {
  it('sees running root and delegated sessions without opening a turn', async () => {
    const jobs = vi.fn();
    const seen = await readNativeProfileActivity(
      reads({
        sessions: async () => [
          { ...root, running: true },
          {
            ...root,
            sessionId: 'child' as SessionSummary['sessionId'],
            parentSessionId: root.sessionId,
            origin: 'subagent',
            running: true,
          },
        ],
        jobs,
      }),
      signal,
    );
    expect(seen).toEqual({
      work: new Set(['turn', 'subagent']),
      complete: false,
    });
    expect(jobs).not.toHaveBeenCalled();
  });

  it('can confirm one completed root while an independent employee is running', async () => {
    const other = {
      ...root,
      sessionId: 'other' as SessionSummary['sessionId'],
      running: true,
    };
    const child = {
      ...root,
      sessionId: 'child' as SessionSummary['sessionId'],
      parentSessionId: root.sessionId,
      origin: 'subagent' as const,
    };
    const jobs = vi.fn(reads().jobs);
    const holdsTerminal = vi.fn(
      (sessions?: ReadonlySet<SessionSummary['sessionId']>) =>
        sessions === undefined || sessions.has(other.sessionId),
    );
    const sample = reads({
      sessions: async () => [root, other, child],
      jobs,
      holdsTerminal,
    });
    await expect(
      readNativeProfileActivity(sample, signal, root.sessionId),
    ).resolves.toEqual({ work: new Set(), complete: true });
    expect(holdsTerminal).toHaveBeenCalledWith(
      new Set([root.sessionId, child.sessionId]),
    );
    expect(jobs.mock.calls.map(([id]) => id)).toEqual([
      root.sessionId,
      child.sessionId,
    ]);
    await expect(readNativeProfileActivity(sample, signal)).resolves.toEqual({
      work: new Set(['job']),
      complete: false,
    });
  });

  it('settles a finished root with an open browser PTY while retaining stop and recovery guards', async () => {
    const holdsTerminal = vi.fn(() => true);
    const reconcileTerminals = vi.fn(async () => {});
    const sample = reads({ holdsTerminal, reconcileTerminals });
    const scope = root.sessionId;
    await expect(
      readNativeProfileActivity(sample, signal, scope, 'task-settlement'),
    ).resolves.toEqual({ work: new Set(), complete: true });
    expect(reconcileTerminals).not.toHaveBeenCalled();
    for (const guardedScope of [scope, undefined]) {
      await expect(
        readNativeProfileActivity(sample, signal, guardedScope),
      ).resolves.toEqual({ work: new Set(['job']), complete: false });
    }
    expect(reconcileTerminals).toHaveBeenCalledTimes(2);
  });

  it('keeps a root slot for new or unclassifiable descendants', async () => {
    const child: SessionSummary = {
      ...root,
      sessionId: 'new-child' as SessionSummary['sessionId'],
      parentSessionId: root.sessionId,
      origin: 'subagent',
      running: true,
    };
    const sessions = vi
      .fn()
      .mockResolvedValueOnce([root])
      .mockResolvedValueOnce([root, child]);
    await expect(
      readNativeProfileActivity(reads({ sessions }), signal, root.sessionId),
    ).resolves.toEqual({ work: new Set(['subagent']), complete: false });
    await expect(
      readNativeProfileActivity(
        reads({
          sessions: async () => [
            root,
            { ...child, parentSessionId: child.sessionId },
          ],
        }),
        signal,
        root.sessionId,
      ),
    ).resolves.toEqual({ work: new Set(), complete: false });
  });

  it.each(['running', 'stopping', 'completed'] as const)(
    'only counts an active background job: %s',
    async (status) => {
      const job: JobView = {
        id: 'bash-test' as JobView['id'],
        kind: 'bash',
        label: 'fixture',
        startedAt: 1,
        status,
        output: { earliest: 0, total: 0 },
      };
      expect(
        await readNativeProfileActivity(
          reads({
            jobs: async () => ({ type: 'rows', jobs: [job] }),
          }),
          signal,
        ),
      ).toEqual({
        work: new Set(status === 'completed' ? [] : ['job']),
        complete: status === 'completed',
      });
    },
  );

  it('finds an older owned Job and joins the cancelled sibling read', async () => {
    const sessions = Array.from({ length: 40 }, (_, index) => ({
      ...root,
      sessionId: String(index) as SessionSummary['sessionId'],
      agentAvailable: false,
    }));
    const last = sessions.at(-1)!.sessionId;
    const job: JobView = {
      id: 'bash-older' as JobView['id'],
      kind: 'bash',
      label: 'fixture',
      startedAt: 1,
      status: 'running',
      output: { earliest: 0, total: 0 },
    };
    const cancelled = vi.fn();
    const seen = await readNativeProfileActivity(
      reads({
        sessions: async () => sessions,
        jobs: async (id) => ({ type: 'rows', jobs: id === last ? [job] : [] }),
        projections: async (id, active) => {
          if (id !== last) return emptyView;
          return new Promise((_, reject) => {
            const stop = () => {
              cancelled();
              reject(active.reason);
            };
            if (active.aborted) stop();
            else active.addEventListener('abort', stop, { once: true });
          });
        },
      }),
      signal,
    );
    expect(seen).toEqual({ work: new Set(['job']), complete: false });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('joins two independent Sessions and stops probing as soon as work is seen', async () => {
    const sessions = [
      root,
      { ...root, sessionId: 'other' as SessionSummary['sessionId'] },
      {
        ...root,
        sessionId: 'unneeded' as SessionSummary['sessionId'],
      },
    ];
    const other = sessions[1]!;
    const roster = vi.fn(async () => sessions);
    const joined = vi.fn();
    const projections = vi.fn(
      async (id: SessionSummary['sessionId'], active: AbortSignal) => {
        if (id !== root.sessionId) return emptyView;
        await new Promise<void>((resolve) => {
          active.addEventListener(
            'abort',
            () => {
              joined();
              resolve();
            },
            { once: true },
          );
        });
        active.throwIfAborted();
        return emptyView;
      },
    );
    const goal = vi.fn(
      async (id: SessionSummary['sessionId']): Promise<GoalView | undefined> =>
        id === other.sessionId
          ? {
              id: 'work' as GoalView['id'],
              phase: 'active',
              activation: 'armed',
              revision: 1,
              objective: 'fixture',
              maxGoalRounds: 1,
              roundsStarted: 0,
              createdAt: 1,
              updatedAt: 1,
            }
          : undefined,
    );
    const sample = await readNativeProfileActivity(
      reads({ sessions: roster, projections, goal }),
      AbortSignal.timeout(1_000),
    );
    expect(sample).toEqual({ work: new Set(['goal']), complete: false });
    expect(joined).toHaveBeenCalledOnce();
    expect(roster).toHaveBeenCalledOnce();
    expect(projections.mock.calls.map(([id]) => id)).toEqual([
      root.sessionId,
      other.sessionId,
    ]);
  });

  it.each(['schedule', 'goal'] as const)(
    'reads already queued %s work from a native projection',
    async (kind) => {
      expect(
        await readNativeProfileActivity(
          reads({
            projections: async () => ({
              kind: 'sequenced',
              asOfSeq: 1,
              values: {
                inbox: {
                  'next-turn': [
                    { id: 'native-input', role: 'user', source: { kind } },
                  ],
                  'next-step': [],
                },
              },
            }),
          }),
          signal,
        ),
      ).toEqual({ work: new Set([kind]), complete: false });
    },
  );

  it.each(['armed', 'disarmed'] as const)(
    'only recognizes an armed live goal between turns: %s',
    async (activation) => {
      const goal: GoalView = {
        id: 'goal' as GoalView['id'],
        activation,
        phase: 'active',
        revision: 1,
        objective: 'fixture',
        maxGoalRounds: 4,
        roundsStarted: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      expect(
        await readNativeProfileActivity(
          reads({
            goal: async () => goal,
          }),
          signal,
        ),
      ).toEqual({
        work: new Set(activation === 'armed' ? ['goal'] : []),
        complete: activation === 'disarmed',
      });
    },
  );

  it('does not mistake unavailable or unsequenced reads for work evidence', async () => {
    expect(
      await readNativeProfileActivity(
        reads({
          jobs: async () => {
            throw Error('job roster unavailable');
          },
          projections: async () => ({
            kind: 'migration-required',
            values: {
              inbox: {
                'next-turn': [{ id: 'historical', role: 'user' }],
                'next-step': [],
              },
            },
          }),
        }),
        signal,
      ),
    ).toEqual({ work: new Set(), complete: false });
  });
  it.each([{ sessions: [] }, { sessions: [root] }])(
    'checks unowned Jobs for an account with Sessions $sessions',
    async ({ sessions }) => {
      const jobs = vi.fn(async (): ReturnType<Reader['jobs']> => ({
        type: 'rows',
        jobs: [],
      }));
      const options = reads({ sessions: async () => sessions, jobs });
      await expect(readNativeProfileActivity(options, signal)).resolves.toEqual(
        {
          work: new Set(),
          complete: true,
        },
      );
      expect(jobs).toHaveBeenCalledWith(undefined, signal);
      jobs.mockResolvedValueOnce({
        type: 'rows',
        jobs: [
          {
            id: 'unowned' as JobView['id'],
            kind: 'bash',
            label: 'fixture',
            startedAt: 1,
            status: 'running',
            output: { earliest: 0, total: 0 },
          },
        ],
      });
      await expect(readNativeProfileActivity(options, signal)).resolves.toEqual(
        {
          work: new Set(['job']),
          complete: false,
        },
      );
    },
  );

  it('rejects roster changes during a negative sample', async () => {
    const sessions = vi
      .fn()
      .mockResolvedValueOnce([root])
      .mockResolvedValueOnce([]);
    await expect(
      readNativeProfileActivity(reads({ sessions }), signal),
    ).resolves.toEqual({
      work: new Set(),
      complete: false,
    });
  });

  it('records visible transient work from the existing native control stream', () => {
    expect(isNativeActivityProjection('inbox', emptyView.values.inbox)).toBe(
      false,
    );
    expect(
      isNativeActivityProjection('inbox', {
        'next-turn': [],
        'next-step': [
          { id: 'scheduled', role: 'user', source: { kind: 'schedule' } },
        ],
      }),
    ).toBe(true);
    expect(isNativeActivityProjection('turnOutline', [])).toBe(true);
    expect(isNativeActivityProjection('subagentTiming', {})).toBe(true);
    expect(isNativeActivityProjection('sessionTitle', {})).toBe(false);
  });
});
