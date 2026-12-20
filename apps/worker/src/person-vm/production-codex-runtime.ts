import { createLinkedAbortSignal } from '@allrice/person-vm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import LocalCredentials from '@deepseek-ai/dsh-credentials-local';
import Llm, { type LlmRuntime } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai';
import {
  PlatformModelConfigurationSchema,
  UpdatePlatformModelSettingsSchema,
  type PlatformModelConfiguration,
} from '@allrice/contracts';
import {
  lockNativeMemoryCodexDispatch,
  readPlatformModelSettings,
} from '@allrice/database';
import {
  ModelGatewayError,
  withGatewayAuthTransaction,
  type DshGatewayRoute,
  type GatewayFetchClassification,
} from '@allrice/model-gateway';
import { accountAuthorityTemporarilyUnavailable } from './model-authorization/authority-read.js';
import {
  readSelectedSubscription,
  readSubscription,
  type ReadModelRouteSnapshot,
} from './model-authorization/codex-subscription.js';
import {
  createProductionModelImages,
  type ReadProductionModelImage,
} from './production-model-images.js';
import { codexSubscriptionHome } from '../codex-subscription-home.js';
import { createCodexUpstreamTransport } from './native-model-turn/codex-transport.js';
import type { BusinessTransaction } from './production-dentry-business.js';

const provider = 'openai-codex';
const credential = credentialKey('llm-pi-ai', provider);
const oauthEndpoint = 'https://auth.openai.com/oauth/token';

const replayKind = 'allrice-codex-replay-v1';
const managedReplay = z.object({
  response: z.object({
    kind: z.literal(replayKind),
    generation: z.string(),
    native: z.unknown(),
  }),
  blocks: z.array(z.unknown()).optional(),
});
const oauthGrant = z.object({ type: z.literal('oauth'), access: z.string() });
const codexClaims = z.object({
  sub: z.string().min(1),
  'https://api.openai.com/auth': z.object({
    chatgpt_account_id: z.string().min(1),
  }),
});

type ReplayIdentity = { account: string; subject: string };
type ReplayDispatch = { identity?: ReplayIdentity; confirmed: boolean };

function replayIdentity(access?: string) {
  const [, claims] = access?.split('.') ?? [];
  if (!claims) return;
  try {
    // These claims identify replay provenance. The provider still authenticates
    // the actual bearer token, and the transport compares that token below.
    const value = codexClaims.parse(
      JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')),
    );
    return {
      account: value['https://api.openai.com/auth'].chatgpt_account_id,
      subject: value.sub,
    };
  } catch {
    return;
  }
}

export function managedCodexModel(model: string) {
  if (
    !['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'].includes(model)
  )
    return { id: model };
  return {
    id: model,
    ...(model === 'gpt-6.2-sol' ? { name: 'GPT-6.2 Sol' } : {}),
    contextWindow: 272000,
    input: ['text', 'image'] as ('text' | 'image')[],
    reasoningEfforts: {
      low: 'low' as const,
      medium: 'medium' as const,
      high: 'high' as const,
      xhigh: 'xhigh' as const,
    },
  };
}

function classify(
  input: RequestInfo | URL,
  init?: RequestInit,
): GatewayFetchClassification | null {
  const request = input instanceof Request ? input : undefined;
  if ((init?.method ?? request?.method)?.toUpperCase() !== 'POST') return null;
  const url = URL.parse(request?.url ?? String(input));
  if (!url || url.username || url.password || url.search || url.hash)
    return null;
  if (url.href === 'https://chatgpt.com/backend-api/codex/responses')
    return { kind: 'model', protocol: 'openai-responses' };
  if (url.href === oauthEndpoint)
    return { kind: 'auth-refresh', protocol: 'opaque' };
  return null;
}

/** Host-only owner for the same subscription that the admin authorization
 * broker maintains. A change of slot never retargets this route generation. */
