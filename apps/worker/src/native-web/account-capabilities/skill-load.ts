import { inspectNativeSession } from '../native-session-observation.js';
import type {} from '@allrice/d-entry-principal/host';
import { accountGuestReadTransportFailed } from './guest-control.js';
import { accountEmployeeToolUnavailable } from './native-proof.js';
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
  isScheduleContentUpdate,
  isPrincipalSkill,
  nativeScheduleView,
  needsLiveSkillProof,
  projectSkillHistory,
  readSkillHistory,
  returnFileHistoryPrefix,
  scheduleArgumentMatches,
  scheduleContentFields,
  skillContentDigest as digest,
  skillHistorySource,
  skillScheduleCatalogDigest,
  type AppendSkillHistory,
  type SkillInputAdmission,
  type SkillLoadProof,
} from './skill-history.js';

type SkillLane = {
  settled: Promise<void>;
  loaded?: { assistantId: string; proof: SkillLoadProof };
};
type AgentLoads = {
  calls: Set<string | symbol>;
  skills: Map<string, SkillLane>;
};
type TurnContext = { turn: number; agents: WeakMap<Agent, AgentLoads> };
type SkillContext = {
  visible: readonly SkillLoadProof[];
  withheld: ReadonlySet<string>;
};
type SkillLookup = { cwd: string; signal: AbortSignal; scope: Agent };
const repeatMessage =
  '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。';

export type ExecuteSkillLoad = (
  run: () => Promise<ToolExecutionResult>,
) => Promise<ToolExecutionResult>;

