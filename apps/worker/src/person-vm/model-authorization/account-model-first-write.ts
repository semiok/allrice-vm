import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import type { NativeScheduledMessage } from '../../native-web/owner.js';
import { withPreparedOwnerSchedule } from '../production-scheduled-model.js';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import type {
  DEntryTeamReturnAuthorizationSchema,
  readDEntryAdmittedTeamIntent,
} from '@allrice/contracts';
import { readTeamTaskEmployeeVersion } from '@allrice/database/team-task-plugin';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types';
import type {
  NativeModelAttemptKind,
  NativeTeamWritePreference,
} from '../../native-web/owner.js';
import { AccountAuthorityLeaseBusy } from './authority-read.js';
import { teamReturnPreferenceMatches } from '../../native-web/account-team-return-authority.js';

import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { ReadTeamReturnPreference } from '../../native-web/account-team-return-authority.js';
import type { AccountNativeModelGuest } from './contracts.js';
import {
  denied,
  type AccountModelAttempt,
  type AccountModelSelection,
} from './account-model-evidence.js';

export type AccountFirstWriteProof = {
  attempt: object;
  signal: AbortSignal;
  teamMutationVersion?: number;
  teamPreferenceRevision?: number;
  teamGrantPreferencePinned?: boolean;
  teamReturnPreferencePinned?: boolean;
  teamReturnPreferenceSnapshot?: unknown;
};

const enabledTeamPreference = z.looseObject({
  enabled: z.literal(true),
  revision: z.int().nonnegative(),
});

