import {
  createNativeModelCallReferences,
  ModelGatewayError,
  sameModelRoute,
  type ModelGatewayAuthority,
} from '@allrice/model-gateway';
import type { PersonVmRuntimePort } from '@allrice/person-vm';
import type { ContentPrincipal } from '@allrice/contracts';
import type { ManagedHostService } from '@allrice/egress-gateway';
import type { ModelCallBinding } from '@allrice/model-gateway';
import {
  isOrganizationMaterialsSciencePackEnabled,
  withDEntryAccountFirstModelDispatch,
  withDEntryAccountModelPoolDispatch,
} from '@allrice/database';
import type { ReadProductionModelImage } from './production-model-images.js';
import {
  installProductionDEntrySource,
  type ResolveProductionDEntrySendRoute,
} from './production-dentry-source.js';
import { createProductionEgressAuthority } from './production-egress-authority.js';
import {
  createProductionModelRouting,
  type ProductionModelRouting,
} from './production-model-routing.js';
import { createHostSearchProvider } from './production-web-search.js';
import { searchCodexHostedWeb } from '../codex-search-broker.js';
import { selectAccountSearchProvider } from './production-account-search-provider.js';
import type { ProductionPersonVmHostSources } from './production-host.js';
import type { ResolveManagedStream } from './native-model-turn/managed-stream.js';
import type { ProductionAccountControlService } from './production-account-model.js';
import { createProductionScheduledWakeSource } from './production-scheduled-wake.js';
import { withAccountModelDispatchTransaction } from './production-dentry-business.js';
import {
  DEFAULT_IDLE_SAMPLE_INTERVAL_MS,
  assertCompleteNativeActivityCensus,
  createProductionNativeActivity,
  getIdleScheduleGuardMs,
} from './production-native-activity.js';

type HostInput = Parameters<ProductionPersonVmHostSources['bind']>[0];
type ModelRuntime = ProductionModelRouting['fallback'];
type CallReferences = ReturnType<typeof createNativeModelCallReferences>;

/** Hold the selected account route and business grants through the owned write. */
export function createProductionAccountModelDispatch(
  execution: ProductionNativeModelExecution['authority'],
  routing: Pick<ProductionModelRouting, 'matches' | 'accountModelSelection'>,
): NonNullable<ModelGatewayAuthority['withAccountModelDispatch']> {
  const accountModels = routing.accountModelSelection;
  return async (
    call,
    signal,
    transport,
    requestedEffort,
    send,
    existingTransaction,
  ) => {
    const workspaceId = call.context.workspaceId;
    const codex =
      call.provider === 'openai-codex' ? transport?.codex : undefined;
    if (!workspaceId || (call.provider === 'openai-codex' && !codex))
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    const target = {
      threadId: call.allriceThreadRef,
      organizationId: call.vm.organizationId,
      personId: call.vm.personId,
      workspaceId,
      employeeInstanceId: call.employeeInstanceId,
      codex,
    };

    const withRoute = async (
      transaction: Parameters<typeof withDEntryAccountFirstModelDispatch>[4],
      active: AbortSignal,
    ) => {
      const write = (
        tx: Parameters<
          typeof withDEntryAccountFirstModelDispatch
        >[4] = transaction,
        current = active,
      ) =>
        withDEntryAccountFirstModelDispatch(
          call.native.scheduledOnly ? undefined : call.context,
          target,
          current,
          (assertLoginCurrent, writer = current) => {
            const borrowed = transaction as Parameters<typeof send>[0];
            if (writer === signal) return send(borrowed, assertLoginCurrent);
            return send(borrowed, assertLoginCurrent, writer);
          },
          tx,
          call.native.scheduledMessageIds
            ? undefined
            : transaction
              ? execution.teamModelDispatchGuard?.(call, current)
              : (locked, writer, readLockedPrincipal) => {
                  if (!execution.lockAccountExecution)
                    throw new ModelGatewayError('AUTHORIZATION_DENIED');
                  return execution.lockAccountExecution(
                    call,
                    writer,
                    locked,
                    readLockedPrincipal,
                  );
                },
        );
      if (call.provider !== 'openai-codex' && call.accountModelSelection) {
        if (!routing.matches(call))
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        return withDEntryAccountModelPoolDispatch(
          target,
          { ...call.accountModelSelection, model: call.model },
          active,
          write,
          transaction,
        );
      }
      if (call.provider !== 'openai-codex' || !accountModels) return write();
      if (codex?.connectionId !== accountModels.connectionId)
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await withDEntryAccountModelPoolDispatch(
        target,
        {
          connectionId: accountModels.connectionId,
          pickerRevision: call.accountModelSelection?.pickerRevision,
          model: call.model,
          reasoningEffort:
            call.accountModelSelection?.reasoningEffort ??
            requestedEffort ??
            accountModels.reasoningEffort,
        },
        active,
        write,
        transaction,
      );
    };
    // A schedule without a memory or file context still needs a
    // real transaction for both the route lock and the A3/A4 pin.
    await withAccountModelDispatchTransaction(
      !!call.native.scheduledMessageIds,
      signal,
      existingTransaction,
      withRoute,
    );
  };
}