async function openCodexGeneration(
  lifetime: AbortSignal,
  connectionId: string,
  selection: Awaited<ReturnType<typeof readSelectedSubscription>>,
  model: string,
  reasoning: PlatformModelConfiguration['reasoningEffort'],
  images: ReturnType<typeof createProductionModelImages> | undefined,
  upstream: ReturnType<typeof createCodexUpstreamTransport>,
) {
  lifetime.throwIfAborted();
  const historicalIds =
    PlatformModelConfigurationSchema.shape.workModel.options.filter(
      (id) => id !== model,
    );
  const stopped = new AbortController();
  const revoked = AbortSignal.any([lifetime, stopped.signal]);
  const host = new Context();
  const transport = upstream.openEpoch();
  const users = new Set<Promise<void>>();
  function retain() {
    revoked.throwIfAborted();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    users.add(done);
    return () => {
      users.delete(done);
      release();
    };
  }
  class MeteredCodexCredentials extends LocalCredentials {
    override modifyRecord(
      ...args: Parameters<LocalCredentials['modifyRecord']>
    ): ReturnType<LocalCredentials['modifyRecord']> {
      if (args[0] !== credential)
        return Promise.reject(new ModelGatewayError('AUTHORIZATION_DENIED'));
      // Join the original DSH operation, including writer lock and persistence.
      const release = retain();
      return transport
        .authenticate(() =>
          withGatewayAuthTransaction(() => super.modifyRecord(...args)),
        )
        .finally(release);
    }
  }

  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    stopped.abort(new ModelGatewayError('ADMISSION_CLOSED'));
    return (closing = Promise.allSettled([
      transport.close(),
      Promise.all([...users]).then(() => host.fiber.dispose()),
    ]).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, 'CODEX_GENERATION_CLOSE_UNKNOWN');
    }));
  }
  async function assertCurrent(
    signal: AbortSignal,
    transaction?: BusinessTransaction,
    observe?: ReadModelRouteSnapshot,
  ) {
    using activeLink = createLinkedAbortSignal([signal, revoked]);
    const active = activeLink.signal;
    active.throwIfAborted();
    const record = await host.credentials.describeRecord(credential);
    active.throwIfAborted();
    // A known missing grant must retire this generation even if the SQL
    // subscription lookup would have encountered a transient failure.
    if (!record.configured || record.kind !== 'grant')
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    if (transaction) {
      await lockNativeMemoryCodexDispatch(transaction, {
        connectionId,
        ...selection,
      });
      active.throwIfAborted();
      return;
    }
    // Credential I/O precedes opening the read-only snapshot. The locked
    // dispatch path above still takes its original subscription locks.
    const current = observe
      ? (await observe(active, (tx) => readSubscription(tx, connectionId)))[0]
      : await readSelectedSubscription(connectionId, active);
    active.throwIfAborted();
    if (
      current?.slot !== selection.slot ||
      current.revision !== selection.revision
    )
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
  }
  try {
    await host.plugin(Llm).await();
    if (images) await host.plugin(images.plugin).await();
    await host
      .plugin(MeteredCodexCredentials, {
        path: join(codexSubscriptionHome(selection.slot), '.credentials.yaml'),
      })
      .await();
    await host
      .plugin(PiAi, {
        providers: {
          [provider]: {
            transport: 'sse',
            models: [model, ...historicalIds].map(managedCodexModel),
            reasoning,
          },
        },
      })
      .await();
    const modelInfo = await host.llm.resolveModelInfo(provider, model, revoked);
    if (modelInfo.reasoning?.defaultEffort !== reasoning)
      throw new ModelGatewayError('BINDING_INVALID');
    const historicalModels = await Promise.all(
      historicalIds.map((id) =>
        host.llm.resolveModelInfo(provider, id, revoked),
      ),
    );
    await assertCurrent(revoked);
    return {
      revoked,
      selection,
      transport,
      retain,
      close,
      modelMetadata: { modelInfo, historicalModels },
      llm: host.llm,
      async readReplayIdentity(signal: AbortSignal) {
        signal.throwIfAborted();
        const grant = await host.credentials.readRecord(credential);
        signal.throwIfAborted();
        if (grant?.kind !== 'grant') return;
        const payload = oauthGrant.safeParse(grant.payload);
        if (payload.success) return replayIdentity(payload.data.access);
      },
      assertCurrent,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'CODEX_RUNTIME_CLOSE_UNKNOWN');
    }
    throw error;
  }
}

