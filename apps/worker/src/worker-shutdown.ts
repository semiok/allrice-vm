import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, type WebSocketServer } from 'ws';
import { stopDEntryBrowserWorkspaces } from './browser-control/d-entry-workspace.js';

/** Node's HTTP close does not own sockets after an upgrade. Keep custody
 * from accept through the handshake and give protocol owners time to close. */
export function ownWorkerHttpSockets(server: Server, graceMs = 750) {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return {
    get remaining() {
      return sockets.size;
    },
    close() {
      const joined = Promise.all(
        [...sockets].map(
          (socket) =>
            new Promise<void>((resolve) => socket.once('close', resolve)),
        ),
      );
      const cleanup = setTimeout(() => {
        for (const socket of sockets) socket.destroy();
      }, graceMs);
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      })
        .then(() => joined)
        .then(() => {})
        .finally(() => clearTimeout(cleanup));
    },
  };
}

/** Notify attached peers before retiring half-handshakes and consumers that
 * cannot read a close frame. The caller still has to join its owners. */
export function closeUpgradeTransports(
  server: WebSocketServer,
  sockets: ReadonlySet<Duplex>,
) {
  for (const peer of server.clients)
    if (peer.readyState === WebSocket.OPEN) peer.close(1012);
  const cleanup = setTimeout(() => {
    for (const socket of sockets) socket.destroy();
    for (const peer of server.clients) peer.terminate();
  }, 500);
  return () => clearTimeout(cleanup);
}

export const workerShutdownBudgetMs = 35_000;

export interface WorkerShutdownTask {
  name: string;
  run(): unknown | Promise<unknown>;
}

/** Call admission fences synchronously, then retain the original rejection for
 * the final all-settled drain. A sync throw must not skip other owners. */
export function startWorkerShutdownTask(run: WorkerShutdownTask['run']) {
  let task: Promise<unknown>;
  try {
    task = Promise.resolve(run());
  } catch (error) {
    task = Promise.reject(error);
  }
  void task.catch(() => undefined);
  return task;
}

export class WorkerShutdownError extends AggregateError {
  readonly code = 'WORKER_SHUTDOWN_UNCONFIRMED';
  constructor(
    readonly failures: readonly { name: string; error: unknown }[],
    readonly unjoined = false,
  ) {
    super(
      failures.map(({ error }) => error),
      'Worker shutdown remains unconfirmed',
    );
  }
}

/** A successful Host recovery can resolve its own failure and release the
 * pool held for that recovery. Other failed Worker owners still need proof. */
export function canFinishWorkerAfterModelRecovery(error: unknown) {
  return (
    error instanceof WorkerShutdownError &&
    !error.unjoined &&
    error.failures.some(({ name }) => name === 'person_vm_host') &&
    error.failures.every(
      ({ name }) => name === 'person_vm_host' || name === 'database',
    )
  );
}

/** This drains existing owners; it neither kills processes nor invents a new
 * lifecycle. Dependent stages stay ordered even when a prior stage rejects. */
export async function closeWorkerResources(input: {
  drainTasks: readonly WorkerShutdownTask[];
  waitForProducerRoots(): Promise<unknown>;
  stopCloudProjects(): Promise<unknown>;
  closeHarness(): Promise<unknown>;
  waitForInventory(): Promise<unknown>;
  verifyRuntimeClosure(): Promise<unknown>;
  removeCapabilities(): Promise<unknown>;
  closeDatabase(failedStages: readonly string[]): Promise<unknown>;
  timeoutMs?: number;
  observe?(event: {
    phase: 'started' | 'finished' | 'failed' | 'timeout';
    stage: string;
    remaining: number;
  }): void;
}) {
  const failures: { name: string; error: unknown }[] = [];
  const deadline =
    performance.now() + (input.timeoutMs ?? workerShutdownBudgetMs);
  async function settle(tasks: readonly WorkerShutdownTask[]) {
    const outstanding = new Set(tasks.map(({ name }) => name));
    let alarm: ReturnType<typeof setTimeout> | undefined;
    const report = (
      stage: string,
      phase: 'started' | 'finished' | 'failed' | 'timeout',
    ) => input.observe?.({ stage, phase, remaining: outstanding.size });
    const joined = Promise.all(
      tasks.map(async ({ name, run }) => {
        report(name, 'started');
        try {
          await startWorkerShutdownTask(run);
          if (outstanding.delete(name)) report(name, 'finished');
        } catch (error) {
          if (outstanding.delete(name)) {
            failures.push({ name, error });
            report(name, 'failed');
          }
        }
      }),
    );
    try {
      await Promise.race([
        joined,
        new Promise<void>((_, reject) => {
          alarm = setTimeout(
            () => {
              for (const name of outstanding) {
                outstanding.delete(name);
                failures.push({
                  name,
                  error: Error('WORKER_SHUTDOWN_TIMEOUT'),
                });
                report(name, 'timeout');
              }
              // An unjoined owner can still use dependent resources.
              reject(new WorkerShutdownError(failures, true));
            },
            Math.max(0, deadline - performance.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(alarm);
    }
  }
  await settle([
    ...input.drainTasks,
    { name: 'd_entry_browser_workspaces', run: stopDEntryBrowserWorkspaces },
  ]);
  // In-flight claim/admission/retained children must settle before pool close.
  await settle([{ name: 'producer_roots', run: input.waitForProducerRoots }]);
  await settle([{ name: 'cloud_services', run: input.stopCloudProjects }]);
  await settle([{ name: 'harness', run: input.closeHarness }]);
  // A previously started heartbeat must not overwrite the final physical view.
  await settle([{ name: 'inventory_drain', run: input.waitForInventory }]);
  await settle([
    { name: 'runtime_close_readback', run: input.verifyRuntimeClosure },
  ]);
  await settle([
    { name: 'worker_capabilities', run: input.removeCapabilities },
  ]);
  await settle([
    {
      name: 'database',
      run: () => input.closeDatabase(failures.map(({ name }) => name)),
    },
  ]);
  if (failures.length) throw new WorkerShutdownError(failures);
}