async function closeSources(
  owners: readonly (() => Promise<void> | undefined)[],
) {
  const results = await Promise.allSettled(
    owners.map((close) => Promise.resolve().then(close)),
  );
  return results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
}

/** Trusted execution seam. The implementation owns real Run/call creation,
 * delivery of each call reference to its Guest stream, and installation proof
 * for the exact employee and VM epoch. It cannot come from a browser payload. */
export interface ProductionNativeModelExecution {
  authority: ModelGatewayAuthority & {
    hasAccountAttribution?(binding: ModelCallBinding): boolean;
    teamModelDispatchGuard?(
      binding: ModelCallBinding,
      signal: AbortSignal,
    ):
      | ((
          tx: NonNullable<
            Parameters<typeof withDEntryAccountFirstModelDispatch>[4]
          >,
          writer?: AbortSignal,
          readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
        ) => Promise<void | (() => void)>)
      | undefined;
    lockAccountExecution?(
      binding: ModelCallBinding,
      signal: AbortSignal,
      transaction: NonNullable<
        Parameters<typeof withDEntryAccountFirstModelDispatch>[4]
      >,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
    ): Promise<void | (() => void)>;
  };
  attach(
    host: HostInput,
    input: {
      route: ModelRuntime['route'];
      routeRevoked: AbortSignal;
      readModelMetadata: ModelRuntime['readModelMetadata'];
      assertRouteCurrent: ModelRuntime['assertCurrent'];
      confirmTransportStopped: ModelRuntime['confirmTransportStopped'];
      scoped?: Pick<
        ProductionModelRouting,
        | 'select'
        | 'assertCurrent'
        | 'observeCurrent'
        | 'guestCatalog'
        | 'applies'
        | 'accountModelSelection'
        | 'offersOpenAiSolHigh'
        | 'allowsAccountSelection'
        | 'accountModelPin'
      >;
      bindReference(call: ModelCallBinding, signal: AbortSignal): void;
      issueCall: CallReferences['issue'];
      webSearch?: {
        provider: NonNullable<ReturnType<typeof createHostSearchProvider>>;
        bind: ReturnType<
          typeof createProductionEgressAuthority
        >['bindWebSearch'];
      };
      materialsProjectProxy?: {
        bind: ReturnType<
          typeof createProductionEgressAuthority
        >['bindMaterialsProjectProxy'];
        readMaterialsScienceEnabled?: (
          organizationId: string,
          signal: AbortSignal,
        ) => Promise<boolean>;
      };
    },
  ): Promise<{
    resolveSendRoute: ResolveProductionDEntrySendRoute;
    references?: readonly ManagedHostService[];
    resolveManaged?: ResolveManagedStream;
    readModelImage?: ReadProductionModelImage;
    readMemoryIndex?: NonNullable<
      Awaited<
        ReturnType<ProductionPersonVmHostSources['bind']>
      >['model']['readMemoryIndex']
    >;
    withMemoryIndex?: NonNullable<
      Awaited<
        ReturnType<ProductionPersonVmHostSources['bind']>
      >['model']['withMemoryIndex']
    >;
    prepareReferences?: Awaited<
      ReturnType<ProductionPersonVmHostSources['bind']>
    >['model']['prepareReferences'];
    redeem?(call: ModelCallBinding, signal: AbortSignal): void;
    activity: PersonVmRuntimePort['activity'];
    close(): Promise<void>;
  }>;
}

