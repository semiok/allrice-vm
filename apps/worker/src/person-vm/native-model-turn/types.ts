import type { openAccountStreamAuthority } from '../../d-entry/account-stream-authority.js';
import type { NativeModelBusinessAdmission } from '../production-dentry-business.js';
import type { createProductionAccountModel } from '../production-account-model.js';
import type {
  DEntryIdentity,
  ModelSourceHistoryProof,
  RequestContext,
} from '@allrice/contracts';
import type {
  getDEntryNativeRootPin,
  getDEntryScheduledRootPin,
  DEntryHistoryRootPin,
} from '@allrice/database';
import type { ModelCallBinding } from '@allrice/model-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import type {
  NativeModelAttemptKind,
  NativeScheduledMessage,
  NativeWebOwner,
  openNativeWebOwner,
} from '../../native-web/owner.js';
import type { AssignedNativeWebCatalog } from '../../native-web/composition.js';
import type {
  NativePromptObservation,
  NativePromptOccurrence,
  NativeRequestObservation,
} from '../../native-web/prompt-observation.js';
import type { prepareVocationalAdmission } from '../production-vocational-tools.js';
import type {
  EvidenceReceipt,
  NativeExecutionProjection,
} from './execution-record.js';

export type AccountAdmission = Awaited<
  ReturnType<ReturnType<typeof createProductionAccountModel>>
>;

export type NativeModelSelection = Readonly<{
  context: RequestContext;
  identity: DEntryIdentity;
  binding: PersonVmBinding;
  revoked: AbortSignal;
  scheduled?: Readonly<{
    profile: AssignedNativeWebCatalog;
    messages: readonly NativeScheduledMessage[];
    rootOriginDigest: string;
    readPin(signal: AbortSignal): Promise<DEntryHistoryRootPin>;
  }>;
}>;

export type PromptOwner = NativeModelSelection &
  Readonly<{
    runId: string;
    requestId: string;
    scopeId: string;
    adapterId: string;
    root: string;
    sessionId: string;
    parentSessionId?: string;
    forkedFromNativeSessionId?: string;
    authorityKey: string;
    assertObserved(signal: AbortSignal): Promise<void>;
    assertObservedNow(): void;
    assertCurrent(signal: AbortSignal): Promise<void>;
    assertClaimed(
      signal: AbortSignal,
      occurrence: NativePromptOccurrence,
    ): Promise<void>;
  }>;

export type AccountChildWitness = Readonly<{
  scope: PromptOwner;
  execution: ModelCallBinding['execution'];
  parentRunId: string;
  inheritedRequestIds: readonly string[];
  /** Read the exact attempt using the authenticated native child and parent
   * evidence. This port is owned by the account Host, not the request body. */
  readAttempt(
    owner: Awaited<ReturnType<typeof openNativeWebOwner>>,
    kind: NativeModelAttemptKind,
    signal: AbortSignal,
  ): ReturnType<
    Awaited<ReturnType<typeof openNativeWebOwner>>['readNativeAttemptFor']
  >;
}>;

export type NativeModelAccountAttribution = Readonly<{
  interactiveRoot: typeof getDEntryNativeRootPin;
  scheduledRoot: typeof getDEntryScheduledRootPin;
  scheduledEmployee(
    host: PersonVmBinding,
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<string | null>;
  /** A3's accepted checkpoint and A4's durable occurrence. Missing or
   * uncertain effects produce no claim and are never replayed here. */
  recover(input: {
    host: PersonVmBinding;
    nativeSessionId: string;
    signal: AbortSignal;
  }): Promise<{
    scope: PromptOwner;
    execution: ModelCallBinding['execution'];
  } | null>;
  child(input: {
    host: PersonVmBinding;
    nativeSessionId: string;
    signal: AbortSignal;
  }): Promise<AccountChildWitness | null>;
  bind(
    proposed: ModelCallBinding,
    signal: AbortSignal,
    child?: Pick<AccountChildWitness, 'parentRunId' | 'inheritedRequestIds'>,
  ): Promise<NativeModelBusinessAdmission>;
}>;

export type SelectedPrompt = {
  scope: PromptOwner;
  stop: AbortController;
  observation: NativePromptObservation;
  unknown: boolean;
  join(): Promise<void>;
};

export type NativeTurnCall = {
  call: ModelCallBinding;
  scope: PromptOwner;
  revoke(): void;
  releaseDelivery?: () => void;
  revokedAt: AbortSignal;
  redeemed: boolean;
  route: AbortSignal;
  delivery?: AbortSignal;
  deliveryStop?: AbortController;
  observationStop?: AbortController;
  deliveryAuthority?: ReturnType<typeof openAccountStreamAuthority>;
  canDispatchDelivery?: () => boolean;
  dispatched?: boolean;
  persisted?: boolean;
  executionProjection?: NativeExecutionProjection;
  business?: NativeModelBusinessAdmission;
  account?: AccountAdmission;
  currentMaterialHistory?: readonly ModelSourceHistoryProof[];
  accountChild?: AccountChildWitness;
  memoryEvidence?: EvidenceReceipt;
  vocationalFileRequest?: {
    request: EvidenceReceipt['request'];
    fileScope: 'all' | 'document' | 'csv';
    pins: { id: string; revision: string }[];
  };
  confirmedMemoryDocument?: string;
  confirmedMemoryProof?: string;
  memoryAuthor?: PromptOwner;
  delegated: boolean;
  prompts: readonly NativePromptOccurrence[];
  scheduled?: readonly NativeScheduledMessage[];
  inheritedPromptIndexes: readonly number[];
};

export type ToolReceipts = WeakMap<
  PromptOwner,
  Map<
    string,
    EvidenceReceipt & {
      memoryExecutionRef?: string;
      business?: NativeModelBusinessAdmission;
      readCurrentMaterialHistory?: () =>
        readonly ModelSourceHistoryProof[] | undefined;
      vocationalAdmission?: Awaited<
        ReturnType<typeof prepareVocationalAdmission>
      >;
    }
  >
>;

export type RunInTurn = <T>(
  signal: AbortSignal,
  work: (active: AbortSignal) => Promise<T>,
) => Promise<T>;
export type ReadAuthorizedCall = (
  call: ModelCallBinding,
  signal: AbortSignal,
) => Promise<{
  owner: Pick<NativeWebOwner, 'readManagedModelImageFor'>;
  attempt: {
    id: string;
    kind: NativeModelAttemptKind;
    managedAttemptId?: string;
    recipient: string;
    observation: NativeRequestObservation | null;
  };
}>;
