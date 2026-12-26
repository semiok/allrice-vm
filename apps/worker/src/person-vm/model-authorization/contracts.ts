import type {
  DEntryAccountHostKey,
  DEntryGoalModelReceipt,
} from '@allrice/contracts';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import type { ManagedHostService } from '@allrice/egress-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import type { ReadTeamReturnPreference } from '../../native-web/account-team-return-authority.js';
import type {
  NativeGoalModelInput,
  NativeWebOwner,
} from '../../native-web/owner.js';
import type { NativeRunJournalOwners } from '../production-native-run-reconciliation.js';
import type { BusinessTransaction } from '../production-dentry-business.js';

export type AccountNativeModelGuest = Pick<
  NativeWebOwner,
  | 'nativeInstanceId'
  | 'modelAdapterId'
  | 'readNativeAttemptFor'
  | 'readScheduleCatalog'
  | 'readScheduleDelivery'
  | 'readScheduleDeliveries'
  | 'readManagedModelImageFor'
> & {
  readonly revoked: AbortSignal;
  accountMemoryPrompt?: NativeWebOwner['accountMemoryPrompt'];
  withNativeModelFirstWrite?: NativeWebOwner['withNativeModelFirstWrite'];
  scheduleWriteGuard?: NativeWebOwner['scheduleWriteGuard'];
  readVocationalFilesFor?: NativeWebOwner['readVocationalFilesFor'];
  observeNativeSearchCallFor?: NativeWebOwner['observeNativeSearchCallFor'];
  observeNativeScienceProxyCallFor?: NativeWebOwner['observeNativeScienceProxyCallFor'];
  readPersistedRunTerminalFor?: NativeWebOwner['readPersistedRunTerminalFor'];
};

export type ProductionAccountModelOwner = NativeRunJournalOwners & {
  /** Authenticate the exact current native Job of the A3 generation. No value
   * here can be derived from the public browser or model request body. */
  currentModel(
    binding: PersonVmBinding,
    signal: AbortSignal,
    transaction?: BusinessTransaction,
  ): Promise<{
    key: DEntryAccountHostKey;
    guest: AccountNativeModelGuest;
    taskRuntimeRevoked?: AbortSignal;
    sessions: DEntryEmployeeSessionNativePort;
    readTeamReturnPreference?: ReadTeamReturnPreference;
    excludeTeamHistory?(
      nativeSessionId: string,
      epoch: string,
      kind: 'subjects' | 'returns',
      id: string,
    ): void;
    verifyTeamReturnHistory?(
      nativeSessionId: string,
      epoch: string,
      runId: string,
    ): void;
    openAiSolHigh?(): boolean;
    platformApi?: true;
    readAcceptedMessage(
      nativeSessionId: string,
      messageId: string,
      signal: AbortSignal,
    ): Promise<{ messageId: string; cursor: number } | null>;
    readAcceptedPrompt?(
      prompt: {
        sessionId: string;
        messageId: string;
        requestId: string;
        scopeId: string;
      },
      signal: AbortSignal,
    ): Promise<{ messageId: string; cursor: number } | null>;
    readGoalAttempt?(
      nativeSessionId: string,
      fact: NativeGoalModelInput & {
        kind: 'assistant' | 'compaction';
        nativeAttemptId: string;
        nativeAttemptCursor: number;
        nativeInstanceId: string;
      },
      signal: AbortSignal,
    ): Promise<DEntryGoalModelReceipt | null>;
  }>;
};

type ResolveManagedService = NonNullable<ManagedHostService['resolve']>;
export type ProductionAccountControlService = Omit<
  ManagedHostService,
  'id' | 'resolve' | 'handle'
> & {
  readonly id: 'account-control';
  resolve(...args: Parameters<ResolveManagedService>): Promise<
    Awaited<ReturnType<ResolveManagedService>> & {
      assertCurrent(signal: AbortSignal): Promise<void>;
    }
  >;
};

export type AccountModelAdmissionStage =
  | 'account_host'
  | 'account_session'
  | 'native_attempt'
  | 'schedule_receipt'
  | 'schedule_adoption'
  | 'account_task'
  | 'account_authority';
