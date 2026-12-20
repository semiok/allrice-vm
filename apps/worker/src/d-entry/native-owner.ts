import { z } from 'zod';
import type {
  DEntryScopeIssue,
  DEntryPrincipalActivity,
} from '@allrice/d-entry-principal/types';
import {
  DEntryNativeResourceFactsSchema,
  UuidSchema,
  type DEntryIdentity,
  type RequestContext,
  sameDEntryIdentity,
} from '@allrice/contracts';
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type {
  SessionAddress,
  SessionListValue,
} from '@deepseek-ai/dsh-api-session-controller/types';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  DataAccessError,
  getDEntryNativeRootPin,
  type DEntryNativeBirthArtifact,
} from '@allrice/database';
import { nativeSessionRoot } from '@allrice/d-entry-principal/policy';
import type { NativeScheduleAction } from './schedules.js';
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection';
import type { projectNativeScheduleSnapshot } from './schedule-snapshot.js';
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule';

const endpointSchema = z
  .object({
    workspaceId: UuidSchema,
    employeeInstanceId: UuidSchema,
    employeeRevision: z.number().int().positive(),
    employeeVersionId: UuidSchema,
    hostPort: z.number().int().min(1).max(65535),
    guestPort: z.number().int().min(1).max(65535),
  })
  .strict();
// Consumed discovery projection from frozen v1, not a second provider receipt
// producer. 273 owns its original receipt export/issuance and actual transports.
export const dEntryOwnerViewSchema = z
  .object({
    receipt: z
      .object({
        binding: z
          .object({
            vmId: z.string().min(1),
            instanceId: z.string().min(1),
            organizationId: UuidSchema,
            personId: UuidSchema,
            leaseEpoch: z.number().int().positive(),
          })
          .strict(),
        rosterDigest: z.string().min(1),
        endpoints: z.array(endpointSchema),
      })
      .strict(),
    endpoint: endpointSchema,
    bindingRef: z.string().min(1),
    controlReady: z.boolean(),
  })
  .strict();
type OwnerView = z.infer<typeof dEntryOwnerViewSchema>;
type ConsumedReceipt = Readonly<{
  binding: Readonly<OwnerView['receipt']['binding']>;
  rosterDigest: string;
  endpoints: readonly Readonly<OwnerView['endpoint']>[];
}>;
import type { DEntryFixedProfileSource } from './released-profile.js';

