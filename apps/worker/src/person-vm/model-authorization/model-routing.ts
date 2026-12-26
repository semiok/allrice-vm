import { createLinkedAbortSignal } from '@allrice/person-vm';
import { isAbsolute } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  PLATFORM_WORK_MODELS,
} from '@allrice/contracts';
import {
  createDshGatewayProvider,
  ModelGatewayError,
  sameModelRoute,
  selectScopedModel,
  type ModelCallBinding,
  type ModelRouteKey,
} from '@allrice/model-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import { createProductionCodexRuntime } from '../production-codex-runtime.js';
import type { ReadProductionModelImage } from '../production-model-images.js';
import type { BusinessTransaction } from '../production-dentry-business.js';
import { createProductionPlatformApiRuntime } from '../production-platform-api-runtime.js';
import { isPlatformModelApiProvider } from '@allrice/contracts/platform-model-api';
import type { ReadModelRouteSnapshot } from './codex-subscription.js';
import {
  accountOpenAiSolHighModelInfo,
  createProductionOpenAiRuntime,
} from '../production-openai-runtime.js';
import {
  readConfig,
  readRevocations,
  rejectCredentialText,
} from './route-configuration.js';

type Runtime = Awaited<
  ReturnType<
    typeof createProductionCodexRuntime | typeof createProductionOpenAiRuntime
  >
>;
type VmOwner = Pick<PersonVmBinding, 'personId' | 'organizationId'>;
type AccountRoutingSelection = Pick<
  Awaited<ReturnType<typeof createProductionCodexRuntime>>,
  'connectionId' | 'reasoningEffort'
> & {
  platformApi?: true;
  codexAvailable?(signal: AbortSignal): Promise<boolean>;
};

