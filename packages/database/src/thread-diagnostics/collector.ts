import { AsyncResource } from 'node:async_hooks';
import type { TransactionSql } from 'postgres';
import { createHash } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type {
  ThreadDiagnosticRow,
  ThreadDiagnosisStatus,
} from '@allrice/contracts/thread-diagnostics';
import {
  getDiagnosticsDatabase,
  registerDiagnosticsWriter,
  retireThreadDiagnosticPool,
  threadDiagnosticDatabaseBinding,
} from '../core/client.ts';

const authorizationCodes = new Set([
  'AUTHENTICATION_REQUIRED',
  'AUTHORIZATION_DENIED',
  'AUTH',
  'BINDING_INVALID',
  'D_ENTRY_ACCOUNT_GUEST_REVOKED',
  'D_ENTRY_ACCOUNT_PUBLICATION_SOURCE_DENIED',
  'D_ENTRY_A2_WRITE_FROZEN',
  'D_ENTRY_RELEASE_DISABLED',
  'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
  'D_ENTRY_FOLLOW_AUTHORITY_CHANGED',
  'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
  'D_ENTRY_AUTHORITY_CLOSED',
  'D_ENTRY_AUTHORITY_FENCE_TIMEOUT',
  'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED',
  'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
  'DENIED',
  'EMPLOYEE_PORT_SLOTS_FULL',
  'MODEL_AUTHORIZATION_REQUIRED',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'NO_ADAPTER',
  'NO_CREDENTIAL_STORE',
  'UNKNOWN_MODEL',
  'UNSUPPORTED_UPSTREAM',
  'REFERENCE_VISUAL_MODEL_REQUIRED',
  'MCP_PENDING_OUTCOME_BLOCKED',
  'MCP_GRANT_REQUIRED',
  'MCP_CONNECTION_UNAVAILABLE',
  'BROWSER_LOGIN_REQUIRED',
  'BROWSER_QUOTA_EXCEEDED',
  'CAPACITY_EXHAUSTED',
  'QUOTA_EXCEEDED',
  'SESSION_PROOF_EXPIRED',
]);
const externalCodes = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'TIMEOUT',
  'PROVIDER_FAILED',
  'PROVIDER_HTTP_ERROR',
  'PROVIDER_TIMEOUT',
  'MISSING_UPSTREAM_TERMINAL',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_REJECTED',
  'TRANSPORT',
  'UNCLASSIFIED_UPSTREAM',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'MCP_PROVIDER_REJECTED',
]);
const codes = new Set([
  ...authorizationCodes,
  ...externalCodes,
  'ADMISSION_CLOSED',
  'AUTH_TRANSACTION_REQUIRED',
  'EXECUTION_REBIND_REQUIRED',
  'INPUT_TOO_LARGE',
  'INVALID_INPUT',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'INVALID_PREPARED_CALL',
  'REFERENCE_VISUAL_INVALID',
  'REFERENCE_VISUAL_LIMIT',
  'SCHEMA_INVALID',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  'DUPLICATE_CALL',
  'DEPENDENCY_UNAVAILABLE',
  'RESOURCE_NOT_FOUND',
  'BROWSER_START_FAILED',
  'BROWSER_QUOTA_WAIT',
  'BROWSER_LOGIN_WAIT',
  'WS_TRANSPORT_CLOSED',
  'BROWSER_STREAM_FAILED',
  'ENTRY_FAILED',
  'INDEX_UNAVAILABLE',
  'LEDGER_UNAVAILABLE',
  'MCP_CALL_FAILED',
  'MODEL_GATEWAY_FAILED',
  'NATIVE_SESSION_CHANGE_FAILED',
  'PRE_FIRST_TOKEN_CANCEL',
  'RUNTIME_FAILED',
  'STARTUP_FAILED',
  'STARTUP_READY',
  'STARTUP_WAIT_EXCEEDED',
  'TOOL_OUTCOME_UNKNOWN',
  'WS_DISCONNECTED',
  'WS_RECONNECTED',
]);
const allowedPhases = new Set([
  'claim',
  'bind',
  'diskCreate',
  'diskReconcile',
  'leaseWait',
  'attach',
  'egressAndWeb',
  'workDiskAndArtifact',
  'cacheVerify',
  'cacheSeed',
  'msbCreate',
  'msbStart',
  'postCreateVerify',
  'bootstrap',
  'stageA',
  'startPing',
  'check',
  'attest',
  'stage',
  'launchPrep',
  'dispatch',
  'guestAuth',
  'guestReadyTail',
  'startOverhead',
  'firstHost',
  'preflight',
  'memoryWait',
  'start',
  'host-owner-and-roster',
  'history-authority',
  'current-authority',
  'request-input',
  'gateway-admission',
  'managed-preparation',
  'prepare-call',
  'provider-selection',
  'claim-call',
  'provider-stream',
  'provider-after-attempt',
  'provider-join',
  'terminal-delivery',
  'admission-finish',
  'memory-context',
  'file-references',
  'compose-input',
  'delivery-authorization',
  'dispatch-authorization',
  'call-authorization',
]);

