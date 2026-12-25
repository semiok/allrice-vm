import type {
  DEntryAccountHostKey,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  type DEntryAccountHostStore,
  type DEntryNativeRuntimeArtifact,
} from '@allrice/database';
import {
  PersonVmError,
  type MicrosandboxPersonVm,
  type PersonVmBinding,
  type PersonVmManagedJob,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { ProductionAccountModelOwner } from '../../person-vm/production-account-model.js';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import type { createAccountTaskRuntime } from '../account-task-runtime.js';
import type { createAccountGoalRuntime } from '../account-goal-runtime.js';
import type { NativeWebLaunch, NativeWebModelAdapter } from '../launch.js';
import type { NativeWebOwner } from '../owner.js';

type WebGuest = Awaited<
  ReturnType<MicrosandboxPersonVm['openAccountWebGuest']>
>;
type EmployeeProfile = Pick<
  DEntryIdentity,
  | 'workspaceId'
  | 'employeeInstanceId'
  | 'employeeRevision'
  | 'employeeVersionId'
>;
export type Entry = {
  activityOffset?: number;
  unpublished?: true;
  host: DEntryAccountHostKey;
  runtimeArtifact?: DEntryNativeRuntimeArtifact;
  secret: string;
  launch: NativeWebLaunch;
  adapter?: NativeWebModelAdapter;
  web: WebGuest;
  stop: AbortController;
  exactStop?: AbortController;
  mcpServices?: true;
  profiles: Map<string, EmployeeProfile>;
  job?: PersonVmManagedJob;
  opening?: Promise<void>;
  reattaching?: Promise<void>;
  nextAttachAt?: number;
  failure?: unknown;
  owner?: NativeWebOwner;
  guest?: StageAAccountGuestControl;
  model?: Awaited<ReturnType<ProductionAccountModelOwner['currentModel']>>;
  tasks?: ReturnType<typeof createAccountTaskRuntime>;
  goals?: ReturnType<typeof createAccountGoalRuntime>;
  goalAvailable?: boolean;
  goalExpected?: boolean;
  modelSyncFence?: boolean;
  retiring?: Promise<void>;
  toolAdmission?: AccountWriteAdmissions;
  terminalAdmission?: {
    pending: Map<string, Promise<void>>;
    discarded: Map<string, number>;
  };
  delegationResults?: Map<
    string,
    { messageId: string; result: string | null; strictNativeRequest?: true }
  >;
  openingDelegationRoots?: Set<string>;
};

type AccountWriteAdmissions = {
  pending: Map<string, Promise<unknown>>;
  discarded: Map<string, number>;
};

export const accountWriteRegistrationMs = 120_000;
export const accountWriteClockSkewMs = 30_000;

export function accountToolAdmissions(entry: Entry) {
  const admissions = (entry.toolAdmission ??= {
    pending: new Map(),
    discarded: new Map(),
  });
  const now = Date.now();
  for (const [operationId, until] of admissions.discarded)
    if (until <= now) admissions.discarded.delete(operationId);
  return admissions;
}

export type AccountHostInput = {
  native: Pick<MicrosandboxPersonVm, 'openAccountWebGuest'>;
  vmStore: Pick<PersonVmStore, 'read'>;
  store: DEntryAccountHostStore & {
    withDedicatedRead?<T>(
      signal: AbortSignal,
      read: (tx: BusinessTransaction) => Promise<T>,
    ): Promise<T>;
  };
  lifetime: AbortSignal;
  readEgress(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<{
    origin: string;
    capability: string;
  }>;
  configuration: {
    publicOrigin: string;
    cliPath: string;
    startupTimeoutMs: number;
    terminalEnabled: boolean;
    cleanupTimeoutMs: number;
    nativeMemoryEnabled: boolean;
    nativeGoalEnabled?: boolean;
    nativeMcpServices?: true;
  };
  prepareGuestModelAdapter(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<NativeWebModelAdapter>;
  accountWebSearchEnabled?(): boolean;
};

export type AccountHostUploads = Map<
  string,
  {
    entry: Entry;
    sessionId: string;
    context: RequestContext;
    lifetime: AbortSignal;
    settling: boolean;
    begin?: Promise<void>;
    published?: true;
    finished?: true;
  }
>;

export const denied = () => new DataAccessError('authorization_denied');
export const unavailable = () => new PersonVmError('RUNTIME_NOT_READY');

export function address({ host }: Entry, nativeSessionId: string) {
  return {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    nativeSessionId,
  };
}