export async function createProductionModelRouting(
  lifetime: AbortSignal,
  ownerId: string,
  readModelImage: ReadProductionModelImage,
  { accountHost = false, accountCodexSearch = false } = {},
) {
  const config = readConfig();
  const revocationPath = process.env.ALLRICE_DSH_MODEL_REVOCATIONS_FILE;
  if (revocationPath !== undefined && (!config || !isAbsolute(revocationPath)))
    throw new ModelGatewayError('BINDING_INVALID');
  const configuredProvider =
    process.env.ALLRICE_DSH_MODEL_PROVIDER ?? 'openai-codex';
  if (
    (configuredProvider !== 'openai-codex' &&
      configuredProvider !== 'openai') ||
    (config?.officialRouteId && configuredProvider !== 'openai-codex')
  )
    throw new ModelGatewayError('BINDING_INVALID');
  const defaultProvider = accountHost ? 'openai-codex' : configuredProvider;
  const defaultModel = process.env.ALLRICE_DSH_OPENAI_MODEL;
  if (defaultProvider === 'openai' && defaultModel)
    rejectCredentialText(defaultModel);
  const fallback = await (defaultProvider === 'openai'
    ? createProductionOpenAiRuntime(
        lifetime,
        ownerId,
        readModelImage,
        undefined,
        config !== undefined,
      )
    : createProductionCodexRuntime(lifetime, ownerId, readModelImage));
  const accountModelSelection: AccountRoutingSelection | undefined =
    accountHost && 'connectionId' in fallback
      ? {
          connectionId: fallback.connectionId,
          reasoningEffort: fallback.reasoningEffort,
          platformApi: true as const,
          async codexAvailable(signal: AbortSignal) {
            try {
              await fallback.assertCurrent(signal);
              return true;
            } catch {
              signal.throwIfAborted();
              return false;
            }
          },
        }
      : undefined;
  const scoped = config !== undefined || accountModelSelection !== undefined;
  const runtimes: Runtime[] = [fallback];
  const definitions = new Map<string, ModelRouteKey>([
    ['default', fallback.route],
  ]);
  const retired = new Set<Runtime>();
  let searchOnly:
    Awaited<ReturnType<typeof createProductionCodexRuntime>> | undefined;
  const watchStop = new AbortController();
  let watching: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let platform:
    Awaited<ReturnType<typeof createProductionPlatformApiRuntime>> | undefined;
  function close() {
    watchStop.abort();
    return (closing ??= Promise.allSettled([
      ...runtimes.map((runtime) => runtime.close()),
      searchOnly?.close(),
      platform?.close(),
      watching,
    ]).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, 'MODEL_ROUTE_CLOSE_INCOMPLETE');
    }));
  }
  try {
    if (accountHost)
      platform = await createProductionPlatformApiRuntime(
        lifetime,
        ownerId,
        readModelImage,
      );
    for (const route of config?.routes ?? []) {
      if (runtimes.some((runtime) => sameModelRoute(runtime.route, route)))
        throw new ModelGatewayError('BINDING_INVALID');
      const runtime = await (route.provider === 'openai-codex'
        ? createProductionCodexRuntime(
            lifetime,
            ownerId,
            readModelImage,
            route.model,
          )
        : createProductionOpenAiRuntime(
            lifetime,
            ownerId,
            readModelImage,
            route.provider === 'openai' && route.id === config?.officialRouteId
              ? { ...route, accountSolHigh: true }
              : route,
          ));
      runtimes.push(runtime);
      definitions.set(route.id, {
        provider: route.provider,
        model: route.model,
      });
    }
    if (accountModelSelection) {
      for (const model of PLATFORM_WORK_MODELS) {
        if (
          runtimes.some((runtime) =>
            sameModelRoute(runtime.route, { provider: 'openai-codex', model }),
          )
        )
          continue;
        runtimes.push(
          await createProductionCodexRuntime(
            lifetime,
            ownerId,
            readModelImage,
            model,
          ),
        );
      }
    }
    // A conversation's scoped route cannot choose the platform search slot.
    if (accountCodexSearch && !('readSearchSlot' in fallback))
      searchOnly = await createProductionCodexRuntime(
        lifetime,
        ownerId + ':web-search',
      );
    const accountSearch = accountCodexSearch
      ? 'readSearchSlot' in fallback
        ? fallback
        : searchOnly
      : undefined;
    function rulesFor(binding: VmOwner) {
      return (config?.rules ?? [])
        .filter(
          (rule) =>
            rule.organizationId === binding.organizationId &&
            rule.personId === binding.personId,
        )
        .map(({ route, sessionId, parentSessionId, scope, attempt }) => ({
          ...definitions.get(route)!,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(scope === undefined ? {} : { scope }),
          ...(attempt === undefined ? {} : { attempt }),
        }));
    }
    function runtimeFor(route: ModelRouteKey) {
      const found = runtimes.find((runtime) =>
        sameModelRoute(runtime.route, route),
      );
      if (!found) throw new ModelGatewayError('BINDING_INVALID');
      return found;
    }
    function retire(routes: readonly ModelRouteKey[]) {
      for (const route of routes) {
        const runtime = runtimeFor(route);
        if (retired.has(runtime)) continue;
        retired.add(runtime);
        // Stop admission and cancel synchronously. Global shutdown still joins
        // this exact cached close and supplies proof for every pool.
        void runtime.close().catch(() => {});
      }
    }
    if (revocationPath !== undefined) {
      async function refreshRevocations(path: string) {
        const ids = await readRevocations(path);
        const routes = ids.map((id) => {
          const route = definitions.get(id);
          if (!route) throw new ModelGatewayError('AUTHORIZATION_DENIED');
          return route;
        });
        retire(routes);
      }
      try {
        await refreshRevocations(revocationPath);
      } catch {
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      }
      const watcher = createLinkedAbortSignal([lifetime, watchStop.signal]);
      const signal = watcher.signal;
      watching = (async () => {
        try {
          for (;;) {
            await wait(1000, undefined, { signal, ref: false });
            await refreshRevocations(revocationPath);
          }
        } catch {
          if (!signal.aborted) retire(runtimes.map(({ route }) => route));
        } finally {
          watcher.dispose();
        }
      })();
    }
    function select(binding: VmOwner, native: ModelCallBinding['native']) {
      const rules = rulesFor(binding);
      const kind = native.attemptKind;
      if (kind === 'compaction' || kind === 'session-title') {
        const explicit = rules.find(({ attempt }) => attempt === kind);
        if (explicit)
          return { provider: explicit.provider, model: explicit.model };
        // Inherited maintenance is only allowed on the same policy route as
        // its native session. The Guest cannot request a different fallback.
        return selectScopedModel(
          rules,
          { ...native, attemptKind: 'assistant' },
          fallback.route,
        );
      }
      return selectScopedModel(rules, native, fallback.route);
    }
    const providers = new Map(
      runtimes.map(
        ({ route, llm, transport, scopeStream, readCatalogModelMetadata }) =>
          [
            route,
            createDshGatewayProvider(
              llm,
              route,
              transport.fetchOwned,
              transport.beforeDispatch,
              scopeStream,
              scoped ? transport.confirmClosed : undefined,
              async (signal) =>
                (await readCatalogModelMetadata(signal)).modelInfo,
            ),
          ] as const,
      ),
    );
    function authorisedRuntime(route: ModelRouteKey) {
      const runtime = runtimeFor(route);
      if (retired.has(runtime))
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      return runtime;
    }
    function accountModelPin(
      binding: VmOwner,
      native: ModelCallBinding['native'],
    ) {
      const rules = rulesFor(binding);
      const kind = native.attemptKind;
      const configured =
        kind === 'compaction' || kind === 'session-title'
          ? rules.find(({ attempt }) => attempt === kind)
          : undefined;
      if (configured)
        return { provider: configured.provider, model: configured.model };
      const pinned = selectScopedModel(
        rules,
        { ...native, attemptKind: 'assistant' },
        { provider: '', model: '' },
      );
      return pinned.provider ? pinned : undefined;
    }

    function allowsAccountSelection(
      binding: VmOwner,
      native: ModelCallBinding['native'],
    ) {
      if (
        !accountModelSelection ||
        (native.parentSessionId !== null &&
          (!native.accountSubagent ||
            native.parentSessionId !== native.rootSessionId ||
            native.attemptKind === 'session-title'))
      )
        return false;
      const kind = native.attemptKind;
      const pin = accountModelPin(binding, native);
      if (kind === 'assistant') return !pin;
      return (
        (kind === 'compaction' || kind === 'session-title') &&
        (!pin || pin.provider === 'openai-codex')
      );
    }
    const api = ACCOUNT_OPENAI_SOL_HIGH;
    const official = config?.officialRouteId ? runtimeFor(api) : undefined;
    function offersOpenAiSolHigh(binding: VmOwner) {
      // The platform-managed account pool has its own encrypted credentials.
      void binding;
      return Boolean(
        !accountHost &&
        accountModelSelection &&
        official &&
        !retired.has(official) &&
        !official.revoked.aborted &&
        'credentialCurrent' in official &&
        official.credentialCurrent(),
      );
    }
    function matches(call: ModelCallBinding) {
      const choice = call.accountModelSelection;
      if (choice) {
        if (!allowsAccountSelection(call.vm, call.native)) return false;
        if (choice.credentialRevision !== undefined)
          return Boolean(
            platform &&
            isPlatformModelApiProvider(call.provider) &&
            !accountModelPin(call.vm, call.native),
          );
        if (call.provider === api.provider)
          return (
            sameModelRoute(api, call) &&
            offersOpenAiSolHigh(call.vm) &&
            !accountModelPin(call.vm, call.native) &&
            choice.connectionId === api.connectionId &&
            choice.reasoningEffort === api.reasoningEffort
          );
        return (
          call.provider === 'openai-codex' &&
          runtimes.some(({ route }) => sameModelRoute(route, call))
        );
      }
      return (
        (!accountHost || call.provider === 'openai-codex') &&
        sameModelRoute(select(call.vm, call.native), call)
      );
    }
    function rootRoute(binding: VmOwner, rootNativeSessionId?: string) {
      // A new conversation has no known native ID. Exact-session rules can
      // authorize their existing conversations, not an arbitrary future root.
      return selectScopedModel(
        rulesFor(binding),
        {
          sessionId: rootNativeSessionId ?? '',
          parentSessionId: null,
          attemptKind: 'assistant',
        },
        fallback.route,
      );
    }
    function runtimeForCall(call: ModelCallBinding, signal: AbortSignal) {
      if (!matches(call)) throw new ModelGatewayError('BINDING_INVALID');
      const selected = call.accountModelSelection;
      const runtime = authorisedRuntime(call);
      if (
        selected &&
        ('connectionId' in runtime
          ? runtime.connectionId
          : api.connectionId) !== selected.connectionId
      )
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      signal.throwIfAborted();
      return runtime;
    }
    return {
      fallback,
      close,
      scoped,
      accountModelSelection,
      offersOpenAiSolHigh,
      readAccountSearchSlot: accountSearch?.readSearchSlot,
      allowsAccountSelection,
      accountModelPin,
      matches,
      select,
      rootRoute,
      assertRootCurrent(
        binding: VmOwner,
        signal: AbortSignal,
        rootNativeSessionId?: string,
      ) {
        return authorisedRuntime(
          rootRoute(binding, rootNativeSessionId),
        ).assertCurrent(signal);
      },
      applies: (binding: VmOwner) => rulesFor(binding).length > 0,
      provider(call: ModelCallBinding) {
        if (!matches(call)) throw new ModelGatewayError('BINDING_INVALID');
        if (
          platform &&
          call.accountModelSelection?.credentialRevision !== undefined
        )
          return platform.provider(call);
        return providers.get(authorisedRuntime(call).route)!;
      },
      async assertCurrent(
        call: ModelCallBinding,
        signal: AbortSignal,
        transaction?: BusinessTransaction,
      ) {
        if (
          platform &&
          call.accountModelSelection?.credentialRevision !== undefined
        ) {
          if (!matches(call))
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
          return platform.assertCurrent(call, signal, transaction);
        }
        const runtime = runtimeForCall(call, signal);
        return 'connectionId' in runtime
          ? runtime.assertCurrent(signal, transaction)
          : runtime.assertCurrent(signal);
      },
      async observeCurrent(
        call: ModelCallBinding,
        signal: AbortSignal,
        observe: ReadModelRouteSnapshot,
      ) {
        if (
          platform &&
          call.accountModelSelection?.credentialRevision !== undefined
        ) {
          if (!matches(call))
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
          const runtime = platform;
          return observe(signal, (tx, active) =>
            runtime.assertCurrent(call, active, tx),
          );
        }
        const runtime = runtimeForCall(call, signal);
        if ('connectionId' in runtime)
          return runtime.observeCurrent(signal, observe);
        const current = await runtime.assertCurrent(signal);
        await observe(signal, async () => {});
        return current;
      },
      async guestCatalog(binding: VmOwner, signal: AbortSignal) {
        using checking = createLinkedAbortSignal([
          signal,
          lifetime,
          watchStop.signal,
        ]);
        const active = checking.signal;
        active.throwIfAborted();
        const rules = rulesFor(binding);
        if (!rules.length && !accountModelSelection) return;
        const { modelInfo, historicalModels } =
          await fallback.readCatalogModelMetadata(active);
        const models = await Promise.all(
          runtimes
            .filter(
              (runtime) =>
                runtime !== fallback &&
                ((accountModelSelection &&
                  runtime.route.provider === 'openai-codex' &&
                  historicalModels.some(
                    ({ id }) => id === runtime.route.model,
                  )) ||
                  (runtime === official && offersOpenAiSolHigh(binding)) ||
                  rules.some((rule) => sameModelRoute(rule, runtime.route))),
            )
            .map(async (runtime) => ({
              provider: runtime.route.provider,
              model: runtime.route.model,
              modelInfo:
                (runtime.route.provider === fallback.route.provider &&
                  historicalModels.find(
                    ({ id }) => id === runtime.route.model,
                  )) ||
                (await runtime.readCatalogModelMetadata(active)).modelInfo,
            })),
        );
        const maintenance = (attempt: 'compaction' | 'session-title') => {
          const rule = rules.find((rule) => rule.attempt === attempt);
          return rule && { provider: rule.provider, model: rule.model };
        };
        return {
          defaultModelInfo: modelInfo,
          historicalModels: accountModelSelection
            ? [...historicalModels, accountOpenAiSolHighModelInfo]
            : historicalModels,
          rules,
          models,
          ...(platform && { platformModels: platform.models }),
          compaction: maintenance('compaction'),
          title: maintenance('session-title'),
        };
      },
      async confirmTransportStopped(candidate: string, signal: AbortSignal) {
        const evidence = await Promise.all(
          [...runtimes, ...(platform ? [platform] : [])].map((runtime) =>
            runtime.confirmTransportStopped(candidate, signal),
          ),
        );
        signal.throwIfAborted();
        return evidence.length === 1
          ? evidence[0]!
          : 'model-pools-stopped:' +
              createHash('sha256')
                .update(JSON.stringify(evidence))
                .digest('hex');
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'MODEL_ROUTE_START_INCOMPLETE',
      );
    }
    throw error;
  }
}

export type ProductionModelRouting = Awaited<
  ReturnType<typeof createProductionModelRouting>
>;