export async function createProductionCodexRuntime(
  lifetime: AbortSignal,
  ownerId: string,
  readModelImage?: ReadProductionModelImage,
  approvedModel?: string,
) {
  lifetime.throwIfAborted();
  // Keep the audited platform connection and default. A scoped Codex rule
  // may pin a model that the same platform adapter supports.
  const {
    configuration: { connectionId, workModel, reasoningEffort },
  } = await readPlatformModelSettings();
  lifetime.throwIfAborted();
  const configured =
    approvedModel === undefined
      ? { success: true as const, data: workModel }
      : UpdatePlatformModelSettingsSchema.shape.configuration.shape.workModel.safeParse(
          approvedModel,
        );
  if (!configured.success) throw new ModelGatewayError('BINDING_INVALID');
  const model = configured.data;
  const stopped = new AbortController();
  const revoked = AbortSignal.any([lifetime, stopped.signal]);
  const route: DshGatewayRoute = Object.freeze({
    provider,
    model,
    transport: 'sse' as const,
    classify,
  });
  const images = readModelImage
    ? createProductionModelImages(readModelImage)
    : undefined;
  const upstream = createCodexUpstreamTransport(ownerId, oauthEndpoint);
  const replayDispatch = new AsyncLocalStorage<ReplayDispatch>();
  const fetchOwned: typeof upstream.fetchOwned = (
    fetch,
    request,
    init,
    proof,
  ) => {
    if (classify(request, init)?.kind === 'model') {
      const dispatch = replayDispatch.getStore();
      if (!dispatch) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      if (dispatch.identity) {
        const headers = new Headers(
          init?.headers ?? (request instanceof Request ? request.headers : {}),
        );
        const bearer = headers
          .get('authorization')
          ?.match(/^Bearer (.+)$/i)?.[1];
        const actual = replayIdentity(bearer);
        if (
          dispatch.identity.account !== actual?.account ||
          dispatch.identity.subject !== actual.subject ||
          dispatch.identity.account !== headers.get('chatgpt-account-id')
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        dispatch.confirmed = true;
      }
    }
    return upstream.fetchOwned(fetch, request, init, proof);
  };
  let generation: Awaited<ReturnType<typeof openCodexGeneration>> | undefined;
  let operations = Promise.resolve();
  const retiring = new Set<Promise<void>>();
  const retirementFailures: unknown[] = [];
  function retire(value: NonNullable<typeof generation>) {
    const joined = value.close();
    retiring.add(joined);
    void joined.then(
      () => retiring.delete(joined),
      (error: unknown) => {
        retiring.delete(joined);
        retirementFailures.push(error);
      },
    );
  }
  let closing: Promise<void> | undefined;

  async function current(
    signal: AbortSignal = revoked,
    observe?: ReadModelRouteSnapshot,
  ) {
    using activeLink = createLinkedAbortSignal([signal, revoked]);
    const active = activeLink.signal;
    const task = operations.then(async () => {
      active.throwIfAborted();
      let snapshotFailed = false;
      const readSnapshot: ReadModelRouteSnapshot | undefined =
        observe &&
        (async (signal, read) => {
          try {
            return await observe(signal, read);
          } catch (error) {
            snapshotFailed = true;
            throw error;
          }
        });
      try {
        if (generation && !generation.revoked.aborted) {
          await generation.assertCurrent(active, undefined, readSnapshot);
          return generation;
        }
        const selection = await readSelectedSubscription(connectionId, active);
        active.throwIfAborted();
        generation = await openCodexGeneration(
          revoked,
          connectionId,
          selection,
          model,
          reasoningEffort,
          images,
          upstream,
        );
        active.throwIfAborted();
        if (readSnapshot)
          await generation.assertCurrent(active, undefined, readSnapshot);
        return generation;
      } catch (error) {
        // A transient read failure still blocks this check. Retiring here
        // would abort every admitted call using the same subscription before
        // its delivery observer can obtain a fresh proof.
        if (
          !revoked.aborted &&
          (snapshotFailed ||
            active.aborted ||
            accountAuthorityTemporarilyUnavailable(error))
        )
          throw error;
        if (generation) {
          // Revocation is synchronous. A stream in this very check may own
          // the old generation until its native HTTP/credential work joins.
          const previous = generation;
          generation = undefined;
          retire(previous);
        }
        throw error;
      }
    });
    operations = task.then(
      () => {},
      () => {},
    );
    return await task;
  }
  let catalog:
    | Promise<Awaited<ReturnType<typeof openCodexGeneration>>['modelMetadata']>
    | undefined;
  let catalogDisposal: Promise<unknown> | undefined;
  let closingCatalog = false;
  function readCatalogModelMetadata(signal: AbortSignal) {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    return (catalog ??= (async () => {
      const host = new Context();
      try {
        await host.plugin(Llm).await();
        await host
          .plugin(PiAi, {
            providers: {
              [provider]: {
                transport: 'sse',
                models: [
                  ...PlatformModelConfigurationSchema.shape.workModel.options,
                ].map(managedCodexModel),
                reasoning: reasoningEffort,
              },
            },
          })
          .await();
        const results = await Promise.allSettled(
          PlatformModelConfigurationSchema.shape.workModel.options.map((id) =>
            host.llm.resolveModelInfo(provider, id, lifetime),
          ),
        );
        const all = results.map((result) => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        });
        return {
          modelInfo: all.find(({ id }) => id === model)!,
          historicalModels: all.filter(({ id }) => id !== model),
        };
      } finally {
        catalogDisposal = Promise.resolve().then(() => host.fiber.dispose());
        await catalogDisposal;
      }
    })()).then((info) => {
      signal.throwIfAborted();
      return info;
    });
  }
  const llm: Pick<LlmRuntime, 'prepareCall'> = {
    async prepareCall(config, signal) {
      if (config.provider !== provider || config.model !== model)
        throw new ModelGatewayError('BINDING_INVALID');
      const selected = await current(signal);
      const sources = [selected.revoked, ...(signal ? [signal] : [])];
      using preparing = createLinkedAbortSignal(sources, { ownSignal: true });
      const operation = preparing.signal;
      const releasePrepare = selected.retain();
      const prepared = await selected.llm
        .prepareCall(config, operation)
        .finally(releasePrepare);
      operation.throwIfAborted();
      return {
        ...prepared,
        async *stream(options) {
          using streaming = createLinkedAbortSignal(
            options.signal ? [...sources, options.signal] : sources,
            { ownSignal: true },
          );
          const active = streaming.signal;
          const release = selected.retain();
          try {
            await current(active);
            active.throwIfAborted();
            const identity = await selected.readReplayIdentity(active);
            const generation =
              identity &&
              createHash('sha256')
                .update(
                  JSON.stringify([
                    connectionId,
                    selected.selection.slot,
                    selected.selection.revision,
                    identity.account,
                    identity.subject,
                  ]),
                )
                .digest('base64url');
            const messages = options.messages.map((message) => {
              if (
                message.role !== 'assistant' ||
                message.source.provider !== provider
              )
                return message;
              const replay = message.source.replayState;
              if (!replay) return message;
              const envelope = managedReplay.safeParse(replay);
              const source = { ...message.source };
              if (
                envelope.success &&
                envelope.data.response.generation === generation
              )
                source.replayState = {
                  ...envelope.data,
                  response: envelope.data.response.native,
                };
              else delete source.replayState;
              return { ...message, source };
            });
            const dispatch = { identity, confirmed: false };
            const stream = prepared.stream({
              ...options,
              messages,
              signal: active,
            });
            const owned = {
              [Symbol.asyncIterator]() {
                const iterator = replayDispatch.run(dispatch, () =>
                  stream[Symbol.asyncIterator](),
                );
                return {
                  next: () =>
                    replayDispatch.run(dispatch, () => iterator.next()),
                  return: () =>
                    replayDispatch.run(dispatch, async () =>
                      iterator.return
                        ? iterator.return()
                        : { done: true as const, value: undefined },
                    ),
                };
              },
            };
            for await (const chunk of owned) {
              if (
                chunk.type === 'finish' &&
                chunk.replayState &&
                dispatch.confirmed &&
                generation
              ) {
                // The Host adapter wraps its delegate's opaque response. The
                // native adapter only ever sees the original, unwrapped value.
                yield {
                  ...chunk,
                  replayState: {
                    ...chunk.replayState,
                    response: {
                      kind: replayKind,
                      generation,
                      native: chunk.replayState.response,
                    },
                  },
                };
              } else yield chunk;
            }
          } finally {
            release();
          }
        },
      };
    },
  };
  function close() {
    if (closing && (!catalog || closingCatalog)) return closing;
    const tasks: Promise<unknown>[] = [];
    if (closing) tasks.push(closing);
    else {
      stopped.abort(new ModelGatewayError('ADMISSION_CLOSED'));
      tasks.push(
        upstream.close(),
        operations.then(async () => {
          if (generation) retire(generation);
          await Promise.allSettled([...retiring]);
          if (retirementFailures.length)
            throw new AggregateError(
              retirementFailures,
              'CODEX_GENERATION_CLOSE_UNKNOWN',
            );
        }),
      );
    }
    if (catalog) {
      // Retiring an individual route preserves its static metadata for other
      // routes. A later full Host close joins any lookup started since then.
      closingCatalog = true;
      tasks.push(Promise.allSettled([catalog]).then(() => catalogDisposal));
    }
    return (closing = Promise.allSettled(tasks).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, 'CODEX_RUNTIME_CLOSE_UNKNOWN');
    }));
  }
  return Object.freeze({
    llm,
    route,
    connectionId,
    reasoningEffort,
    readCatalogModelMetadata,
    async readModelMetadata(signal: AbortSignal) {
      return (await current(signal)).modelMetadata;
    },
    scopeStream: images?.stream,
    revoked,
    async assertCurrent(
      signal?: AbortSignal,
      transaction?: BusinessTransaction,
    ) {
      if (transaction) {
        const selected = generation;
        if (!selected) throw new ModelGatewayError('AUTHORIZATION_DENIED');
        await selected.assertCurrent(signal ?? revoked, transaction);
        if (generation !== selected)
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        return selected.revoked;
      }
      const selected = await current(signal);
      signal?.throwIfAborted();
      selected.revoked.throwIfAborted();
      return selected.revoked;
    },
    async observeCurrent(signal: AbortSignal, read: ReadModelRouteSnapshot) {
      const selected = await current(signal, read);
      signal.throwIfAborted();
      selected.revoked.throwIfAborted();
      return selected.revoked;
    },
    async readSearchSlot(signal: AbortSignal) {
      const selected = await current(signal);
      signal.throwIfAborted();
      selected.revoked.throwIfAborted();
      return {
        slot: selected.selection.slot,
        model,
        revoked: selected.revoked,
        async assertCurrent(active: AbortSignal) {
          if ((await current(active)) !== selected)
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
      };
    },
    transport: {
      fetchOwned,
      confirmClosed: upstream.confirmClosed,
      close,
      stoppedEvidence: upstream.stoppedEvidence,
      async beforeDispatch(signal: AbortSignal) {
        const selected = await current(signal);
        signal.throwIfAborted();
        return selected.transport.bind({
          codex: { connectionId, ...selected.selection },
          assertCurrent: () => selected.revoked.throwIfAborted(),
        });
      },
    },
    confirmTransportStopped: upstream.stoppedEvidence,
    close,
  });
}
