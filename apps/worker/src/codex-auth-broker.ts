import { createObservedDshClient } from './harness/dsh-close-observer.js';
import { mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import type {
  CodexProviderStatus,
  ProviderAuthorizationFlow,
} from '@allrice/contracts';
import { CodexSubscriptionQuotaSnapshotSchema } from '@allrice/contracts';
import {
  claimCodexAuthorizationFlow,
  codexAuthorizationFlowState,
  completeCodexAuthorization,
  publishCodexAuthorizationChallenge,
  recordCodexProviderStatus,
  releaseUnstartedCodexAuthorization,
} from '@allrice/database';

import { DSH_DISTRIBUTION_CURRENT_VERSION } from './harness/dsh-distribution.js';
import {
  closeDshClientAfterFailure,
  DshClientCleanupError,
  withDshClient,
} from './harness/dsh-client-cleanup.js';
import { dshEgressEnvironment } from './harness/dsh-egress-environment.js';
import type {
  DshProtocolClient,
  DshNotification,
} from './harness/dsh-protocol-client.js';

import { codexSubscriptionHome } from './codex-subscription-home.js';

function runtimeEnvironment(root: string, slot: 1 | 2) {
  const home = codexSubscriptionHome(slot);
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    ALLRICE_CODEX_AUTH_TRANSPORT: '1',
    ...dshEgressEnvironment(),
    ...(process.env.ALLRICE_CODEX_QUOTA_COMMAND
      ? {
          ALLRICE_CODEX_QUOTA_COMMAND: process.env.ALLRICE_CODEX_QUOTA_COMMAND,
        }
      : {}),
    DSH_CORDIS_CONFIG: resolve(
      process.env.ALLRICE_DSH_CORDIS_CONFIG ??
        resolve(import.meta.dirname, '../dsh/allrice-restricted.cordis.yml'),
    ),
    DSH_DISTRIBUTION_VERSION: DSH_DISTRIBUTION_CURRENT_VERSION,
    DSH_HOME: home,
    DSH_CREDENTIALS_PATH: resolve(home, '.credentials.yaml'),
    DSH_SESSION_ROOT: resolve(root, 'sessions'),
    DSH_CWD: root,
    DSH_MODEL:
      process.env.ALLRICE_DSH_CODEX_MODEL ??
      process.env.ALLRICE_CODEX_MODEL ??
      'gpt-6.1-sol',
    DSH_CODEX_MODEL:
      process.env.ALLRICE_DSH_CODEX_MODEL ??
      process.env.ALLRICE_CODEX_MODEL ??
      'gpt-6.1-sol',
    DSH_OPENAI_COMPATIBLE_MODEL: 'allrice-unused',
    OPENAI_COMPATIBLE_BASE_URL: 'https://unused.invalid/v1',
    DSH_REASONING_EFFORT: 'max',
    DSH_MAX_OUTPUT_TOKENS: '256',
    DSH_SYSTEM_PROMPT: 'AllRice platform authorization broker.',
  };
}

async function createAuthorizationClient(
  root: string,
  slot: 1 | 2,
  purpose: 'codex_authorization' | 'codex_probe' = 'codex_authorization',
) {
  const home = codexSubscriptionHome(slot);
  await Promise.all([
    mkdir(root, { recursive: true, mode: 0o700 }),
    mkdir(home, { recursive: true, mode: 0o700 }),
  ]);
  const client = await createObservedDshClient({
    context: { kind: 'provider', purpose, slot },
    authorizationTransport: true,
    launch: {
      command: process.execPath,
      args: [
        '--import',
        resolve(import.meta.dirname, '../dsh/allrice-codex-auth-transport.mjs'),
        resolve(import.meta.dirname, '../dsh/allrice-jsonrpc-runtime.mjs'),
      ],
      cwd: root,
      environment: runtimeEnvironment(root, slot),
      requestTimeoutMs: 300_000,
    },
  });
  try {
    await client.initialize({
      cwd: root,
      provider: 'openai-codex',
      model:
        process.env.ALLRICE_DSH_CODEX_MODEL ??
        process.env.ALLRICE_CODEX_MODEL ??
        'gpt-6.1-sol',
      maxTokens: 256,
      expectedVersion: DSH_DISTRIBUTION_CURRENT_VERSION,
    });
  } catch (error) {
    return closeDshClientAfterFailure(client, error);
  }
  return client;
}