type Source = ThreadDiagnosticRow['source'];
type Status = ThreadDiagnosisStatus | 'observed';
type Scope = Readonly<{
  organizationId: string | null;
  workspaceId?: string | null;
  personId?: string | null;
  threadId?: string | null;
  vmId?: string | null;
}>;
type Observation = {
  key: string;
  scope: Scope;
  source: Source;
  status: Status;
  code: string;
  stage?: string;
  durationMs?: number;
  phases?: Readonly<Record<string, number>>;
};
type Row = {
  id: string;
  organization_id: string | null;
  workspace_id: string | null;
  person_id: string | null;
  thread_id: string | null;
  vm_id: string | null;
  source: Source;
  occurred_at: string;
  category: ThreadDiagnosticRow['category'] | null;
  status: Status;
  code: string;
  stage: string | null;
  duration_ms: number | null;
  phases: Record<string, number>;
};

const uuid = (value?: string | null) =>
  value && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;

export function threadDiagnosticScope(
  context: RequestContext,
  threadId?: string | null,
  vmId?: string,
): Scope {
  return {
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    personId: context.actor.type === 'user' ? context.actor.id : null,
    threadId,
    vmId,
  };
}

function milliseconds(value: number | undefined) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(2_147_483_647, Math.round(value))
    : null;
}

function diagnosis(
  source: Source,
  status: Status,
  code: string,
): Row['category'] {
  if (status === 'observed') return null;
  if (authorizationCodes.has(code)) return 'authorization';
  if (externalCodes.has(code) || code === 'WS_DISCONNECTED') return 'external';
  if (source === 'cancel' || status === 'recovered') return 'latency';
  return 'platform';
}

function toRow(input: Observation, now: Date): Row | undefined {
  const scope = input.scope;
  const organization = uuid(scope.organizationId);
  if (
    !organization &&
    (scope.organizationId !== null || input.source !== 'entry')
  )
    return;
  if (!input.key || input.key.length > 512) return;
  const workspace = organization && uuid(scope.workspaceId);
  const person = organization && uuid(scope.personId);
  const thread = workspace && person && uuid(scope.threadId);
  const vm = organization && uuid(scope.vmId);
  const suppliedCode = input.code.toUpperCase();
  const code = codes.has(suppliedCode) ? suppliedCode : 'RUNTIME_FAILED';
  const key =
    !organization &&
    input.source === 'entry' &&
    code === 'AUTHENTICATION_REQUIRED'
      ? 'unattributed-minute-' + Math.floor(now.getTime() / 60_000)
      : input.key;
  return {
    id: createHash('sha256')
      .update(
        JSON.stringify([
          organization,
          workspace,
          person,
          thread,
          vm,
          input.source,
          key,
          input.status,
          code,
        ]),
      )
      .digest('hex'),
    organization_id: organization,
    workspace_id: workspace,
    person_id: person,
    thread_id: thread,
    vm_id: vm,
    source: input.source,
    occurred_at: now.toISOString(),
    category: diagnosis(input.source, input.status, code),
    status: input.status,
    code,
    stage: input.stage && allowedPhases.has(input.stage) ? input.stage : null,
    duration_ms: milliseconds(input.durationMs),
    phases: Object.fromEntries(
      Object.entries(input.phases ?? {}).flatMap(([phase, value]) => {
        const ms = milliseconds(value);
        return allowedPhases.has(phase) && ms !== null ? [[phase, ms]] : [];
      }),
    ),
  };
}

export async function insertThreadDiagnostics(
  rows: readonly Row[],
  db:
    | ReturnType<typeof getDiagnosticsDatabase>
    | TransactionSql = getDiagnosticsDatabase(),
) {
  if (!rows.length) return;
  await db`
    insert into allrice_thread_diagnostics (
      id, organization_id, workspace_id, person_id, thread_id, vm_id, source,
      occurred_at, category, status, code, stage, duration_ms, phases
    )
    select id, organization_id, workspace_id, person_id, thread_id, vm_id,
      source, occurred_at, category, status, code, stage, duration_ms, phases
    from jsonb_to_recordset(${db.json([...rows])}) as r (
      id text, organization_id uuid, workspace_id uuid, person_id uuid, thread_id uuid,
      vm_id uuid, source text, occurred_at timestamptz, category text, status text,
      code text, stage text, duration_ms integer, phases jsonb
    )
    order by id
    on conflict do nothing
  `;
}

