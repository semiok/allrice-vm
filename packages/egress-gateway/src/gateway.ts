import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import type {
  PersonVmBinding,
  PersonVmEgressPort,
  PersonVmEgressReceipt,
} from '@allrice/person-vm';
import {
  EgressError,
  type EgressDependencies,
  type EgressPolicy,
  type EgressProvisioner,
  type EgressRequest,
  type EgressResponse,
  type GuestEgressAccess,
  type ManagedHostService,
} from './contract.js';
import { createVmPublicProxy } from './public-proxy.js';

function exact(a: PersonVmBinding, b: PersonVmBinding) {
  return (
    a.vmId === b.vmId &&
    a.personId === b.personId &&
    a.organizationId === b.organizationId &&
    a.instanceId === b.instanceId &&
    a.leaseEpoch === b.leaseEpoch
  );
}
type BindingState = {
  receipt: PersonVmEgressReceipt;
  capability: string;
  controller: AbortController;
  server: Server;
  inflight: Set<Promise<unknown>>;
  active: boolean;
  rollbackPending: boolean;
  installedMount: string | null;
  origin: string;
  publicProxy?: ReturnType<typeof createVmPublicProxy>;
};
export class EgressPrepareRollbackError extends AggregateError {
  constructor(prepare: unknown, rollback: unknown) {
    super([prepare, rollback], 'EGRESS_PREPARE_FAILED', { cause: prepare });
    this.name = 'EgressPrepareRollbackError';
  }
}
function close(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) =>
      error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')
        ? reject(error)
        : resolve(),
    );
    server.closeAllConnections();
  });
}
export async function sendEgressResponse(
  res: ServerResponse,
  response: EgressResponse,
  signal?: AbortSignal,
) {
  const drained = finished(res, { cleanup: true });
  void drained.catch(() => {});
  const closed = res.closed
    ? Promise.resolve()
    : new Promise<void>((resolve) => res.once('close', resolve));
  const abort = () => res.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    res.writeHead(response.status, {
      'content-type': response.contentType,
      'content-length': response.body.byteLength,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(response.body);
    await drained;
  } catch (error) {
    res.destroy();
    await closed;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
async function sendError(
  res: ServerResponse,
  error: unknown,
  signal: AbortSignal,
) {
  if (res.closed || res.writableFinished) return;
  if (res.destroyed || res.headersSent) {
    const closed = new Promise<void>((resolve) => res.once('close', resolve));
    res.destroy();
    await closed;
    return;
  }
  try {
    if (
      error instanceof EgressError &&
      error.code === 'DENIED' &&
      error.modelDenial === 'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED'
    )
      res.setHeader('x-allrice-model-denial', error.modelDenial);
    await sendEgressResponse(
      res,
      {
        status:
          error instanceof EgressError &&
          ['DENIED', 'STALE_BINDING'].includes(error.code)
            ? 403
            : 502,
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            code: error instanceof EgressError ? error.code : 'UNAVAILABLE',
          }),
        ),
      },
      signal,
    );
  } catch {
    // sendResponse rejects only after the failed response has actually closed.
  }
}
function denied() {
  return new EgressError('DENIED');
}

async function waitForManagedAdmission(
  admission: Promise<void>,
  signal: AbortSignal,
) {
  let reject!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const listener = addAbortListener(signal, () => reject(signal.reason));
  try {
    await Promise.race([admission, cancelled]);
  } finally {
    listener[Symbol.dispose]();
  }
}