export type ResolvedDEntryNativeOwner = Readonly<{
  receipt: ConsumedReceipt;
  endpoint: Readonly<OwnerView['endpoint']>;
  bindingRef: string;
  fixedProfile?: DEntryFixedProfileSource;
  readGuestBirthArtifact?(
    signal: AbortSignal,
  ): Promise<DEntryNativeBirthArtifact>;
  revoked: AbortSignal;
  controlReady(): boolean;
  readScheduleSnapshot?(
    employeeId: string,
    signal: AbortSignal,
  ): Promise<ReturnType<typeof projectNativeScheduleSnapshot>>;
  readScheduleTask?(
    id: string,
    signal: AbortSignal,
  ): Promise<ScheduleCatalogEntry | undefined>;
  runSchedule?(
    endpoint: NativeScheduleAction,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ConnectionRpcResult<unknown>>;
  assertCurrent(context: RequestContext, signal: AbortSignal): Promise<void>;
  /** The witness reports no dispatch or a fully received native read reply. */
  readSessions(
    signal: AbortSignal,
    readSettled?: () => void,
  ): Promise<RemoteResult<SessionListValue>>;
  /** Actual same-Host issuer. Acquisition does not start I/O; run opens the
   * fixed generated control scope. No browser-provided principal or grants. */
  acquirePrincipal(
    context: RequestContext,
    input: DEntryScopeIssue,
    signal: AbortSignal,
  ): DEntryPrincipalActivity;
}>;
export interface DEntryNativeOwnerPort {
  resolve(
    context: RequestContext,
    identity: DEntryIdentity,
    signal: AbortSignal,
  ): Promise<ResolvedDEntryNativeOwner>;
  resolveScheduleCatalogs?(
    context: RequestContext,
    binding: OwnerView['receipt']['binding'],
    local: DEntryIdentity,
    identities: readonly DEntryIdentity[],
    includeUnopened: boolean,
    signal: AbortSignal,
  ): Promise<{
    read(identity: DEntryIdentity): Promise<readonly ScheduleCatalogEntry[]>;
    assertCurrent(signal: AbortSignal): Promise<void>;
  }>;
}
export class DEntryNativeUnavailable extends Error {
  constructor(readonly graphRule?: string) {
    super('D entry native owner is not bound');
  }
}

/** The current Host or native job has a different verified identity. */
export class DEntryNativeHostReplaced extends DEntryNativeUnavailable {}

/** The native editor root RPC returned a verified, joined failure reply. */
export class DEntryNativeRootRejected extends DEntryNativeUnavailable {}

export class DEntryScheduleSnapshotTooLarge extends Error {}

export class DEntryScheduleJoinUnknown extends Error {
  constructor(cause: unknown) {
    super('PRINCIPAL_JOIN_UNKNOWN', { cause });
  }
}

// Composition registration only. No map of people/leases/authority, no fallback
// provider, no new listener, and never populated by a browser request.
let installed: DEntryNativeOwnerPort | undefined;
export function installDEntryNativeOwnerPort(port: DEntryNativeOwnerPort) {
  if (installed) throw new DEntryNativeUnavailable();
  installed = port;
  return () => {
    if (installed === port) installed = undefined;
  };
}
export const dEntryNativeOwnerPort: DEntryNativeOwnerPort = {
  resolve(context, identity, signal) {
    signal.throwIfAborted();
    if (!installed) throw new DEntryNativeUnavailable();
    return installed.resolve(context, identity, signal);
  },
  resolveScheduleCatalogs(...args) {
    if (!installed?.resolveScheduleCatalogs)
      throw new DEntryNativeUnavailable();
    return installed.resolveScheduleCatalogs(...args);
  },
};
const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};
export function sameDEntryVmBinding(
  a: z.infer<typeof dEntryOwnerViewSchema>['receipt']['binding'],
  b: z.infer<typeof dEntryOwnerViewSchema>['receipt']['binding'],
) {
  return (
    ['organizationId', 'personId', 'vmId', 'instanceId', 'leaseEpoch'] as const
  ).every((key) => a[key] === b[key]);
}

export async function currentDEntryNativeOwner(
  port: DEntryNativeOwnerPort,
  context: RequestContext,
  identity: DEntryIdentity,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const owner = await port.resolve(context, identity, signal);
  const current = AbortSignal.any([signal, owner.revoked]);
  current.throwIfAborted();
  await owner.assertCurrent(context, current);
  current.throwIfAborted();
  const view = dEntryOwnerViewSchema.parse({
    receipt: owner.receipt,
    endpoint: owner.endpoint,
    bindingRef: owner.bindingRef,
    controlReady: owner.controlReady(),
  });
  const { binding } = view.receipt;
  const selected = view.receipt.endpoints.filter(
    (endpoint) =>
      endpoint.workspaceId === identity.workspaceId &&
      endpoint.employeeInstanceId === identity.employeeInstanceId &&
      endpoint.employeeRevision === identity.employeeRevision &&
      endpoint.employeeVersionId === identity.employeeVersionId,
  );
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId ||
    identity.organizationId !== context.organizationId ||
    binding.organizationId !== identity.organizationId ||
    binding.personId !== identity.personId ||
    selected.length !== 1 ||
    JSON.stringify(selected[0]) !== JSON.stringify(view.endpoint)
  )
    return deny();
  return { owner, view, signal: current };
}

/** Combines two independent owners: SaaS immutable business pin and native
 * ancestry. No browser root, current list ordering or guessed id grants access. */
