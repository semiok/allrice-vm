import type {} from '@allrice/d-entry-principal/host';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { renderSkillContent } from '@deepseek-ai/dsh-skill';
import type {
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionResult,
  ToolExecutionSuccess,
} from '@deepseek-ai/dsh-tools';
import {
  coversStoredSkill,
  emptyScheduleListArguments,
  isPrincipalSkill,
  nativeScheduleView,
  needsLiveSkillProof,
  projectSkillHistory,
  readSkillHistory,
  scheduleArgumentMatches,
  scheduleContentFields,
  skillContentDigest as digest,
  skillHistorySource,
  type AppendSkillHistory,
  type SkillInputAdmission,
} from './skill-history.js';

type CommittedLoad = {
  revision: string;
  managed: boolean;
  content: string;
  messageId: string;
};
type TurnContext = {
  pending: Map<
    string,
    { name: string; proof?: Omit<CommittedLoad, 'messageId'> }
  >;
  committed: Map<string, CommittedLoad>;
};
type SkillLookup = { cwd: string; signal: AbortSignal; scope: Agent };
const newTurnContext = (): TurnContext => ({
  pending: new Map(),
  committed: new Map(),
});
const repeatMessage =
  '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。';

/** The native result proves a successful load. The final model projection
 * proves that its content was still supplied in this turn. */
