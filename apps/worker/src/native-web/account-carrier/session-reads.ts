import { sameDEntryIdentity, type RequestContext } from '@allrice/contracts';
import {
  getDatabase,
  readDEntryAccountDirectory,
  readDEntryEmployeeSessionOriginWithRoot,
  readDEntryEmployeeSessionOriginsWithRoots,
  requireDEntryAccountSessionChangeRoot,
  withDatabaseShortRead,
} from '@allrice/database';
import { awaitAccountAuthorityRead } from '../../d-entry/account-stream-authority.js';
import {
  buildDEntryAccountDelegationTeamPublication,
  captureDEntryAccountDelegationPublication,
  captureDEntryAccountPublicationSource,
  type DEntryAccountDelegationTeamPublication,
  type DEntryAccountDocument,
} from '../../d-entry/account-workbench-http.js';
import { authorizeDEntryNativeInvocation } from '../../d-entry/native-invocation.js';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';

import {
  denied,
  rootSource,
  type AccountRoot,
  type NativeDocument,
} from './types.js';

import {
  catalogProjectionValues,
  catalogSessionTitles,
  nativeSessionList,
  type NativeSessionRow,
  sameActivityParent,
  subagentActivityRow,
} from './catalog-projection.js';

import { examineTeam, membersOf, type TeamCatalog } from './team-delegation.js';

import type { CarrierInput } from './types.js';

export const delegationHistoryReads = new Set([
  'session/follow',
  'session/events',
  'session/attachment',
]);

