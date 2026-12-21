import type {
  DEntryDelegationStatusRequestSchema,
  DEntryDelegationTeamRequestSchema,
} from '@allrice/contracts';
import {
  DEntryDelegationStatusSchema,
  DEntryDelegationStatusesSchema,
  DEntryDelegationTeamSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  dEntryDelegationTeamDigest,
  DataAccessError,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
} from '@allrice/database';
import type { z } from 'zod';
import { DEntryNativeUnavailable } from '../native-owner.js';

import { prepareReply } from './prepared-reply.js';

import type { PreparedReply } from './prepared-reply.js';

import type { DEntryAccountDocument } from '../account-workbench-http.js';

export type DEntryAccountDelegationTeamPublication = Readonly<{
  delegation: 'team' | 'team-with-grant';
  sources: DEntryAccountPublicationSource[];
  bodySources: DEntryAccountPublicationSource[];
  delegationTeam?: NonNullable<DEntryAccountPublication['delegationTeam']>;
  peerNativeSessionIds: ReadonlySet<string>;
}>;

export function buildDEntryAccountDelegationTeamPublication(
  selected: DEntryAccountPublicationSource,
  team: z.infer<typeof DEntryDelegationTeamSchema>,
  options: { targetThreadId?: string; a2WriteOpen?: true } = {},
): DEntryAccountDelegationTeamPublication {
  const { targetThreadId, a2WriteOpen } = options;
  const delegation: 'team' | 'team-with-grant' =
    team.lead.threadId === selected.threadId ? 'team-with-grant' : 'team';
  const selectedSource: DEntryAccountPublicationSource = {
    employeeInstanceId: selected.employeeInstanceId,
    threadId: selected.threadId,
    nativeSessionId: selected.nativeSessionId,
    ...(selected.nativeWorkspaceId !== undefined && {
      nativeWorkspaceId: selected.nativeWorkspaceId,
    }),
    ...(a2WriteOpen && { a2WriteOpen: true as const }),
  };
  const toMemberSource = ({
    workspaceId,
    employeeInstanceId,
    threadId,
    nativeSessionId,
  }: typeof team.lead): DEntryAccountPublicationSource => ({
    delegationWorkspaceId: workspaceId,
    employeeInstanceId,
    threadId,
    nativeSessionId,
    ...(a2WriteOpen && { a2WriteOpen: true as const }),
  });
  const sources: DEntryAccountPublicationSource[] = [selectedSource];
  if (team.lead.threadId !== selected.threadId)
    sources.push(toMemberSource(team.lead));
  const members = team.tasks.filter(
    ({ threadId }) =>
      threadId !== selected.threadId &&
      threadId !== team.lead.threadId &&
      (targetThreadId === undefined || threadId === targetThreadId),
  );
  if (
    targetThreadId !== undefined &&
    targetThreadId !== team.lead.threadId &&
    !members.length
  )
    throw denied();
  const delegationTeam = members.length
    ? {
        firstTaskId: (targetThreadId ? members[0] : team.tasks[0])!.id,
        leadNativeSessionId: team.lead.nativeSessionId,
        digest: dEntryDelegationTeamDigest(members),
        ...(targetThreadId && { targetThreadId }),
      }
    : undefined;
  const peerNativeSessionIds = new Set(
    [team.lead, ...members]
      .filter(({ threadId }) => threadId !== selected.threadId)
      .map(({ nativeSessionId }) => nativeSessionId),
  );
  return {
    delegation,
    sources,
    bodySources: targetThreadId ? [] : members.map(toMemberSource),
    ...(delegationTeam && { delegationTeam }),
    peerNativeSessionIds,
  };
}

const unavailable = () => new DEntryNativeUnavailable();
const denied = () => new DataAccessError('authorization_denied');

export type TeamRequest =
  | z.infer<typeof DEntryDelegationStatusRequestSchema>
  | z.infer<typeof DEntryDelegationTeamRequestSchema>;

export async function prepareTeamReply(
  document: Pick<
    DEntryAccountDocument,
    'scope' | 'delegationStatus' | 'delegationTeam'
  >,
  input: TeamRequest,
  login: RequestContext,
  active: AbortSignal,
  selected: DEntryAccountPublicationSource | undefined,
  publishes: boolean,
  assertLive: () => void,
  deliverObserved: (
    result: PreparedReply<
      z.infer<typeof DEntryDelegationTeamSchema>,
      undefined
    >,
  ) => void,
) {
  if (input.workspaceId !== document.scope.workspaceId) throw denied();
  if (publishes && (!selected?.threadId || !selected.nativeSessionId))
    throw denied();
  if ('id' in input || input.statusIds) {
    if (!document.delegationStatus) throw unavailable();
    if (!('id' in input) && selected?.threadId !== input.threadId)
      throw denied();
    const result = await document.delegationStatus(
      login,
      'id' in input
        ? selected?.threadId
          ? { threadId: selected.threadId, statusIds: [input.id] }
          : input.id
        : { threadId: input.threadId, statusIds: input.statusIds! },
      active,
    );
    const view =
      'id' in input
        ? result.statuses.find((status) => status.id === input.id)
        : DEntryDelegationStatusesSchema.parse({
            statuses: result.statuses,
            ...(result.retryableIds && { retryableIds: result.retryableIds }),
          });
    if (!view) throw denied();
    const referenceIds = ('id' in view ? [view] : view.statuses).flatMap(
      ({ delegatedArtifacts }) =>
        (delegatedArtifacts ?? []).map(({ id }) => id),
    );
    if (
      (referenceIds.length || result.fileSources?.size) &&
      (!publishes || !selected?.threadId || !selected.nativeSessionId)
    )
      throw denied();
    const sources: DEntryAccountPublicationSource[] = result.roots.map(
      ({ workspaceId, ...root }) => ({
        ...root,
        delegationWorkspaceId: workspaceId,
        ...(result.fileSources?.get(root.threadId) && {
          returnFileProofIds: [...result.fileSources.get(root.threadId)!],
        }),
        ...(referenceIds.length &&
          root.threadId === selected?.threadId && {
            delegatedArtifactIds: referenceIds,
          }),
      }),
    );
    if (
      referenceIds.length &&
      !sources.some(({ delegatedArtifactIds }) => delegatedArtifactIds)
    )
      throw denied();
    if (
      selected &&
      !sources.some((source) => source.threadId === selected.threadId)
    )
      sources.push(selected);
    return prepareReply(
      'id' in input ? DEntryDelegationStatusSchema.parse(view) : view,
      {
        delegation: 'status' as const,
        sources,
        bodySources: undefined,
        delegationTeam: undefined,
      },
      assertLive,
    );
  }
  if (!document.delegationTeam) throw unavailable();
  if (publishes) {
    if (selected?.threadId !== input.threadId) throw denied();
    const team = DEntryDelegationTeamSchema.parse(
      await document.delegationTeam(login, input.threadId, active),
    );
    return prepareReply(
      team,
      buildDEntryAccountDelegationTeamPublication(selected, team),
      assertLive,
    );
  }
  // The embedded relay writes inside the existing observed Team read.
  await document.delegationTeam(
    login,
    input.threadId,
    active,
    (team, assertObserved) => {
      active.throwIfAborted();
      deliverObserved(
        prepareReply(
          DEntryDelegationTeamSchema.parse(team),
          undefined,
          assertObserved,
        ),
      );
    },
  );
}
