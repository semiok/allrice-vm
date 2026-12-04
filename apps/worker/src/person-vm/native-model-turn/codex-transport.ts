import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  createOwnedModelTransport,
  ModelGatewayError,
  observeOwnedModelDispatch,
  type GatewayProvider,
  type ModelDispatchAuthority,
} from '@allrice/model-gateway';

type FetchOwned = NonNullable<GatewayProvider['fetchOwned']>;

async function join(work: readonly Promise<unknown>[]) {
  const outcomes = await Promise.allSettled(work);
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === 'rejected' ? [outcome.reason] : [],
  );
  if (failures.length)
    throw new AggregateError(failures, 'CODEX_TRANSPORT_CLOSE_UNKNOWN');
}

function transportOwner(ownerId: string, connections?: number) {
  const active = new Set<{ close(): Promise<void> }>();
  let failed: { cause: unknown } | undefined;
  let closing: Promise<string> | undefined;
  return {
    open(beforeClose?: () => Promise<unknown>) {
      if (closing) throw new ModelGatewayError('ADMISSION_CLOSED');
      const transport = createOwnedModelTransport(ownerId, connections);
      let closed: Promise<void> | undefined;
      const epoch = {
        fetchOwned: transport.fetchOwned,
        close() {
          if (closed) return closed;
          closed = beforeClose
            ? beforeClose().then(() => transport.close())
            : transport.close();
          void closed.then(
            () => active.delete(epoch),
            (cause: unknown) => {
              failed ??= { cause };
              active.delete(epoch);
            },
          );
          return closed;
        },
      };
      active.add(epoch);
      return epoch;
    },
    close() {
      return (closing ??= Promise.resolve().then(async () => {
        await join([...active].map((epoch) => epoch.close()));
        if (failed) throw failed.cause;
        return `undici-owner-stopped:${ownerId}:${randomUUID()}`;
      }));
    },
    async confirmClosed() {
      return (
        closing?.then(
          () => true,
          () => false,
        ) ?? false
      );
    },
    async stoppedEvidence(signal: AbortSignal) {
      signal.throwIfAborted();
      if (!closing) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      const evidence = await closing;
      signal.throwIfAborted();
      return evidence;
    },
  };
}

export function createCodexUpstreamTransport(
  ownerId: string,
  oauthEndpoint: string,
) {
  const models = transportOwner(ownerId);
  const credentials = transportOwner(ownerId + ':auth', 1);
  const authScope = new AsyncLocalStorage<FetchOwned>();
  const proofs = new WeakMap<
    ModelDispatchAuthority,
    { model: FetchOwned; auth?: FetchOwned }
  >();
  const fetchOwned: FetchOwned = (fetch, request, init, authority) => {
    observeOwnedModelDispatch();
    if (!authority) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    const scoped = proofs.get(authority);
    if (!scoped) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    authority.assertCurrent();
    const send = request.url === oauthEndpoint ? scoped.auth : scoped.model;
    if (!send) throw new ModelGatewayError('AUTH_TRANSACTION_REQUIRED');
    return send(fetch, request, init, authority);
  };
  let closing: Promise<void> | undefined;
  return {
    fetchOwned,
    confirmClosed: models.confirmClosed,
    openEpoch() {
      const model = models.open();
      const authWork = new Set<Promise<unknown>>();
      let authClosing = false;
      const auth = credentials.open(() => {
        authClosing = true;
        return Promise.allSettled([...authWork]);
      });
      return {
        bind(authority: ModelDispatchAuthority) {
          proofs.set(authority, {
            model: model.fetchOwned,
            auth:
              authScope.getStore() === auth.fetchOwned
                ? auth.fetchOwned
                : undefined,
          });
          return authority;
        },
        authenticate<T>(operation: () => Promise<T>): Promise<T> {
          if (authClosing)
            return Promise.reject(new ModelGatewayError('ADMISSION_CLOSED'));
          const work = Promise.resolve().then(() =>
            authScope.run(auth.fetchOwned, operation),
          );
          authWork.add(work);
          const release = () => authWork.delete(work);
          void work.then(release, release);
          return work;
        },
        close: () => join([model.close(), auth.close()]),
      };
    },
    close() {
      return (closing ??= join([models.close(), credentials.close()]));
    },
    async stoppedEvidence(candidate: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (candidate !== ownerId)
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      const proof = await Promise.all([
        models.stoppedEvidence(signal),
        credentials.stoppedEvidence(signal),
      ]);
      signal.throwIfAborted();
      return proof.join('|');
    },
  };
}