/** Persist only allowlisted reasons, never upstream OAuth payloads or tokens. */
export function codexAuthorizationFailureCode(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/codex_authorization_network_unavailable|fetch failed/i.test(message))
    return 'dsh_openai_codex_authorization_network_unavailable';
  if (message.includes('codex_authorization_service_unavailable'))
    return 'dsh_openai_codex_authorization_service_unavailable';
  if (/device code request failed with status 429/i.test(message))
    return 'dsh_openai_codex_authorization_rate_limited';
  return 'dsh_openai_codex_authorization_failed';
}

export function parseDshAuthorizationChallenge(notification: DshNotification) {
  if (notification.method !== 'provider.authorization') return null;
  const url = notification.params.url;
  const code = notification.params.code;
  return typeof url === 'string' && typeof code === 'string'
    ? { verificationUri: url, userCode: code }
    : null;
}

/** A transport/schema failure is an observation error, never an account clear.
 * Otherwise an RPC timeout could erase a previously known exhausted window. */
export function codexQuotaObservation(raw: unknown, configured: boolean) {
  if (!configured) return null;
  const parsed = CodexSubscriptionQuotaSnapshotSchema.safeParse(raw);
  return parsed.success
    ? parsed.data
    : CodexSubscriptionQuotaSnapshotSchema.parse({
        source: 'codex_app_server',
        status: 'error',
        checkedAt: new Date().toISOString(),
        accountFingerprint: null,
        detailCode: 'codex_quota_protocol_unavailable',
        buckets: [],
      });
}

export async function probeDshCodexProvider(
  executionRoot: string,
  slot: 1 | 2 = 1,
): Promise<CodexProviderStatus> {
  const checkedAt = new Date().toISOString();
  if (
    !(await stat(
      resolve(codexSubscriptionHome(slot), '.credentials.yaml'),
    ).catch(() => null))
  )
    return {
      provider: 'codex',
      authMode: 'chatgpt_subscription',
      status: 'disconnected',
      cliVersion: null,
      detailCode: 'dsh_openai_codex_authorization_required',
      checkedAt,
      quota: null,
    };
  try {
    const client = await createAuthorizationClient(
      resolve(executionRoot, 'provider-probe', String(slot)),
      slot,
      'codex_probe',
    );
    return await withDshClient(
      client,
      async (): Promise<CodexProviderStatus> => {
        const status = await client.providerStatus();
        // Optional official account-RPC adapter. Failure to read allowance is not
        // evidence of either exhausted quota or disconnected model credentials.
        const rawQuota =
          status.configured === true
            ? await client.providerQuota().catch(() => null)
            : null;
        return {
          provider: 'codex',
          authMode: 'chatgpt_subscription',
          status: status.configured === true ? 'connected' : 'disconnected',
          cliVersion: `dsh-${DSH_DISTRIBUTION_CURRENT_VERSION}`,
          detailCode:
            status.configured === true
              ? 'dsh_openai_codex_provider_ready'
              : 'dsh_openai_codex_authorization_required',
          checkedAt,
          quota: codexQuotaObservation(rawQuota, status.configured === true),
        };
      },
    );
  } catch (error) {
    if (error instanceof DshClientCleanupError) throw error;
    return {
      provider: 'codex',
      authMode: 'chatgpt_subscription',
      status: 'error',
      cliVersion: `dsh-${DSH_DISTRIBUTION_CURRENT_VERSION}`,
      detailCode: 'dsh_provider_probe_failed',
      checkedAt,
    };
  }
}

