import { Context } from '@deepseek-ai/cordis';
import Sessions from '@deepseek-ai/dsh-session-store';
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted';
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import Projections from '@deepseek-ai/dsh-session-projection';
import Query from '@deepseek-ai/dsh-session-query-sqlite';
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import Subagents, { finalAssistantOutput } from '@deepseek-ai/dsh-subagent';
import Fs from '@deepseek-ai/dsh-fs-local';
import WorkingDirectory from '@deepseek-ai/dsh-working-directory';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import {
  NativeSubagentSummarySchema,
  nativeChildViewLimits as limits,
} from '@allrice/contracts/native-runtime';
import { visibleNativeText } from './allrice-native-display.mjs';
import './allrice-dsh-inputs.mjs';
import './allrice-dsh-waits.mjs';

class ReadonlySessionData extends PersistedSessionData {
  async create() {
    throw Error('NATIVE_QUERY_READ_ONLY');
  }
  async open(id, options) {
    if (options.mode !== 'read') throw Error('NATIVE_QUERY_READ_ONLY');
    return super.open(id, options);
  }
}

/** Internal storage composition, not an authorization boundary. The caller must
 * resolve the approved namespace/reader before entering; no HTTP accepts paths.
 * No Agent, model, Session creation/resume, writer or search index is installed. */
export async function withNativeQueryReader(storageNamespace, read) {
  const ctx = new Context();
  try {
    for (const [plugin, config] of [
      [Sessions],
      [ReadonlySessionData],
      [Projections],
      [Fs],
      [SystemPrompt, {}],
      [WorkingDirectory],
      [TokenMeter],
      [Subagents, {}],
      [Persistence, { root: storageNamespace, compression: 'none' }],
      [Query, { path: ':memory:', openAt: 'never' }],
    ])
      await ctx.plugin(plugin, config).await();
    return await read(ctx);
  } finally {
    await ctx.fiber.dispose();
  }
}

const cut = ({ source, cursor }) => ({ source, cursor });

/** Positive evidence only, from the original child's own native event suffix. */
export async function readNativeSubagentControlReceipt(ctx, request, signal) {
  const { scope, input } = request;
  if (input.kind !== 'prompt') return null;
  const tree = await readNativeSubagentSummary(ctx, scope.nativeRootId, signal);
  if (
    !tree.descendants.some(
      (row) =>
        row.kind === 'child' &&
        row.id === input.childSessionId &&
        row.parentId === input.parentSessionId &&
        row.mode === input.mode,
    )
  )
    return null;
  const child = await ctx.sessionQuery.observeSession(input.childSessionId, {
    signal,
  });
  try {
    if (
      child.header.id !== input.childSessionId ||
      child.header.parentSession !== input.parentSessionId
    )
      return null;
    const proofs = new Map();
    for (const event of child.events.slice(child.inheritedEventCount)) {
      const messages =
        event.type === 'user/message'
          ? [event.data]
          : event.type === 'agent/inbox/spliced'
            ? event.data.inserted
            : [];
      for (const message of messages) {
        if (
          message.source?.kind === 'user' &&
          message.source.rpcId === input.requestId
        )
          proofs.set(message.id, {
            status: 'accepted',
            acceptance: { kind: 'prompt', messageId: message.id },
            source: {
              kind: 'user_rpc',
              rpcId: message.source.rpcId,
              sequence: event.seq,
            },
          });
      }
    }
    if (proofs.size > 1) throw Error('NATIVE_CONTROL_RECEIPT_CONFLICT');
    return proofs.values().next().value ?? null;
  } finally {
    child[Symbol.dispose]();
  }
}

/** Read only native facts. Prepared cuts may contain synthetic interrupted-turn
 * closers: preserve their source, never manufacture activation completion.
 * The supplied root must already be authorized by the owning Host/Worker. */
