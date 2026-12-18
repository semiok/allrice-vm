import {
  lockTeamTaskEmployee,
  readTeamTaskEmployeeVersion,
  readTeamTaskPluginGrant,
  readDEntryTeamEpoch,
  readDEntryTeamAccess,
} from '@allrice/database/team-task-plugin';
import { type BusinessTransaction } from '../production-dentry-business.js';
import { AccountAuthorityLeaseBusy } from './authority-read.js';

import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { denied, type AccountModelAttempt } from './account-model-evidence.js';
import type { AccountFirstWriteProof } from './account-model-first-write.js';

export async function assertTeamModelGrant(
  tx: BusinessTransaction,
  signal: AbortSignal,
  input: {
    teamEmployee: DEntryEmployeeSessionBinding;
    wanted: string;
    teamDelegationOffered: boolean;
    builtIn: boolean;
    builtInTurn: boolean;
    locked: boolean;
    pinsTeamAdmission: boolean;
    checkPreference: boolean;
    pinned: AccountFirstWriteProof | undefined;
    attempt: AccountModelAttempt;
    assertFirstWriteRecipient(
      signal: AbortSignal,
      tx: BusinessTransaction,
    ): Promise<void>;
  },
) {
  const {
    teamEmployee,
    wanted,
    teamDelegationOffered,
    builtIn,
    builtInTurn,
    locked,
    pinsTeamAdmission,
    checkPreference,
    pinned,
    attempt,
    assertFirstWriteRecipient,
  } = input;
  const access = teamDelegationOffered
    ? await readDEntryTeamAccess(tx, teamEmployee, locked)
    : undefined;
  if (access && !access.available) return denied();
  const grant = access
    ? builtInTurn
      ? access.epoch
      : access.legacy
    : builtIn
      ? await readDEntryTeamEpoch(tx, teamEmployee, locked)
      : await readTeamTaskPluginGrant(tx, teamEmployee, locked);
  if (grant !== wanted) return denied();
  if (locked) {
    if (!pinsTeamAdmission && !(await lockTeamTaskEmployee(tx, teamEmployee)))
      return denied();
    // All Team first-writes (scheduled and interactive) verify the Guest
    // preference outside PG and hold the Guest pinWritePreference fence +
    // per-employee seqlock. Never issue a remote Guest RPC while holding PG locks.
    if (
      pinned?.attempt !== attempt ||
      (!pinsTeamAdmission &&
        checkPreference &&
        !pinned.teamGrantPreferencePinned) ||
      (pinned.teamMutationVersion !== undefined &&
        readTeamTaskEmployeeVersion(teamEmployee) !==
          pinned.teamMutationVersion)
    )
      throw new AccountAuthorityLeaseBusy();
    pinned.signal.throwIfAborted();
    await assertFirstWriteRecipient(signal, tx);
  }
  signal.throwIfAborted();
}