/** Host factory. No default authority, fixture implementation or platform credentials. */
export function createEgressGateway(
  options: EgressDependencies & {
    policy: EgressPolicy;
    provisioner: EgressProvisioner;
    services?: readonly ManagedHostService[];
    lifetime?: AbortSignal;
    publicProxy?: (
      binding: PersonVmBinding,
      signal: AbortSignal,
      transfer: (signal: AbortSignal) => Promise<void>,
    ) => Promise<void>;
    prepareRollbackSignal?: () => AbortSignal;
  },
) {
  // HTTP requests belong to the Host that created this gateway, independent
  // of the short-lived authorization scope that later prepares an endpoint.
  const runHostRequest = AsyncLocalStorage.snapshot();
  const states = new Map<string, BindingState>();
  const lanes = new Map<string, Promise<unknown>>();
  const routes = new Map(
    options.policy.routes.map((route) => [route.path, route]),
  );
  const services = options.services ?? [];
  if (
    new Set(services.map((service) => service.path)).size !== services.length ||
    services.some(
      (service) =>
        !service.id ||
        service.admissionOwner !== 'service' ||
        (typeof service.handle === 'function') ===
          (typeof service.resolve === 'function') ||
        !service.path.startsWith('/') ||
        /[?#\\]/.test(service.path) ||
        !['GET', 'POST'].includes(service.method) ||
        (service.timeoutMs !== undefined &&
          (!Number.isSafeInteger(service.timeoutMs) ||
            service.timeoutMs <= 0 ||
            service.timeoutMs > 2_147_483_647)) ||
        [...routes.values()].some(
          (route) =>
            route.path === service.path || route.matches?.(service.path),
        ),
    )
  )
    throw new EgressError('POLICY_INVALID');
  if (
    routes.size !== options.policy.routes.length ||
    [...routes.values()].some(
      (route) =>
        !route.path.startsWith('/') ||
        route.path.includes('?') ||
        route.path.includes('#') ||
        !route.id ||
        !Number.isSafeInteger(route.maxResponseBytes) ||
        route.maxResponseBytes <= 0 ||
        !Number.isSafeInteger(route.timeoutMs) ||
        route.timeoutMs <= 0 ||
        !route.origins.length ||
        route.origins.some((origin) => {
          try {
            const u = new URL(origin);
            return (
              u.origin !== origin ||
              u.protocol !== 'https:' ||
              !!u.username ||
              !!u.password ||
              !!u.port
            );
          } catch {
            return true;
          }
        }),
    )
  )
    throw new EgressError('POLICY_INVALID');

  function serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (lanes.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(action);
    lanes.set(id, next);
    void next
      .finally(() => {
        if (lanes.get(id) === next) lanes.delete(id);
      })
      .catch(() => {});
    return next;
  }
  function stateFor(receipt: PersonVmEgressReceipt) {
    const state = states.get(receipt.binding.vmId);
    if (
      !state?.active ||
      state.controller.signal.aborted ||
      state.receipt.bindingId !== receipt.bindingId ||
      !exact(state.receipt.binding, receipt.binding) ||
      state.receipt.gatewayPorts.length !== receipt.gatewayPorts.length ||
      state.receipt.gatewayPorts.some(
        (port, i) => port !== receipt.gatewayPorts[i],
      )
    )
      throw new EgressError('STALE_BINDING');
    return state;
  }
  async function read(
    state: BindingState,
    request: EgressRequest,
    signal: AbortSignal,
    deliver: (response: EgressResponse, signal: AbortSignal) => Promise<void>,
    fail: (error: unknown, signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    stateFor(state.receipt);
    signal.throwIfAborted();
    if (
      request.method !== 'GET' ||
      request.body.byteLength ||
      !request.path.startsWith('/') ||
      request.path.startsWith('//') ||
      request.path.includes('#') ||
      request.path.includes('\\')
    )
      throw denied();
    const url = new URL(request.path, 'http://egress.invalid');
    const matching = [...routes.values()].filter(
      (route) => route.path === url.pathname || route.matches?.(url.pathname),
    );
    const route = matching[0];
    if (
      !route ||
      matching.length !== 1 ||
      url.origin !== 'http://egress.invalid'
    )
      throw denied();
    using waiting = createLinkedAbortSignal([signal, state.controller.signal]);
    const waitingSignal = waiting.signal;
    const binding = state.receipt.binding;
    for (;;) {
      stateFor(state.receipt);
      waitingSignal.throwIfAborted();
      const context = await options.authority.context(binding, waitingSignal);
      await options.vm.assertAdmissionBinding(context, binding, waitingSignal);
      const permit = await options.admission.admit(
        context,
        binding,
        { participant: 'gateway', operationId: randomUUID() },
        waitingSignal,
      );
      try {
        if (permit.disposition === 'deferred') {
          const ready = await options.admission.waitUntilReady(
            context,
            permit,
            waitingSignal,
          );
          waitingSignal.throwIfAborted();
          if (!exact(ready, binding)) throw new EgressError('STALE_BINDING');
          // No I/O has started. Finally joins the old demand before fresh current
          // authority/admission; a later freeze can defer the new permit again.
          continue;
        }
        const outcome = await options.admission.queued(
          permit,
          async (queuedSignal) => {
            let activeEntered = false;
            try {
              return await options.admission.activate(
                permit,
                async (ownedSignal) => {
                  activeEntered = true;
                  using transfer = createLinkedAbortSignal(
                    [waitingSignal, queuedSignal, ownedSignal, permit.signal],
                    { timeoutMs: route.timeoutMs },
                  );
                  const activeSignal = transfer.signal;
                  try {
                    await options.vm.assertAdmissionBinding(
                      context,
                      binding,
                      activeSignal,
                    );
                    await options.authority.allow(
                      context,
                      binding,
                      route.id,
                      activeSignal,
                    );
                    const target = route.target(url.searchParams, url.pathname);
                    if (
                      !route.origins.includes(target.origin) ||
                      target.username ||
                      target.password ||
                      target.hash ||
                      target.protocol !== 'https:'
                    )
                      throw denied();
                    stateFor(state.receipt);
                    activeSignal.throwIfAborted();
                    const response = await options.transport.read(target, {
                      maxBytes: route.maxResponseBytes,
                      signal: activeSignal,
                    });
                    if (response.body.byteLength > route.maxResponseBytes)
                      throw new EgressError('LIMIT_EXCEEDED');
                    route.validate(response);
                    // Buffered reads never return new bytes after current permission was revoked.
                    await options.vm.assertAdmissionBinding(
                      context,
                      binding,
                      activeSignal,
                    );
                    await options.authority.allow(
                      context,
                      binding,
                      route.id,
                      activeSignal,
                    );
                    stateFor(state.receipt);
                    activeSignal.throwIfAborted();
                    const result =
                      route.transform?.(response, url.pathname, state.origin) ??
                      response;
                    if (result.body.byteLength > route.maxResponseBytes)
                      throw new EgressError('LIMIT_EXCEEDED');
                    await deliver(result, activeSignal);
                    return { ok: true as const };
                  } catch (error) {
                    // Transport and delivery contracts settle only after actual close/join.
                    await fail(error, activeSignal);
                    return { ok: false as const, error };
                  }
                },
                queuedSignal,
              );
            } catch (error) {
              if (activeEntered) throw error; // Unknown active/listener cleanup stays sticky.
              // No active callback/transport entered. Admission owns and joins
              // its pre-entry resources; report the canceled business outcome.
              await withLinkedAbortSignal(
                [waitingSignal, queuedSignal, permit.signal],
                (active) => fail(error, active),
              );
              return { ok: false as const, error };
            }
          },
          waitingSignal,
        );
        if (!outcome.ok) throw outcome.error;
        return;
      } catch (error) {
        await withLinkedAbortSignal([waitingSignal, permit.signal], (active) =>
          fail(error, active),
        );
        throw error;
      } finally {
        await options.admission.finish(permit);
      }
    }
  }
  async function retire(state: BindingState, signal: AbortSignal) {
    state.active = false;
    state.controller.abort(new EgressError('STALE_BINDING'));
    // Do not let one cleanup failure skip the model drain or transport shutdown.
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() =>
        options.revokeModel(state.receipt.binding, signal),
      ),
      Promise.resolve().then(() =>
        options.provisioner.remove(state.receipt.binding, signal),
      ),
      Promise.resolve().then(() => close(state.server)),
      Promise.allSettled([...state.inflight]),
    ]);
    const failures = cleanup.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'EGRESS_CLEANUP_INCOMPLETE',
      );
    if (state.publicProxy) {
      const counts = state.publicProxy.counts;
      if (Object.values(counts).some(Boolean)) {
        console.info('[allrice-vm-public-egress]', counts);
        state.publicProxy = undefined;
      }
    }
  }
  const port: PersonVmEgressPort & {
    prepare(
      binding: PersonVmBinding,
      preparation: { gatewayPorts: readonly number[]; mount: string },
      signal: AbortSignal,
      retained?: {
        receipt: PersonVmEgressReceipt;
        verify?: (access: GuestEgressAccess) => Promise<void>;
      },
    ): Promise<PersonVmEgressReceipt>;
    restore(
      receipt: PersonVmEgressReceipt,
      mount: string,
      signal: AbortSignal,
      verify?: (access: GuestEgressAccess) => Promise<void>,
    ): Promise<PersonVmEgressReceipt>;
    retireFailedPrepare(
      binding: PersonVmBinding,
      signal: AbortSignal,
    ): Promise<void>;
  } = {
    prepare(
      bindingInput,
      preparation,
      signal,
      retained?: {
        receipt: PersonVmEgressReceipt;
        verify?: (access: GuestEgressAccess) => Promise<void>;
      },
    ) {
      const binding = Object.freeze({ ...bindingInput });
      const gatewayPorts = Object.freeze([...preparation.gatewayPorts]);
      const mount = preparation.mount;
      return serial(binding.vmId, async () => {
        signal.throwIfAborted();
        const previous = states.get(binding.vmId);
        if (previous) {
          if (previous.rollbackPending) throw new EgressError('UNAVAILABLE');
          if (exact(previous.receipt.binding, binding) && previous.active) {
            // An initial empty lease port list may retry before its save ACK.
            // It reuses the actual allocated receipt, never allocates again.
            if (
              previous.installedMount !== mount ||
              (retained &&
                retained.receipt.bindingId !== previous.receipt.bindingId) ||
              (gatewayPorts.length > 0 &&
                (gatewayPorts.length !== previous.receipt.gatewayPorts.length ||
                  gatewayPorts.some(
                    (port, i) => port !== previous.receipt.gatewayPorts[i],
                  )))
            )
              throw new EgressError('POLICY_INVALID');
            return previous.receipt;
          }
          if (
            retained ||
            binding.leaseEpoch <= previous.receipt.binding.leaseEpoch
          )
            throw new EgressError('STALE_BINDING');
          await retire(previous, signal);
        }
        const endpoint = await options.provisioner.endpoint(
          binding.vmId,
          gatewayPorts,
          signal,
        );
        const origin = new URL(endpoint.guestOrigin);
        if (
          (options.publicProxy &&
            !['127.0.0.1', '::1'].includes(endpoint.host)) ||
          !Number.isInteger(endpoint.port) ||
          endpoint.port < 0 ||
          endpoint.port > 65535 ||
          origin.origin !== endpoint.guestOrigin ||
          origin.protocol !== 'http:' ||
          origin.username ||
          origin.password ||
          Number(origin.port || 80) !== endpoint.port ||
          (gatewayPorts.length > 0 &&
            (gatewayPorts.length !== 1 || gatewayPorts[0] !== endpoint.port))
        )
          throw new EgressError('POLICY_INVALID');
        const recovery =
          retained &&
          (await options.provisioner.readRetained?.(
            binding,
            mount,
            origin.origin,
            signal,
          ));
        if (
          retained &&
          (!recovery ||
            Boolean(recovery.access.publicProxyUrl) !==
              Boolean(options.publicProxy))
        )
          throw new EgressError('UNAVAILABLE');
        let receipt = Object.freeze({
          binding,
          bindingId: retained?.receipt.bindingId ?? randomUUID(),
          gatewayPorts: Object.freeze([endpoint.port]),
        });
        const state: BindingState = {
          receipt,
          capability:
            recovery?.access.capability ??
            randomBytes(32).toString('base64url'),
          controller: new AbortController(),
          inflight: new Set(),
          active: false,
          rollbackPending: false,
          installedMount: null,
          server: createServer(),
          origin: endpoint.guestOrigin,
        };
        const admitPublicProxy = options.publicProxy;
        if (admitPublicProxy) {
          const active = options.lifetime
            ? AbortSignal.any([state.controller.signal, options.lifetime])
            : state.controller.signal;
          state.publicProxy = createVmPublicProxy(
            active,
            () => {
              stateFor(state.receipt);
              active.throwIfAborted();
            },
            (signal, transfer) =>
              admitPublicProxy(state.receipt.binding, signal, transfer),
            recovery?.access.publicProxyUrl
              ? new URL(recovery.access.publicProxyUrl).password
              : undefined,
          );
        }
        function trackRequest(operation: Promise<void>) {
          state.inflight.add(operation);
          void operation
            .finally(() => state.inflight.delete(operation))
            .catch(() => {});
        }
        function ownRequest(work: () => Promise<void>) {
          trackRequest(runHostRequest(work));
        }
        // Epoch tombstone retained even on preparation failure; delayed prepare cannot revive it.
        states.set(binding.vmId, state);
        state.server.on('request', (req, res) => {
          ownRequest(async () => {
            if (state.publicProxy && /^https?:\/\//i.test(req.url ?? ''))
              return state.publicProxy.http(req, res);
            const disconnect = new AbortController();
            res.once('close', () => disconnect.abort());
            using requestLifetime = createLinkedAbortSignal(
              options.lifetime
                ? [disconnect.signal, options.lifetime]
                : [disconnect.signal],
            );
            const requestSignal = requestLifetime.signal;
            try {
              requestSignal.throwIfAborted();
              const rawAuth = req.headers.authorization ?? '';
              // pip's netrc uses HTTP Basic; the password is only this VM-local capability.
              const auth = Buffer.from(
                rawAuth.startsWith('Basic ') &&
                  Buffer.from(rawAuth.slice(6), 'base64')
                    .toString()
                    .startsWith('egress:')
                  ? 'Bearer ' +
                      Buffer.from(rawAuth.slice(6), 'base64')
                        .toString()
                        .slice(7)
                  : rawAuth,
              );
              const expected = Buffer.from('Bearer ' + state.capability);
              if (
                auth.length !== expected.length ||
                !timingSafeEqual(auth, expected) ||
                req.headers.host !== origin.host
              )
                throw denied();
              if (!state.active) {
                if (recovery && !state.controller.signal.aborted)
                  throw new EgressError('UNAVAILABLE');
                throw denied();
              }
              const service = services.find(
                (item) => req.url === item.path && req.method === item.method,
              );
              if (!service) {
                const endpoint = services.find(
                  (item) => req.url === item.path && item.methodNotAllowed,
                );
                if (endpoint) {
                  res
                    .writeHead(405, {
                      Allow: endpoint.method,
                      'cache-control': 'no-store',
                    })
                    .end();
                  return;
                }
              }
              if (service) {
                // Resolution can redeem a model call against the exact
                // service signal. The response's close ends it even when
                // dispatch returned before the HTTP write drained.
                const serviceLifetime = createLinkedAbortSignal(
                  options.lifetime
                    ? [
                        disconnect.signal,
                        options.lifetime,
                        state.controller.signal,
                      ]
                    : [disconnect.signal, state.controller.signal],
                  service.timeoutMs === undefined
                    ? undefined
                    : { timeoutMs: service.timeoutMs },
                );
                const serviceSignal = serviceLifetime.signal;
                delete req.headers.authorization;
                const resolved = await service.resolve?.(
                  req,
                  binding,
                  serviceSignal,
                  (value) => {
                    if (value.includes(state.capability)) throw denied();
                  },
                );
                const dispatchLifetime = resolved?.deadline
                  ? createLinkedAbortSignal([serviceSignal, resolved.deadline])
                  : undefined;
                const active = dispatchLifetime?.signal ?? serviceSignal;
                let dispatching = false;
                try {
                  active.throwIfAborted();
                  const context = resolved
                    ? resolved.context
                    : await options.authority.context(binding, serviceSignal);
                  const admission = (async () => {
                    await options.vm.assertAdmissionBinding(
                      context,
                      binding,
                      active,
                    );
                    active.throwIfAborted();
                    await options.authority.allow(
                      context,
                      binding,
                      service.id,
                      // Resolution registered this exact signal as the
                      // request's authority. The deadline fences dispatch.
                      serviceSignal,
                    );
                  })();
                  if (resolved?.deadline) {
                    // Join the underlying read on gateway retirement even
                    // when the caller's shorter deadline has already expired.
                    trackRequest(admission);
                    await waitForManagedAdmission(admission, active);
                  } else await admission;
                  stateFor(receipt);
                  active.throwIfAborted();
                  dispatching = true;
                  if (resolved) await resolved.dispatch(res, active);
                  else if (service.handle)
                    await service.handle(
                      req,
                      res,
                      { context, binding },
                      serviceSignal,
                    );
                  else throw new EgressError('POLICY_INVALID');
                } catch (error) {
                  let failure = error;
                  if (!dispatching) {
                    try {
                      if (
                        resolved?.onAuthorizationFailure?.(error, active) ===
                        'DENIED'
                      )
                        failure = denied();
                    } catch {
                      // A failed diagnostic must not replace the gateway error.
                    }
                  }
                  throw failure;
                } finally {
                  await resolved?.close?.();
                }
                return;
              }
              if (
                req.headers['transfer-encoding'] ||
                (req.headers['content-length'] &&
                  req.headers['content-length'] !== '0')
              )
                throw denied();
              // GET bodies without framing cannot be smuggled through the strict Node parser.
              await read(
                state,
                {
                  method: req.method ?? '',
                  path: req.url ?? '',
                  body: new Uint8Array(),
                },
                requestSignal,
                (response, deliverySignal) =>
                  sendEgressResponse(res, response, deliverySignal),
                (error, signal) => sendError(res, error, signal),
              );
            } catch (error) {
              await withLinkedAbortSignal(
                [disconnect.signal, state.controller.signal],
                (active) => sendError(res, error, active),
              );
            }
          });
        });
        state.server.on('checkContinue', (req, res) => {
          const proxy = state.publicProxy;
          if (proxy && /^https?:\/\//i.test(req.url ?? '')) {
            ownRequest(() => proxy.http(req, res));
          } else {
            res.writeContinue();
            state.server.emit('request', req, res);
          }
        });
        state.server.on('connect', (req, socket, head) => {
          const proxy = state.publicProxy;
          if (!proxy) socket.destroy();
          else ownRequest(() => proxy.connect(req, socket, head));
        });
        state.server.on('upgrade', (_req, socket) => socket.destroy());
        try {
          await new Promise<void>((resolve, reject) => {
            state.server.once('error', reject);
            state.server.listen(
              { port: endpoint.port, host: endpoint.host, exclusive: true },
              () => {
                state.server.off('error', reject);
                resolve();
              },
            );
          });
          const address = state.server.address();
          if (
            !address ||
            typeof address === 'string' ||
            !Number.isInteger(address.port) ||
            address.port < 1 ||
            address.port > 65535 ||
            (endpoint.port !== 0 && address.port !== endpoint.port)
          )
            throw new EgressError('POLICY_INVALID');
          // The actual bound listener, not a probe or per-process allocation map,
          // produces the receipt saved by the existing VM lease.
          origin.port = String(address.port);
          receipt = Object.freeze({
            ...receipt,
            gatewayPorts: Object.freeze([address.port]),
          });
          state.receipt = receipt;
          state.origin = origin.origin;
          if (recovery) {
            await retained?.verify?.(recovery.access);
            await recovery.claim(signal);
          } else
            await options.provisioner.install(
              binding,
              mount,
              {
                origin: origin.origin,
                capability: state.capability,
                ...(state.publicProxy
                  ? {
                      publicProxyUrl: state.publicProxy.authorizationUrl(
                        origin.origin,
                      ),
                    }
                  : {}),
              },
              signal,
            );
          signal.throwIfAborted();
          state.installedMount = mount;
          state.active = true;
          return receipt;
        } catch (error) {
          if (recovery) {
            state.controller.abort(error);
            recovery.abandon();
            await close(state.server);
            if (states.get(binding.vmId) === state) states.delete(binding.vmId);
            throw error;
          }
          try {
            await retire(state, options.prepareRollbackSignal?.() ?? signal);
          } catch (cleanup) {
            state.rollbackPending = true;
            throw new EgressPrepareRollbackError(error, cleanup);
          }
          throw error;
        }
      });
    },
    async restore(receipt, mount, signal, verify) {
      const [portNumber] = receipt.gatewayPorts;
      if (
        !receipt.bindingId ||
        receipt.gatewayPorts.length !== 1 ||
        !portNumber ||
        !Number.isInteger(portNumber) ||
        portNumber < 1 ||
        portNumber > 65535
      )
        throw new EgressError('POLICY_INVALID');
      return port.prepare(
        receipt.binding,
        { gatewayPorts: receipt.gatewayPorts, mount },
        signal,
        { receipt, verify },
      );
    },
    retireFailedPrepare(binding, signal) {
      return serial(binding.vmId, async () => {
        signal.throwIfAborted();
        const state = states.get(binding.vmId);
        if (
          !state ||
          state.active ||
          !state.rollbackPending ||
          !exact(state.receipt.binding, binding)
        )
          throw new EgressError('STALE_BINDING');
        await retire(state, signal);
        state.rollbackPending = false;
      });
    },
    async assertActive(receipt, signal) {
      signal.throwIfAborted();
      stateFor(receipt);
    },
    revoke(receipt, _reason, signal) {
      return serial(receipt.binding.vmId, async () => {
        const state = states.get(receipt.binding.vmId);
        if (
          !state ||
          state.receipt.bindingId !== receipt.bindingId ||
          !exact(state.receipt.binding, receipt.binding)
        )
          return;
        await retire(state, signal);
      });
    },
  };
  return port;
}