export async function resolveDEntryNativeResource(input: {
  context: RequestContext;
  identity: DEntryIdentity;
  nativeSessionId: string;
  owner: ResolvedDEntryNativeOwner;
  signal: AbortSignal;
  /** Admitted follow openings drain dispatched native reads before retiring. */
  catalogLifetime?: AbortSignal;
  root?: typeof getDEntryNativeRootPin;
  requireRunning?: boolean;
  requireLiveAgent?: boolean;
  checkGrants?: {
    nativeSessionIds: readonly string[];
    checked(current: boolean): void;
  };
}) {
  const { context, identity, owner, nativeSessionId } = input;
  if (!identity.threadId) return deny();
  const signal = AbortSignal.any([input.signal, owner.revoked]);
  signal.throwIfAborted();
  const selection = {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    threadId: identity.threadId,
  };
  const pin = await (input.root ?? getDEntryNativeRootPin)(context, selection, {
    signal,
  });
  if (!sameDEntryIdentity(pin.identity, identity)) return deny();
  if (pin.vmId !== owner.receipt.binding.vmId) return deny();
  await owner.assertCurrent(context, signal);
  signal.throwIfAborted();
  const catalogSignal = input.catalogLifetime
    ? AbortSignal.any([input.catalogLifetime, owner.revoked])
    : signal;
  const result = await owner.readSessions(catalogSignal);
  signal.throwIfAborted();
  if (!result.ok)
    throw new RemoteError(
      result.error.code,
      result.error.message,
      result.error.details,
    );
  const catalog = TYPERT_REMOTE.methods['session/list'].result
    .create()
    .parse(result.value);
  const entries = new Map(
    catalog.items.map((entry) => [String(entry.sessionId), entry]),
  );
  if (entries.size !== catalog.items.length) return deny();
  const root = entries.get(pin.rootNativeSessionId);
  if (
    !root ||
    root.parentSessionId !== pin.forkedFromNativeSessionId ||
    root.origin === 'subagent'
  )
    return deny();
  const currentSession = entries.get(nativeSessionId);
  if (
    !currentSession ||
    nativeSessionRoot(entries, nativeSessionId) !== root ||
    (input.requireLiveAgent && !currentSession.agentAvailable) ||
    (input.requireRunning &&
      (!currentSession.agentAvailable || !currentSession.running))
  )
    return deny();
  // Re-read the actual business pin after the native read so a replacement
  // cannot turn a stale catalog into current resource authority.
  const after = await (input.root ?? getDEntryNativeRootPin)(
    context,
    selection,
    { signal },
  );
  if (
    !sameDEntryIdentity(after.identity, identity) ||
    after.rootNativeSessionId !== pin.rootNativeSessionId ||
    after.rootOriginDigest !== pin.rootOriginDigest ||
    after.rootBindingRef !== pin.rootBindingRef ||
    after.vmId !== pin.vmId
  )
    return deny();
  await owner.assertCurrent(context, signal);
  signal.throwIfAborted();
  const grants = input.checkGrants;
  if (grants)
    grants.checked(
      grants.nativeSessionIds.every(
        (id) => nativeSessionRoot(entries, id) === root,
      ),
    );
  const facts = DEntryNativeResourceFactsSchema.parse({
    organizationId: identity.organizationId,
    personId: identity.personId,
    employeeInstanceId: identity.employeeInstanceId,
    threadId: identity.threadId,
    nativeSessionId,
    rootNativeSessionId: pin.rootNativeSessionId,
    parentNativeSessionId:
      currentSession === root ? null : currentSession.parentSessionId,
    bindingRef: owner.bindingRef,
  });
  if (!input.requireLiveAgent) return facts;
  let nativeAddress: SessionAddress;
  if (currentSession.origin === 'subagent') {
    if (!currentSession.parentSessionId) return deny();
    nativeAddress = {
      kind: 'subagent',
      parentSessionId: currentSession.parentSessionId,
      childSessionId: currentSession.sessionId,
      mode: 'unknown',
    };
  } else {
    nativeAddress = { kind: 'session', sessionId: currentSession.sessionId };
  }
  return { ...facts, nativeAddress };
}