function loadFailure(
  message: string,
  code: 'SKILL_ALREADY_LOADED' | 'SKILL_LOAD_CONTEXT' | 'SKILL_CALL_REPLAY',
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

/** A final native tool result proves the load. Only the final model
 * projection can confirm that the loaded content is still visible. */
export function installSkillLoadGuard(
  ctx: Context,
  render: typeof renderSkillContent,
  appendHistory?: AppendSkillHistory,
) {
  const turns = new WeakMap<Agent['session'], TurnContext>();
  const projectedLoads = new WeakMap<GenerateOptions, SkillContext>();
  const requests = new WeakMap<
    AbortSignal,
    SkillContext & { agent: Agent; turn: TurnContext }
  >();
  const projectedCatalogs = new WeakMap<ToolExecution, boolean>();
  const pending = new WeakMap<
    ToolExecution,
    {
      turn: TurnContext;
      lane: SkillLane;
      assistantId?: string;
      local?: SkillLoadProof;
    }
  >();
  ctx.on(
    'tools/result',
    (exec, result) => {
      if (!exec.agent) return;
      const session = exec.agent.session;
      const completed = pending.get(exec);
      pending.delete(exec);
      const replaySafe = projectedCatalogs.get(exec);
      projectedCatalogs.delete(exec);
      if (!result.isError && replaySafe !== undefined) {
        appendHistory?.(session, {
          version: 1,
          phase: 'catalog',
          callId: exec.callId,
          digest:
            exec.name === 'schedule_list' || exec.name === 'schedule_edit'
              ? skillScheduleCatalogDigest(session.id, result.content)
              : digest(result.content),
          ...(replaySafe && { replaySession: session.id }),
        });
        return;
      }
      if (exec.name !== 'skill') return;
      const loaded = ctx.get('allricePrincipal')?.skills.takeToolLoad(exec);
      if (result.isError) return;
      const value = result.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const content = digest(result.content);
      let proof = completed?.local;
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
        proof = {
          name: loaded.name,
          revision: loaded.revision,
          digest: content,
        };
      }
      if (!proof || proof.digest !== content) return;
      appendHistory?.(session, {
        version: 1,
        phase: 'load',
        callId: exec.callId,
        ...proof,
      });
      if (completed?.assistantId && turns.get(session) === completed.turn)
        completed.lane.loaded = { assistantId: completed.assistantId, proof };
    },
    { global: true },
  );
  ctx.on(
    'session/event',
    (session, event) => {
      const current = turns.get(session);
      if (event.type === 'turn/end' && current?.turn === event.data.turn)
        turns.delete(session);
      else if (event.type === 'turn/start' && current?.turn !== event.data.turn)
        turns.set(session, { turn: event.data.turn, agents: new WeakMap() });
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
      const page =
        exec.name === 'schedule_list' &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        'items' in value &&
        Array.isArray(value.items)
          ? { result: value, items: value.items }
          : undefined;
      const rows = page?.items ?? (Array.isArray(value) ? value : undefined);
      let replaySafe =
        exec.name === 'schedule_list' &&
        emptyScheduleListArguments(exec.arguments) &&
        rows !== undefined &&
        rows.every(nativeScheduleView);
      if (!(rows ? rows.some(nativeScheduleView) : nativeScheduleView(value))) {
        projectedCatalogs.set(exec, replaySafe);
        return value;
      }
      const history = readSkillHistory(
        agent.session.snapshotEvents(),
        agent.id,
      );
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
            isScheduleContentUpdate(exec.name, args) &&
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
      const projected = page
        ? { ...page.result, items: page.items.map(project) }
        : rows
          ? rows.map(project)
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
      const history = readSkillHistory(
        agent.session.snapshotEvents(),
        agent.id,
      );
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
                  (await inspectNativeSession(ctx, parent, signal))?.events;
                return events ? readSkillHistory(events, parent) : undefined;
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
      source: { name: string; revision: string; returnFileProofId?: string },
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
    observeContext(
      request: GenerateOptions,
      signal?: AbortSignal,
      hideLoads = false,
    ) {
      if (!signal) return;
      requests.delete(signal);
      if (!request.sessionId || request.purpose) return;
      const projection = projectedLoads.get(request);
      const agent = ctx.get('agents')?.get(request.sessionId);
      const turn = agent && turns.get(agent.session);
      if (!projection || !agent || !turn) return;
      requests.set(signal, {
        agent,
        turn,
        visible: hideLoads ? [] : projection.visible,
        withheld: projection.withheld,
      });
    },
    async prepareHistory(
      request: GenerateOptions,
      signal: AbortSignal,
      readAdmittedInputs?: () => Promise<SkillInputAdmission | undefined>,
      readReturnFiles?: (ids: readonly string[]) => Promise<readonly string[]>,
    ): Promise<{
      request: GenerateOptions;
      fence?: string;
      returnFileProofIds?: string[];
    }> {
      const id = request.sessionId as SessionId | undefined;
      if (!id) return { request };
      const agent = ctx.get('agents')?.get(id);
      const session = agent?.session;
      const inspected = session
        ? undefined
        : await inspectNativeSession(ctx, id, signal);
      const events = session?.snapshotEvents() ?? inspected?.events;
      if (!events) throw Error('Native skill history is unavailable');
      const origin = (session?.header ?? inspected?.meta)?.origin;
      const history = readSkillHistory(
        events,
        id,
        origin === 'subagent'
          ? (session?.inheritedEventCount ?? inspected?.inheritedEventCount)
          : undefined,
      );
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
      const readOptions =
        origin === 'subagent' && admittedInputs?.independentOfHuman
          ? { allowRetiredScope: true }
          : undefined;
      const live =
        needsProof && agent
          ? await principal
              ?.readCurrent(agent, signal, readOptions)
              .catch((error: unknown) => {
                signal.throwIfAborted();
                if (!accountGuestReadTransportFailed(error)) throw error;
                return principal.readCurrent(agent, signal, readOptions);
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
      const returnFileIds =
        !readReturnFiles || request.purpose === 'session-title'
          ? []
          : [...history.inherited]
              .flatMap((source) =>
                source.startsWith(returnFileHistoryPrefix)
                  ? [source.slice(returnFileHistoryPrefix.length)]
                  : [],
              )
              .slice(-512);
      if (returnFileIds.length && readReturnFiles)
        for (const id of await readReturnFiles(returnFileIds))
          allowed.add(returnFileHistoryPrefix + id);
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
      projectedLoads.delete(request);
      if (
        !request.purpose &&
        (projection.skillLoads.size || projection.withheldSkills.size)
      )
        projectedLoads.set(projection.request, {
          visible: [...projection.skillLoads.values()],
          withheld: projection.withheldSkills,
        });
      return {
        request: projection.request,
        returnFileProofIds: returnFileIds.filter((id) =>
          projection.sources.has(returnFileHistoryPrefix + id),
        ),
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
      onDenied?: () => void,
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
      const offered =
        request?.agent === agent && request.turn === current
          ? request
          : undefined;
      const sameContext = () => turns.get(agent.session) === current;
      const loads = current.agents.get(agent) ?? {
        calls: new Set<string | symbol>(),
        skills: new Map<string, SkillLane>(),
      };
      current.agents.set(agent, loads);
      const call =
        assistantId && !exec.parent
          ? JSON.stringify([assistantId, exec.callId])
          : exec.token;
      invocation.throwIfAborted();
      if (loads.calls.has(call))
        return loadFailure('该次技能调用已处理。', 'SKILL_CALL_REPLAY');
      loads.calls.add(call);

      const key = name.trim().toLowerCase();
      const lane = loads.skills.get(key) ?? { settled: Promise.resolve() };
      loads.skills.set(key, lane);
      const previous = lane.settled;
      let release!: () => void;
      lane.settled = new Promise<void>((done) => {
        release = done;
      });
      let repeatedManagedRevision: string | undefined;
      try {
        await previous;
        if (!sameContext()) return invalid();
        invocation.throwIfAborted();
        if (offered?.withheld.has(name)) {
          onDenied?.();
          throw Error(accountEmployeeToolUnavailable);
        }
        const result = await authorize((next) =>
          executeCurrent(agent, current, next),
        );
        if (
          !repeatedManagedRevision ||
          !result.isError ||
          result.error.info?.code !== 'SKILL_ALREADY_LOADED'
        )
          return result;
        // The outer authority check may have awaited a binding or capability
        // read. The principal treats a repeat as an error and does not recheck it.
        const live = await ctx
          .get('allricePrincipal')
          ?.skills.readCurrent(agent, invocation);
        invocation.throwIfAborted();
        if (
          !sameContext() ||
          !live ||
          live.changed.aborted ||
          !live.entries.some(
            (entry) =>
              entry.name === name &&
              entry.modelInvocable &&
              entry.revision === repeatedManagedRevision,
          )
        )
          return loadFailure(
            '技能版本或授权已变化，请核对当前技能目录后重新加载。',
            'SKILL_LOAD_CONTEXT',
          );
        return result;
      } finally {
        release();
      }

      async function executeCurrent(
        agent: Agent,
        current: TurnContext,
        next: () => Promise<ToolExecutionResult>,
      ): Promise<ToolExecutionResult> {
        const { signal } = exec;
        signal.throwIfAborted();
        if (!sameContext()) return invalid();
        const skills = ctx.get('skills');
        const workingDirectory = ctx.get('workingDirectory');
        const principal = ctx.get('allricePrincipal')?.skills;
        const prior =
          offered && !exec.parent
            ? offered.visible.filter((proof) => proof.name === name)
            : [];
        if (
          !exec.parent &&
          assistantId &&
          lane.loaded?.assistantId === assistantId
        )
          prior.push(lane.loaded.proof);

        let lookup: SkillLookup | undefined;
        if (skills && workingDirectory && prior.length) {
          lookup = {
            cwd: await workingDirectory.ensure(agent, signal),
            signal,
            scope: agent,
          };
          const catalog = await skills.snapshot(lookup);
          const winner = catalog.complete
            ? catalog.skills.find((candidate) => candidate.name === name)
            : undefined;
          if (winner?.invocation.modelInvocable) {
            const managed = isPrincipalSkill(winner);
            const revision = managed
              ? principal?.observedSkillRevision(name)
              : await localRevision(lookup);
            signal.throwIfAborted();
            if (!sameContext()) return invalid();
            if (
              !principal?.skillDiscoveryChanged() &&
              prior.some(
                (proof) =>
                  proof.name === name &&
                  proof.local === (managed ? undefined : true) &&
                  proof.revision === revision,
              )
            ) {
              if (managed) repeatedManagedRevision = revision;
              return loadFailure(repeatMessage, 'SKILL_ALREADY_LOADED');
            }
          }
        }

        const result = await next();
        if (result.isError || !sameContext() || signal.aborted) return result;
        const value = result.value;
        if (!value || typeof value !== 'object' || Array.isArray(value))
          return result;
        const completed = {
          turn: current,
          lane,
          assistantId: exec.parent ? undefined : assistantId,
        };
        if (isPrincipalSkill(value)) {
          // The final result listener consumes the principal's native load proof.
          pending.set(exec, completed);
        } else if (skills && workingDirectory) {
          lookup ??= {
            cwd: await workingDirectory.ensure(agent, signal),
            signal,
            scope: agent,
          };
          const revision = await localRevision(lookup, result.content);
          if (revision && sameContext())
            pending.set(exec, {
              ...completed,
              local: {
                name,
                revision,
                local: true,
                digest: digest(result.content),
              },
            });
        }
        return result;

        async function localRevision(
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
            return 'sha256:' + digest(definition);
          } catch {
            signal.throwIfAborted();
            // A provider without a verifiable revision can still load normally.
            return;
          }
        }
      }
    },
  };
}