export function createTeamFirstWrite(input: {
  firstWrite: AsyncLocalStorage<AccountFirstWriteProof>;
  pinsTeamAdmission: boolean;
  wanted: Pick<
    AccountModelSelection,
    'teamGrantEpoch' | 'managed' | 'recipient'
  >;
  teamEmployee: DEntryEmployeeSessionBinding;
  readTeamReturnPreference?: ReadTeamReturnPreference | undefined;
  kind: NativeModelAttemptKind;
  messages?: readonly unknown[] | undefined;
  teamReturnTask: boolean;
  returnAuthorization?:
    z.infer<typeof DEntryTeamReturnAuthorizationSchema> | undefined;
  taskTeamIntent?: ReturnType<typeof readDEntryAdmittedTeamIntent> | undefined;
  readCurrentAttempt(
    signal: AbortSignal,
  ): Promise<AccountModelAttempt | null | undefined>;
  attempt: AccountModelAttempt;
  guest: AccountNativeModelGuest;
  address: SessionAddress;
}) {
  const {
    firstWrite,
    pinsTeamAdmission,
    wanted,
    teamEmployee,
    readTeamReturnPreference,
    kind,
    messages,
    teamReturnTask,
    returnAuthorization,
    taskTeamIntent,
    readCurrentAttempt,
    attempt,
    guest,
    address,
  } = input;
  return async function withTeamFirstWrite(
    signal: AbortSignal,
    write: () => Promise<void>,
    warm = true,
  ) {
    const needsTeamFence =
      !pinsTeamAdmission && Boolean(wanted.teamGrantEpoch || teamReturnTask);
    let teamMutationVersion: number | undefined;
    if (needsTeamFence) {
      teamMutationVersion = readTeamTaskEmployeeVersion(teamEmployee);
      if ((teamMutationVersion & 1) !== 0)
        throw new AccountAuthorityLeaseBusy();
    }
    const readPreferenceOutsidePg = async (epoch: string) => {
      using preparingLink = createLinkedAbortSignal([signal], {
        timeoutMs: warm ? 2_500 : 500,
      });
      const preparing = preparingLink.signal;
      const read = warm
        ? readTeamReturnPreference!
        : (readTeamReturnPreference!.checkReady ?? readTeamReturnPreference!);
      let raw = await read(teamEmployee.nativeSessionId, epoch, preparing);
      preparing.throwIfAborted();
      if (
        teamMutationVersion !== undefined &&
        readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion
      ) {
        if (warm && readTeamReturnPreference!.checkReady) {
          teamMutationVersion = readTeamTaskEmployeeVersion(teamEmployee);
          if ((teamMutationVersion & 1) !== 0)
            throw new AccountAuthorityLeaseBusy();
          using recheckingLink = createLinkedAbortSignal([signal], {
            timeoutMs: 500,
          });
          const rechecking = recheckingLink.signal;
          raw = await readTeamReturnPreference!.checkReady(
            teamEmployee.nativeSessionId,
            epoch,
            rechecking,
          );
          rechecking.throwIfAborted();
          if (readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion)
            throw new AccountAuthorityLeaseBusy();
        } else {
          throw new AccountAuthorityLeaseBusy();
        }
      }
      return raw;
    };
    if (kind === 'session-title') {
      if (messages || wanted.managed || wanted.teamGrantEpoch) return denied();
      if (teamReturnTask) {
        if (pinsTeamAdmission) {
          using scope = createLinkedAbortSignal([signal]);
          return firstWrite.run(
            { attempt: attempt, signal: scope.signal },
            write,
          );
        }
        if (!readTeamReturnPreference) return denied();
        const proof = returnAuthorization!;
        const teamReturnRaw = await readPreferenceOutsidePg(proof.grantEpoch);
        if (teamReturnRaw === null) throw new AccountAuthorityLeaseBusy();
        if (
          !teamReturnPreferenceMatches(teamReturnRaw, proof.preferenceRevision)
        )
          return denied();
        const currentAttempt = await readCurrentAttempt(signal);
        if (
          currentAttempt?.id !== attempt?.id ||
          currentAttempt?.recipient !== wanted.recipient
        )
          return denied();
        const scope = new AbortController();
        using activeLink = createLinkedAbortSignal([signal, scope.signal]);
        try {
          await firstWrite.run(
            {
              attempt: attempt,
              signal: activeLink.signal,
              teamMutationVersion,
              teamReturnPreferencePinned: true,
              teamReturnPreferenceSnapshot: teamReturnRaw,
            },
            write,
          );
        } finally {
          scope.abort();
        }
        return;
      }
      return write();
    }
    if (!guest.withNativeModelFirstWrite) {
      if (messages || wanted.managed || wanted.teamGrantEpoch || teamReturnTask)
        return denied();
      return write();
    }
    let teamPreferenceRevision: number | undefined;
    let teamPreference: NativeTeamWritePreference | undefined;
    let teamGrantPreferencePinned = false;
    let teamReturnPreferencePinned = false;
    let teamReturnPreferenceSnapshot: unknown;
    if (
      returnAuthorization &&
      returnAuthorization.kind !== 'built-in' &&
      !taskTeamIntent
    ) {
      const proof = returnAuthorization;
      if (readTeamReturnPreference) {
        const raw = await readPreferenceOutsidePg(proof.grantEpoch);
        if (raw === null) throw new AccountAuthorityLeaseBusy();
        if (!teamReturnPreferenceMatches(raw, proof.preferenceRevision))
          return denied();
        teamReturnPreferenceSnapshot = raw;
        teamReturnPreferencePinned = true;
      }
      teamPreference = {
        rootSessionId: teamEmployee.nativeSessionId,
        grantEpoch: proof.grantEpoch,
        revision: proof.preferenceRevision,
        legacy: true,
      };
    }
    if (
      !pinsTeamAdmission &&
      wanted.teamGrantEpoch &&
      readTeamReturnPreference?.checkReady
    ) {
      const reuseReturnSnapshot =
        teamReturnPreferencePinned &&
        teamPreference?.grantEpoch === wanted.teamGrantEpoch;
      const raw = reuseReturnSnapshot
        ? teamReturnPreferenceSnapshot
        : await readPreferenceOutsidePg(wanted.teamGrantEpoch);
      if (raw === null) throw new AccountAuthorityLeaseBusy();
      const preference = enabledTeamPreference.safeParse(raw);
      if (!preference.success) return denied();
      teamPreferenceRevision = preference.data.revision;
      if (
        teamPreference &&
        (teamPreference.grantEpoch !== wanted.teamGrantEpoch ||
          !teamReturnPreferenceMatches(raw, teamPreference.revision))
      )
        return denied();
      // When live Team tools/history are active, pin exact enabled+revision
      // (legacy: false) so Guest pinWritePreference rejects any OFF toggle.
      teamPreference = {
        rootSessionId: teamEmployee.nativeSessionId,
        grantEpoch: wanted.teamGrantEpoch,
        revision: preference.data.revision,
        legacy: false,
      };
      if (teamReturnTask) {
        teamReturnPreferenceSnapshot = raw;
        teamReturnPreferencePinned = true;
      }
      teamGrantPreferencePinned = true;
    }
    return guest.withNativeModelFirstWrite(
      address,
      attempt,
      signal,
      async (fenced) => {
        if (!fenced) {
          if (
            messages ||
            wanted.managed ||
            wanted.teamGrantEpoch ||
            teamReturnTask
          )
            return denied();
          return write();
        }
        if (
          teamMutationVersion !== undefined &&
          readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion
        )
          throw new AccountAuthorityLeaseBusy();
        const scope = new AbortController();
        using activeLink = createLinkedAbortSignal([fenced, scope.signal]);
        const active = activeLink.signal;
        try {
          await firstWrite.run(
            {
              attempt: attempt,
              signal: active,
              teamMutationVersion,
              teamPreferenceRevision,
              teamGrantPreferencePinned,
              teamReturnPreferencePinned,
              teamReturnPreferenceSnapshot,
            },
            write,
          );
        } finally {
          scope.abort();
        }
      },
      teamPreference,
    );
  };
}