export function bindProductionAccountControl(
  service: ProductionAccountControlService,
  current: Pick<HostInput['current'], 'registerModelRead'>,
  egress: Pick<
    ReturnType<typeof createProductionEgressAuthority>,
    'bindAccountControl'
  >,
): ManagedHostService {
  return {
    id: service.id,
    path: service.path,
    method: service.method,
    ...(service.methodNotAllowed && {
      methodNotAllowed: service.methodNotAllowed,
    }),
    timeoutMs: service.timeoutMs,
    admissionOwner: 'service',
    async resolve(request, binding, signal, assertNoCapability) {
      const resolved = await service.resolve(
        request,
        binding,
        signal,
        assertNoCapability,
      );
      const { context, assertCurrent } = resolved;
      let releaseRead: (() => void) | undefined;
      try {
        const releaseSelector = current.registerModelRead(
          context,
          signal,
          assertCurrent,
        );
        releaseRead = releaseSelector;
        const releaseEgress = egress.bindAccountControl(
          context,
          binding,
          signal,
          assertCurrent,
        );
        return {
          context,
          ...(resolved.deadline && { deadline: resolved.deadline }),
          ...(resolved.onAuthorizationFailure && {
            onAuthorizationFailure: resolved.onAuthorizationFailure,
          }),
          async dispatch(response, active) {
            await assertCurrent(active);
            active.throwIfAborted();
            await resolved.dispatch(response, active);
          },
          async close() {
            releaseEgress();
            releaseSelector();
            await resolved.close?.();
          },
        };
      } catch (error) {
        releaseRead?.();
        await resolved.close?.();
        throw error;
      }
    },
  };
}

