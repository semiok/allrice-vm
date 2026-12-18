import { isDeepStrictEqual } from 'node:util';
import { type BrandMediaHistoryProof } from '@allrice/contracts';
import { ModelGatewayError } from '@allrice/model-gateway';
import type { TeamHistoryReturn } from '../../native-web/account-capabilities/team-history.js';
import {
  type BusinessTransaction,
  type NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import {
  sameManagedRecipient,
  type ManagedStreamSelection,
} from '../native-model-turn/managed-stream.js';

import type { AccountNativeModelGuest } from './contracts.js';

export type AccountModelAttempt = NonNullable<
  Awaited<ReturnType<AccountNativeModelGuest['readNativeAttemptFor']>>
>;

export function denied(): never {
  throw new ModelGatewayError('AUTHORIZATION_DENIED');
}

export type AccountModelSelection = {
  sessionId: string;
  adapterId: string;
  recipient: string;
  managed?: ManagedStreamSelection['locator'];
  teamGrantEpoch?: string;
  teamDelegationOffered?: true;
  teamHistorySubjects?: string[];
  teamHistoryReturns?: TeamHistoryReturn[];
  subagentGrantEpoch?: string;
  brandMediaGrant?: string;
  brandMediaHistory?: BrandMediaHistoryProof[];
  skillHistoryFence?: string;
  returnFileProofIds?: readonly string[];
};

export type AccountModelEvidenceReader = <T>(
  bound: NativeModelBusinessAdmission,
  signal: AbortSignal,
  persisted: boolean,
  read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
) => Promise<T>;

export function assertExactModelAttempt(
  expected: AccountModelAttempt,
  current: AccountModelAttempt | null | undefined,
  recipient: string,
) {
  if (
    !current?.recipient ||
    !sameManagedRecipient(current.recipient, recipient) ||
    current.kind !== expected.kind ||
    current.id !== expected.id ||
    current.turn !== expected.turn ||
    current.cursor !== expected.cursor ||
    current.rootSessionId !== expected.rootSessionId ||
    current.sourceTurn !== expected.sourceTurn ||
    current.delegated !== expected.delegated ||
    !isDeepStrictEqual(current.prompts, expected.prompts) ||
    !isDeepStrictEqual(
      current.observation?.human,
      expected.observation?.human,
    ) ||
    !isDeepStrictEqual(current.scheduled, expected.scheduled) ||
    !isDeepStrictEqual(current.goal, expected.goal) ||
    !isDeepStrictEqual(
      current.inheritedPromptIndexes,
      expected.inheritedPromptIndexes,
    )
  )
    return denied();
}