export async function readNativeSubagentSummary(
  ctx,
  rootId,
  signal,
  liveOnly = false,
) {
  const observations = new Map();
  const liveSessions = new Map();
  const observe = async (id) => {
    if (!observations.has(id)) {
      liveSessions.set(id, ctx.sessions.get(id));
      // Native observeSession selects the attached Session synchronously.
      // Refuse before calling it: a post-read source filter still does cold I/O.
      if (liveOnly && !liveSessions.get(id))
        throw Error('NATIVE_QUERY_SESSION_NOT_LIVE');
      observations.set(
        id,
        await ctx.sessionQuery.observeSession(id, { signal }),
      );
    }
    return observations.get(id);
  };
  const liveChildren = (parent, parentId, depth) => {
    const catalog = parent.projections?.values.subagentCatalog;
    if (!catalog) throw Error('NATIVE_QUERY_CATALOG_UNAVAILABLE');
    return catalog.map((entry) => ({
      ...entry,
      kind: 'child',
      parentId,
      depth,
      activity: 'running',
    }));
  };
  try {
    const root = await observe(rootId);
    if (
      root.header.id !== rootId ||
      root.header.parentSession ||
      root.header.isSeeded
    )
      throw Error('NATIVE_QUERY_ROOT_MISMATCH');
    const trusted = new Set([rootId]);
    const descendants = [];
    // A probe walks only catalogs of verified attached Sessions. Cold entries
    // remain diagnostics; their children cannot be observed without disk I/O.
    const pending = (
      liveOnly
        ? liveChildren(root, rootId, 1)
        : await ctx.subagents.listDescendants(rootId, signal)
    ).reverse();
    while (pending.length) {
      const row = pending.pop();
      signal?.throwIfAborted();
      if (liveOnly && trusted.has(row.id)) continue;
      const diagnostic = (reason) => ({
        kind: 'diagnostic',
        id: row.id,
        parentId: row.parentId,
        depth: row.depth,
        reason,
      });
      if (!trusted.has(row.parentId)) {
        descendants.push(diagnostic('parent_unverified'));
        continue;
      }
      if (row.kind === 'diagnostic') {
        descendants.push(row);
        continue;
      }
      if (!['one-shot', 'continuable'].includes(row.mode)) {
        descendants.push(diagnostic('unsupported'));
        continue;
      }
      try {
        const child = await observe(row.id);
        const parent = await observe(row.parentId);
        const values = child.projections?.values;
        const identity = values?.subagent;
        const own = child.events.slice(child.inheritedEventCount);
        const catalog = parent.projections?.values.subagentCatalog;
        if (
          child.header.id !== row.id ||
          child.header.parentSession !== row.parentId ||
          !identity ||
          identity.mode !== row.mode ||
          identity.label !== row.label ||
          !own.some(
            (e) => e.type === 'subagent/descriptor' && e.seq === identity.seq,
          ) ||
          !catalog?.some(
            (entry) =>
              entry.id === row.id &&
              entry.mode === identity.mode &&
              entry.label === identity.label &&
              entry.createdAt === child.header.createdAt,
          )
        ) {
          descendants.push(diagnostic('identity_mismatch'));
          continue;
        }
        const session = liveSessions.get(row.id);
        const agent = ctx.get('agents')?.get(row.id);
        const parentSession = liveSessions.get(row.parentId);
        const parentAgent = ctx.get('agents')?.get(row.parentId);
        const parentAvailable =
          root.source === 'live' &&
          parent.source === 'live' &&
          parentSession &&
          ctx.sessions.get(row.parentId) === parentSession &&
          ctx.get('agents') &&
          (!parentAgent || parentAgent.session === parentSession)
            ? Boolean(parentAgent)
            : undefined;
        const status =
          root.source === 'live' &&
          child.source === 'live' &&
          session &&
          ctx.sessions.get(row.id) === session &&
          agent?.session === session
            ? agent.status
            : undefined;
        // RC.4 prefixes the initial task with native sender attribution.
        // Require that exact creator and only use the child's initial input.
        const initial = own.find((e) => e.type === 'user/message')?.data;
        const sender = initial?.source;
        const task =
          sender?.kind === 'agent-message' &&
          sender.form === 'relay' &&
          sender.senderSessionId === row.parentId
            ? initial.content[1]
            : sender?.kind === 'user' && sender.rpcId === undefined
              ? initial.content[0]
              : undefined;
        const summary = {
          kind: 'child',
          id: row.id,
          parentId: row.parentId,
          depth: row.depth,
          mode: identity.mode,
          parentAvailable,
          label: identity.label,
          running:
            status === 'running' ? true : status === 'idle' ? false : null,
          title: foldSessionTitle(own)?.title,
          task: task?.type === 'text' ? task.text : undefined,
          activity: root.source === 'live' ? row.activity : 'unknown',
          observation: cut(child),
          timing: values.subagentTiming,
          usage: values.tokenUsage,
          lastReply: visibleNativeText(
            finalAssistantOutput(own)
              ?.filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('') || '',
          ),
          lastReplyTruncated: false,
        };
        summary.lastReplyTruncated = summary.lastReply.length > limits.text;
        summary.lastReply = summary.lastReply.slice(0, limits.text) || null;
        // Validate before trusting this node as a parent for any later branch.
        NativeSubagentSummarySchema.parse({
          rootId,
          root: cut(root),
          descendants: [summary],
        });
        if (liveOnly)
          pending.push(...liveChildren(child, row.id, row.depth + 1).reverse());
        descendants.push(summary);
        trusted.add(row.id);
      } catch (error) {
        signal?.throwIfAborted();
        descendants.push(
          diagnostic(
            error?.code === 'SESSION_QUERY_CORRUPT_SESSION' ||
              error?.code === 'SESSION_QUERY_SOURCE_CONFLICT'
              ? 'corrupt'
              : 'unavailable',
          ),
        );
      }
    }
    return NativeSubagentSummarySchema.parse({
      rootId,
      root: cut(root),
      descendants,
    });
  } finally {
    for (const observation of observations.values())
      observation[Symbol.dispose]();
  }
}