export function createThreadDiagnosticCollector(
  write: (rows: readonly Row[]) => Promise<void>,
  delayMs = 50,
  databaseBinding?: {
    url: () => string | undefined;
    retire?: (url: string) => Promise<void>;
  },
) {
  // The flush inherits neither request cancellation nor any request AsyncLocalStorage.
  const background = new AsyncResource('ThreadDiagnosticCollector', {
    triggerAsyncId: 0,
  });
  const pending = new Map<string, Row>();
  const maxPending = 1024;
  const batchSize = 64;
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> | undefined;
  let closed = false;
  let draining = 0;
  let databaseUrl: string | undefined;
  let lastAnonymousMinute: number | undefined;
  let inFlight = 0;
  let failures = 0;
  let backingOff = false;
  let dropped = 0;
  let lastReport = 0;

  function schedule() {
    if (closed || draining || timer || inFlight || pending.size === 0) return;
    background.runInAsyncScope(() => {
      timer = setTimeout(
        () => {
          writing = flush();
        },
        backingOff ? 1_000 : delayMs,
      );
      timer.unref();
    });
  }

  async function flush() {
    timer = undefined;
    // A fixture can restore its environment before the first timer fires.
    if (databaseBinding && databaseBinding.url() !== databaseUrl) {
      pending.clear();
      return;
    }
    const batch: Row[] = [];
    for (const [id, row] of pending) {
      batch.push(row);
      pending.delete(id);
      if (batch.length === batchSize) break;
    }
    inFlight = batch.length;
    try {
      await write(batch);
      failures = 0;
      backingOff = false;
    } catch {
      if (closed || draining) return;
      backingOff = true;
      if (++failures < 3) {
        for (const row of batch)
          pending.set(row.id, pending.get(row.id) ?? row);
      } else {
        failures = 0;
        dropped += batch.length;
      }
    } finally {
      inFlight = 0;
      if ((backingOff || dropped) && Date.now() - lastReport > 60_000) {
        lastReport = Date.now();
        console.warn('[thread-diagnostics] bounded writer lag', {
          failed: backingOff,
          dropped,
        });
        dropped = 0;
      }
      schedule();
    }
  }

  const record = (input: Observation) => {
    try {
      if (closed || draining) return;
      if (pending.size + inFlight >= maxPending) {
        dropped++;
        return;
      }
      const now = new Date();
      const row = toRow(input, now);
      if (!row) return;
      if (databaseBinding) {
        const url = databaseBinding.url();
        if (!url) return;
        if (databaseUrl && databaseUrl !== url) {
          if (inFlight) return;
          pending.clear();
          clearTimeout(timer);
          timer = undefined;
          failures = 0;
          backingOff = false;
          lastAnonymousMinute = undefined;
        }
        databaseUrl = url;
      }
      if (pending.has(row.id)) return;
      if (
        row.organization_id === null &&
        row.code === 'AUTHENTICATION_REQUIRED'
      ) {
        const minute = Math.floor(now.getTime() / 60_000);
        if (minute === lastAnonymousMinute) return;
        lastAnonymousMinute = minute;
      }
      pending.set(row.id, row);
      schedule();
    } catch {
      // The originating operation owns its response and error.
    }
  };
  function drain(
    afterDrain?: undefined,
    retirePool?: () => Promise<void>,
  ): Promise<void>;
  function drain<T>(
    afterDrain: () => Promise<T>,
    retirePool?: () => Promise<void>,
  ): Promise<T>;
  async function drain<T>(
    afterDrain?: () => Promise<T>,
    retirePool?: () => Promise<void>,
  ): Promise<T | undefined> {
    draining++;
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    failures = 0;
    backingOff = false;
    dropped = 0;
    lastAnonymousMinute = undefined;
    try {
      // The driver's shutdown timeout must run even when a write has no reply.
      const results = await Promise.allSettled([
        writing,
        retirePool && Promise.resolve().then(retirePool),
      ]);
      writing = undefined;
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
      return await afterDrain?.();
    } finally {
      if (--draining === 0) databaseUrl = undefined;
    }
  }
  return Object.assign(record, {
    drain,
    ownsDatabase: (url: string) => databaseUrl === url,
    close() {
      closed = true;
      const retire = databaseBinding?.retire;
      const url = databaseUrl;
      return drain(
        undefined,
        inFlight && url && retire ? () => retire(url) : undefined,
      );
    },
  });
}

const collectorKey = Symbol.for('allrice.thread-diagnostics.collector');
const host = globalThis as typeof globalThis & {
  [collectorKey]?: ReturnType<typeof createThreadDiagnosticCollector>;
};
// The Web listener closes the same producer used by bundled Next routes.
export const recordThreadDiagnostic = (host[collectorKey] ??=
  createThreadDiagnosticCollector(insertThreadDiagnostics, 50, {
    url: threadDiagnosticDatabaseBinding,
    retire: retireThreadDiagnosticPool,
  }));
registerDiagnosticsWriter(recordThreadDiagnostic);
