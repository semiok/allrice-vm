import { describe, expect, it } from 'vitest';
import {
  emptyEmployeeFramePool,
  employeeFrameLimit,
  updateEmployeeFramePool,
} from './employee-frame-pool';

function journey() {
  let pool = emptyEmployeeFramePool();
  function select(
    employeeInstanceId: string,
    workspaceId = 'workspace',
    threadId?: string,
    query = employeeInstanceId,
  ) {
    pool = updateEmployeeFramePool(pool, {
      type: 'select',
      request: {
        query,
        selection: { workspaceId, employeeInstanceId, threadId },
      },
    });
    return pool.frames.find(
      (frame) => frame.selection.employeeInstanceId === employeeInstanceId,
    );
  }
  function apply(action: Parameters<typeof updateEmployeeFramePool>[1]) {
    pool = updateEmployeeFramePool(pool, action);
  }
  function open(name: string) {
    const frame = select(name)!;
    apply({ type: 'ready', id: frame.id });
    return frame.id;
  }
  return {
    get pool() {
      return pool;
    },
    select,
    apply,
    open,
  };
}

describe('employee workbench frame pool', () => {
  it('promotes a ready frame synchronously and closes the least recent non-visible frame before opening another', () => {
    const state = journey();
    const a = state.open('a');
    const b = state.open('b');
    const c = state.open('c');
    const d = state.open('d');
    const e = state.open('e');
    expect(employeeFrameLimit).toBe(5);
    expect(state.select('a')?.id).toBe(a);
    expect(state.pool.visible).toBe(a);
    expect(state.select('f')).toBeUndefined();
    expect(state.pool.frames.map(({ id, phase }) => [id, phase])).toEqual([
      [a, 'ready'],
      [b, 'closing'],
      [c, 'ready'],
      [d, 'ready'],
      [e, 'ready'],
    ]);
    state.apply({ type: 'joined', id: b, confirmed: true });
    const f = state.pool.frames.find((frame) => frame.query === 'f')!;
    expect(f.phase).toBe('opening');
    expect(state.pool.visible).toBe(a);
    state.apply({ type: 'ready', id: f.id });
    expect(state.pool.visible).toBe(f.id);
  });

  it('reserves one background slot for an existing conversation without changing the foreground', () => {
    const state = journey();
    const a = state.open('a');
    const prewarm = (employeeInstanceId: string, threadId?: string) =>
      state.apply({
        type: 'prewarm',
        request: {
          query: employeeInstanceId,
          selection: { workspaceId: 'workspace', employeeInstanceId, threadId },
        },
        source: 'current-page',
      });
    prewarm('a', 'root');
    prewarm('empty');
    expect(state.pool.frames).toHaveLength(1);
    prewarm('b', 'known-b');
    prewarm('c', 'known-c');
    expect(state.pool.visible).toBe(a);
    expect(state.pool.wanted).toBeUndefined();
    const b = state.pool.frames.at(-1)!;
    expect(b).toMatchObject({
      query: 'b',
      phase: 'opening',
      backgroundSource: 'current-page',
    });
    state.apply({ type: 'ready', id: b.id });
    expect(state.pool.visible).toBe(a);
    for (const name of ['c', 'd', 'e']) {
      prewarm(name, 'known-' + name);
      state.apply({ type: 'ready', id: state.pool.frames.at(-1)!.id });
    }
    prewarm('f', 'known-f');
    expect(state.pool.frames.map(({ query }) => query)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(state.pool.visible).toBe(a);
    state.apply({ type: 'reset' });
    expect(state.pool.frames.every(({ phase }) => phase === 'closing')).toBe(
      true,
    );
  });

  it('ignores late readiness when the user abandons a cold employee', () => {
    const state = journey();
    const a = state.open('a');
    const b = state.select('b')!.id;
    const c = state.select('c')!.id;
    state.apply({ type: 'ready', id: b });
    expect(state.pool.visible).toBe(a);
    expect(state.pool.frames.find(({ id }) => id === b)?.phase).toBe('closing');
    state.apply({ type: 'ready', id: c });
    expect(state.pool.visible).toBe(c);
  });

  it('joins a superseded pending thread before opening the latest selection for the employee', () => {
    const state = journey();
    const a = state.open('a');
    const b = state.select('b', 'workspace', 'old-thread')!.id;
    state.select('b', 'workspace', 'new-thread');
    expect(state.pool.frames.find((frame) => frame.id === b)?.phase).toBe(
      'closing',
    );
    state.apply({ type: 'ready', id: b });
    expect(state.pool.visible).toBe(a);
    state.apply({ type: 'joined', id: b, confirmed: true });
    const latest = state.pool.frames.find(
      (frame) => frame.phase === 'opening',
    )!;
    expect(latest.selection.threadId).toBe('new-thread');
    state.apply({ type: 'ready', id: latest.id });
    expect(state.pool.visible).toBe(latest.id);
    expect(state.pool.wanted).toBeUndefined();
  });

  it('starts the explicit new conversation only after the default opening has joined', () => {
    const state = journey();
    state.open('a');
    const opening = state.select('b')!;
    state.select('b', 'workspace', undefined, 'new=explicit-operation');
    expect(state.pool.frames.find(({ id }) => id === opening.id)?.phase).toBe(
      'closing',
    );
    state.apply({ type: 'joined', id: opening.id, confirmed: true });
    expect(
      state.pool.frames.find(({ phase }) => phase === 'opening')?.query,
    ).toBe('new=explicit-operation');
  });

  it('immediately fences revoked and old-workspace frames and awaits joined proof', () => {
    const state = journey();
    const a = state.open('a');
    const b = state.open('b');
    state.apply({ type: 'invalidate', id: a });
    expect(state.pool.visible).toBe(b);
    expect(state.select('c', 'next-workspace')).toBeUndefined();
    expect(state.pool.visible).toBeUndefined();
    state.apply({ type: 'joined', id: a, confirmed: true });
    state.apply({ type: 'joined', id: b, confirmed: false });
    expect(state.pool.frames).toMatchObject([{ id: b, phase: 'unconfirmed' }]);
    expect(state.select('c', 'next-workspace')).toBeUndefined();
    state.apply({ type: 'reset' });
    expect(state.pool.wanted).toBeUndefined();
  });
});
