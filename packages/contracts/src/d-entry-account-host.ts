/** Trusted Person VM identity and one incarnation of its account-wide DSH Host. */
export type DEntryAccountVm = Readonly<{
  organizationId: string;
  personId: string;
  vmId: string;
  instanceId: string;
  leaseEpoch: number;
}>;

export type DEntryAccountHostKey = DEntryAccountVm &
  Readonly<{ generation: string }>;

export function sameDEntryAccountVm(
  left: DEntryAccountVm,
  right: DEntryAccountVm,
): boolean {
  return (
    left.personId === right.personId &&
    left.organizationId === right.organizationId &&
    left.vmId === right.vmId &&
    left.instanceId === right.instanceId &&
    left.leaseEpoch === right.leaseEpoch
  );
}

export function sameDEntryAccountHost(
  left: DEntryAccountHostKey,
  right: DEntryAccountHostKey,
): boolean {
  return (
    sameDEntryAccountVm(left, right) && left.generation === right.generation
  );
}

export type DEntryAccountHostStop = Readonly<{
  host: DEntryAccountHostKey;
  receiptId: string;
}> &
  (
    | { kind: 'job-joined'; jobId: string }
    | { kind: 'launch-fenced' }
    | { kind: 'vm-stopped' }
  );

export type DEntryAccountExecutionStage =
  | 'claimed'
  | 'dispatching'
  | 'accepted'
  | 'streaming'
  | 'effect-unknown'
  | 'finished';

export type DEntryAccountExecutionKey = Readonly<{
  executionId: string;
  nativeSessionId: string;
}>;

export type DEntryAccountExecutionFence = DEntryAccountExecutionKey &
  Readonly<{
    generation: string;
    vmId: string;
    stage: DEntryAccountExecutionStage;
    messageId: string | null;
    cursor: number | null;
  }>;

/** Browser-safe recovery classification. Consumers never receive Host job ids. */
export type DEntryAccountRecoveryState =
  'requeue' | 'resume-native' | 'needs-reconciliation' | 'finished';

export type DEntryAccountRecoveryDecision =
  | Readonly<{ state: 'requeue' | 'needs-reconciliation' | 'finished' }>
  | Readonly<{ state: 'resume-native'; cursor: number }>;