export function createProductionPersonVmSources(
  execution: ProductionNativeModelExecution,
): ProductionPersonVmHostSources {
  return {
    async bind(host) {
      const { lifetime, startup, admission } = host;
      lifetime.throwIfAborted();
      let native:
        | Awaited<ReturnType<ProductionNativeModelExecution['attach']>>
        | undefined;
      const deepSeek = createHostSearchProvider(process.env.DEEPSEEK_API_KEY);
      const routing = await createProductionModelRouting(
        lifetime,
        host.modelOwnerId,
        (...args) => {
          if (!native?.readModelImage)
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
          return native.readModelImage(...args);
        },
        {
          accountHost: host.account !== undefined,
          accountCodexSearch: host.account !== undefined && !deepSeek,
        },
      );
      const modelRuntime = routing.fallback;
      const modelLifetime = routing.scoped ? lifetime : modelRuntime.revoked;
      const authority: ProductionNativeModelExecution['authority'] =
        host.account
          ? {
              ...execution.authority,
              withAccountModelDispatch: createProductionAccountModelDispatch(
                execution.authority,
                routing,
              ),
            }
          : execution.authority;
      const calls = createNativeModelCallReferences(authority, modelLifetime);
      let entry: ReturnType<typeof installProductionDEntrySource> | undefined;
      try {
        const egress = createProductionEgressAuthority({
          startup,
          modelAuthority: authority,
          accountHost: host.account !== undefined,
          modelRoute: routing.matches,
          lifetime,
        });
        const provider = host.account
          ? selectAccountSearchProvider(
              deepSeek,
              routing.readAccountSearchSlot,
              searchCodexHostedWeb,
            )
          : deepSeek;
        native = await execution.attach(host, {
          route: modelRuntime.route,
          routeRevoked: modelLifetime,
          readModelMetadata: modelRuntime.readModelMetadata,
          assertRouteCurrent: modelRuntime.assertCurrent,
          confirmTransportStopped: routing.confirmTransportStopped,
          scoped: routing.scoped ? routing : undefined,
          bindReference: (call, signal) =>
            egress.bindModelCall(call, signal, 'model-reference'),
          issueCall: calls.issue,
          ...(provider
            ? { webSearch: { provider, bind: egress.bindWebSearch } }
            : {}),
          ...(egress.bindMaterialsProjectProxy
            ? {
                materialsProjectProxy: {
                  bind: egress.bindMaterialsProjectProxy,
                  readMaterialsScienceEnabled: async (
                    organizationId,
                    signal,
                  ) => {
                    signal.throwIfAborted();
                    return await isOrganizationMaterialsSciencePackEnabled(
                      organizationId,
                    );
                  },
                },
              }
            : {}),
        });
        const owned = native;
        lifetime.throwIfAborted();
        const service = host.account?.controlService;
        const accountControl =
          service &&
          bindProductionAccountControl(service, host.current, egress);
        const mcpService = host.account?.mcpControlService;
        const mcpControl =
          mcpService &&
          bindProductionAccountControl(mcpService, host.current, egress);
        entry = host.account
          ? undefined
          : installProductionDEntrySource({
              startup,
              vm: host.vm,
              admission,
              lifetime,
              hasScopedRoutes: routing.applies,
              confirmPhysical: (context, identity, binding, active) =>
                host.current.withCurrentSelection(
                  context,
                  identity,
                  active,
                  () =>
                    host.vm.assertRunningReadiness(
                      context,
                      binding,
                      active,
                      startup.slottedEntryReceipt(binding, identity, active),
                    ),
                ),
              async resolveSendRoute(input, signal) {
                const active = AbortSignal.any([
                  lifetime,
                  modelLifetime,
                  signal,
                ]);
                const startupRoute = routing.rootRoute(
                  input.binding,
                  input.rootNativeSessionId,
                );
                const generation = await routing.assertRootCurrent(
                  input.binding,
                  active,
                  input.rootNativeSessionId,
                );
                const guest = await owned.resolveSendRoute(input, active);
                await routing.assertRootCurrent(
                  input.binding,
                  active,
                  input.rootNativeSessionId,
                );
                active.throwIfAborted();
                generation.throwIfAborted();
                guest.revoked.throwIfAborted();
                if (!sameModelRoute(guest, modelRuntime.route))
                  throw new ModelGatewayError('BINDING_INVALID');
                return {
                  provider: startupRoute.provider,
                  model: startupRoute.model,
                  ...(sameModelRoute(startupRoute, modelRuntime.route)
                    ? {}
                    : {
                        catalogDefault: {
                          provider: modelRuntime.route.provider,
                          model: modelRuntime.route.model,
                        },
                      }),
                  revoked: AbortSignal.any([
                    guest.revoked,
                    generation,
                    lifetime,
                  ]),
                };
              },
            });
        const installed = entry;
        lifetime.throwIfAborted();
        return {
          scheduledWake: host.account
            ? undefined
            : createProductionScheduledWakeSource(
                host.vm,
                host.providers.employeeRuntimeSettings.employeeMaxRunning,
              ),
          nativeActivity: host.account
            ? undefined
            : createProductionNativeActivity(startup, lifetime, {
                openedActivityOwnerForStop: startup.openedActivityOwnerForStop,
                assertCompleteCensus: (binding, signal) =>
                  assertCompleteNativeActivityCensus(startup, binding, signal),
                sampleIntervalMs:
                  host.providers.configuration.lifecycle.idleSampleIntervalMs ??
                  DEFAULT_IDLE_SAMPLE_INTERVAL_MS,
                scheduleGuardMs: getIdleScheduleGuardMs(
                  host.providers.configuration.lifecycle,
                ),
              }),
          runtime: {
            async readiness(binding, signal, context, editor) {
              if (!installed)
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              if (context && editor) {
                if (routing.applies(binding)) {
                  const proof = editor.starting
                    ? startup.assertStartingEditor(
                        binding,
                        context,
                        editor,
                        signal,
                      )
                    : await startup.ensureVerifiedEditor(
                        context,
                        binding,
                        editor.employee.employeeInstanceId,
                        signal,
                        editor.threadId,
                      );
                  signal.throwIfAborted();
                  proof.throwIfAborted();
                  return {
                    binding,
                    authenticated: true,
                    editorReady: true,
                    canSend: true,
                  };
                }
                await startup.prepareForegroundEditor(binding, context, signal);
              }
              const ready = await installed.readiness(binding, signal);
              const route = await routing.assertRootCurrent(binding, signal);
              route.throwIfAborted();
              return ready;
            },
            activity: owned.activity.bind(owned),
            async close() {
              const failures = await closeSources([
                () => installed?.close(),
                () => owned.close(),
              ]);
              if (failures.length)
                throw new AggregateError(
                  failures,
                  'PERSON_VM_RUNTIME_CLOSE_INCOMPLETE',
                );
            },
          },
          egress: {
            authority: egress.authority,
            bindModelCall: egress.bindModelCall,
            policy: { routes: [] },
            services: [
              ...(owned.references ?? []),
              ...(accountControl ? [accountControl] : []),
              ...(mcpControl ? [mcpControl] : []),
            ],
            close: routing.close,
          },
          model: {
            authority,
            llm: modelRuntime.llm,
            route: modelRuntime.route,
            transport: modelRuntime.transport,
            scopeStream: modelRuntime.scopeStream,
            selectProvider: routing.provider,
            ...(routing.scoped
              ? {
                  closeTransport: routing.close,
                  confirmTransportStopped: routing.confirmTransportStopped,
                }
              : {}),
            readMemoryIndex: owned.readMemoryIndex,
            withMemoryIndex: owned.withMemoryIndex,
            prepareReferences: owned.prepareReferences,
            async resolveCall(headers, binding, signal) {
              const call = await calls.resolveCall(headers, binding, signal);
              await routing.assertCurrent(call, signal);
              owned.redeem?.(call, signal);
              return call;
            },
            resolveManaged: owned.resolveManaged,
            async redeemManaged(call, signal) {
              await routing.assertCurrent(call, signal);
              signal.throwIfAborted();
              if (!owned.redeem)
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              owned.redeem(call, signal);
            },
          },
        };
      } catch (error) {
        const failures = await closeSources([
          () => entry?.close(),
          () => native?.close(),
          routing.close,
        ]);
        if (failures.length)
          throw new AggregateError(
            [error, ...failures],
            'PERSON_VM_SOURCES_START_FAILED',
          );
        throw error;
      }
    },
  };
}
