import {
  DEntryA2WriteFrozenError,
  readDEntryMaterialHistory,
  pinDEntryReturnFileProofValidity,
} from '@allrice/database';
import type { TeamHistoryReturn } from '../../native-web/account-capabilities/team-history.js';
import { type BusinessTransaction } from '../production-dentry-business.js';
import { AccountAuthorityLeaseBusy } from './authority-read.js';
import { lockAccountTeamHistory } from '../../native-web/account-team-return-authority.js';
import {
  matchesSkillDispatchFence,
  SkillAuthorityError,
} from '../../native-web/skill-dispatch-fence.js';

import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  ContentPrincipal,
  ModelSourceHistoryProof,
  RequestContext,
} from '@allrice/contracts';
import { denied } from './account-model-evidence.js';

export async function assertMaterialModelHistory(
  tx: BusinessTransaction,
  context: RequestContext,
  threadId: string,
  history: readonly ModelSourceHistoryProof[],
  signal: AbortSignal,
  lock: boolean,
  readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
) {
  const authorized = await readDEntryMaterialHistory(
    tx,
    context,
    threadId,
    history,
    lock,
    readLockedPrincipal,
  );
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (!history.every(authorized.allows)) return denied();
  };
  assertCurrent();
  return Object.assign(assertCurrent, {
    derivedFiles: authorized.derivedFiles,
  });
}

export async function assertReturnFileHistory(
  tx: BusinessTransaction,
  root: DEntryEmployeeSessionBinding,
  fileProofs: readonly string[] | undefined,
  refuse = denied,
) {
  if (!fileProofs?.length) return;
  return (await pinDEntryReturnFileProofValidity(tx, root, fileProofs, refuse))
    .assertCurrent;
}

export async function assertSkillModelHistory(
  tx: BusinessTransaction,
  session: DEntryEmployeeSessionBinding,
  fence: string | undefined,
  signal: AbortSignal,
  refuse = denied,
) {
  if (!fence) return;
  try {
    if (!(await matchesSkillDispatchFence(session, fence, signal, tx)))
      return refuse();
  } catch (error) {
    if (error instanceof SkillAuthorityError && error.reason === 'lock_busy')
      throw new AccountAuthorityLeaseBusy();
    throw error;
  }
}
export async function assertTeamModelHistory(
  tx: BusinessTransaction,
  signal: AbortSignal,
  input: {
    key: DEntryAccountHostKey;
    teamEmployee: DEntryEmployeeSessionBinding;
    epoch: string | undefined;
    subjects?: string[] | undefined;
    returns?: TeamHistoryReturn[] | undefined;
    currentLoginSessionId?: string | undefined;
    exclude?(kind: 'subjects' | 'returns', id: string): void;
  },
  pinnedLoginDeadline?: number,
) {
  const {
    key,
    teamEmployee,
    epoch,
    subjects,
    returns,
    currentLoginSessionId,
    exclude,
  } = input;
  if (!epoch) return denied();
  try {
    return await lockAccountTeamHistory(
      tx,
      key,
      teamEmployee,
      epoch,
      {
        subjects,
        returns,
      },
      signal,
      {
        deny: denied,
        currentLoginSessionId,
        pinnedLoginDeadline,
        exclude,
      },
    );
  } catch (error) {
    if (error instanceof DEntryA2WriteFrozenError)
      throw new AccountAuthorityLeaseBusy();
    throw error;
  }
}
