import {
  dEntryProjectionChanges,
  type DEntryAccountDirectory,
  type RequestContext,
} from '@allrice/contracts';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import {
  accountPublicationClaimMaxMs,
  accountPublicationPinMaxMs,
  readDEntryEmployeeSessionOriginsWithRoots,
} from '@allrice/database';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { z } from 'zod';
import { openAccountStreamAuthority } from '../../d-entry/account-stream-authority.js';
import { type DEntryAccountDocument } from '../../d-entry/account-workbench-http.js';
import { accountModelSelectionEnabled } from '../account-model-selection.js';

import {
  denied,
  rootSource,
  type AccountRoot,
  type NativeDocument,
} from './types.js';

import type { AccountSessionReads } from './session-reads.js';

import {
  catalogSessions,
  jsonObject,
  nativeRemovalArgs,
  nativeSessionList,
  nativeSettledTimingFrame,
  nativeStatusArgs,
  projectAccountCatalog,
  sameActivityParent,
  subagentActivityRow,
  workspaceTargets,
} from './catalog-projection.js';

const focusedCatalogStreams = new Set([
  '$events',
  'remoteAccess/follow',
  'session/control',
  'workspace/follow',
]);

export function createAccountStreamPublication({
  native,
  workspaceId,
  directory,
  catalogState,
}: {
  native: Pick<NativeDocument, 'host' | 'adapter'>;
  workspaceId: string;
  directory: AccountSessionReads['directory'];
  catalogState(): {
    selection: AccountRoot | undefined;
    publishedRoots: ReadonlyMap<string, AccountRoot>;
    publishedRevision: number;
    selectionDirectoryRevision: number;
  };
}) {
  function publishedCatalog(endpoint: string, item: unknown) {
    const {
      selection,
      publishedRoots,
      publishedRevision,
      selectionDirectoryRevision,
    } = catalogState();
    // A selection can be admitted before its directory. Only a later
    // directory can settle it. Never attach the entire paginated catalog
    // to a single background event or projection.
    const pending =
      selection &&
      focusedCatalogStreams.has(endpoint) &&
      publishedRevision <= selectionDirectoryRevision &&
      !publishedRoots.has(selection.nativeSessionId);
    if (endpoint === 'workspace/follow') {
      const roots = [...publishedRoots.values()];
      if (pending && selection) roots.push(selection);
      return { roots };
    }
    const roots: AccountRoot[] = [];
    for (const id of new Set(catalogSessions(endpoint, item))) {
      const root = publishedRoots.get(id);
      if (root) roots.push(root);
      else if (pending && id === selection?.nativeSessionId)
        roots.push(selection);
    }
    return { roots };
  }

  async function projectNativeStreamItem(
    context: RequestContext,
    endpoint: string,
    item: unknown,
    signal: AbortSignal,
    sealed?: Pick<DEntryAccountDirectory, 'roots'>,
    checkedModelBaseline = false,
  ) {
    let visible = sealed;
    if (!visible) {
      // The Host handshake is account-scoped. The mux checks current
      // authority before sending it.
      if (endpoint === '$events' && jsonObject.parse(item).type === 'ready')
        return projectAccountCatalog(endpoint, item, { roots: [] });
      const { selection, publishedRoots } = catalogState();
      let candidates: string[];
      if (endpoint === 'workspace/follow') {
        const { sessions, workspaces } = workspaceTargets(item);
        for (const root of selection
          ? [selection, ...publishedRoots.values()]
          : publishedRoots.values()) {
          if (workspaces.delete(root.nativeWorkspaceId))
            sessions.add(root.nativeSessionId);
          if (!workspaces.size) break;
        }
        candidates = [...sessions];
      } else candidates = catalogSessions(endpoint, item);
      visible = await directory(context, signal, candidates);
    }
    return projectAccountCatalog(
      endpoint,
      item,
      visible,
      (id) => accountModelSelectionEnabled(native.adapter, id),
      undefined,
      checkedModelBaseline,
    );
  }

  async function publishSubagentActivity(
    socket: Parameters<DEntryAccountDocument['mux']>[0],
    context: RequestContext,
    endpoint: string,
    raw: unknown,
    scope: DEntryPrincipalControlScope,
    scopeId: string,
    streamId: string,
    signal: AbortSignal,
    mode?: 'terminal-summary' | 'restore-catalog',
  ) {
    const { publishedRoots } = catalogState();
    const catalog = endpoint === 'session/list';
    const frame = jsonObject.parse(raw);
    const event = endpoint === '$events' ? frame.event : undefined;
    const removal = event === 'api-session/removed';
    const control = endpoint === 'session/control';
    const baseline = control && frame.type === 'baseline';
    const childChanges = new Set(
      control && frame.type === 'projection'
        ? dEntryProjectionChanges.parse(frame.changes).map(({ key }) => key)
        : [],
    );
    const childProjection = [
      'tokenUsage',
      'subagentTiming',
      'subagentCatalog',
    ].some((key) => childChanges.has(key));
    if (
      !catalog &&
      (control
        ? !baseline && (frame.type !== 'projection' || !childProjection)
        : event !== 'api-session/added' &&
          event !== 'api-session/status' &&
          !removal)
    )
      return;
    const status =
      event === 'api-session/status'
        ? nativeStatusArgs.safeParse(frame.args).data
        : undefined;
    if (event === 'api-session/status' && !status) return;
    if (removal && !nativeRemovalArgs.safeParse(frame.args).success) return;
    const terminalSeq = control
      ? nativeSettledTimingFrame.safeParse(frame).data?.seq
      : undefined;
    const ids = catalog
      ? nativeSessionList
          .parse(raw)
          .items.flatMap((row) =>
            row.origin === 'subagent' &&
            row.parentSessionId &&
            publishedRoots.has(row.parentSessionId) &&
            (mode !== 'restore-catalog' ||
              (!row.running &&
                row.projections?.kind === 'cached' &&
                jsonObject.safeParse(row.projections.values.subagentTiming).data
                  ?.active))
              ? [row.sessionId]
              : [],
          )
      : catalogSessions(endpoint, raw).filter(
          (id) => !socket.publication || !publishedRoots.has(id),
        );
    if (!ids.length || (baseline && !socket.publication)) return;
    const origins = await readDEntryEmployeeSessionOriginsWithRoots(
      {
        organizationId: native.host.organizationId,
        personId: native.host.personId,
        vmId: native.host.vmId,
      },
      ids,
    );
    const candidates = [...origins.values()].filter(
      ({ binding, rootNativeSessionId }) =>
        rootNativeSessionId !== null &&
        binding.parentNativeSessionId === rootNativeSessionId &&
        binding.workspaceId === workspaceId,
    );
    if (!candidates.length) return;
    const roots = socket.publication
      ? catalogState().publishedRoots
      : new Map(
          (
            await directory(
              context,
              signal,
              candidates.map(({ rootNativeSessionId }) => rootNativeSessionId!),
            )
          ).roots.map((root) => [root.nativeSessionId, root]),
        );
    signal.throwIfAborted();
    const children = new Map<string, AccountRoot>();
    for (const { binding } of candidates) {
      const root = roots.get(binding.parentNativeSessionId!);
      if (
        !root ||
        root.threadId !== binding.threadId ||
        root.employeeInstanceId !== binding.employeeInstanceId ||
        root.nativeWorkspaceId !== binding.nativeWorkspaceId
      )
        continue;
      if (event === 'api-session/added') {
        const summary =
          Array.isArray(frame.args) && jsonObject.parse(frame.args[0]);
        if (
          !summary ||
          summary.origin !== 'subagent' ||
          summary.parentSessionId !== root.nativeSessionId
        )
          continue;
      }
      children.set(binding.nativeSessionId, root);
    }
    if (!children.size) return;

    const render = (
      list: unknown,
      removed: readonly string[],
      allowed = children,
    ) => {
      const values: JsonValue[] = [];
      for (const row of nativeSessionList.parse(list).items) {
        const root = allowed.get(row.sessionId);
        if (
          !root ||
          row.origin !== 'subagent' ||
          row.parentSessionId !== root.nativeSessionId
        )
          continue;
        const activity = subagentActivityRow(row, row.parentSessionId);
        const projection = activity.projections;
        if (
          terminalSeq !== undefined &&
          (projection?.kind !== 'sequenced' || projection.asOfSeq < terminalSeq)
        )
          continue;
        if (!control || mode === 'terminal-summary') {
          values.push({
            type: 'emit',
            event: 'api-session/added',
            args: [activity],
          });
          if (event === 'api-session/status' && row.agentAvailable)
            values.push({
              type: 'emit',
              event,
              args: [row.sessionId, row.running],
            });
        } else if (projection?.kind === 'sequenced') {
          const { asOfSeq, values: projected } = projection;
          // On a terminal edge send usage and timing from the same native
          // cut, including when the earlier usage delta missed this mux.
          const changes = Object.entries(projected)
            .filter(
              ([key]) =>
                baseline || terminalSeq !== undefined || childChanges.has(key),
            )
            .map(([key, val]) => ({ key, val }));
          if (changes.length)
            values.push({
              type: 'projection',
              sessionId: row.sessionId,
              seq: asOfSeq,
              changes,
            });
        }
      }
      if (removal && removed.length && allowed.has(removed[0]!))
        values.push({ type: 'emit', event, args: [removed[0]!] });
      return values.map((value) =>
        JSON.stringify({ type: 'item', streamId, value }),
      );
    };
    if (socket.publication) {
      if (!socket.sendPinned) throw denied();
      const entries = [...children];
      // Keep native events inside the mux's existing 64-frame batch.
      // A child opening snapshot contributes at most three deltas after
      // the original control baseline. Status emits a summary and a delta.
      const batchSize = baseline
        ? 21
        : event === 'api-session/status'
          ? 32
          : 64;
      for (let offset = 0; offset < entries.length; offset += batchSize) {
        const batch = new Map(entries.slice(offset, offset + batchSize));
        const sourceChildren = new Map<AccountRoot, string[]>();
        for (const [id, root] of batch) {
          const siblings = sourceChildren.get(root) ?? [];
          siblings.push(id);
          sourceChildren.set(root, siblings);
        }
        const sources = [...sourceChildren].map(
          ([root, directSubagentIds]) => ({
            ...rootSource(root),
            directSubagentIds,
          }),
        );
        await socket.sendPinned(
          sources,
          signal,
          async (active) => {
            const started = performance.now();
            const receipt = await scope.invokePage(
              {
                kind: 'page',
                scopeId,
                endpoint: 'allrice/subagent-publication',
                args: {
                  targets: [...batch].map(([id, root]) => [
                    id,
                    root.nativeSessionId,
                  ]),
                  ...(removal && { removal: true }),
                  ...(status?.[1] === false && { terminal: true }),
                  ...(terminalSeq !== undefined && { terminalSeq }),
                  ...(mode === 'restore-catalog' && { restoreCatalog: true }),
                },
              },
              active,
            );
            active.throwIfAborted();
            if (
              receipt.endpoint !== 'allrice/subagent-publication' ||
              receipt.attachments.length
            )
              throw denied();
            if (receipt.value === null) return;
            const issued = z
              .strictObject({
                observedMs: z
                  .int()
                  .nonnegative()
                  .max(accountPublicationClaimMaxMs),
                validForMs: z.int().positive().max(accountPublicationPinMaxMs),
                list: z.json(),
                removed: z.array(z.string().min(1)),
              })
              .parse(receipt.value);
            const frames = render(issued.list, issued.removed, batch);
            if (!frames.length) return;
            return {
              deadline: started + issued.observedMs + issued.validForMs,
              observedMs: issued.observedMs,
              validForMs: issued.validForMs,
              frame: frames,
            };
          },
          streamId,
          'activity',
        );
      }
      return;
    }
    const root = children.values().next().value!;
    const { value } = await scope.invokePage(
      {
        kind: 'page',
        scopeId,
        endpoint: 'session/list',
        args: { _request: {} },
      },
      signal,
    );
    const frames = render(
      value,
      removal &&
        !nativeSessionList
          .parse(value)
          .items.some(({ sessionId }) => sessionId === ids[0])
        ? ids
        : [],
    );
    if (frames.length) {
      let delivered = 0;
      await deliverSidebarChild(
        root,
        context.sessionId,
        signal,
        (checking) => socket.current(checking, { observe: true }),
        async (guard) => {
          for (; delivered < frames.length; delivered++)
            await socket.send(frames[delivered]!, guard, signal);
        },
      );
    }
  }

  async function deliverSidebarChild(
    root: AccountRoot,
    loginId: string | undefined,
    signal: AbortSignal,
    current: (signal: AbortSignal) => Promise<RequestContext>,
    send: (guard: () => void) => Promise<void>,
  ) {
    const withdrawn = denied();
    let authority:
      Awaited<ReturnType<typeof openAccountStreamAuthority>> | undefined;
    try {
      authority = await openAccountStreamAuthority(
        root,
        loginId,
        signal,
        async (active) => {
          const latest = await directory(await current(active), active, [
            root.nativeSessionId,
          ]);
          if (
            !sameActivityParent(
              root,
              latest.roots.find(
                (item) => item.nativeSessionId === root.nativeSessionId,
              ),
            )
          )
            throw withdrawn;
        },
        undefined,
        { workbenchDelivery: true },
      );
      await authority.deliver((guard) => send(guard), signal);
    } catch (error) {
      if (error !== withdrawn) throw error;
    } finally {
      await authority?.close();
    }
  }
  return { publishedCatalog, projectNativeStreamItem, publishSubagentActivity };
}