async function runDeviceAuthorization(input: {
  workerId: string;
  flow: ProviderAuthorizationFlow;
  executionRoot: string;
  signal: AbortSignal;
  admissionOpen: () => boolean;
}) {
  const release = () =>
    releaseUnstartedCodexAuthorization(input.flow.id, input.workerId);
  if (input.signal.aborted || !input.admissionOpen()) return release();
  const slot = input.flow.subscriptionSlot ?? 1;
  const root = resolve(
    input.executionRoot,
    'provider-authorization',
    String(slot),
  );
  let client: DshProtocolClient;
  try {
    client = await createAuthorizationClient(root, slot);
  } catch (error) {
    if (error instanceof DshClientCleanupError) throw error;
    await completeCodexAuthorization({
      flowId: input.flow.id,
      workerId: input.workerId,
      connected: false,
      detailCode: 'dsh_openai_codex_authorization_runtime_failed',
    });
    return;
  }
  return withDshClient(client, async () => {
    if (input.signal.aborted || !input.admissionOpen()) return release();
    let challengePublished = false;
    const unsubscribe = client.subscribe((notification) => {
      if (challengePublished) return;
      const challenge = parseDshAuthorizationChallenge(notification);
      if (!challenge) return;
      challengePublished = true;
      void publishCodexAuthorizationChallenge({
        flowId: input.flow.id,
        workerId: input.workerId,
        ...challenge,
      });
    });
    let cancellationRequested = false;
    const monitor = setInterval(() => {
      void (async () => {
        const state = await codexAuthorizationFlowState(input.flow.id).catch(
          () => null,
        );
        if (
          !cancellationRequested &&
          (state === 'canceled' || state === 'expired')
        ) {
          cancellationRequested = true;
          await client.cancelCodexAuthorization().catch(() => undefined);
        }
      })();
    }, 1_000);
    const abort = () => {
      cancellationRequested = true;
      void client.cancelCodexAuthorization().catch(() => undefined);
    };
    input.signal.addEventListener('abort', abort, { once: true });
    try {
      const result = await client.authorizeCodex();
      const connected = result.status === 'authorized';
      // Publish the slot health before ending the flow: the admin stops polling
      // on completion and activation must never see the previous account status.
      await recordCodexProviderStatus(
        await probeDshCodexProvider(input.executionRoot, slot),
        slot,
      );
      await completeCodexAuthorization({
        flowId: input.flow.id,
        workerId: input.workerId,
        connected,
        detailCode: connected
          ? 'dsh_openai_codex_provider_ready'
          : 'dsh_openai_codex_authorization_canceled',
      });
    } catch (error) {
      if (error instanceof DshClientCleanupError) throw error;
      if (cancellationRequested) return;
      const detailCode = codexAuthorizationFailureCode(error);
      console.warn('[Codex authorization] request failed', {
        flowId: input.flow.id,
        slot,
        phase: challengePublished ? 'awaiting_user' : 'request_code',
        detailCode,
      });
      await completeCodexAuthorization({
        flowId: input.flow.id,
        workerId: input.workerId,
        connected: false,
        detailCode,
      });
    } finally {
      clearInterval(monitor);
      try {
        unsubscribe();
      } finally {
        input.signal.removeEventListener('abort', abort);
      }
    }
  });
}

export class CodexAuthorizationBroker {
  private active: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private closeFailure: DshClientCleanupError | null = null;
  private closing = false;

  constructor(
    private readonly workerId: string,
    private readonly executionRoot: string,
  ) {}

  hasUnconfirmedClose() {
    return this.closeFailure !== null;
  }

  tick(admissionOpen: () => boolean) {
    if (this.closeFailure) return Promise.reject(this.closeFailure);
    if (this.active) return this.active;
    if (this.closing || !admissionOpen()) return Promise.resolve();
    this.abortController = new AbortController();
    this.active = claimCodexAuthorizationFlow(this.workerId)
      .then((flow) =>
        flow
          ? runDeviceAuthorization({
              workerId: this.workerId,
              flow,
              executionRoot: this.executionRoot,
              signal: this.abortController!.signal,
              admissionOpen,
            })
          : undefined,
      )
      .catch((error: unknown) => {
        if (error instanceof DshClientCleanupError) this.closeFailure = error;
        console.error('[MET-81] DSH Codex Provider authorization failed', {
          message:
            error instanceof Error ? error.message : 'authorization_failed',
        });
        // The producer permit must remain unresolved when owned cleanup is
        // unconfirmed; logging alone must not convert it to normal completion.
        throw error;
      })
      .finally(() => {
        this.active = null;
        this.abortController = null;
      });
    return this.active;
  }

  async close() {
    this.closing = true;
    this.abortController?.abort();
    await this.active;
    if (this.closeFailure) throw this.closeFailure;
  }
}
