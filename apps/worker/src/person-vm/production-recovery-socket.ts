import { addAbortListener } from 'node:events';
import { chmod, mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UuidSchema, type RequestContext } from '@allrice/contracts';
import { DataAccessError, type authenticateSession } from '@allrice/database';
import { PersonVmError, PersonVmUpgradeBlocked } from '@allrice/person-vm';
import {
  upgradeMaintenanceOperations,
  type UpgradeMaintenanceRequest,
} from './host-lifecycle/account-upgrade-maintenance.js';
import { ownWorkerHttpSockets } from '../worker-shutdown.js';
import { ProductionAccountDiskPoolPauseFailed } from './production-disk-preprovision.js';

export type ProductionShutdownStatus = Readonly<{
  bootId: string;
  pid: number;
  attemptId: string;
}> &
  (
    | Readonly<{ state: 'checking' }>
    | Readonly<{
        state: 'draining';
        stage?: string;
        pendingStages?: readonly string[];
        sockets?: number;
      }>
    | Readonly<{ state: 'deferred'; reason: string }>
    | Readonly<{
        state: 'drain-failed';
        reason: string;
        stage?: string;
        pendingStages?: readonly string[];
        sockets?: number;
      }>
  );

export function productionMaintenanceFailureCode(
  error: unknown,
  fallback: string,
) {
  if (error instanceof ProductionAccountDiskPoolPauseFailed)
    return 'PREPROVISION_PAUSE';
  return error instanceof PersonVmError ? error.code : fallback;
}

