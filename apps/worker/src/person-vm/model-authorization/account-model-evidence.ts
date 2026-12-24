import type { McpModelHistoryPin } from '@allrice/contracts/d-entry-model-disclosure-wire';
import { isDeepStrictEqual } from 'node:util';
import {
  isEmployeeMaterialHistoryProof,
  type BrandMediaHistoryProof,
} from '@allrice/contracts';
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

import type * as BrandModel from './account-model-brand.js';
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
  mcpHistory?: readonly McpModelHistoryPin[];
  mcpTools?: readonly McpModelHistoryPin[];
  brandMediaGrant?: string;
  brandMediaHistory?: BrandMediaHistoryProof[];
  skillHistoryFence?: string;
  returnFileProofIds?: readonly string[];
};

/** Capability fields on the retained Guest wire are source nominations. The
 * committed task input can independently require an isolated capability. */
export function accountModelCapabilitySource(input: Record<string, unknown>) {
  return input.brandMediaAi;
}

export function accountModelCapabilities(selection: AccountModelSelection) {
  const grant = selection.brandMediaGrant !== undefined;
  const material = selection.brandMediaHistory?.filter(
    isEmployeeMaterialHistoryProof,
  );
  const protectedSources =
    selection.brandMediaHistory?.filter(
      (pin) => !isEmployeeMaterialHistoryProof(pin),
    ) ?? [];
  if (!grant && protectedSources.length) return denied();

  return {
    grant,
    material: material?.length ? material : undefined,
    async prepare(
      input: Omit<
        Parameters<typeof BrandModel.prepareBrandModelPolicy>[0],
        'wanted' | 'sources'
      >,
    ) {
      if (!grant && input.source === undefined) return;
      const { prepareBrandModelPolicy } =
        await import('./account-model-brand.js');
      return prepareBrandModelPolicy({
        ...input,
        wanted: selection,
        sources: protectedSources,
      });
    },
  };
}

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
    current.priorAssistantSequence !== expected.priorAssistantSequence ||
    !isDeepStrictEqual(current.prompts, expected.prompts) ||
    !isDeepStrictEqual(current.continuedTurns, expected.continuedTurns) ||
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
