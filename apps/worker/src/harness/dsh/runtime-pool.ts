import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve, sep, dirname } from 'node:path';
import { Config as AskUserConfig } from '@deepseek-ai/dsh-tool-ask-user';
import SubagentRuntime from '@deepseek-ai/dsh-subagent';

import {
  harnessContextKey,
  isMemoryIndexDocuments,
  UuidSchema,
  QuestionWaitSchema,
  SubagentPreferencesSchema,
  type DshExecutionSnapshot,
  type OnlineQuestionExecution,
} from '@allrice/contracts';
import {
  checkDshGenerationCompatibility,
  nativeRootDigest,
  type NativeSessionDescriptor,
  type NativeRootOrigin,
  type NativeSessionPin,
  type NativeRunExecutionBinding,
  type NativeSubagentQueryTarget,
} from '@allrice/database';
import { currentExecutionForNativeInput } from './current-execution-source.js';

import { HandlerError } from '../../errors.js';
import {
  activeCodexSubscriptionHome,
  codexSubscriptionHome,
} from '../../codex-subscription-home.js';
import type {
  HarnessExecutionInput,
  HarnessRuntimeProcessSnapshot,
} from '../adapter.js';
import {
  DeploymentDshCredentialResolver,
  type DshCredentialResolver,
} from '../dsh-credential-resolver.js';
import {
  DSH_DISTRIBUTION_CURRENT_GENERATION,
  DSH_DISTRIBUTION_CURRENT_VERSION,
} from '../dsh-distribution.js';
import { dshEgressEnvironment } from '../dsh-egress-environment.js';
import type { DshProtocolClient } from '../dsh-protocol-client.js';
import {
  followNativeSubagent,
  type NativeSubagentFollowInput,
} from '../native-subagent-follow.js';
import { createObservedDshClient } from '../dsh-close-observer.js';
import { assertStoredNativeSession } from '../dsh-native-storage.js';
import {
  checkedDshNativeLaunch,
  currentDshNativeLaunch,
} from '../dsh-native-artifact.js';
import { dshHostCapabilityInstructions } from './tool-bridge.js';
import {
  selectDshNativeTools,
  supportsMcpSchemaLookup,
  mcpCatalogInstructions,
} from './native-tools.js';

export interface DshRuntime {
  executionObservation?: Pick<
    OnlineQuestionExecution,
    'runId' | 'jobId' | 'attempt' | 'generation'
  >;
  client: DshProtocolClient;
  id: string;
  fingerprint: string;
  fingerprintParts: Record<string, string>;
  sessionId: string;
  organizationId: string;
  workspaceId: string;
  productSessionId: string | null;
  ownerId: string;
  providerRoute: string;
  model: string;
  reasoningEffort: string;
  nativeTools: string[];
  bootstrapCoverage?: boolean;
  startedAt: string;
  lastActivityAt: string;
  nativeArtifactId?: string;
  nativeProfileId?: string;
  nativePin?: NativeSessionPin;
  nativeGeneration?: number;
}

export interface DshRuntimePoolOptions {
  credentialResolver?: DshCredentialResolver;
  runtimeCommand?: string;
  runtimeArgs?: readonly string[];
  runtimeRoot?: string;
  cordisConfig?: string;
  requestTimeoutMs?: number;
  /** Close an unleased idle Host after this long; 0 disables. */
  idleCloseMs?: number;
}

function invalidIdleClose(): never {
  throw new HandlerError(
    'DSH_RUNTIME_CONFIG_INVALID',
    'ALLRICE_DSH_IDLE_CLOSE_MINUTES must be 0 (disabled) or a decimal number of minutes, at least 1',
    false,
  );
}

/** 0 disables; otherwise at least one minute, which a close could otherwise
 * race the steer drain that follows a turn. */
function checkedIdleCloseMs(ms: number) {
  if (ms !== 0 && !(Number.isSafeInteger(ms) && ms >= 60_000))
    invalidIdleClose();
  return ms;
}

/** ALLRICE_DSH_IDLE_CLOSE_MINUTES: unset means 30, 0 disables idle close. */
export function dshIdleCloseMs(
  value = process.env.ALLRICE_DSH_IDLE_CLOSE_MINUTES,
) {
  if (value === undefined || value.trim() === '') return 30 * 60_000;
  const text = value.trim();
  // Zero and "under a minute" come from the text, so a tiny value can neither
  // underflow to 0 (off) nor round up to one minute.
  if (/^0+(\.0+)?$/.test(text)) return 0;
  if (!/^\d+(\.\d+)?$/.test(text) || /^0+\.\d+$/.test(text)) invalidIdleClose();
  return checkedIdleCloseMs(Math.round(Number(text) * 60_000));
}

/** Not retryable: only a new context (a new chat) runs on this release. */
function incompatibleNativeContext() {
  return new HandlerError(
    'DSH_NATIVE_CONTEXT_INCOMPATIBLE',
    '这个对话是旧版本创建的，当前版本无法继续，请新建对话。',
    false,
  );
}

function parseRuntimeArgs(value: string | undefined) {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new HandlerError(
      'DSH_RUNTIME_CONFIG_INVALID',
      'ALLRICE_DSH_RUNTIME_ARGS must be a JSON string array',
      false,
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => typeof item === 'string')
  ) {
    throw new HandlerError(
      'DSH_RUNTIME_CONFIG_INVALID',
      'ALLRICE_DSH_RUNTIME_ARGS must be a JSON string array',
      false,
    );
  }
  return parsed;
}

function requestTimeout(value: number | undefined) {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1_000 &&
    value <= 3_600_000
    ? value
    : 300_000;
}

function deepseekReasoning(
  effort: DshExecutionSnapshot['reasoningEffort'],
): string {
  if (effort === 'none') return 'off';
  if (effort === 'medium') return 'high';
  if (effort === 'xhigh') return 'max';
  return effort;
}

/** Root of every native session namespace; part of the journal contract. */
export function configuredDshRuntimeRoot(options: DshRuntimePoolOptions = {}) {
  return resolve(
    options.runtimeRoot ??
      process.env.ALLRICE_DSH_RUNTIME_ROOT ??
      '.local/dsh-runtime',
  );
}

/** Same effective execution root as the Worker and its preview executor. */
export function employeePreviewStorageRoot() {
  return resolve(
    process.env.ALLRICE_EXECUTION_ROOT ?? '.local/executions',
    'platform-employee-tests',
  );
}

