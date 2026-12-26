import type {
  RuntimeBridgePayload,
  RuntimeActionBinding,
  RuntimeAttemptRef,
  RuntimeOperationSignal,
  RuntimeOperationSnapshot,
  RuntimeScope,
  RuntimeTaskRef,
  RuntimeUsageObservation,
  BrowserCommand,
} from '@allrice/contracts';
import type postgres from 'postgres';
import type { DEntryToolOperationClaim } from '../d-entry-tool-operation-claim.ts';

export type RuntimeLedgerTransaction = postgres.TransactionSql;

/** Trusted server adapter, never a browser-supplied authorization boolean.
 * Create, replay and heartbeat recheck authority without consuming approval.
 * Replay checks the existing receipt without changing its policy snapshot.
 * Only dispatch consumes once.
 */
export type RuntimeLedgerAdmission = (input: {
  transaction: RuntimeLedgerTransaction;
  binding: RuntimeActionBinding;
  phase: 'create' | 'replay' | 'dispatch' | 'heartbeat';
  now: Date;
  /** Only renewals or the authenticated browser owner's current authority checks. */
  allowBrowserContinuation?: true;
}) => Promise<void | { status: 'waiting_user' | 'continuing_browser' }>;

export interface RuntimeBudgetLimit {
  metric: RuntimeUsageObservation['metric'];
  unit: RuntimeUsageObservation['unit'];
  currency: string | null;
  capacity: number;
  /** A single authenticated, non-overlapping authoritative meter per metric. */
  source: RuntimeUsageObservation['source'];
}

export interface RuntimeBudgetReservation {
  metric: RuntimeUsageObservation['metric'];
  accountingId: string;
  amount: number;
}

export interface CreateRuntimeOperationInput {
  snapshot: RuntimeOperationSnapshot;
  reservations: RuntimeBudgetReservation[];
  /** Governed ledger payload, separate from the legacy Bridge capability set. */
  bridgePayload?: RuntimeBridgePayload;
  /** Dedicated browser adapter; never the folder-bound Bridge operation port. */
  localBrowserPayload?: BrowserCommand;
  /** Authenticated A5 producer only. The callback stores immutable SQL
   * inputs for the existing adapter, with no external side effects. */
  dEntrySource?: Readonly<{
    claim: DEntryToolOperationClaim;
    registerBackendInputs(transaction: RuntimeLedgerTransaction): Promise<void>;
  }>;
}

export interface RuntimeLedgerReceipt {
  scope: RuntimeScope;
  operationId: string;
  leaseToken: string;
  receiptId: string;
  attempt: RuntimeAttemptRef;
  signal: RuntimeOperationSignal;
  deviceSequence?: number;
  /** Caller authenticates/redacts evidence first; bounded opaque result, not instructions. */
  evidence?: unknown;
}

export interface RuntimeLedgerLease {
  snapshot: RuntimeOperationSnapshot;
  leaseToken: string;
  leaseExpiresAt: string;
  createdAt: string;
  bridgePayload: RuntimeBridgePayload | null;
}

/** An absent support flag keeps the legacy claim set unchanged. */
export interface RuntimeBridgeClaimSupport {
  supportsSandboxExecutionV1?: boolean;
  supportsSandboxNetworkV1?: boolean;
  supportsLocalCommand?: boolean;
  supportsLocalMcp?: boolean;
  supportsProjectDiagnostics?: boolean;
  supportsNpmDependencies?: boolean;
  supportsProjectPreparation?: boolean;
  supportsSavedProjectSource?: boolean;
  supportsChangesetCandidate?: boolean;
  supportsBackgroundServices?: boolean;
  supportsChangeset?: boolean;
  supportsBinaryFiles?: boolean;
  supportsFileSurvey?: boolean;
  supportsFileOrganization?: boolean;
  supportsFileDerivation?: boolean;
  supportsManagedPython?: boolean;
  supportsPdfRead?: boolean;
}

export interface RegisterRuntimeRootInput {
  /** Caller has authenticated the owner and selected immutable root limits. */
  task: RuntimeTaskRef;
  deadlineAt: string;
  budgets: RuntimeBudgetLimit[];
}

export class RuntimeLedgerError extends Error {
  constructor(
    public readonly code:
      | 'scope_mismatch'
      | 'unavailable'
      | 'idempotency_conflict'
      | 'budget_exhausted'
      | 'root_canceled'
      | 'deadline_exceeded'
      | 'lease_lost'
      | 'receipt_conflict'
      | 'invalid_state'
      | 'invalid_usage',
  ) {
    super(code);
  }
}