export function createAccountSessionReads({
  native,
  document,
  selection,
  activeDraftThreadId,
  teamCatalog,
}: {
  native: Pick<NativeDocument, 'host' | 'assertCurrent' | 'revoked'>;
  document: Pick<CarrierInput, 'workspaceId' | 'draftEmployeeInstanceId'>;
  selection(): AccountRoot | undefined;
  activeDraftThreadId(): string | undefined;
  teamCatalog(): TeamCatalog | undefined;
}) {
  function projectDirectory(
    context: RequestContext,
    tx: BusinessTransaction,
    signal: AbortSignal,
    anchor: AccountRoot | undefined,
    nativeSessionIds?: readonly string[],
  ) {
    const draftThreadId = activeDraftThreadId();
    const employeeInstanceId =
      anchor?.employeeInstanceId ?? document.draftEmployeeInstanceId;
    if (!employeeInstanceId) throw denied();
    return readDEntryAccountDirectory(
      context,
      anchor ?? { workspaceId: document.workspaceId, employeeInstanceId },
      native.host.vmId,
      signal,
      {
        ...(anchor ? { allowArchivedAnchor: true } : { draftStartup: true }),
        activeDraftThreadId:
          anchor?.threadId === draftThreadId ? draftThreadId : undefined,
        transaction: tx,
        nativeSessionIds,
      },
    );
  }

  async function directory(
    context: RequestContext,
    caller: AbortSignal,
    nativeSessionIds?: readonly string[],
    anchor = selection(),
  ) {
    return awaitAccountAuthorityRead(caller, (signal) =>
      withDatabaseShortRead(
        signal,
        async (tx, active) => {
          await native.assertCurrent(context, active, tx);
          const value = await projectDirectory(
            context,
            tx,
            active,
            anchor,
            nativeSessionIds,
          );
          native.revoked.throwIfAborted();
          active.throwIfAborted();
          return value;
        },
        getDatabase(),
        { repeatableRead: true },
      ),
    );
  }

  async function muxDirectory(
    socket: Pick<Parameters<DEntryAccountDocument['mux']>[0], 'current'>,
    signal: AbortSignal,
    options?: { observe: true },
    nativeSessionIds?: readonly string[],
    anchor = selection(),
  ) {
    let visible: Awaited<ReturnType<typeof directory>> | undefined;
    // Open and refresh already prove the browser and exact carrier. Keep
    // their directory projection in that SQL snapshot.
    const context = await socket.current(
      signal,
      options,
      async (login, tx, active) => {
        visible = await projectDirectory(
          login,
          tx,
          active,
          anchor,
          nativeSessionIds,
        );
      },
    );
    native.revoked.throwIfAborted();
    signal.throwIfAborted();
    return {
      context,
      visible:
        visible ?? (await directory(context, signal, nativeSessionIds, anchor)),
    };
  }

  async function pin(
    context: RequestContext,
    target: Pick<
      AccountRoot,
      'workspaceId' | 'employeeInstanceId' | 'threadId' | 'nativeSessionId'
    >,
    signal: AbortSignal,
    checkCarrier?: true,
    options?: {
      a2WriteOpen?: true;
      captureSource?: boolean;
      directSubagentIds?: string[];
    },
  ) {
    const check: [] | [(tx: BusinessTransaction) => Promise<void>] =
      checkCarrier ? [(tx) => native.assertCurrent(context, signal, tx)] : [];
    const facts = await requireDEntryAccountSessionChangeRoot(
      context,
      target,
      native.host,
      ...check,
    );
    signal.throwIfAborted();
    if (!facts || facts.rootNativeSessionId !== target.nativeSessionId)
      throw denied();
    if (options?.captureSource !== false)
      captureDEntryAccountPublicationSource(() => ({
        employeeInstanceId: facts.identity.employeeInstanceId,
        employeeRevision: facts.identity.employeeRevision,
        employeeVersionId: facts.identity.employeeVersionId,
        threadId: target.threadId,
        nativeSessionId: facts.rootNativeSessionId,
        ...(options?.directSubagentIds && {
          directSubagentIds: options.directSubagentIds,
        }),
        ...(options?.a2WriteOpen && { a2WriteOpen: true as const }),
      }));
    return facts;
  }

  async function sessionOriginWithRoot(
    resourceId: string,
    signal: AbortSignal,
  ) {
    const found = await readDEntryEmployeeSessionOriginWithRoot({
      organizationId: native.host.organizationId,
      personId: native.host.personId,
      vmId: native.host.vmId,
      nativeSessionId: resourceId,
    });
    signal.throwIfAborted();
    if (!found) throw denied();
    return found;
  }

  async function authorize(
    context: RequestContext,
    resourceId: string,
    signal: AbortSignal,
    options?: {
      teamThreadId?: string;
      checkCarrier?: true;
      visible?: Awaited<ReturnType<typeof directory>>;
      a2WriteOpen?: true;
    },
  ) {
    const { teamThreadId, checkCarrier, visible, a2WriteOpen } = options ?? {};
    const origin = await sessionOriginWithRoot(resourceId, signal);
    const found = origin.binding;
    const source = selection();
    const hint = teamCatalog();
    if (found.workspaceId !== document.workspaceId || teamThreadId) {
      if (
        !source ||
        teamThreadId !== source.threadId ||
        found.parentNativeSessionId !== null ||
        !hint ||
        hint.signal.aborted ||
        !hint.sessions.has(resourceId)
      )
        throw denied();
      const team = await examineTeam(
        native.host,
        context,
        source,
        hint.signal,
        signal,
        found.threadId,
      );
      const target = membersOf(team).find(
        (row) =>
          row.nativeSessionId === resourceId &&
          row.threadId === found.threadId &&
          row.employeeInstanceId === found.employeeInstanceId &&
          row.workspaceId === found.workspaceId &&
          row.threadId !== source.threadId,
      );
      if (!target) throw denied();
      const teamPublication = buildDEntryAccountDelegationTeamPublication(
        rootSource(source),
        team,
        { targetThreadId: target.threadId, a2WriteOpen: true },
      );
      const [proof, sourceProof] = await Promise.all([
        pin(
          { ...context, workspaceId: target.workspaceId },
          target,
          signal,
          undefined,
          { captureSource: false },
        ),
        pin(context, source, signal, undefined, { captureSource: false }),
      ]);
      hint.signal.throwIfAborted();
      captureDEntryAccountDelegationPublication(teamPublication);
      return {
        proof,
        target: found,
        root: { ...found, ...target },
        nativeSessionId: resourceId,
        rootNativeSessionId: resourceId,
        parentNativeSessionId: null,
        bindingRef: proof.rootOriginDigest,
        teamSource: hint.signal,
        teamIdentity: sourceProof.identity,
        teamPublication,
        directSubagentIds: undefined,
      };
    }
    const rootId = origin.rootNativeSessionId;
    if (!rootId) throw denied();
    const permitted = visible?.roots.some(
      (root) => root.nativeSessionId === rootId,
    )
      ? visible
      : await directory(context, signal, [rootId]);
    const root = sessionRootInDirectory(
      permitted,
      found,
      origin.rootNativeSessionId,
    );
    const directSubagentIds =
      found.parentNativeSessionId === root.nativeSessionId
        ? [found.nativeSessionId]
        : undefined;
    const proof = await pin(context, root, signal, checkCarrier, {
      a2WriteOpen,
      directSubagentIds,
    });
    return {
      proof,
      directSubagentIds,
      target: found,
      root,
      nativeSessionId: found.nativeSessionId,
      rootNativeSessionId: root.nativeSessionId,
      parentNativeSessionId: found.parentNativeSessionId,
      bindingRef: proof.rootOriginDigest,
      teamSource: undefined,
      teamIdentity: undefined,
      teamPublication: undefined as
        DEntryAccountDelegationTeamPublication | undefined,
    };
  }

  function sessionRootInDirectory(
    permitted: Awaited<ReturnType<typeof directory>>,
    found: Awaited<ReturnType<typeof sessionOriginWithRoot>>['binding'],
    rootNativeSessionId: string | null,
  ) {
    const root = permitted.roots.find(
      (root) =>
        root.employeeInstanceId === found.employeeInstanceId &&
        root.threadId === found.threadId,
    );
    if (
      !root ||
      rootNativeSessionId !== root.nativeSessionId ||
      (found.parentNativeSessionId === null &&
        found.nativeSessionId !== root.nativeSessionId)
    )
      throw denied();
    return root;
  }

  async function sidebarSessionList(
    context: RequestContext,
    value: unknown,
    signal: AbortSignal,
  ): Promise<{
    parents: ReadonlyMap<string, AccountRoot>;
    children: ReturnType<typeof subagentActivityRow>[];
    titles: ReadonlyMap<string, string>;
    value: {
      items: Array<NativeSessionRow | ReturnType<typeof subagentActivityRow>>;
    };
  }> {
    const { items } = nativeSessionList.parse(value);
    const candidatesById = items.flatMap((item) =>
      item.origin === 'subagent'
        ? item.parentSessionId
          ? [item.parentSessionId]
          : []
        : [item.sessionId],
    );
    const current = await directory(context, signal, candidatesById);
    const parents = new Map(
      current.roots.map((root) => [root.nativeSessionId, root]),
    );
    const candidates = items.filter(
      (item) =>
        item.origin === 'subagent' &&
        (item.running ||
          item.agentAvailable ||
          item.projections !== undefined) &&
        Boolean(item.parentSessionId) &&
        parents.has(item.parentSessionId!),
    );
    const attached: ReturnType<typeof subagentActivityRow>[] = [];
    const checkedChildren = candidates.length > 0;
    if (checkedChildren) {
      const origins = await readDEntryEmployeeSessionOriginsWithRoots(
        {
          organizationId: native.host.organizationId,
          personId: native.host.personId,
          vmId: native.host.vmId,
        },
        candidates.map((item) => item.sessionId),
      );
      signal.throwIfAborted();
      for (const item of candidates) {
        const origin = origins.get(item.sessionId);
        if (!origin || origin.binding.workspaceId !== document.workspaceId)
          continue;
        const root = origin.rootNativeSessionId
          ? parents.get(origin.rootNativeSessionId)
          : undefined;
        if (
          root &&
          root.employeeInstanceId === origin.binding.employeeInstanceId &&
          root.threadId === origin.binding.threadId &&
          origin.binding.parentNativeSessionId === root.nativeSessionId &&
          origin.binding.parentNativeSessionId === item.parentSessionId
        )
          // Seed activity on reconnect without publishing child paths or logs.
          attached.push(subagentActivityRow(item, item.parentSessionId!));
      }
    }
    // Resolving child origins may wait on other employees. Project the root
    // rows and the child facts against the directory current after that work.
    const latest = checkedChildren
      ? await directory(context, signal, candidatesById)
      : current;
    const visible = new Map(
      latest.roots.map((root) => [root.nativeSessionId, root]),
    );
    const titles = catalogSessionTitles(latest);
    const children = attached.filter((row) =>
      sameActivityParent(
        parents.get(row.parentSessionId),
        visible.get(row.parentSessionId),
      ),
    );
    return {
      parents: visible,
      children,
      titles,
      value: {
        items: [
          ...items.flatMap((row) => {
            if (!visible.has(row.sessionId)) return [];
            const { projections } = row;
            return projections
              ? [
                  {
                    ...row,
                    projections: {
                      ...projections,
                      values: catalogProjectionValues(
                        projections.values,
                        titles.get(row.sessionId),
                      ),
                    },
                  },
                ]
              : [row];
          }),
          ...children,
        ],
      },
    };
  }

  const invocation = (
    context: RequestContext,
    endpoint: string,
    payload: unknown,
    carrier: 'http' | 'mux',
    signal: AbortSignal,
    teamThreadId?: string,
    checkCarrier?: true,
    visible?: Awaited<ReturnType<typeof directory>>,
  ) =>
    authorizeDEntryNativeInvocation(
      (id, effect, active) =>
        authorize(context, id, active, {
          teamThreadId:
            effect === 'read' && delegationHistoryReads.has(endpoint)
              ? teamThreadId
              : undefined,
          checkCarrier,
          visible,
        }),
      endpoint,
      payload,
      carrier,
      signal,
    );

  async function recheckInvocation(
    context: RequestContext,
    checked: AccountInvocation,
    active: AbortSignal,
  ) {
    const { resource } = checked;
    if (resource.teamSource) {
      resource.teamSource.throwIfAborted();
      await native.assertCurrent(context, active);
      return;
    }
    const rechecked = await pin(context, resource.root, active, true, {
      captureSource: false,
    });
    if (
      rechecked.rootOriginDigest !== resource.bindingRef ||
      !sameDEntryIdentity(rechecked.identity, resource.proof.identity)
    )
      throw denied();
  }
  return {
    directory,
    muxDirectory,
    pin,
    authorize,
    sidebarSessionList,
    sessionOriginWithRoot,
    invocation,
    recheckInvocation,
  };
}

export type AccountSessionReads = ReturnType<typeof createAccountSessionReads>;
export type AccountInvocation = Awaited<
  ReturnType<AccountSessionReads['invocation']>
>;