/** One interpretation of deployment overrides for startup and pool launches. */
export function configuredDshNativeLaunch(options: DshRuntimePoolOptions = {}) {
  const configuredCommand =
    options.runtimeCommand ?? process.env.ALLRICE_DSH_RUNTIME_COMMAND;
  return {
    command: configuredCommand ?? process.execPath,
    args:
      options.runtimeArgs ??
      (process.env.ALLRICE_DSH_RUNTIME_ARGS
        ? parseRuntimeArgs(process.env.ALLRICE_DSH_RUNTIME_ARGS)
        : configuredCommand
          ? []
          : [
              resolve(
                import.meta.dirname,
                '../../../dsh/allrice-jsonrpc-runtime.mjs',
              ),
            ]),
    profile: resolve(
      options.cordisConfig ??
        process.env.ALLRICE_DSH_CORDIS_CONFIG ??
        resolve(
          import.meta.dirname,
          '../../../dsh/allrice-restricted.cordis.yml',
        ),
    ),
  };
}

export class DshRuntimePool {
  private readonly runtimes = new Map<string, DshRuntime>();
  // Cache membership is not ownership. Preparing, closing and failed-close
  // Hosts remain owned until their one close operation confirms completion.
  private readonly ownedRuntimes = new Set<DshRuntime>();
  private readonly preparingOwners = new Set<Promise<void>>();
  private readonly runtimeCloseTasks = new WeakMap<DshRuntime, Promise<void>>();
  private readonly failedCloses = new WeakSet<DshRuntime>();
  private closing = false;
  private closeTask: Promise<void> | undefined;
  private readonly credentialResolver: DshCredentialResolver;
  private readonly runtimeCommand: string | undefined;
  private readonly runtimeArgs: readonly string[];
  private readonly runtimeRoot: string;
  private readonly cordisConfig: string;
  private readonly requestTimeoutMs: number;
  // Executions in progress per thread, from before preparation to after
  // cleanup. Idle close never selects a leased thread.
  private readonly leases = new Map<string, number>();
  private readonly idleCloses = new Map<string, Promise<void>>();
  private readonly idleCloseMs: number;
  private warnedQuestionReleaseDisabled = false;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private idleSweep: Promise<void> | undefined;
  private idleCloseGate: () => boolean = () => true;

  constructor(options: DshRuntimePoolOptions = {}) {
    this.credentialResolver =
      options.credentialResolver ?? new DeploymentDshCredentialResolver();
    const launch = configuredDshNativeLaunch(options);
    this.runtimeCommand = launch.command;
    this.runtimeArgs = launch.args;
    this.runtimeRoot = configuredDshRuntimeRoot(options);
    this.cordisConfig = launch.profile;
    this.requestTimeoutMs = requestTimeout(
      options.requestTimeoutMs ??
        Number(process.env.ALLRICE_DSH_REQUEST_TIMEOUT_MS ?? 300_000),
    );
    this.idleCloseMs = checkedIdleCloseMs(
      options.idleCloseMs ?? dshIdleCloseMs(),
    );
  }

  isConfigured(snapshot: HarnessExecutionInput['providerSnapshot']) {
    return snapshot.provider === 'dsh' && Boolean(this.runtimeCommand);
  }

  get(threadId: string) {
    return this.runtimes.get(threadId);
  }

  /** A point read of this Worker's existing Host. No acquisition, lease or
   * activity touch: cooling may win, in which case this read is unavailable. */
  async nativeSubagentSummary(
    target: NativeSubagentQueryTarget,
    signal: AbortSignal,
    liveOnly = false,
  ) {
    return this.withNativeSubagentOwner(
      target,
      signal,
      async (runtime, check) => {
        const summary = await runtime.client.nativeSubagentSummary(
          runtime.sessionId,
          liveOnly,
        );
        check();
        if (
          summary.rootId !== runtime.sessionId ||
          summary.root.source !== 'live'
        )
          throw Error('NATIVE_QUERY_SOURCE_MISMATCH');
        return summary;
      },
    );
  }

  nativeSubagentFollow(
    target: NativeSubagentQueryTarget,
    input: NativeSubagentFollowInput,
  ) {
    return this.withNativeSubagentOwner(
      target,
      input.signal,
      async (runtime, check) => {
        await followNativeSubagent(runtime.client, runtime.sessionId, {
          ...input,
          check: async (signal) => {
            check();
            await input.check(signal);
            check();
          },
        });
        return true;
      },
    );
  }

  private async withNativeSubagentOwner<T>(
    target: NativeSubagentQueryTarget,
    signal: AbortSignal,
    read: (runtime: DshRuntime, check: () => void) => Promise<T>,
  ) {
    const id = target.descriptor.nativeSessionId;
    const assertOpen = () => {
      signal.throwIfAborted();
      if (
        this.closing ||
        this.closureInventory().some((row) => row.threadId === id)
      )
        throw Error('NATIVE_QUERY_HOST_UNAVAILABLE');
    };
    assertOpen();
    const runtime = this.get(id);
    if (!runtime) {
      if (this.inventory().some((row) => row.threadId === id))
        throw Error('NATIVE_QUERY_HOST_UNAVAILABLE');
      // Absence on this Worker is not proof of global coldness.
      return undefined;
    }
    const assertOwner = () => {
      assertOpen();
      const pin = runtime.nativePin;
      if (
        this.get(id) !== runtime ||
        runtime.client.processState().state !== 'running' ||
        runtime.sessionId !== id ||
        runtime.organizationId !== target.organizationId ||
        runtime.workspaceId !== target.workspaceId ||
        runtime.ownerId !== target.ownerId ||
        runtime.productSessionId !== target.sessionId ||
        runtime.nativeGeneration !== target.generation ||
        !pin ||
        pin.organizationId !== target.organizationId ||
        pin.workspaceId !== target.workspaceId ||
        pin.ownerId !== target.ownerId ||
        pin.contextKind !== 'chat' ||
        pin.contextId !== target.sessionId ||
        pin.bindingBasis !== 'business_root_origin' ||
        pin.rootOriginDigest !== target.rootOriginDigest ||
        Object.entries(target.descriptor).some(
          ([key, value]) => pin[key as keyof NativeSessionPin] !== value,
        )
      )
        throw Error('NATIVE_QUERY_HOST_MISMATCH');
    };
    assertOwner();
    return read(runtime, assertOwner);
  }