export function installSkillLoadGuard(
  ctx: Context,
  render: typeof renderSkillContent,
  appendHistory?: AppendSkillHistory,
) {
  const turns = new WeakMap<Agent['session'], TurnContext>();
  const requests = new WeakMap<AbortSignal, GenerateOptions>();
  const projectedCatalogs = new WeakMap<ToolExecution, boolean>();
  ctx.on(
    'tools/result',
    (exec, result) => {
      if (!exec.agent || result.isError) return;
      const replaySafe = projectedCatalogs.get(exec);
      if (replaySafe !== undefined) {
        projectedCatalogs.delete(exec);
        appendHistory?.(exec.agent.session, {
          version: 1,
          phase: 'catalog',
          callId: exec.callId,
          digest: digest(result.content),
          ...(replaySafe && { replaySession: exec.agent.session.id }),
        });
        return;
      }
      if (exec.name !== 'skill') return;
      const loaded = ctx.get('allricePrincipal')?.skills.takeToolLoad(exec);
      const value = result.value;
      if (
        !loaded ||
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        !isPrincipalSkill(value)
      )
        return;
      const expected = render({
        name: loaded.name,
        provider: value.provider,
        resourceBase: value.resourceBase,
        content: loaded.content,
      });
      if (
        result.content.length !== 1 ||
        result.content[0]?.type !== 'text' ||
        result.content[0].text !== expected
      )
        return;
      const content = digest(result.content);
      const session = exec.agent.session;
      // rc.2 normalizes around-dispatch results through the native schema. Use
      // its final-result event and pair the receipt with the committed body.
      appendHistory?.(session, {
        version: 1,
        phase: 'load',
        callId: exec.callId,
        name: loaded.name,
        revision: loaded.revision,
        digest: content,
      });
      const pending = turns.get(session)?.pending.get(exec.callId);
      if (pending?.name === loaded.name)
        pending.proof = { revision: loaded.revision, managed: true, content };
    },
    { global: true },
  );
  ctx.on(
    'session/event',
    (session, event) => {
      const current = turns.get(session);
      if (event.type === 'turn/end') {
        turns.delete(session);
      } else if (
        event.type === 'turn/start' ||
        (current &&
          (event.type === 'compaction/start' ||
            event.type === 'compaction/end' ||
            event.type === 'compaction/prune' ||
            (event.type === 'user/message' &&
              ['user', 'user-question-reply'].includes(
                event.data.source.kind,
              ))))
      ) {
        turns.set(session, newTurnContext());
      } else if (current && event.type === 'tool/result') {
        const { message } = event.data;
        const pending = current.pending.get(message.toolCallId);
        if (!pending) return;
        current.pending.delete(message.toolCallId);
        if (
          !message.isError &&
          pending.proof?.content === digest(message.content)
        )
          current.committed.set(pending.name, {
            ...pending.proof,
            messageId: message.id,
          });
      }
    },
    { global: true },
  );
  return {
    projectScheduleCatalog(
      exec: ToolDispatchExecution,
      agent: Agent,
      assistantId: string | undefined,
      value: ToolExecutionSuccess['value'],
    ) {
      let replaySafe =
        exec.name === 'schedule_list' &&
        emptyScheduleListArguments(exec.arguments) &&
        Array.isArray(value) &&
        value.every(nativeScheduleView);
      if (
        !(Array.isArray(value)
          ? value.some(nativeScheduleView)
          : nativeScheduleView(value))
      ) {
        projectedCatalogs.set(exec, replaySafe);
        return value;
      }
      const history = readSkillHistory(agent.session.snapshotEvents());
      const current = assistantId
        ? history.byMessage.get(assistantId)
        : undefined;
      const args = exec.arguments as Record<string, unknown> | undefined;
      function project(row: ToolExecutionSuccess['value']) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
        const view = nativeScheduleView(row);
        if (!view) return row;
        const stored = history.schedules.get(view.id);
        const safe = { ...row };
        for (const field of scheduleContentFields) {
          if (
            assistantId &&
            exec.name === 'schedule_update' &&
            args?.id === view.id &&
            scheduleArgumentMatches(args?.[field], view[field])
          )
            continue;
          if (coversStoredSkill(current, stored?.[field], view[field])) {
            if (stored?.[field]?.sources.length) replaySafe = false;
            continue;
          }
          safe[field] =
            field === 'title' ? '提醒' : '当前上下文无法核对提醒正文的授权。';
        }
        return safe;
      }
      const projected = Array.isArray(value)
        ? value.map(project)
        : project(value);
      projectedCatalogs.set(exec, replaySafe);
      return projected;
    },
    async projectAgentLabels(
      exec: ToolDispatchExecution,
      agent: Agent,
      assistantId: string | undefined,
      rows: ToolExecutionSuccess['value'][],
      signal: AbortSignal,
    ) {
      const history = readSkillHistory(agent.session.snapshotEvents());
      const current = assistantId
        ? history.byMessage.get(assistantId)
        : undefined;
      const parents = new Map<
        SessionId,
        Promise<ReturnType<typeof readSkillHistory> | undefined>
      >();
      const projected = await Promise.all(
        rows.map(async (row) => {
          if (
            !row ||
            typeof row !== 'object' ||
            !('kind' in row) ||
            row.kind !== 'child' ||
            !('id' in row) ||
            typeof row.id !== 'string' ||
            !('label' in row) ||
            typeof row.label !== 'string'
          )
            return row;
          const parent =
            'parent' in row && typeof row.parent === 'string'
              ? (row.parent as SessionId)
              : agent.id;
          let catalog = history;
          if (parent !== agent.id) {
            const reading =
              parents.get(parent) ??
              (async () => {
                const events =
                  ctx.get('agents')?.get(parent)?.session.snapshotEvents() ??
                  (await ctx.get('sessionController')?.inspect(parent, signal))
                    ?.events;
                return events ? readSkillHistory(events) : undefined;
              })().catch(() => {
                signal.throwIfAborted();
                return undefined;
              });
            parents.set(parent, reading);
            const observed = await reading;
            if (!observed) return { ...row, label: '子智能体' };
            catalog = observed;
          }
          return coversStoredSkill(
            current,
            catalog.labels.get(row.id),
            row.label,
          )
            ? row
            : { ...row, label: '子智能体' };
        }),
      );
      signal.throwIfAborted();
      projectedCatalogs.set(exec, false);
      return projected;
    },
    recordSkillResource(
      session: Agent['session'],
      callId: string,
      source: { name: string; revision: string },
      content: unknown,
    ) {
      appendHistory?.(session, {
        version: 1,
        phase: 'resource',
        callId,
        ...source,
        digest: digest(content),
      });
    },
    observeContext(request: GenerateOptions, signal?: AbortSignal) {
      if (signal && request.sessionId && !request.purpose)
        requests.set(signal, request);
    },
    async prepareHistory(
      request: GenerateOptions,
      signal: AbortSignal,
      readAdmittedInputs?: () => Promise<SkillInputAdmission | undefined>,
    ) {
      const id = request.sessionId as SessionId | undefined;
      if (!id) return { request };
      const agent = ctx.get('agents')?.get(id);
      const session = agent?.session;
      const events =
        session?.snapshotEvents() ??
        (await ctx.get('sessionController')?.inspect(id, signal))?.events;
      if (!events) throw Error('Native skill history is unavailable');
      const history = readSkillHistory(events, id);
      const allowed = new Set<string>();
      const principal = ctx.get('allricePrincipal')?.skills;
      const needsProof =
        request.purpose !== 'session-title' &&
        needsLiveSkillProof(request, history);
      const admittedInputs =
        request.purpose !== 'session-title' &&
        (needsProof || history.inherited.size > 0)
          ? await readAdmittedInputs?.()
          : undefined;
      const live =
        needsProof && agent && !admittedInputs?.independentOfHuman
          ? await principal?.readCurrent(agent, signal)
          : undefined;
      // The Owner proves the current native input. The Host reauthorizes its
      // receipt or inherited grant before the request can reach the provider.
      if (needsProof && !live && !admittedInputs?.independentOfHuman)
        throw Error('暂时无法核对技能授权，请稍后继续对话。');
      signal.throwIfAborted();
      for (const entry of live?.entries ?? []) {
        if (entry.modelInvocable)
          allowed.add(skillHistorySource(entry.name, entry.revision, 'model'));
        if (entry.userInvocable)
          allowed.add(skillHistorySource(entry.name, entry.revision, 'user'));
      }
      const projection = projectSkillHistory(
        request,
        history,
        allowed,
        session && appendHistory
          ? (proof) => appendHistory(session, proof)
          : undefined,
        admittedInputs,
      );
      const usesMaterialPack = live?.entries.some(
        (entry) =>
          entry.materialPack &&
          (projection.sources.has(
            skillHistorySource(entry.name, entry.revision, 'model'),
          ) ||
            projection.sources.has(
              skillHistorySource(entry.name, entry.revision, 'user'),
            )),
      );
      // Catalog notifications invalidate a local snapshot, including on
      // unrelated employee changes. The Host authorizes actual provider
      // writes against the scoped fence, under the same transaction.
      live?.changed.throwIfAborted();
      return {
        request: projection.request,
        ...(projection.sources.size &&
          live && {
            fence: usesMaterialPack ? `${live.fence}:pack` : live.fence,
          }),
      };
    },
    /** Called only inside the employee tool guard, with live scoped authority. */
    async execute(
      exec: ToolDispatchExecution,
      invocation: AbortSignal,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult> {
      const { agent, arguments: args, signal } = exec;
      const request = requests.get(invocation);
      if (
        !agent ||
        exec.parent ||
        request?.sessionId !== agent.id ||
        !args ||
        typeof args !== 'object' ||
        !('name' in args) ||
        typeof args.name !== 'string'
      )
        return next();
      const { name } = args;
      let current = turns.get(agent.session);
      if (!current) {
        if (agent.status !== 'running') return next();
        current = newTurnContext();
        turns.set(agent.session, current);
      }
      const skills = ctx.get('skills');
      const workingDirectory = ctx.get('workingDirectory');
      if (!skills || !workingDirectory) return next();
      const sameContext = () => turns.get(agent.session) === current;
      const original = current.committed.get(name);
      const visible =
        original &&
        request.messages.find(
          (message) =>
            message.role === 'tool' && message.id === original.messageId,
        );
      let lookup: SkillLookup | undefined;
      if (original && visible && digest(visible.content) === original.content) {
        lookup = {
          cwd: await workingDirectory.ensure(agent, signal),
          signal,
          scope: agent,
        };
        const winner = (await skills.list(lookup)).find(
          (candidate) => candidate.name === name,
        );
        const revision =
          winner?.invocation.modelInvocable &&
          (original.managed
            ? isPrincipalSkill(winner) &&
              ctx.get('allricePrincipal')?.skills.observedModelRevision(name)
            : !isPrincipalSkill(winner) && (await localRevision(name, lookup)));
        signal.throwIfAborted();
        if (sameContext() && revision === original.revision)
          return {
            isError: true,
            error: {
              message: repeatMessage,
              info: {
                name: 'SkillAlreadyLoaded',
                code: 'SKILL_ALREADY_LOADED',
              },
            },
            content: [{ type: 'text', text: repeatMessage }],
          };
        current.committed.delete(name);
      }
      const result = await next();
      if (result.isError || !sameContext()) return result;
      const value = result.value;
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return result;
      if (isPrincipalSkill(value)) {
        // The final result listener pairs the principal provider's receipt
        // with this call. The guard needs no second body read.
        current.pending.set(exec.callId, { name });
      } else {
        lookup ??= {
          cwd: await workingDirectory.ensure(agent, signal),
          signal,
          scope: agent,
        };
        const revision = await localRevision(name, lookup, result.content);
        if (revision && sameContext())
          current.pending.set(exec.callId, {
            name,
            proof: {
              revision,
              managed: false,
              content: digest(result.content),
            },
          });
      }
      return result;

      async function localRevision(
        name: string,
        lookup: SkillLookup,
        content?: ContentBlock[],
      ) {
        try {
          const definition = await skills!.get(name, lookup);
          if (
            !definition?.invocation.modelInvocable ||
            isPrincipalSkill(definition)
          )
            return;
          if (
            content &&
            digest(content) !==
              digest([{ type: 'text', text: render(definition) }])
          )
            return;
          return digest(definition);
        } catch {
          signal.throwIfAborted();
          // Native provider metadata can be opaque. Leave the tool usable.
          return;
        }
      }
    },
  };
}
