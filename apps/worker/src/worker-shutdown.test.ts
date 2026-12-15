import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  canFinishWorkerAfterModelRecovery,
  closeWorkerResources,
  startWorkerShutdownTask,
  WorkerShutdownError,
} from './worker-shutdown.js';

it('releases the maintenance pool only when the failed Host was the remaining owner', () => {
  const failure = new Error('outstanding cleanup');
  const shutdown = (...names: string[]) =>
    new WorkerShutdownError(names.map((name) => ({ name, error: failure })));
  expect(
    canFinishWorkerAfterModelRecovery(shutdown('person_vm_host', 'database')),
  ).toBe(true);
  expect(
    canFinishWorkerAfterModelRecovery(
      shutdown('person_vm_host', 'harness', 'database'),
    ),
  ).toBe(false);
  expect(canFinishWorkerAfterModelRecovery(shutdown('database'))).toBe(false);
  expect(canFinishWorkerAfterModelRecovery(failure)).toBe(false);
});

const deferred = () => {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
function plan() {
  const order: string[] = [];
  const step = (name: string) =>
    vi.fn(async () => {
      order.push(name);
    });
  return {
    order,
    input: {
      drainTasks: [],
      waitForProducerRoots: step('roots'),
      stopCloudProjects: step('cloud'),
      closeHarness: step('harness'),
      waitForInventory: step('inventory'),
      verifyRuntimeClosure: step('readback'),
      removeCapabilities: step('capabilities'),
      closeDatabase: step('database'),
    },
  };
}

describe('Worker shutdown ownership and dependency drain', () => {
  it('invokes every independent owner even when an earlier close throws synchronously', async () => {
    const p = plan(),
      later = vi.fn(),
      original = Error('auth close');
    const result = closeWorkerResources({
      ...p.input,
      drainTasks: [
        {
          name: 'auth',
          run() {
            throw original;
          },
        },
        { name: 'probe', run: later },
      ],
    });
    await expect(result).rejects.toMatchObject({
      code: 'WORKER_SHUTDOWN_UNCONFIRMED',
      errors: [original],
    });
    expect(later).toHaveBeenCalledOnce();
    expect(p.order).toEqual([
      'roots',
      'cloud',
      'harness',
      'inventory',
      'readback',
      'capabilities',
      'database',
    ]);
  });
  it('does not skip final closure readback or DB close on roots/cloud/pool failure', async () => {
    const p = plan();
    p.input.waitForProducerRoots.mockRejectedValueOnce(Error('roots'));
    p.input.stopCloudProjects.mockRejectedValueOnce(Error('cloud'));
    p.input.closeHarness.mockRejectedValueOnce(Error('pool'));
    const error = await closeWorkerResources(p.input).catch((value) => value);
    expect(error).toBeInstanceOf(WorkerShutdownError);
    expect(error.failures.map((f: { name: string }) => f.name)).toEqual([
      'producer_roots',
      'cloud_services',
      'harness',
    ]);
    expect(p.input.closeDatabase).toHaveBeenCalledExactlyOnceWith([
      'producer_roots',
      'cloud_services',
      'harness',
    ]);
    expect(p.order).toEqual([
      'inventory',
      'readback',
      'capabilities',
      'database',
    ]);
  });
  it('waits for a slow second control after the first has rejected', async () => {
    const p = plan(),
      pending = deferred();
    const task = closeWorkerResources({
      ...p.input,
      drainTasks: [
        { name: 'once', run: () => Promise.reject(Error('once')) },
        { name: 'recurring', run: () => pending.promise },
      ],
    });
    void task.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.order).toEqual([]);
    pending.resolve();
    await expect(task).rejects.toMatchObject({ failures: [{ name: 'once' }] });
    expect(p.input.closeDatabase).toHaveBeenCalledOnce();
  });
  it('waits for the current inventory write before final readback', async () => {
    const p = plan(),
      pending = deferred();
    p.input.waitForInventory.mockImplementation(() => pending.promise);
    const task = closeWorkerResources(p.input);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.input.verifyRuntimeClosure).not.toHaveBeenCalled();
    expect(p.input.closeDatabase).not.toHaveBeenCalled();
    pending.resolve();
    await task;
    expect(p.order).toEqual([
      'roots',
      'cloud',
      'harness',
      'readback',
      'capabilities',
      'database',
    ]);
  });
  it('retains readback, capability and DB failures without claiming success', async () => {
    const p = plan();
    p.input.verifyRuntimeClosure.mockRejectedValueOnce(undefined);
    p.input.removeCapabilities.mockRejectedValueOnce(null);
    p.input.closeDatabase.mockRejectedValueOnce(false);
    await expect(closeWorkerResources(p.input)).rejects.toMatchObject({
      errors: [undefined, null, false],
    });
  });
  it('does not swallow a falsey independent rejection', async () => {
    const p = plan();
    await expect(
      closeWorkerResources({
        ...p.input,
        drainTasks: [{ name: 'owner', run: () => Promise.reject(0) }],
      }),
    ).rejects.toMatchObject({ errors: [0] });
  });
  it('begins the fence synchronously and preserves its exact promise outcome', async () => {
    const start = vi.fn(() => {
      throw Error('fence');
    });
    const task = startWorkerShutdownTask(start);
    expect(start).toHaveBeenCalledOnce();
    await expect(task).rejects.toThrow('fence');
  });
  it('returns only after the last DB cleanup has settled', async () => {
    const p = plan(),
      pending = deferred();
    p.input.closeDatabase.mockImplementation(() => pending.promise);
    let settled = false;
    const task = closeWorkerResources(p.input).then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    pending.resolve();
    await task;
    expect(settled).toBe(true);
  });
});

it('reports a delayed owner and finishes the same shutdown after that owner joins', async () => {
  const p = plan();
  const owner = deferred();
  const timeout = deferred();
  const observe = vi.fn(({ phase }) => {
    if (phase === 'timeout') timeout.resolve();
  });
  const run = vi.fn(() => owner.promise);
  const closing = closeWorkerResources({
    ...p.input,
    drainTasks: [{ name: 'account-mux', run }],
    timeoutMs: 25,
    observe,
  });
  await timeout.promise;
  expect(observe).toHaveBeenCalledWith({
    stage: 'account-mux',
    phase: 'timeout',
    remaining: 1,
  });
  expect(p.input.closeDatabase).not.toHaveBeenCalled();
  expect(p.input.closeHarness).not.toHaveBeenCalled();
  owner.resolve();
  await closing;
  expect(run).toHaveBeenCalledOnce();
  expect(p.input.closeHarness).toHaveBeenCalledOnce();
  expect(p.input.closeDatabase).toHaveBeenCalledOnce();
});

it('joins idle keep-alive and an orphan upgrade socket before releasing the listen port', async () => {
  const { createServer } = await import('node:http');
  const { connect } = await import('node:net');
  const { ownWorkerHttpSockets } = await import('./worker-shutdown.js');
  const server = createServer((_request, reply) => reply.end('owned'));
  const owned = ownWorkerHttpSockets(server, 25);
  const upgraded = once(server, 'upgrade');
  server.on('upgrade', () => {}); // Simulate an authentication/upgrade handler that never replies.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await fetch(`http://127.0.0.1:${port}`).then((reply) => reply.text());
  const orphan = connect(port, '127.0.0.1');
  const closed = once(orphan, 'close');
  await once(orphan, 'connect');
  orphan.write(
    'GET /mux HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  );
  await upgraded;
  expect(owned.remaining).toBe(2);
  await owned.close();
  await closed;
  expect(owned.remaining).toBe(0);
  await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
});