  private assertAcquisitionOpen(threadId: string) {
    if (this.closing)
      throw new HandlerError(
        'DSH_RUNTIME_POOL_CLOSING',
        'DSH runtime pool is closing',
        false,
      );
    if (
      [...this.ownedRuntimes].some(
        (runtime) =>
          runtime.sessionId === threadId &&
          this.runtimes.get(threadId) !== runtime,
      )
    )
      throw new HandlerError(
        'DSH_RUNTIME_CLOSE_UNCONFIRMED',
        'The preceding DSH runtime has not confirmed closure',
        false,
      );
  }

  touch(runtime: DshRuntime) {
    runtime.lastActivityAt = new Date().toISOString();
  }

  /** Synchronous claim before any await; the returned release is idempotent. */
  lease(threadId: string) {
    this.leases.set(threadId, (this.leases.get(threadId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.leases.get(threadId) ?? 1) - 1;
      if (remaining > 0) return void this.leases.set(threadId, remaining);
      this.leases.delete(threadId);
      // Idle time starts when the last execution leaves, not when it began.
      const runtime = this.runtimes.get(threadId);
      if (runtime) this.touch(runtime);
    };
  }

  /** The Worker closes this while its database is unready: a close writes
   * durable receipts, and an unconfirmed one refuses the thread's next Host. */
  setIdleCloseGate(gate: () => boolean) {
    this.idleCloseGate = gate;
  }

  /** Close resident Hosts idle past the configured limit through closeOwned.
   * Skips leased threads, including in-flight ordinary steers. Selection and
   * cache removal are synchronous, so an acquisition either holds a lease
   * first or waits for this close and starts a fresh Host. One sweep and one
   * close at a time, so a burst of shutdowns cannot starve their acks. */
  reclaimIdle(now?: number) {
    return (this.idleSweep ??= this.sweepIdle(now).finally(() => {
      this.idleSweep = undefined;
    }));
  }

  private async sweepIdle(now?: number) {
    for (const runtime of [...this.runtimes.values()]) {
      if (this.closing || this.idleCloseMs <= 0 || !this.idleCloseGate()) break;
      const threadId = runtime.sessionId;
      const idleMs = (now ?? Date.now()) - Date.parse(runtime.lastActivityAt);
      if (
        this.runtimes.get(threadId) !== runtime ||
        !(idleMs >= this.idleCloseMs) ||
        this.leases.has(threadId) ||
        this.runtimeCloseTasks.has(runtime)
      )
        continue;
      const closing = this.closeOwned(runtime).then(
        () => {
          console.info(
            '[AllRice:dsh-idle-close]',
            JSON.stringify({ runtimeId: runtime.id, threadId, idleMs }),
          );
        },
        (error: unknown) => {
          // A failed close stays owned and unconfirmed, as for any drop.
          console.error(
            '[AllRice:dsh-idle-close] close unconfirmed',
            JSON.stringify({
              runtimeId: runtime.id,
              threadId,
              // Classification codes only, e.g. SQLSTATE of a failed receipt.
              codes: [
                ...new Set(
                  [
                    error,
                    ...(error instanceof AggregateError ? error.errors : []),
                  ].flatMap((item) => {
                    const code = (item as { code?: unknown } | null)?.code;
                    return typeof code === 'string' ? [code] : [];
                  }),
                ),
              ].slice(0, 5),
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        },
      );
      this.idleCloses.set(threadId, closing);
      void closing.finally(() => {
        if (this.idleCloses.get(threadId) === closing)
          this.idleCloses.delete(threadId);
      });
      await closing;
    }
    if (!this.runtimes.size && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleClose() {
    if (this.idleTimer || this.closing || this.idleCloseMs <= 0) return;
    // The shortest allowed idle time, so a close lags it by at most as much.
    this.idleTimer = setInterval(() => void this.reclaimIdle(), 60_000);
    this.idleTimer.unref();
  }

  /** An idle close already selected for this thread; it never rejects. */
  pendingIdleClose(threadId: string) {
    return this.idleCloses.get(threadId);
  }

  /** Offline protocol fixtures have no approved artifact or SQL authority.
   * Every production Worker installs and validates its artifact before producers. */
  hasApprovedNativeLaunch() {
    return !!checkedDshNativeLaunch({
      command: this.runtimeCommand ?? '',
      args: this.runtimeArgs,
      profile: this.cordisConfig,
    });
  }

  /** Pure location calculation, before credentials, mkdir or native launch. */
  private storage(input: HarnessExecutionInput, pin?: NativeSessionPin) {
    const organizationId =
      input.executionEnvironment.ALLRICE_ORGANIZATION_ID ?? '';
    const workspaceId = input.executionEnvironment.ALLRICE_WORKSPACE_ID ?? '';
    const ownerId = input.executionEnvironment.ALLRICE_OWNER_ID ?? '';
    if (
      ![organizationId, workspaceId, ownerId].every(
        (value) => UuidSchema.safeParse(value).success,
      )
    )
      throw new HandlerError(
        'DSH_TENANT_CONTEXT_INVALID',
        'DSH execution is missing tenant isolation context',
        false,
      );
    const storageContextKey = harnessContextKey(input.kernel);
    // One storage root per deployment (part of the journal contract); it is
    // never selected by an artifact ID.
    const storageRoot = this.runtimeRoot;
    const expectedNamespace = resolve(
      storageRoot,
      organizationId,
      workspaceId,
      ownerId,
      storageContextKey,
      'sessions',
    );
    if (!expectedNamespace.startsWith(`${storageRoot}${sep}`))
      throw new HandlerError(
        'DSH_TENANT_CONTEXT_INVALID',
        'DSH runtime path escaped its tenant root',
        false,
      );
    if (
      pin &&
      ((pin.storageNamespace !== expectedNamespace &&
        !(
          pin.contextKind === 'platform_employee_test' &&
          pin.contextId === storageContextKey &&
          pin.storageNamespace ===
            resolve(
              employeePreviewStorageRoot(),
              storageContextKey,
              organizationId,
              workspaceId,
              ownerId,
              storageContextKey,
              'sessions',
            )
        )) ||
        pin.storageContextKey !== storageContextKey ||
        pin.organizationId !== organizationId ||
        pin.workspaceId !== workspaceId ||
        pin.ownerId !== ownerId)
    )
      throw new HandlerError(
        'DSH_NATIVE_SESSION_BINDING_CONFLICT',
        '原生会话的数据位置与已登记的范围不一致。',
        false,
      );
    const storageNamespace = pin?.storageNamespace ?? expectedNamespace;
    return {
      organizationId,
      workspaceId,
      ownerId,
      storageContextKey,
      tenantRoot: dirname(storageNamespace),
      storageNamespace,
    };
  }

  private launch(
    input: HarnessExecutionInput,
    pin?: NativeSessionPin,
    origin?: NativeRootOrigin | null,
    executionBinding?: NativeRunExecutionBinding | null,
  ) {
    const currentBinding = currentExecutionForNativeInput(
      input,
      origin,
      executionBinding,
      pin,
    );
    // Even a pin cannot turn a deployment/constructor override into approval.
    const identity = checkedDshNativeLaunch({
      command: this.runtimeCommand ?? '',
      args: this.runtimeArgs,
      profile: this.cordisConfig,
    });
    if (!identity) {
      if (currentBinding)
        throw Error('DSH_NATIVE_ARTIFACT_CURRENT_EXECUTOR_UNAPPROVED');
      if (
        input.kernel.runtimeDistributionGeneration !== undefined &&
        input.kernel.runtimeDistributionGeneration !==
          DSH_DISTRIBUTION_CURRENT_GENERATION
      )
        throw new HandlerError(
          'DSH_GENERATION_MISMATCH',
          'The frozen employee package requires a different DSH generation',
          false,
        );
      return null;
    }
    const profileId = identity.profileId as 'restricted' | 'technical';
    if (pin && pin.profileId !== profileId)
      throw new HandlerError(
        'DSH_NATIVE_SESSION_BINDING_CONFLICT',
        '原生会话的执行配置与已登记的范围不一致。',
        false,
      );
    // The installed primary executes. Origins and pins retain the generations
    // of the business birth and first writer respectively.
    if (!origin) throw incompatibleNativeContext();
    const selected = currentDshNativeLaunch(profileId);
    if (origin.rootSeed !== harnessContextKey(input.kernel))
      throw Error('DSH_NATIVE_ARTIFACT_NEW_ROOT_FROZEN_IDENTITY');
    checkedDshNativeLaunch(selected);
    const runtimeGeneration = selected.generation;
    const compatible = (birthGeneration: string) =>
      checkDshGenerationCompatibility({
        birthGeneration,
        runtimeGeneration,
        profileId,
      }) === 'compatible';
    const packageGeneration = input.kernel.runtimeDistributionGeneration;
    if (
      runtimeGeneration !== DSH_DISTRIBUTION_CURRENT_GENERATION ||
      origin.profileId !== profileId ||
      !compatible(origin.distributionGeneration) ||
      (packageGeneration != null && !compatible(packageGeneration)) ||
      (!currentBinding &&
        origin.schemaVersion === 1 &&
        origin.frozenIdentity.kind === 'employee_package' &&
        packageGeneration !== origin.distributionGeneration) ||
      (pin &&
        (!compatible(pin.distributionGeneration) ||
          pin.bindingBasis !== 'business_root_origin' ||
          pin.rootOriginDigest !== nativeRootDigest(origin)))
    )
      throw incompatibleNativeContext();
    return { ...selected, profileId };
  }

  describeNativeSession(
    input: HarnessExecutionInput,
    threadId: string,
    pin?: NativeSessionPin,
    origin?: NativeRootOrigin | null,
    executionBinding?: NativeRunExecutionBinding | null,
  ): NativeSessionDescriptor | null {
    const identity = this.launch(input, pin, origin, executionBinding);
    if (!identity) return null; // Standalone fixture, no approved artifact.
    const generation = DSH_DISTRIBUTION_CURRENT_GENERATION;
    if (identity.generation !== generation)
      throw new HandlerError(
        'DSH_GENERATION_MISMATCH',
        '当前原生会话版本尚未获得执行批准。',
        false,
      );
    if (pin && pin.nativeSessionId !== threadId)
      throw new HandlerError(
        'DSH_NATIVE_SESSION_BINDING_CONFLICT',
        '原生会话的版本与绑定不一致。',
        false,
      );
    const storage = this.storage(input, pin);
    // For a retained cross-generation session the bind/CAS descriptor names
    // the immutable pin. The read and write executors still use launch().
    const retained = pin && pin.distributionGeneration !== generation;
    return {
      nativeSessionId: threadId,
      artifactId: retained ? pin.artifactId : identity.artifactId,
      artifactManifestDigest: retained
        ? pin.artifactManifestDigest
        : identity.artifactId,
      distributionGeneration: retained
        ? pin.distributionGeneration
        : generation,
      profileId: identity.profileId,
      storageContextKey: storage.storageContextKey,
      storageNamespace: storage.storageNamespace,
    };
  }

  /** Read-only native metadata check. No SQL locks, credentials, writer or
   * replacement directories; use the exact selected artifact's public backend. */
  async assertStoredSession(
    input: HarnessExecutionInput,
    threadId: string,
    pin?: NativeSessionPin,
    origin?: NativeRootOrigin | null,
    executionBinding?: NativeRunExecutionBinding | null,
  ) {
    const launch = this.launch(input, pin, origin, executionBinding);
    const descriptor = this.describeNativeSession(
      input,
      threadId,
      pin,
      origin,
      executionBinding,
    );
    if (launch && descriptor)
      await assertStoredNativeSession(
        launch.args[0]!,
        descriptor,
        input.signal,
      );
  }

  async acquire(input: Parameters<DshRuntimePool['acquireLeased']>[0]) {
    // Callers hold their own lease for the use that follows; this one only
    // covers preparation for callers that do not.
    const release = this.lease(input.threadId);
    try {
      return await this.acquireLeased(input);
    } finally {
      release();
    }
  }

  private async acquireLeased(input: {
    input: HarnessExecutionInput;
    snapshot: DshExecutionSnapshot;
    threadId: string;
    systemInstructions: string;
    nativeSkills: NonNullable<HarnessExecutionInput['nativeSkills']>;
    nativePin?: NativeSessionPin;
    nativeOrigin?: NativeRootOrigin | null;
    nativeExecutionBinding?: NativeRunExecutionBinding | null;
    requireRecovery?: boolean;
  }) {
    // An idle close that won the race completes before its replacement; a
    // failed one stays owned and the check below refuses the replacement.
    const idleClose = this.pendingIdleClose(input.threadId);
    if (idleClose) await idleClose;
    this.assertAcquisitionOpen(input.threadId);
    const acquireStarted = performance.now();
    let nativeIdentity: ReturnType<DshRuntimePool['launch']>;
    try {
      nativeIdentity = this.launch(
        input.input,
        input.nativePin,
        input.nativeOrigin,
        input.nativeExecutionBinding,
      );
    } catch (error) {
      if (error instanceof HandlerError) throw error;
      const code =
        error instanceof Error &&
        /^DSH_NATIVE_ARTIFACT_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'DSH_NATIVE_ARTIFACT_UNAVAILABLE';
      throw new HandlerError(
        code,
        '当前执行环境暂不可用，请联系平台维护。',
        false,
      );
    }
    if (!this.runtimeCommand) {
      throw new HandlerError(
        'DSH_RUNTIME_UNAVAILABLE',
        'DSH is not configured in this deployment',
        false,
      );
    }

    const { organizationId, workspaceId, ownerId, tenantRoot } = this.storage(
      input.input,
      input.nativePin,
    );
    const descriptor = this.describeNativeSession(
      input.input,
      input.threadId,
      input.nativePin,
      input.nativeOrigin,
      input.nativeExecutionBinding,
    );
    if (descriptor) {
      if (!input.nativePin)
        throw new HandlerError(
          'DSH_NATIVE_SESSION_BINDING_REQUIRED',
          '原生会话尚未获得当前任务授权。',
          false,
        );
      // The pin keeps its first writer's artifact as provenance; the executor
      // is always this release's primary, so only those two fields may differ.
      if (
        Object.entries(descriptor).some(
          ([k, v]) =>
            k !== 'artifactId' &&
            k !== 'artifactManifestDigest' &&
            input.nativePin![k as keyof NativeSessionPin] !== v,
        ) ||
        input.nativePin.organizationId !== organizationId ||
        input.nativePin.workspaceId !== workspaceId ||
        input.nativePin.ownerId !== ownerId
      )
        throw new HandlerError(
          'DSH_NATIVE_SESSION_BINDING_CONFLICT',
          '原生会话的制品或存储身份不一致。',
          false,
        );
    }
    const resident = this.runtimes.get(input.threadId);
    if (
      resident &&
      (resident.organizationId !== organizationId ||
        resident.workspaceId !== workspaceId ||
        resident.ownerId !== ownerId ||
        resident.productSessionId !== input.input.kernel.sessionId ||
        (input.nativePin &&
          JSON.stringify(resident.nativePin) !==
            JSON.stringify(input.nativePin)))
    )
      throw new HandlerError(
        'DSH_NATIVE_SESSION_BINDING_CONFLICT',
        '原生会话不能替换其他运行身份。',
        false,
      );
    if (descriptor && input.requireRecovery)
      await this.assertStoredSession(
        input.input,
        input.threadId,
        input.nativePin,
        input.nativeOrigin,
        input.nativeExecutionBinding,
      );
    const credentialStarted = performance.now();
    const dshPlatformHome =
      input.snapshot.route === 'openai-codex'
        ? await activeCodexSubscriptionHome()
        : codexSubscriptionHome(1);
    const dshCredentialsPath = resolve(dshPlatformHome, '.credentials.yaml');
    const credential =
      input.snapshot.route === 'openai-codex'
        ? null
        : await this.credentialResolver.resolve({
            reference: input.snapshot.credentialReference,
            organizationId,
            workspaceId,
            ownerId,
            route: input.snapshot.route,
          });
    // DSH owns credential parsing, watching and OAuth refresh. A no-op atomic
    // rewrite changes file metadata without changing its grant. Conversely,
    // replacing a grant can preserve size/mtime. Use the document bytes only
    // for invalidation; never retain or emit the document or its digest.
    const codexGrantDigest =
      input.snapshot.route === 'openai-codex'
        ? await readFile(dshCredentialsPath)
            .then((bytes) => createHash('sha256').update(bytes).digest('hex'))
            .catch(() => null)
        : null;
    if (input.snapshot.route === 'openai-codex' && !codexGrantDigest) {
      throw new HandlerError(
        'CODEX_SUBSCRIPTION_AUTH_REQUIRED',
        'The platform Codex subscription must be authorized before DSH can use it',
        false,
      );
    }
    const credentialResolutionMs = performance.now() - credentialStarted;
    const maxTokens = input.input.maxOutputTokens;
    const nativeTools = await selectDshNativeTools(
      input.input.tools
        .map((tool) => tool.name)
        .filter(
          (name) =>
            name !== 'workspace.file.read' ||
            input.input.nativeFileRead === true,
        ),
      nativeIdentity?.args[0],
    );
    const deferredMcpSchemas =
      !!input.input.kernel.mcpToolCatalog?.length &&
      nativeTools.includes('cloud.mcp.call') &&
      (await supportsMcpSchemaLookup(nativeIdentity?.args[0]));
    const systemInstructions = [
      input.systemInstructions,
      mcpCatalogInstructions(
        input.input.kernel.mcpToolCatalog,
        deferredMcpSchemas,
      ),
    ]
      .filter(Boolean)
      .join('\n\n');
    const rootSystemInstructions = input.input.kernel.rootSystemInstructions
      ? [
          input.input.kernel.rootSystemInstructions,
          mcpCatalogInstructions(
            input.input.kernel.mcpToolCatalog,
            deferredMcpSchemas,
          ),
          dshHostCapabilityInstructions(input.input.tools),
        ]
          .filter(Boolean)
          .join('\n\n')
      : undefined;
    // Store only per-field hashes in memory so diagnostics can name changed
    // configuration without recording its values.
    const questionWait = QuestionWaitSchema.parse(
      input.input.nativeQuestionWait ?? { mode: 'default' },
    );
    const questionTimeout =
      questionWait.mode === 'default'
        ? AskUserConfig({}).timeout!
        : questionWait.mode === 'forever'
          ? -1
          : questionWait.seconds;
    const questionReleaseMs =
      input.input.executionEnvironment.ALLRICE_QUESTION_RELEASE_MS === '0'
        ? 0
        : this.idleCloseMs;
    const subagentPreferences = input.input.nativeSubagents
      ? SubagentPreferencesSchema.parse(input.input.nativeSubagents)
      : null;
    const subagentSettings = SubagentRuntime.Config({
      ...(subagentPreferences?.maxDepth == null
        ? {}
        : { maxDepth: subagentPreferences.maxDepth }),
      ...(subagentPreferences?.maxActive == null
        ? {}
        : { maxActiveSubagents: subagentPreferences.maxActive }),
    });
    const nativeSubagents =
      subagentPreferences && subagentPreferences.maxDepth !== 0
        ? {
            maxDepth: subagentSettings.maxDepth.get(),
            maxActiveSubagents: subagentSettings.maxActiveSubagents.get(),
          }
        : null;
    if (
      nativeSubagents &&
      (!input.input.nativeRunAuthority ||
        !input.input.modelPreflight ||
        !input.input.nativeAccounting ||
        !input.input.executionEnvironment.ALLRICE_RUN_ID)
    )
      throw new HandlerError(
        'DSH_NATIVE_DELEGATION_AUTHORITY_REQUIRED',
        'Native delegation requires the ordinary employee Run authority and accounting.',
        false,
      );
    if (
      input.input.nativeQuestionMode === 'timed' &&
      this.idleCloseMs === 0 &&
      !this.warnedQuestionReleaseDisabled
    ) {
      this.warnedQuestionReleaseDisabled = true;
      console.warn(
        '[AllRice:question-release-disabled] timed questions: idle close is disabled; blocking questions keep their Run until answered or stopped',
      );
    }
    const employeeDocumentsSchemaVersion = isMemoryIndexDocuments(
      input.input.kernel.employeeDocuments,
    )
      ? 2
      : 1;
    const fingerprintInput = {
      employeeDocumentsSchemaVersion,
      nativeSubagents: {
        preferences: subagentPreferences,
        config: nativeSubagents,
      },
      questionWait: {
        mode: input.input.nativeQuestionMode ?? 'legacy',
        timeout: questionTimeout,
        releaseMs: questionReleaseMs,
      },
      ...(nativeIdentity ? { nativeArtifact: nativeIdentity } : {}),
      ...(input.nativePin ? { nativeSessionBinding: input.nativePin } : {}),
      snapshot: input.snapshot,
      codexSubscriptionHome: dshPlatformHome,
      runtimePackageChecksum: input.input.kernel.runtimePackageChecksum,
      ...(input.input.baseSkillCatalog
        ? {
            baseSkillCatalogChecksum:
              input.input.baseSkillCatalog.snapshotChecksum,
          }
        : {}),
      systemInstructions,
      rootSystemInstructions,
      documentMemory: input.input.documentMemory === true,
      taskProgress: !!input.input.progress,
      nativeAccounting: !!input.input.nativeAccounting,
      contentGuard: !!input.input.contentGuard,
      brandMedia: input.input.contentGuard?.brandMedia === true,
      personalContentScenes: !!input.input.contentGuard?.personalScenes,
      ...(input.input.contentGuard?.nativeContextKey &&
      input.input.contentGuard.nativeContextKey !==
        input.input.contentGuard.generationId
        ? {
            contentScenes: input.input.contentGuard.scenes,
            nativeContentContext: input.input.contentGuard.nativeContextKey,
          }
        : {}),
      durableQuestions: !!input.input.questionWait,
      // Run authority is rebound by the adapter and released by finish.
      // Only process configuration belongs in the session reuse key.
      runDeliveryEnabled: !!input.input.runDelivery,
      maxTokens,
      nativeTools: [...nativeTools].sort(),
      nativeSkills: input.nativeSkills.map((skill) => ({
        id: skill.id,
        checksum: skill.checksum,
        name: skill.name,
        invocation: skill.invocation,
        ...(skill.bundle ? { bundleChecksum: skill.bundle.checksum } : {}),
        ...(skill.personal
          ? {
              personal: skill.personal,
              whenToUse: skill.whenToUse,
              metadata: skill.metadata,
            }
          : {}),
      })),
      credentialDigest: credential
        ? createHash('sha256').update(credential.apiKey).digest('hex')
        : `codex-grant:${codexGrantDigest}`,
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(fingerprintInput))
      .digest('hex');
    const fingerprintParts = Object.fromEntries(
      Object.entries(fingerprintInput).map(([key, value]) => [
        key,
        createHash('sha256')
          .update(JSON.stringify(value) ?? 'undefined')
          .digest('hex'),
      ]),
    );
    this.assertAcquisitionOpen(input.threadId);
    const existing = this.runtimes.get(input.threadId);
    const preparation = {
      cache: existing?.fingerprint === fingerprint ? 'hit' : 'miss',
      reason: existing
        ? existing.fingerprint === fingerprint
          ? 'reused'
          : 'configuration_changed'
        : 'not_resident',
      changedFields: existing
        ? [
            ...new Set([
              ...Object.keys(existing.fingerprintParts),
              ...Object.keys(fingerprintParts),
            ]),
          ].filter(
            (key) => existing.fingerprintParts[key] !== fingerprintParts[key],
          )
        : [],
      credentialResolutionMs,
      previousRuntimeCloseMs: 0,
      initializeMs: 0,
      // Null means unmeasured (e.g. an older host), zero means no registration
      // was needed on this acquisition. These are not Skill body load times.
      skillRegistrationMs:
        existing?.fingerprint === fingerprint ? 0 : (null as number | null),
      acquireMs: 0,
    };
    if (existing?.fingerprint === fingerprint) {
      if (
        nativeIdentity &&
        (existing.nativeArtifactId !== nativeIdentity.artifactId ||
          existing.nativeProfileId !== nativeIdentity.profileId)
      )
        throw new HandlerError(
          'DSH_NATIVE_ARTIFACT_CACHE_MISMATCH',
          '当前执行环境暂不可用，请联系平台维护。',
          false,
        );
      preparation.acquireMs = performance.now() - acquireStarted;
      return { runtime: existing, fresh: false, preparation };
    }
    if (existing) {
      const closeStarted = performance.now();
      await this.drop(input.threadId);
      preparation.previousRuntimeCloseMs = performance.now() - closeStarted;
    }
    await mkdir(tenantRoot, { recursive: true, mode: 0o700 });
    await mkdir(dshPlatformHome, { recursive: true, mode: 0o700 });
    const environment: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C.UTF-8',
      ...dshEgressEnvironment(),
      DSH_CORDIS_CONFIG: nativeIdentity?.profile ?? this.cordisConfig,
      DSH_HOME: dshPlatformHome,
      DSH_RUNTIME_HOME: tenantRoot,
      DSH_CREDENTIALS_PATH: resolve(dshPlatformHome, '.credentials.yaml'),
      DSH_CWD: tenantRoot,
      DSH_SESSION_ROOT:
        descriptor?.storageNamespace ?? resolve(tenantRoot, 'sessions'),
      DSH_MODEL: input.snapshot.model,
      DSH_CODEX_MODEL:
        input.snapshot.route === 'openai-codex'
          ? input.snapshot.model
          : 'gpt-6.1-sol',
      DSH_OPENAI_COMPATIBLE_MODEL:
        input.snapshot.route === 'openai-compatible'
          ? input.snapshot.model
          : 'allrice-unused',
      // DeepSeek's off/high/max vocabulary is not the pi-ai vocabulary.
      DSH_REASONING_EFFORT: deepseekReasoning(input.snapshot.reasoningEffort),
      DSH_CODEX_REASONING_EFFORT:
        input.snapshot.route === 'openai-codex'
          ? input.snapshot.reasoningEffort === 'none'
            ? 'off'
            : input.snapshot.reasoningEffort
          : 'high',
      DSH_SYSTEM_PROMPT: [
        systemInstructions,
        dshHostCapabilityInstructions(input.input.tools),
      ].join('\n\n'),
      DSH_DISTRIBUTION_VERSION:
        nativeIdentity?.version ?? DSH_DISTRIBUTION_CURRENT_VERSION,
      DSH_MAX_OUTPUT_TOKENS: String(maxTokens ?? 16_000),
      ALLRICE_QUESTION_RELEASE_MS: String(questionReleaseMs),
      ALLRICE_ASK_USER_MODE: input.input.nativeQuestionMode ?? 'legacy',
      ...(nativeSubagents
        ? { ALLRICE_NATIVE_SUBAGENTS: JSON.stringify(nativeSubagents) }
        : {}),
      ...(questionWait.mode === 'default'
        ? {}
        : { ALLRICE_ASK_USER_TIMEOUT: String(questionTimeout) }),
      ...(input.input.progress ? { ALLRICE_PROGRESS_GUARD_ENABLED: '1' } : {}),
      ...(input.input.contentGuard?.brandMedia
        ? { ALLRICE_BRAND_MEDIA_AUTHORITY: '1' }
        : {}),
      ...(input.input.progress &&
      input.input.executionEnvironment.ALLRICE_MAINTENANCE_OUTPUT_TOKENS
        ? {
            ALLRICE_MAINTENANCE_OUTPUT_TOKENS:
              input.input.executionEnvironment
                .ALLRICE_MAINTENANCE_OUTPUT_TOKENS,
          }
        : {}),
    };
    if (input.snapshot.route === 'openai-codex') {
      // The DSH credential service resolves and refreshes the platform OAuth
      // grant. No token is copied into the child environment.
    } else if (input.snapshot.route === 'deepseek-official') {
      environment.DEEPSEEK_API_KEY = credential!.apiKey;
      if (input.snapshot.baseUrl) {
        environment.DEEPSEEK_BASE_URL = input.snapshot.baseUrl;
      }
    } else {
      environment.OPENAI_COMPATIBLE_API_KEY = credential!.apiKey;
      environment.OPENAI_COMPATIBLE_BASE_URL = input.snapshot.baseUrl!;
    }
    // A close can arrive while credentials, storage or mkdir are awaiting.
    // Fence immediately before spawn; registration below has no intervening await.
    this.assertAcquisitionOpen(input.threadId);
    const startedAt = new Date().toISOString();
    const runtimeId = randomUUID();
    let runtime!: DshRuntime;
    const creating = createObservedDshClient({
      runtimeId,
      launch: {
        command: nativeIdentity?.command ?? this.runtimeCommand,
        args: nativeIdentity?.args ?? this.runtimeArgs,
        cwd: tenantRoot,
        environment,
        requestTimeoutMs: this.requestTimeoutMs,
      },
      context: input.nativePin
        ? {
            kind: 'context',
            contextKind: input.nativePin.contextKind,
            contextId: input.nativePin.contextId,
            organizationId,
            workspaceId,
            ownerId,
          }
        : { kind: 'provider', purpose: 'codex_search' }, // Unapproved standalone fixture only.
      assertAdmissionOpen: () => this.assertAcquisitionOpen(input.threadId),
      // Ownership is registered synchronously at construction, before this
      // async factory returns; global close includes preparing runtimes.
      ownClient: (client) => {
        runtime = {
          ...(input.nativePin ? { nativePin: input.nativePin } : {}),
          ...(nativeIdentity
            ? {
                nativeArtifactId: nativeIdentity.artifactId,
                nativeProfileId: nativeIdentity.profileId,
              }
            : {}),
          client,
          id: runtimeId,
          fingerprint,
          fingerprintParts,
          sessionId: input.threadId,
          organizationId,
          workspaceId,
          productSessionId: input.input.kernel.sessionId,
          ownerId,
          providerRoute: input.snapshot.route,
          model: input.snapshot.model,
          reasoningEffort: input.snapshot.reasoningEffort,
          nativeTools,
          startedAt,
          lastActivityAt: startedAt,
        };
        this.ownedRuntimes.add(runtime);
      },
    });
    // SQL reservation is an owned preparation too. A concurrent global close
    // must wait for its never-spawned receipt before database shutdown.
    const preparingOwner = creating.then(
      () => undefined,
      (error: unknown) => {
        // Only the factory's post-reserve fence emits this exact error; if its
        // never-spawned receipt failed, the factory throws an AggregateError.
        if (
          this.closing &&
          error instanceof HandlerError &&
          error.code === 'DSH_RUNTIME_POOL_CLOSING'
        )
          return;
        throw error;
      },
    );
    this.preparingOwners.add(preparingOwner);
    void preparingOwner.catch(() => undefined);
    try {
      await creating;
    } finally {
      this.preparingOwners.delete(preparingOwner);
    }
    try {
      const initializeStarted = performance.now();
      const initialized = await runtime.client.initialize({
        cwd: tenantRoot,
        provider: input.snapshot.route,
        model: input.snapshot.model,
        nativeTools,
        nativeSkills: input.nativeSkills,
        contentScenes: input.input.contentGuard?.scenes,
        personalContentScenes: !!input.input.contentGuard?.personalScenes,
        maxTokens,
        expectedVersion:
          nativeIdentity?.version ?? DSH_DISTRIBUTION_CURRENT_VERSION,
        requireRunAdmission: !!input.input.executionEnvironment.ALLRICE_RUN_ID,
        rootSystemInstructions,
        documentMemory: input.input.documentMemory === true,
        employeeDocumentsSchemaVersion,
        requireTaskProgress: !!input.input.progress,
        requireNativeAccounting: !!input.input.nativeAccounting,
        requireDurableQuestions: !!input.input.questionWait,
        requireContentGuard: !!input.input.contentGuard,
      });
      runtime.bootstrapCoverage = initialized.bootstrapCoverage;
      preparation.initializeMs = performance.now() - initializeStarted;
      preparation.skillRegistrationMs = initialized.skillRegistrationMs;
      preparation.acquireMs = performance.now() - acquireStarted;
      // Global close also owns a Host whose initialize has not returned yet.
      if (this.closing || this.runtimeCloseTasks.has(runtime))
        throw new HandlerError(
          'DSH_RUNTIME_POOL_CLOSING',
          'DSH runtime closed during preparation',
          false,
        );
      this.runtimes.set(input.threadId, runtime);
      this.scheduleIdleClose();
      return { runtime, fresh: true, preparation };
    } catch (error) {
      try {
        await this.closeOwned(runtime);
      } catch (closeError) {
        throw new AggregateError(
          [error, closeError],
          'DSH runtime preparation and cleanup failed',
        );
      }
      throw error;
    }
  }

  async interrupt(threadId: string) {
    const runtime = this.runtimes.get(threadId);
    if (!runtime) return;
    await runtime.client.interrupt(runtime.sessionId);
  }

  async compact(threadId: string) {
    const runtime = this.runtimes.get(threadId);
    if (!runtime) return;
    await runtime.client.compact(runtime.sessionId);
  }

  async recover(threadId: string) {
    const runtime = this.runtimes.get(threadId);
    if (!runtime) return;
    await runtime.client.recover(runtime.sessionId);
  }

  async steer(
    threadId: string,
    message: string,
    typed?: {
      runId?: string;
      inputId: string;
      turnId: string;
      kind: 'steer_current' | 'ask_user';
    },
  ) {
    const runtime = this.runtimes.get(threadId);
    if (!runtime) {
      throw new HandlerError(
        'DSH_SESSION_NOT_LIVE',
        'DSH session is not live on this worker',
        true,
      );
    }
    const release = this.lease(threadId);
    try {
      return await runtime.client.steer(runtime.sessionId, message, typed);
    } finally {
      release();
    }
  }

  async questionSnapshots(): Promise<OnlineQuestionExecution[]> {
    return Promise.all(
      [...this.ownedRuntimes].flatMap((runtime) => {
        const execution = runtime.executionObservation;
        if (!execution) return [];
        return [
          runtime.client
            .sessionProjection(runtime.sessionId)
            .then(({ foreground }) =>
              runtime.executionObservation === execution &&
              runtime.client.processState().state === 'running'
                ? foreground
                : null,
            )
            .catch(() => null)
            .then((foreground) => ({
              ...execution,
              runtimeId: runtime.id,
              rootSessionId: runtime.sessionId,
              foreground,
            })),
        ];
      }),
    );
  }

  inventory(): readonly HarnessRuntimeProcessSnapshot[] {
    // This registry describes physical processes. Retained closure failures
    // with a witnessed exit belong to closureInventory(), never the live table.
    return [...new Set([...this.runtimes.values(), ...this.ownedRuntimes])]
      .filter((runtime) => runtime.client.processState?.().state !== 'exited')
      .map((runtime) => ({
        id: runtime.id,
        organizationId: runtime.organizationId,
        workspaceId: runtime.workspaceId,
        sessionId: runtime.productSessionId,
        ownerId: runtime.ownerId,
        threadId: runtime.sessionId,
        providerRoute: runtime.providerRoute,
        model: runtime.model,
        reasoningEffort: runtime.reasoningEffort,
        profileFingerprint: runtime.fingerprint,
        nativeTools: [...runtime.nativeTools],
        startedAt: runtime.startedAt,
        lastActivityAt: runtime.lastActivityAt,
      }));
  }

  closureInventory() {
    return [...this.ownedRuntimes]
      .filter((runtime) => this.runtimeCloseTasks.has(runtime))
      .map((runtime) => {
        const process = runtime.client.processState?.();
        const evidence = runtime.client.closureEvidence?.();
        return {
          id: runtime.id,
          threadId: runtime.sessionId,
          nativeArtifactId: runtime.nativeArtifactId ?? null,
          state: this.failedCloses.has(runtime)
            ? ('unconfirmed' as const)
            : ('closing' as const),
          processState: process?.state ?? ('unknown' as const),
          stdioClosed: process?.stdioClosed ?? false,
          exitCode: process?.exitCode ?? null,
          signal: process?.signal ?? null,
          shutdownAcknowledged: evidence?.shutdownAcknowledged ?? null,
          wrapperCleanupConfirmed: evidence?.wrapperCleanupConfirmed ?? null,
          terminationAttempted: evidence?.terminationAttempted ?? null,
        };
      });
  }

  async drop(threadId: string) {
    const runtime = this.runtimes.get(threadId);
    if (runtime) return this.closeOwned(runtime);
    // Repeating a failed drop must not become a successful no-op merely
    // because its reusable cache entry has already been removed.
    await this.closeAll(
      [...this.ownedRuntimes].filter((owned) => owned.sessionId === threadId),
    );
  }

  /** Close the captured object once, independent of cache membership. A failed
   * close remains owned and visible; it never releases a same-key replacement. */
  closeOwned(runtime: DshRuntime): Promise<void> {
    const existing = this.runtimeCloseTasks.get(runtime);
    if (existing) return existing;
    this.ownedRuntimes.add(runtime);
    if (this.runtimes.get(runtime.sessionId) === runtime)
      this.runtimes.delete(runtime.sessionId);
    const task = (async () => {
      // Try the process close even if an input-hold disposer itself fails.
      const results = await Promise.allSettled([
        Promise.resolve().then(() => runtime.client.close()),
      ]);
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length) this.failedCloses.add(runtime);
      if (failures.length === 1) throw failures[0];
      if (failures.length)
        throw new AggregateError(failures, 'DSH owned close failed');
      this.ownedRuntimes.delete(runtime);
    })();
    this.runtimeCloseTasks.set(runtime, task);
    return task;
  }

  private async closeAll(runtimes: readonly DshRuntime[]) {
    const results = await Promise.allSettled(
      runtimes.map((runtime) => this.closeOwned(runtime)),
    );
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        'DSH runtime closure remains unconfirmed',
      );
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    // Synchronous admission fence; all concurrent shutdown callers observe
    // the same result, including a previously failed individual close.
    this.closing = true;
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    const runtimes = [
      ...new Set([...this.runtimes.values(), ...this.ownedRuntimes]),
    ];
    const preparing = [...this.preparingOwners];
    this.closeTask = (async () => {
      const outcomes = await Promise.allSettled([
        this.closeAll(runtimes),
        ...preparing,
      ]);
      const failures = outcomes.flatMap((item) =>
        item.status === 'rejected' ? [item.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(
          failures,
          'DSH closure or pre-spawn observation remains unconfirmed',
        );
    })();
    return this.closeTask;
  }
}
