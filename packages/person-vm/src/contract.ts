import {
  readPlatformPersonVmConfiguration,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import type {
  PersonVmBootstrapScope,
  PersonVmMemoryGuestPlan,
} from './guest-bootstrap.ts';
import type { PersonVmWebStartup } from './web-endpoints.ts';

export const PERSON_VM_CONTRACT_VERSION = 1 as const;
// Compatibility aliases; defaults are defined only by platform configuration.
export const PERSON_VM_MEMORY_MIB =
  readPlatformPersonVmConfiguration().memoryMiB;
export const PERSON_VM_IDLE_MS = readPlatformPersonVmConfiguration().idleMs;
export const PERSON_VM_COLD_MS = 7 * 24 * 60 * 60 * 1000;

/** Host-only. Never accept this object, or RequestContext, from guest JSON. */
export type PersonVmBinding = Readonly<{
  vmId: string;
  personId: string;
  organizationId: string;
  instanceId: string;
  leaseEpoch: number;
}>;

/** Prepared by MET-269's trusted host provider before ANY native boot. */
export type PersonVmEgressReceipt = Readonly<{
  binding: PersonVmBinding;
  bindingId: string;
  /** Host gateway listeners only. Arbitrary public CIDRs/domains are not accepted. */
  gatewayPorts: readonly number[];
}>;

export interface PersonVmEgressPort {
  prepare(
    binding: PersonVmBinding,
    preparation: Readonly<{ gatewayPorts: readonly number[]; mount: string }>,
    signal: AbortSignal,
  ): Promise<PersonVmEgressReceipt>;
  /** Local exact-receipt liveness only. Must not call back into VM binding
   * verification (including admission qualification), which invokes this port. */
  assertActive(
    receipt: PersonVmEgressReceipt,
    signal: AbortSignal,
  ): Promise<void>;
  /** Idempotent for this exact epoch. Revoke routes/capabilities, cancel and join
   * owned in-flight streams; the egress owner records unknown external effects. */
  revoke(
    receipt: PersonVmEgressReceipt,
    reason: 'stop' | 'failure' | 'takeover' | 'delete',
    signal: AbortSignal,
  ): Promise<void>;
}

export type PersonVmAction =
  'read' | 'create' | 'start' | 'stop' | 'delete' | 'delete-disk';
export interface PersonVmAuthority {
  /** Recheck current server-side identity/membership on EVERY call. */
  authorize(
    context: RequestContext,
    action: PersonVmAction,
    signal: AbortSignal,
    transaction?: TransactionSql,
    write?: 'materialize-roster',
  ): Promise<{
    /** Globally stable allrice_users identity, normally context.actor.id. */
    personId: string;
    organizationId: string;
  }>;
}

/** Exact employee profile checked by the current authenticated entry authorizer. */
export type PersonVmEmployeeSelection = Readonly<
  Pick<
    DEntryIdentity,
    | 'personId'
    | 'organizationId'
    | 'workspaceId'
    | 'employeeInstanceId'
    | 'employeeRevision'
    | 'employeeVersionId'
  >
>;

/** Host-only conversation target for editor readiness. Disk preparation uses
 * only the employee profile and never receives the thread. */
export type PersonVmEditorSelection = Readonly<{
  employee: PersonVmEmployeeSelection;
  threadId: string;
}>;

/** Host-derived storage target only. A rollout revision is not a user session
 * or permission to start a VM. */
export type PersonVmDiskPreparationTarget = PersonVmEmployeeSelection &
  Readonly<{ platformRevisionId: string | null; policyRevision: string }>;

export interface PersonVmDiskPreparationPort {
  /** The provider owns the existing person lease and joins all disk I/O and
   * cleanup before settling. Recheck current scope inside the lease before
   * side effects and completion, and capacity before allocating bytes. This
   * operation prepares only an offline disk and sealed public cache. Reject
   * with PersonVmError('CLEANUP_INCOMPLETE') if cleanup remains unconfirmed,
   * including when cancellation initiated that cleanup. A fresh allocation
   * blocked by an unverified predecessor may return without starting disk I/O. */
  prepare(
    target: PersonVmDiskPreparationTarget,
    guard: Readonly<{
      signal: AbortSignal;
      assertCurrent(): Promise<void>;
      assertCapacity(): Promise<void>;
    }>,
  ): Promise<
    'prepared' | 'already-prepared' | 'deferred' | 'predecessor-unverified'
  >;
}

export type PersonVmActivity = Readonly<{
  binding: PersonVmBinding;
  observedAt: string;
  /** Instantaneous native facts; zero does NOT prove a continuous idle interval
   * or freeze future admission. No VM-wide stop guarantee is implemented. */
  state: 'known' | 'unknown';
  activeTurns: number;
  activeJobs: number;
  activeSubtasks: number;
  pendingApprovals: number;
}>;

export interface PersonVmRuntimePort {
  /** Account mode prepares the Guest in start(), then launches or attaches
   * the account Host only after the physical VM and its lease are settled. */
  afterAccountPhysicalStart?(
    binding: PersonVmBinding,
    check: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    context?: RequestContext,
  ): Promise<void>;
  retireAfterAccountStartFailure?(binding: PersonVmBinding): Promise<void>;
  /** Trusted MET267 guest plan injection, never a guest-selected policy. */
  memoryGuestPlan(
    binding: PersonVmBinding,
    signal: AbortSignal,
    web?: PersonVmWebStartup,
  ): Promise<PersonVmMemoryGuestPlan>;
  /** DSH startup/configuration stays with the native runtime owner. Fulfil only
   * after startup/control operations join and live native jobs have that owner.
   * The callback-scoped signal expires on return; it is not a DSH lifetime signal. */
  start(
    binding: PersonVmBinding,
    signal: AbortSignal,
    scope: PersonVmBootstrapScope,
    web?: PersonVmWebStartup,
  ): Promise<void>;
  /** Host-only: called under the physical owner AFTER native stop/status proves
   * stopped/absent. Join exact binding's host resources; never infer guest idle.
   * Required before starting nativeWeb; optional for existing non-Web runtimes. */
  retireAfterNativeStop?(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<void>;
  activity(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<PersonVmActivity>;
  /** Host-only proof of native scheduler startup, without editor/send rights. */
  assertScheduledReady?(
    binding: PersonVmBinding,
    signal: AbortSignal,
    expected?: import('./web-endpoints.ts').PersonVmWakeStartup['accountSchedules'],
  ): Promise<void>;
  /** 401/reachable is NOT ready. Must prove authenticated editor + send capability. */
  readiness(
    binding: PersonVmBinding,
    signal: AbortSignal,
    context?: RequestContext,
    editor?: PersonVmEditorSelection & Readonly<{ starting: boolean }>,
  ): Promise<{
    binding: PersonVmBinding;
    authenticated: boolean;
    editorReady: boolean;
    canSend: boolean;
  }>;
}

export type PersonVmView = Readonly<{
  vmId: string;
  personId: string;
  organizationId: string;
  phase: 'stopped' | 'starting' | 'running' | 'cold' | 'failed' | 'deleted';
  ready: boolean;
  /** Persisted retention ownership; failed/starting does not prove image bytes exist. */
  diskRetained: boolean;
  lastActivityAt: string;
  /** No ownerToken, key material, mount paths, or egress credentials. */
}>;

export type PersonVmErrorCode =
  | 'AUTHORIZATION_DENIED'
  | 'ORGANIZATION_CONFLICT'
  | 'LEASE_CONFLICT'
  | 'LEASE_LOST'
  | 'EGRESS_UNAVAILABLE'
  | 'EGRESS_BINDING_INVALID'
  | 'RUNTIME_NOT_READY'
  | 'ACTIVITY_UNKNOWN'
  | 'UPGRADE_OPEN_REQUIRED'
  | 'VM_ACTIVE'
  | 'WEB_ENDPOINTS_PREPARING'
  | 'PROVIDER_FAILED'
  | 'CLEANUP_INCOMPLETE'
  | 'DISK_DELETE_NOT_AUTHORIZED'
  | 'NOT_FOUND';

export class PersonVmError extends Error {
  constructor(
    readonly code: PersonVmErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = 'PersonVmError';
  }
}

export class PersonVmUpgradeBlocked extends PersonVmError {
  constructor(
    code: 'ACTIVITY_UNKNOWN' | 'VM_ACTIVE',
    readonly phase:
      | 'PREDECESSOR_CONTROL_UNCONFIRMED'
      | 'PREDECESSOR_ACTIVITY_UNCONFIRMED'
      | 'CURRENT_ACTIVITY_UNCONFIRMED'
      | 'PENDING_DELIVERY'
      | 'PREDECESSOR_ACTIVE'
      | 'CURRENT_ACTIVE',
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

/** The exact Guest failed its sealed-profile or artifact verification. */
export class PersonVmAccountAttestationFailed extends PersonVmError {
  constructor(cause?: unknown) {
    super('PROVIDER_FAILED', { cause });
  }
}

/** Physical VM admission found a full host before reserving startup. */
export class PersonVmHostCapacityUnavailable extends PersonVmError {
  constructor() {
    super('RUNTIME_NOT_READY');
  }
}

export type PersonVmPrewarmTarget = Readonly<{
  vmId: string | null;
  instanceId: string | null;
  leaseEpoch: number;
  restoreRetained?: true;
  /** Exact fully purged predecessor, only for a fresh VM chosen under lease. */
  replacesVmId?: string;
}>;

/** Host-only stages. A written candidate proves nothing until independently visible. */
export type PersonVmLeaseReleaseStage = 'written' | 'joined' | 'unconfirmed';

/** Host-only observations of this request's create/start or the exact local
 * upgrade start it joined and independently revalidated. */
export type PersonVmPrewarmObserver = {
  observeVmReservation?(vmId: string): void;
  observeVmStart?(binding: PersonVmBinding): void;
};

export type PersonVmPrewarmFence = PersonVmPrewarmTarget &
  PersonVmPrewarmObserver & {
    assertAuthority(
      signal: AbortSignal,
      transaction?: TransactionSql,
    ): Promise<void>;
    dispatchUpgradeStop?(
      binding: PersonVmBinding,
      signal: AbortSignal,
      dispatch: () => Promise<void>,
    ): Promise<void>;
    /** Opaque deletion fact from the Worker snapshot, checked under the VM lease. */
    readonly deletionFence?: string | null;
    /** Host-only observations for this ticket's exact orphaned start. */
    orphanedStart?: Readonly<{
      predecessor: PersonVmBinding;
      observeLease(ownerToken: string, signal: AbortSignal): void;
      observeInstance(binding: PersonVmBinding): void;
      observeFailure?(
        ownerToken: string,
        phase: 'starting' | 'stopped' | 'failed',
      ): void;
      observeRelease?(
        ownerToken: string,
        rowVersion: string,
        stage: PersonVmLeaseReleaseStage,
      ): void;
    }>;
  };

export type PersonVmPrewarmInput = {
  trigger: 'page' | 'input' | 'open';
  target?: PersonVmPrewarmFence;
  observer?: PersonVmPrewarmObserver;
  selectedEmployee?: PersonVmEmployeeSelection;
  editorThreadId?: string;
};

/** Only a trusted server/BFF receives this port. There is no guest MCP restart tool. */
export interface PersonVmPort {
  create(context: RequestContext, signal: AbortSignal): Promise<PersonVmView>;
  start(context: RequestContext, signal: AbortSignal): Promise<PersonVmView>;
  prewarm(
    context: RequestContext,
    input: PersonVmPrewarmInput,
    signal: AbortSignal,
  ): Promise<PersonVmView>;
  read(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<PersonVmView | null>;
  stop(context: RequestContext, signal: AbortSignal): Promise<PersonVmView>;
  /** Default keeps the encrypted disk. Employee deletion must not call this. */
  delete(
    context: RequestContext,
    input: { deleteDisk?: boolean },
    signal: AbortSignal,
  ): Promise<PersonVmView>;
  /** Host gateway only: resolve current authority; never cache as lasting permission. */
  resolve(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<PersonVmBinding>;
  assertCurrentBinding(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Host-only admission ingress qualification, NOT ready/dispatch permission.
 * Requires this service's existing shared admission host. Recheck current user,
 * organization, all five binding fields, revocation and exact egress receipt.
 * A physical lease/freeze does not itself deny qualification; actual work MUST
 * still enter the same shared boundary before any side effects. Never cache. */
export interface PersonVmAdmissionBindingPort {
  assertAdmissionBinding(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<void>;
}

export type PersonVmHoldKind =
  'turn' | 'job' | 'subtask' | 'approval' | 'host-operation';
/** Trusted host orchestration only. No hold/fencing handle is granted to the guest. */
export interface PersonVmHostPort extends PersonVmPort {
  reconcileIdle(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<PersonVmView>;
  recoverExpired(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<PersonVmView>;
  acquireHold(
    context: RequestContext,
    binding: PersonVmBinding,
    input: { kind: PersonVmHoldKind; operationId: string },
    signal: AbortSignal,
  ): Promise<string>;
  releaseHold(
    context: RequestContext,
    binding: PersonVmBinding,
    holdId: string,
    signal: AbortSignal,
  ): Promise<void>;
}