export async function openProductionRecoverySocket(input: {
  authenticate: typeof authenticateSession;
  recover(context: RequestContext, signal: AbortSignal): Promise<number>;
  pending(): boolean;
  upgrade?: {
    bootId: string;
    authenticate(
      token: string,
      signal?: AbortSignal,
    ): Promise<RequestContext | null>;
    drainTimeoutMs?: number;
    maintain?(
      context: RequestContext,
      target: UpgradeMaintenanceRequest,
      signal: AbortSignal,
      publish: (result: object) => void,
    ): Promise<void>;
    drain(
      context: RequestContext,
      signal: AbortSignal,
      onAuthorized?: () => void,
    ): Promise<Readonly<{ stopped: number; expiresAt: string }>>;
    claimShutdown?(
      context: RequestContext,
      expiresAt: string,
      signal: AbortSignal,
    ): Promise<() => void>;
  };
  shutdown?: {
    authenticate(token: string): Promise<RequestContext | null>;
    authorize(context: RequestContext): Promise<unknown>;
    status(): ProductionShutdownStatus | undefined;
  };
}) {
  // Binding under a 0700 directory prevents access by another local UID,
  // including while the socket itself is being created.
  // Keep the path short enough for Unix sockets on Darwin.
  const directory = await mkdtemp(join(tmpdir(), 'ar-recovery-'));
  const path = join(directory, 'owner');
  const requests = new Set<Promise<void>>();
  const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    const recovery = request.method === 'POST' && request.url === '/recover';
    const claim = request.url === '/shutdown-after-drain';
    const maintenance = upgradeMaintenanceOperations.find(
      (operation) => request.url === '/' + operation,
    );
    const upgrade =
      request.method === 'POST' &&
      (request.url === '/drain-for-upgrade' ||
        (claim && input.upgrade?.claimShutdown) ||
        (maintenance && input.upgrade?.maintain))
        ? input.upgrade
        : undefined;
    const shutdown =
      request.method === 'GET' && request.url === '/shutdown-status'
        ? input.shutdown
        : undefined;
    if (
      (!recovery && !shutdown && !upgrade) ||
      request.headers.origin ||
      request.headers['transfer-encoding'] ||
      (request.headers['content-length'] ?? '0') !== '0'
    ) {
      response.writeHead(404, { connection: 'close' }).end();
      return;
    }
    const token =
      request.headers.authorization?.match(/^Bearer ([^\s]+)$/)?.[1];
    const disconnected = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) disconnected.abort();
    });
    const deadline =
      !claim && upgrade?.drainTimeoutMs !== undefined
        ? AbortSignal.timeout(upgrade.drainTimeoutMs)
        : undefined;
    const active = deadline
      ? AbortSignal.any([disconnected.signal, deadline])
      : disconnected.signal;
    function writeStatus(status: number, value?: object) {
      if (response.destroyed || response.writableEnded) return;
      response
        .writeHead(status, {
          'cache-control': 'no-store',
          connection: 'close',
          ...(value && { 'content-type': 'application/json' }),
        })
        .end(value && JSON.stringify(value));
    }
    // Both authentication reads stay owned until they settle. Bound their
    // reply and prevent a late result from starting maintenance.
    const waitingForAuth =
      deadline &&
      addAbortListener(deadline, () =>
        writeStatus(409, { code: 'DRAIN_AUTH_TIMEOUT' }),
      );
    const onAuthorized = () => waitingForAuth?.[Symbol.dispose]();
    const work = (async () => {
      const context = token
        ? await (shutdown?.authenticate(token) ??
            (deadline
              ? upgrade?.authenticate(token, active)
              : upgrade?.authenticate(token)) ??
            input.authenticate(token))
        : null;
      active.throwIfAborted();
      if (!context) {
        writeStatus(401);
        return;
      }
      if (upgrade) {
        if (request.headers['x-allrice-worker-boot'] !== upgrade.bootId) {
          writeStatus(409, { code: 'WORKER_BOOT_MISMATCH' });
          return;
        }
        try {
          if (maintenance && upgrade.maintain) {
            const person = UuidSchema.safeParse(
              request.headers['x-allrice-person-id'],
            );
            const vm = UuidSchema.safeParse(request.headers['x-allrice-vm-id']);
            const generation = UuidSchema.safeParse(
              request.headers['x-allrice-host-generation'],
            );
            if (
              !person.success ||
              !vm.success ||
              !generation.success ||
              request.headers['x-allrice-force'] !== undefined
            ) {
              writeStatus(400);
              return;
            }
            await upgrade.maintain(
              context,
              {
                operation: maintenance,
                bootId: upgrade.bootId,
                personId: person.data,
                vmId: vm.data,
                generation: generation.data,
              },
              active,
              (result) => {
                onAuthorized();
                writeStatus(200, {
                  ...result,
                  requestId: context.requestId,
                  bootId: upgrade.bootId,
                });
              },
            );
            return;
          }
          if (claim) {
            const expected = request.headers['x-allrice-drain-expires'];
            if (typeof expected !== 'string' || !upgrade.claimShutdown) {
              writeStatus(400);
              return;
            }
            const shutdown = await upgrade.claimShutdown(
              context,
              expected,
              disconnected.signal,
            );
            // The Host already owns the shutdown. Queue it after attempting
            // the acknowledgement, even if the peer drops the response.
            writeStatus(202);
            setImmediate(shutdown);
            return;
          }
          const drained = deadline
            ? await upgrade.drain(context, active, onAuthorized)
            : await upgrade.drain(context, active);
          deadline?.throwIfAborted();
          writeStatus(200, { ...drained, bootId: upgrade.bootId });
        } catch (error) {
          if (
            maintenance &&
            error instanceof DataAccessError &&
            (error.code === 'authentication_required' ||
              error.code === 'authorization_denied')
          ) {
            writeStatus(403);
            return;
          }
          const code = productionMaintenanceFailureCode(
            error,
            'DRAIN_UNCONFIRMED',
          );
          const outcome = {
            requestId: context.requestId,
            code,
            ...(error instanceof PersonVmUpgradeBlocked && {
              phase: error.phase,
            }),
          };
          console.warn('[MET-273] upgrade drain declined', outcome);
          writeStatus(409, outcome);
        }
      } else if (shutdown) {
        await shutdown.authorize(context);
        disconnected.signal.throwIfAborted();
        const current = shutdown.status();
        writeStatus(current ? 200 : 404, current);
      } else {
        const released = await input.recover(context, disconnected.signal);
        writeStatus(200, { released });
      }
    })()
      .catch(() => writeStatus(shutdown ? 403 : 409))
      .finally(onAuthorized);
    requests.add(work);
    function settled() {
      requests.delete(work);
      if (!input.pending()) void close().catch(() => {});
    }
    void work.then(settled, settled);
  });
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  const connections = ownWorkerHttpSockets(server);
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= connections
      .close()
      .catch((error: unknown) => {
        if (server.listening) throw error;
      })
      .then(async () => {
        // A disconnected client can release its socket while authentication or
        // recovery still owns database work. The pool must outlive both.
        await Promise.allSettled([...requests]);
        await rmdir(directory);
      }));
  }
  try {
    await chmod(directory, 0o700);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { path, close };
}
