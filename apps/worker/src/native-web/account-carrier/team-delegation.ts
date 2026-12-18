import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { sameDEntryIdentity, type RequestContext } from '@allrice/contracts';
import {
  createDEntryAccountReadBudget,
  readDEntryDelegationTeam,
  waitForDEntryAccountRead,
} from '@allrice/database';
import { type DEntryAccountDocument } from '../../d-entry/account-workbench-http.js';
import { accountResponseGuard } from '../account-response-guard.js';

import { denied, type AccountRoot, type NativeDocument } from './types.js';

import type {
  AccountInvocation,
  AccountSessionReads,
} from './session-reads.js';

import type { OwnAccountOperation } from './lifecycle.js';

type Team = Awaited<ReturnType<typeof readDEntryDelegationTeam>>;
export const membersOf = (team: Team) => [team.lead, ...team.tasks];

export async function examineTeam(
  host: NativeDocument['host'],
  context: RequestContext,
  source: AccountRoot,
  focus: AbortSignal,
  signal: AbortSignal,
  targetThreadId: string,
) {
  using activeLink = createLinkedAbortSignal([signal, focus]);
  const active = activeLink.signal;
  const team = await readDEntryDelegationTeam(
    context,
    host,
    source.threadId,
    active,
    { targetThreadId },
  );
  active.throwIfAborted();
  return team;
}

export async function publishTeamHistory(
  host: NativeDocument['host'],
  context: RequestContext,
  resource: AccountInvocation['resource'],
  sourceThreadId: string,
  signal: AbortSignal,
  write: () => void,
) {
  await readDEntryDelegationTeam(context, host, sourceThreadId, signal, {
    targetThreadId: resource.target.threadId,
    write(board, _ordinary, assertLive) {
      if (
        !membersOf(board).some(
          (member) =>
            member.nativeSessionId === resource.nativeSessionId &&
            member.threadId === resource.target.threadId &&
            member.workspaceId === resource.target.workspaceId &&
            member.employeeInstanceId === resource.target.employeeInstanceId,
        )
      )
        throw denied();
      assertLive();
      write();
    },
  });
}

export function confirmTeamRead(
  host: NativeDocument['host'],
  revoked: AbortSignal,
  invocation: AccountSessionReads['invocation'],
  reply: Response,
  context: RequestContext,
  endpoint: string,
  payload: unknown,
  checked: AccountInvocation,
  caller: AbortSignal,
  teamThreadId: string | undefined,
) {
  const first = checked.resource;
  const source = first.teamSource;
  if (!source) return reply;
  accountResponseGuard.set(reply, {
    async publish(write, signal) {
      using activeLink = createLinkedAbortSignal([
        caller,
        revoked,
        signal,
        source,
      ]);
      const active = activeLink.signal;
      const { resource } = await invocation(
        context,
        endpoint,
        payload,
        'http',
        active,
        teamThreadId,
      );
      if (
        resource.teamSource !== source ||
        resource.bindingRef !== first.bindingRef ||
        !sameDEntryIdentity(resource.proof.identity, first.proof.identity)
      )
        throw denied();
      if (!teamThreadId) throw denied();
      await publishTeamHistory(
        host,
        context,
        resource,
        teamThreadId,
        active,
        write,
      );
    },
    release() {},
  });
  return reply;
}

export type TeamCatalog = {
  signal: AbortSignal;
  sessions: Set<string>;
  crossWorkspace: Set<string>;
};

export function createAccountTeamDelegation({
  native,
  workspaceId,
  selection,
  focusSignal,
  revoked,
  own,
}: {
  native: Pick<NativeDocument, 'host' | 'assertCurrent' | 'delegationStatus'>;
  workspaceId: string;
  selection(): AccountRoot | undefined;
  focusSignal(): AbortSignal;
  revoked: AbortSignal;
  own: OwnAccountOperation;
}) {
  let teamCatalog: TeamCatalog | undefined;
  const delegationTeam: NonNullable<DEntryAccountDocument['delegationTeam']> = (
    context,
    threadId,
    caller,
    deliver,
  ) =>
    own(
      (async () => {
        const source = selection();
        const focus = focusSignal();
        if (!source || source.threadId !== threadId) throw denied();
        using budget = createDEntryAccountReadBudget(caller, [revoked, focus]);
        const scoped = budget.signal;
        const publish = (team: Team, assertLive: () => void) => {
          scoped.throwIfAborted();
          const members = membersOf(team).filter(
            (member) => member.nativeSessionId !== source.nativeSessionId,
          );
          deliver?.(team, assertLive);
          teamCatalog = {
            signal: focus,
            sessions: new Set(members.map((member) => member.nativeSessionId)),
            crossWorkspace: new Set(
              members
                .filter((member) => member.workspaceId !== workspaceId)
                .map((member) => member.nativeSessionId),
            ),
          };
        };
        await waitForDEntryAccountRead(
          native.assertCurrent(context, scoped),
          scoped,
        );
        const board = await readDEntryDelegationTeam(
          context,
          native.host,
          threadId,
          scoped,
          {
            budget,
            source,
            ...(deliver && {
              write: (team, _roots, assertLive) => publish(team, assertLive),
            }),
          },
        );
        if (!deliver) publish(board, () => scoped.throwIfAborted());
        return board;
      })(),
    );
  const delegationStatus: DEntryAccountDocument['delegationStatus'] =
    native.delegationStatus &&
    ((context, id, signal) =>
      own(
        withLinkedAbortSignal([signal, revoked], (active) =>
          native.delegationStatus!(context, id, active),
        ),
      ));

  return {
    delegationStatus,
    delegationTeam,
    currentCatalog: () => teamCatalog,
    clearCatalog: () => {
      teamCatalog = undefined;
    },
  };
}
