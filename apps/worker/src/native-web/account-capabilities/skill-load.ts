import type {} from '@allrice/d-entry-principal/host';
import { accountGuestReadTransportFailed } from './guest-control.js';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { renderSkillContent } from '@deepseek-ai/dsh-skill';
import type {
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionFailure,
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
type SkillAttempts = {
  settled: Promise<void>;
  calls: Set<string | symbol>;
  attemptCount: number;
  failed: Map<string | symbol, ToolExecutionFailure>;
  revision?: string;
  loaded?: { assistantId: string; managed: boolean; revision: string };
};
type AgentAttempts = {
  stopped?: string;
  skills: Map<string, SkillAttempts>;
};
type LoadProof = Omit<CommittedLoad, 'messageId'>;
type PendingLoad = {
  name: string;
  execution: ToolExecution;
  batch?: { assistantId: string; lane: SkillAttempts };
  localProof?: LoadProof;
  proof?: LoadProof;
};
type TurnContext = {
  turn: number;
  pending: Map<string, PendingLoad>;
  committed: Map<string, CommittedLoad>;
  attempts: WeakMap<Agent, AgentAttempts>;
};
type SkillLookup = { cwd: string; signal: AbortSignal; scope: Agent };
const newTurnContext = (turn: number): TurnContext => ({
  turn,
  pending: new Map(),
  committed: new Map(),
  attempts: new WeakMap(),
});
const repeatMessage =
  '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。';
const stoppedMessage =
  '同一技能已连续两次加载失败，本轮已停止。请核对当前技能目录后再继续。';
const budgetMessage =
  '同一技能本轮已尝试加载三次，本轮已停止。请核对当前技能目录后再继续。';
const attemptLimit = 3;

export type ExecuteSkillLoad = (
  run: () => Promise<ToolExecutionResult>,
) => Promise<ToolExecutionResult>;

function loadFailure(
  message: string,
  code:
    | 'SKILL_ALREADY_LOADED'
    | 'SKILL_LOAD_LIMIT'
    | 'SKILL_LOAD_CONTEXT'
    | 'SKILL_CALL_REPLAY',
): ToolExecutionResult {
  return {
    isError: true,
    error: {
      message,
      info: {
        name:
          code === 'SKILL_ALREADY_LOADED'
            ? 'SkillAlreadyLoaded'
            : 'SkillLoadError',
        code,
      },
    },
    content: [{ type: 'text', text: message }],
  };
}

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
      if (!exec.agent) return;
      const session = exec.agent.session;
      const current = turns.get(session);
      const candidate = current?.pending.get(exec.callId);
      const pending = candidate?.execution === exec ? candidate : undefined;
      if (result.isError) {
        if (pending) current?.pending.delete(exec.callId);
        return;
      }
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
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const content = digest(result.content);
      // rc.2 normalizes around-dispatch results through the native schema. Use
      // the final result after post-dispatch authorization and presentation.
      let proof: LoadProof | undefined;
      if (isPrincipalSkill(value)) {
        if (!loaded) return;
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
        appendHistory?.(session, {
          version: 1,
          phase: 'load',
          callId: exec.callId,
          name: loaded.name,
          revision: loaded.revision,
          digest: content,
        });
        if (pending?.name === loaded.name)
          proof = { revision: loaded.revision, managed: true, content };
      } else if (pending?.localProof?.content === content) {
        proof = pending.localProof;
      }
      if (!pending || !proof) return;
      pending.proof = proof;
      const batch = pending.batch;
      if (batch?.lane.revision === proof.revision)
        batch.lane.loaded = {
          assistantId: batch.assistantId,
          managed: proof.managed,
          revision: proof.revision,
        };
    },
    { global: true },
  );
  ctx.on(
    'session/event',
    (session, event) => {
      const current = turns.get(session);
      if (event.type === 'turn/end') {
        if (current?.turn === event.data.turn) turns.delete(session);
      } else if (event.type === 'turn/start') {
        if (current?.turn !== event.data.turn)
          turns.set(session, newTurnContext(event.data.turn));
      } else if (
        current &&
        (event.type === 'compaction/start' ||
          event.type === 'compaction/end' ||
          event.type === 'compaction/prune' ||
          (event.type === 'user/message' &&
            ['user', 'user-question-reply'].includes(event.data.source.kind)))
      ) {
        current.pending.clear();
        if (event.type === 'user/message') current.committed.clear();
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
      rejected?: true,
    ) {
      appendHistory?.(session, {
        version: 1,
        phase: 'resource',
        callId,
        ...source,
        digest: digest(content),
        ...(rejected && { rejected }),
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
        needsProof && agent
          ? await principal
              ?.readCurrent(agent, signal)
              .catch((error: unknown) => {
                signal.throwIfAborted();
                if (!accountGuestReadTransportFailed(error)) throw error;
                return principal.readCurrent(agent, signal);
              })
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
      // The Host pins the recipient's observed catalog through the first
      // provider write and protected response delivery.
      live?.changed.throwIfAborted();
      return {
        request: projection.request,
        ...(projection.sources.size &&
          live && {
            fence: usesMaterialPack ? `${live.fence}:pack` : live.fence,
          }),
      };
    },
    /** Serialize the employee authority read and load by native Agent and skill,
     * including calls that fail before reaching the loader. */
    async execute(
      exec: ToolDispatchExecution,
      invocation: AbortSignal,
      assistantId: string | undefined,
      authorize: (load: ExecuteSkillLoad) => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult> {
      const { agent: routed, arguments: args } = exec;
      const request = requests.get(invocation);
      const invalid = () =>
        loadFailure(
          '当前无法确认技能加载所属的运行轮次。',
          'SKILL_LOAD_CONTEXT',
        );
      if (
        !routed ||
        !args ||
        typeof args !== 'object' ||
        !('name' in args) ||
        typeof args.name !== 'string'
      )
        return invalid();
      const agents = ctx.get('agents');
      const agent = agents ? agents.get(routed.id) : routed;
      if (!agent || agent.session !== routed.session) return invalid();
      const { name } = args;
      const current = turns.get(agent.session);
      if (!current) return invalid();
      const sameContext = () => turns.get(agent.session) === current;
      const key = name.trim().toLowerCase();
      const attempts: AgentAttempts = current.attempts.get(agent) ?? {
        skills: new Map(),
      };
      current.attempts.set(agent, attempts);
      const lane = attempts.skills.get(key) ?? {
        settled: Promise.resolve(),
        calls: new Set<string | symbol>(),
        attemptCount: 0,
        failed: new Map<string | symbol, ToolExecutionFailure>(),
      };
      attempts.skills.set(key, lane);
      const priorLoad = () => {
        const original =
          request?.sessionId === agent.id && !exec.parent
            ? current.committed.get(name)
            : undefined;
        const visible =
          original &&
          request?.messages.find(
            (message) =>
              message.role === 'tool' && message.id === original.messageId,
          );
        if (original && visible && digest(visible.content) === original.content)
          return original;
        if (assistantId && lane.loaded?.assistantId === assistantId)
          return lane.loaded;
      };
      const previous = lane.settled;
      let release!: () => void;
      lane.settled = new Promise<void>((done) => {
        release = done;
      });
      let repeat: ToolExecutionResult | undefined;
      try {
        await previous;
        if (!sameContext()) return invalid();
        if (attempts.stopped)
          return loadFailure(attempts.stopped, 'SKILL_LOAD_LIMIT');
        invocation.throwIfAborted();
        const call =
          assistantId && !exec.parent
            ? JSON.stringify([assistantId, exec.callId])
            : exec.token;
        if (lane.calls.has(call))
          return (
            lane.failed.get(call) ??
            loadFailure('该次技能调用已处理。', 'SKILL_CALL_REPLAY')
          );
        // At the limit, only a potential hit can enter the authority read.
        if (lane.attemptCount >= attemptLimit && !priorLoad())
          return stopTurn(agent, budgetMessage);
        lane.calls.add(call);
        let result: ToolExecutionResult | undefined;
        try {
          result = await authorize((next) =>
            executeCurrent(agent, current, call, next),
          );
          return result;
        } finally {
          // The authorized path also checks authority on its way out.
          if (!result || result !== repeat) {
            if (lane.attemptCount < attemptLimit) lane.attemptCount++;
            else if (sameContext() && !attempts.stopped && !invocation.aborted)
              stopTurn(agent, budgetMessage);
          }
        }
      } finally {
        release();
      }

      function stopTurn(agent: Agent, message: string) {
        attempts.stopped = message;
        agent.cancel(
          { kind: 'hook', reason: 'SKILL_LOAD_LIMIT' },
          { keepInbox: true },
        );
        return loadFailure(message, 'SKILL_LOAD_LIMIT');
      }

      async function executeCurrent(
        agent: Agent,
        current: TurnContext,
        call: string | symbol,
        next: () => Promise<ToolExecutionResult>,
      ): Promise<ToolExecutionResult> {
        const { signal } = exec;
        signal.throwIfAborted();
        if (!sameContext()) return invalid();
        if (attempts.stopped)
          return loadFailure(attempts.stopped, 'SKILL_LOAD_LIMIT');
        const skills = ctx.get('skills');
        const workingDirectory = ctx.get('workingDirectory');
        const principal = ctx.get('allricePrincipal')?.skills;
        const confirmRevision = (revision: string) => {
          if (lane.revision !== revision) {
            lane.failed.clear();
            lane.loaded = undefined;
            lane.revision = revision;
          }
        };
        let lookup: SkillLookup | undefined;
        const prior = priorLoad();
        if (skills && workingDirectory && prior) {
          lookup = {
            cwd: await workingDirectory.ensure(agent, signal),
            signal,
            scope: agent,
          };
          const catalog = await skills.snapshot(lookup);
          const winner = catalog.complete
            ? catalog.skills.find((candidate) => candidate.name === name)
            : undefined;
          const revision =
            winner?.invocation.modelInvocable &&
            (prior.managed
              ? isPrincipalSkill(winner) &&
                principal?.observedSkillRevision(name)
              : !isPrincipalSkill(winner) &&
                (await localRevision(name, lookup)));
          signal.throwIfAborted();
          if (!sameContext()) return invalid();
          if (attempts.stopped)
            return loadFailure(attempts.stopped, 'SKILL_LOAD_LIMIT');
          if (revision === prior.revision) {
            repeat = loadFailure(repeatMessage, 'SKILL_ALREADY_LOADED');
            return repeat;
          }
          current.committed.delete(name);
        }
        if (lane.attemptCount >= attemptLimit)
          return stopTurn(agent, budgetMessage);
        const result = await next();
        if (!sameContext() || signal.aborted) return result;
        if (result.isError) {
          if (
            !skills ||
            !workingDirectory ||
            principal?.skillDiscoveryChanged()
          )
            return result;
          lookup ??= {
            cwd: await workingDirectory.ensure(agent, signal),
            signal,
            scope: agent,
          };
          const catalog = await skills.snapshot(lookup);
          if (
            signal.aborted ||
            !sameContext() ||
            !catalog.complete ||
            principal?.skillDiscoveryChanged()
          )
            return result;
          const winner = catalog.skills.find(
            (candidate) => candidate.name === name,
          );
          // A complete current catalog can prove a missing or non-invocable
          // name. Load/transport failures for a still-available skill cannot.
          if (winner?.invocation.modelInvocable) {
            if (lane.failed.size) confirmRevision('invocable');
            return result;
          }
          if (winner) {
            const revision = isPrincipalSkill(winner)
              ? principal?.observedSkillRevision(name, false)
              : await localRevision(name, lookup, undefined, false);
            if (
              !revision ||
              signal.aborted ||
              !sameContext() ||
              principal?.skillDiscoveryChanged()
            )
              return result;
            confirmRevision('non-invocable:' + revision);
          } else {
            confirmRevision('missing');
          }
          lane.failed.set(call, result);
          if (lane.failed.size < 2) return result;
          return stopTurn(agent, stoppedMessage);
        }
        const value = result.value;
        if (!value || typeof value !== 'object' || Array.isArray(value))
          return result;
        const pending: PendingLoad = {
          name,
          execution: exec,
          ...(assistantId && { batch: { assistantId, lane } }),
        };
        if (isPrincipalSkill(value)) {
          // The final result listener pairs the principal provider's receipt
          // with this call. The guard needs no second body read.
          current.pending.set(exec.callId, pending);
          const revision = principal?.observedSkillRevision(name);
          if (revision) confirmRevision(revision);
        } else if (skills && workingDirectory) {
          lookup ??= {
            cwd: await workingDirectory.ensure(agent, signal),
            signal,
            scope: agent,
          };
          const revision = await localRevision(name, lookup, result.content);
          if (revision && sameContext()) {
            confirmRevision(revision);
            current.pending.set(exec.callId, {
              ...pending,
              localProof: {
                revision,
                managed: false,
                content: digest(result.content),
              },
            });
          }
        }
        return result;

        async function localRevision(
          name: string,
          lookup: SkillLookup,
          content?: ContentBlock[],
          modelInvocable = true,
        ) {
          try {
            const definition = await skills!.get(name, lookup);
            if (
              definition?.invocation.modelInvocable !== modelInvocable ||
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
      }
    },
  };
}