export type AccountPreparedFirstWrite = {
  attempt: object;
  scheduleWriteCurrent?: () => boolean;
  signal: AbortSignal;
  inspectedSession?: {
    id: string;
    workspaceId: string;
    observation: Awaited<
      ReturnType<DEntryEmployeeSessionNativePort['inspect']>
    >;
  };
};

export function prepareAccountFirstWrite(input: {
  guest: AccountNativeModelGuest;
  session: DEntryEmployeeSessionBinding;
  sessions: DEntryEmployeeSessionNativePort;
  preparedFirstWrite: AsyncLocalStorage<AccountPreparedFirstWrite>;
  attempt: AccountModelAttempt;
  messages: readonly NativeScheduledMessage[] | undefined;
  assertHostCurrent(signal: AbortSignal): Promise<void>;
}) {
  const {
    guest,
    session,
    sessions,
    preparedFirstWrite,
    attempt,
    messages,
    assertHostCurrent,
  } = input;
  return {
    withPreparedScheduleWrite: messages
      ? async (signal: AbortSignal, write: () => Promise<void>) => {
          const ids = new Set(
            messages.flatMap(({ scheduleIds }) => scheduleIds),
          );
          const guardLife = new AbortController();
          using activeLink = createLinkedAbortSignal([
            signal,
            guardLife.signal,
          ]);
          const active = activeLink.signal;
          try {
            const scheduleWriteCurrent = guest.scheduleWriteGuard?.(
              session.nativeSessionId,
              ids,
              guardLife.signal,
            );
            if (!scheduleWriteCurrent) denied();
            if (scheduleWriteCurrent() === false)
              throw new AccountAuthorityLeaseBusy();
            await withPreparedOwnerSchedule(
              guest,
              (checking) => assertHostCurrent(checking),
              session.nativeSessionId,
              messages,
              active,
              async () => {
                if (scheduleWriteCurrent() === false)
                  throw new AccountAuthorityLeaseBusy();
                const observation = await sessions.inspect(
                  session.nativeSessionId,
                  session.nativeWorkspaceId,
                  active,
                  (checking) => assertHostCurrent(checking),
                  true,
                );
                if (scheduleWriteCurrent() === false)
                  throw new AccountAuthorityLeaseBusy();
                await preparedFirstWrite.run(
                  {
                    attempt,
                    scheduleWriteCurrent,
                    signal: active,
                    inspectedSession: {
                      id: session.nativeSessionId,
                      workspaceId: session.nativeWorkspaceId,
                      observation,
                    },
                  },
                  write,
                );
              },
            );
          } finally {
            guardLife.abort();
          }
        }
      : undefined,
    withPreparedFirstWrite: !messages
      ? async <T>(signal: AbortSignal, write: () => Promise<T>): Promise<T> => {
          const scope = new AbortController();
          using activeLink = createLinkedAbortSignal([signal, scope.signal]);
          const active = activeLink.signal;
          try {
            const observation = await sessions.inspect(
              session.nativeSessionId,
              session.nativeWorkspaceId,
              active,
              (checking) => assertHostCurrent(checking),
              true,
            );
            return await preparedFirstWrite.run(
              {
                attempt,
                signal: active,
                inspectedSession: {
                  id: session.nativeSessionId,
                  workspaceId: session.nativeWorkspaceId,
                  observation,
                },
              },
              write,
            );
          } finally {
            scope.abort();
          }
        }
      : undefined,
    readPreparedScheduleWrite: messages
      ? () => {
          const prepared = preparedFirstWrite.getStore();
          return prepared?.attempt === attempt ? prepared : undefined;
        }
      : undefined,
  };
}
