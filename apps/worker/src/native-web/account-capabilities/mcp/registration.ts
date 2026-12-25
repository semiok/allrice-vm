import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type * as NativeMcp from '@deepseek-ai/dsh-mcp-client';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDispatchExecution } from '@deepseek-ai/dsh-tools';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { z as Zod } from 'zod';
import {
  registerAccountCapability,
  type CapabilityPolicy,
} from '../capability-policy.js';
import type { AccountGuestReverse } from '../guest-control.js';
import { placeMcpAttachment } from './attachment.js';
import { installAccountMcpTransport } from './call-transport.js';
import {
  accountMcpCallKey,
  accountMcpGrantMatches,
  accountMcpOperationId,
  accountMcpPath,
  accountMcpPinKey,
  accountMcpResultKey,
  accountMcpUnknownWriteResult,
  accountMcpScopeHeader,
  accountMcpWire,
  encodeMcpHeader,
  isAccountMcpTool,
  mcpArgumentsDigest,
  type AccountMcpCall,
  type AccountMcpPin,
  type AccountMcpResultRecord,
  type AccountMcpTask,
} from './wire.js';
import { scanMcpHistory, type McpModelDispatch } from './history.js';

type Mount = {
  pin: AccountMcpPin;
  tools?: readonly string[] | undefined;
  writes: readonly string[];
  scope: string;
  instance: NativeMcp.McpServerInstance;
  status: NativeMcp.McpConnectionStatusHandle;
};
type ModelAttempt = {
  executionId: string;
  attemptId: string;
  cursor: number;
  anchor: number;
};
type AgentState = {
  task: AccountMcpTask | null;
  allowed: boolean;
  mounts: Map<string, Mount>;
  uncertainWrites?: { taskId: string; apps: Set<AccountMcpPin['appKey']> };
  host?: NativeMcp.McpClientHost;
  pending?: Promise<boolean>;
};
const unavailable = () =>
  Error('应用权限暂时无法确认。请重试，或在职业技能的 MCP 服务中检查连接。');

function committedCall(
  exec: ToolDispatchExecution,
  agent: Agent,
  task: AccountMcpTask,
  z: typeof Zod,
  model: ModelAttempt | undefined,
  subagentEpoch?: string,
) {
  const events = agent.session.snapshotEvents();
  const step = events.findLast(
    (event) => event.type === 'step/start' || event.type === 'turn/end',
  );
  if (
    step?.type !== 'step/start' ||
    model?.anchor !== step.seq ||
    exec.parent ||
    exec.rootCallId !== exec.callId
  )
    return;
  const call = events.findLast(
    (event) =>
      event.type === 'tool/call' &&
      event.seq > step.seq &&
      event.data.turn === step.data.turn &&
      event.data.step === step.data.step &&
      event.data.callId === exec.callId &&
      event.data.name === exec.name,
  );
  const assistant = events.findLast(
    (event) =>
      event.type === 'assistant/message' &&
      event.seq > step.seq &&
      event.data.turn === step.data.turn &&
      event.data.step === step.data.step,
  );
  if (
    call?.type !== 'tool/call' ||
    assistant?.type !== 'assistant/message' ||
    call.seq <= assistant.seq
  )
    return;
  const blocks = assistant.data.message.content.filter(
    (block) =>
      block.type === 'tool-call' &&
      block.id === exec.callId &&
      block.name === exec.name,
  );
  const [block] = blocks;
  if (
    blocks.length !== 1 ||
    block?.type !== 'tool-call' ||
    block.arguments !== call.data.arguments ||
    !isDeepStrictEqual(JSON.parse(block.arguments), exec.arguments)
  )
    return;
  const parent =
    agent.session.header.origin === 'subagent'
      ? agent.session.header.parentSession
      : undefined;
  if ((parent && !subagentEpoch) || !task.nativeAttemptId) return;
  const sources = scanMcpHistory(events, z).sourcesForAssistant(
    assistant.data.message.id,
  );
  if (sources === 'unconfirmed') return;
  return {
    ...task,
    nativeSessionId: agent.id,
    callId: exec.callId,
    name: exec.name,
    assistantId: assistant.data.message.id,
    assistantSequence: assistant.seq,
    sequence: call.seq,
    depth: parent ? 1 : 0,
    ...(parent &&
      subagentEpoch && { parentNativeSessionId: parent, subagentEpoch }),
    turn: step.data.turn,
    stepSequence: step.seq,
    modelExecutionId: model.executionId,
    modelAttemptId: model.attemptId,
    modelCursor: model.cursor,
    argumentsDigest: mcpArgumentsDigest(exec.arguments),
    sources: [...sources],
  } satisfies AccountMcpCall;
}

export function registerAccountMcp(input: {
  ctx: Context;
  config: AccountGuestReverse & { cliPath: string };
  lifetime: AbortSignal;
  enabled: boolean;
  z: typeof Zod;
  binding(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<DEntryEmployeeSessionBinding>;
  maybeEnabled?(context: AssembleContext): boolean | undefined;
  subagentEpoch?(sessionId: string): string | undefined;
  finishAttachment?(sessionId: string, operationId: string): Promise<void>;
  recordDispatch(session: Session, data: McpModelDispatch): void;
  recordResult(session: Session, data: AccountMcpResultRecord): void;
}) {
  const { ctx, config, lifetime, z } = input;
  const wire = accountMcpWire(z);
  const endpoint = new URL(accountMcpPath, config.reverseOrigin);
  const transport = input.enabled
    ? installAccountMcpTransport(endpoint)
    : undefined;
  const states = new WeakMap<Agent, AgentState>();
  const modelAttempts = new WeakMap<Agent, ModelAttempt>();
  const acknowledgements = new WeakMap<
    Agent,
    Map<number, { proof: AccountMcpCall; mount: Mount; rawName: string }>
  >();
  const completedAssemblies = new WeakSet<object>();
  const assemblyOwners = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      task: NonNullable<AgentState['task']>;
      mounts: readonly Mount[];
    }
  >();
  const invocationOwners = new WeakMap<
    ToolDispatchExecution['token'],
    NonNullable<AgentState['task']>
  >();
  const protectedSteps = new WeakMap<AbortSignal, Agent>();
  const initializeHeaders = {
    authorization: 'Bearer ' + config.egressCapability,
    'x-allrice-account-control': config.secret,
  };
  const scopeFor = (id: string, mount?: NonNullable<Mount>['pin']) =>
    encodeMcpHeader({
      id,
      hostGeneration: config.host.generation,
      ...(mount && {
        mount: { appKey: mount.appKey, generation: mount.generation },
      }),
    });

  async function request(
    id: string,
    method: string,
    signal: AbortSignal,
    params?: object,
    mount?: Mount,
  ) {
    if (!input.enabled) return { task: null, services: [] };
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.any([lifetime, signal]),
      redirect: 'error',
      headers: {
        ...initializeHeaders,
        [accountMcpScopeHeader]: mount?.scope ?? scopeFor(id),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method, params }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 403 && method === 'allrice/catalog')
        return { task: null, services: [] };
      throw unavailable();
    }
    const reply = (await response.json()) as { result?: unknown };
    if (!reply.result) throw unavailable();
    return reply.result;
  }

  if (transport)
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type !== 'tool/result' || event.data.message.isError) return;
        const agent = ctx.agents.get(session.id);
        const sequence = event.sourceEventSeqs?.[0];
        const pending = agent && acknowledgements.get(agent);
        const exact =
          sequence === undefined ? undefined : pending?.get(sequence);
        if (!exact || exact.proof.callId !== event.data.message.toolCallId)
          return;
        pending!.delete(exact.proof.sequence);
        void ctx.sessions
          .flush(session)
          .then((flushed) =>
            flushed
              ? request(
                  session.id,
                  'allrice/ack',
                  AbortSignal.timeout(2_000),
                  {
                    name: exact.rawName,
                    _meta: { [accountMcpCallKey]: exact.proof },
                  },
                  exact.mount,
                )
              : undefined,
          )
          .catch(() => {
            // The original receipt remains available for the exact call.
          });
      },
      { global: true },
    );

  async function catalog(
    id: string,
    signal: AbortSignal,
    history?: readonly AccountMcpPin[],
  ) {
    const params = history?.length ? { history } : undefined;
    // A short read may lose a commit/transport reply. Retry the read once
    // without clearing mounts or treating missing evidence as revocation.
    try {
      return wire.catalog.parse(
        await request(id, 'allrice/catalog', signal, params),
      );
    } catch {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      return wire.catalog.parse(
        await request(id, 'allrice/catalog', signal, params),
      );
    }
  }

  async function hostFor(agent: Agent, state: AgentState) {
    if (state.host) return state.host;
    const native = createRequire(config.cliPath);
    const { McpClientHost } = (await import(
      pathToFileURL(native.resolve('@deepseek-ai/dsh-mcp-client')).href
    )) as typeof NativeMcp;
    await agent.ctx
      .isolate('mcpClientHost')
      .plugin(async (pluginCtx) => {
        state.host = new McpClientHost(pluginCtx);
      })
      .await();
    if (!state.host) throw unavailable();
    return state.host;
  }

  function mountedFor(agent: Agent, name: string) {
    const state = states.get(agent);
    if (!state?.allowed || !isAccountMcpTool(name)) return;
    const definition = ctx.tools.get(name, agent);
    if (!definition) return;
    for (const mount of state.mounts.values())
      if (
        mount.status.current().state === 'connected' &&
        mount.status.registers(definition)
      )
        return { mount, definition, state };
  }

  async function reconcile(
    agent: Agent,
    state: AgentState,
    signal: AbortSignal,
    expected?: boolean,
  ) {
    let grants: Awaited<ReturnType<typeof catalog>>;
    try {
      grants = await catalog(agent.id, signal);
    } catch {
      state.allowed = false;
      signal.throwIfAborted();
      if (!state.mounts.size && expected === false) return false;
      throw unavailable();
    }
    state.task = grants.task;
    state.allowed = false;
    const desired = new Map(grants.services.map((pin) => [pin.appKey, pin]));
    let changed = false;
    for (const [app, mount] of state.mounts) {
      const now = desired.get(mount.pin.appKey);
      if (
        now &&
        accountMcpPinKey(now) === accountMcpPinKey(mount.pin) &&
        isDeepStrictEqual(now.tools, mount.tools) &&
        mount.status.current().state === 'connected'
      ) {
        desired.delete(mount.pin.appKey);
        continue;
      }
      const close = await mount.instance.dispose();
      if (close && !close.closeConfirmed) throw unavailable();
      state.mounts.delete(app);
      changed = true;
    }
    for (const grant of desired.values()) {
      signal.throwIfAborted();
      const { tools, writes, ...pin } = grant;
      const host = await hostFor(agent, state);
      const scope = scopeFor(agent.id, pin);
      const instance = host.mount(
        host.validate(
          {
            transport: 'streamable-http',
            serverName: pin.appKey,
            toolLoading: 'on-demand',
            url: endpoint.href,
            headers: { ...initializeHeaders, [accountMcpScopeHeader]: scope },
            failOnStartupError: true,
            startupTimeoutMs: 4_000,
            toolCallTimeoutMs: 44_000,
            reconnect: { enabled: false },
          },
          ['allrice', pin.appKey],
        ),
      );
      try {
        const status = await instance.ready;
        if (status.current().state !== 'connected') throw unavailable();
        state.mounts.set(pin.appKey, {
          pin,
          tools,
          writes: writes ?? [],
          scope,
          instance,
          status,
        });
      } catch (error) {
        await instance.dispose();
        throw error;
      }
      changed = true;
    }
    signal.throwIfAborted();
    state.allowed = state.task !== null;
    return changed;
  }

  const policy: CapabilityPolicy = {
    isolates: () => false,
    canPrepareOrdinaryTools: () => true,
    async observeTools({ agent, context, readSignal }) {
      if (completedAssemblies.has(context)) {
        completedAssemblies.delete(context);
        return false;
      }
      const active = AbortSignal.any([
        lifetime,
        readSignal ?? context.signal ?? lifetime,
      ]);
      const expected = input.maybeEnabled?.(context);
      let state = states.get(agent);
      if (!state?.mounts.size && expected === false) return false;
      if (!state) {
        state = { allowed: false, task: null, mounts: new Map() };
        states.set(agent, state);
      }
      const current = state;
      const previous = current.pending;
      const work = (previous ?? Promise.resolve())
        .catch(() => {})
        .then(() => reconcile(agent, current, active, expected));
      current.pending = work;
      try {
        const changed = await work;
        if (context.signal && current.allowed && current.task)
          assemblyOwners.set(context.signal, {
            agent,
            task: current.task,
            mounts: [...current.mounts.values()],
          });
        if (changed) completedAssemblies.add(context);
        return changed;
      } finally {
        if (current.pending === work) delete current.pending;
      }
    },
    permitsTool: (agent, name) =>
      !isAccountMcpTool(name) || Boolean(mountedFor(agent, name)),
    definition: (agent, name) => mountedFor(agent, name)?.definition,
    guardsTool: isAccountMcpTool,
    permitsExecution: (agent, signal, name) =>
      assemblyOwners.get(signal)?.agent === agent &&
      Boolean(mountedFor(agent, name)),
    async execute(agent, assembly, active, next) {
      if (assemblyOwners.get(assembly)?.agent !== agent) throw unavailable();
      active.throwIfAborted();
      return next();
    },
    protectsContext: (agent, signal) => protectedSteps.get(signal) === agent,
    blocksTransfer: (agent, signal) => protectedSteps.get(signal) === agent,
    assertVocationalAllowed: () => {},
    async projectHistory() {
      return undefined;
    },
  };
  if (transport) {
    registerAccountCapability(ctx, policy);
    ctx.effect(() => () => transport.dispose());
    ctx.on(
      'tools/pre-execute',
      (exec, next) => {
        if (isAccountMcpTool(exec.name)) {
          const admitted = assemblyOwners.get(exec.signal);
          if (admitted && admitted.agent === exec.agent)
            invocationOwners.set(exec.token, admitted.task);
        }
        return next();
      },
      { global: true },
    );
  }

  if (transport)
    ctx.on(
      'tools/execute',
      async (exec, next) => {
        if (!isAccountMcpTool(exec.name)) return next();
        const agent = exec.agent;
        const owned = agent && mountedFor(agent, exec.name);
        if (
          !agent ||
          !owned ||
          owned.definition !== exec.definition ||
          !owned.state.task
        )
          throw unavailable();
        const { mount, state } = owned;
        const task = invocationOwners.get(exec.token);
        invocationOwners.delete(exec.token);
        if (!task || !isDeepStrictEqual(task, state.task)) throw unavailable();
        const proof = committedCall(
          exec,
          agent,
          task,
          z,
          modelAttempts.get(agent),
          input.subagentEpoch?.(agent.id),
        );
        if (!proof) throw unavailable();
        const rawName = exec.name.slice(`mcp__${mount.pin.appKey}__`.length);
        if (rawName === 'load_tools') {
          const current = await catalog(agent.id, exec.signal);
          if (
            !isDeepStrictEqual(current.task, state.task) ||
            !current.services.some(
              (pin) => accountMcpPinKey(pin) === accountMcpPinKey(mount.pin),
            )
          )
            throw unavailable();
          return next();
        }

        const operation = accountMcpOperationId(proof);
        const writing = mount.writes.includes(rawName);
        const appKey = mount.pin.appKey;
        if (
          writing &&
          state.uncertainWrites?.taskId === task.taskId &&
          state.uncertainWrites.apps.has(appKey)
        )
          return accountMcpUnknownWriteResult();
        function control(
          method: 'allrice/authorize-attachment' | 'allrice/recover',
        ) {
          return request(
            agent!.id,
            method,
            exec.signal,
            {
              name: rawName,
              _meta: { [accountMcpCallKey]: proof },
              ...(method === 'allrice/authorize-attachment' && {
                issuedAt: Date.now(),
              }),
            },
            mount,
          );
        }
        let pin: AccountMcpPin | undefined;
        let unknown: string | undefined;
        let acknowledge = false;
        let known = false;
        let sent = false;
        const result = await transport.call(
          {
            scope: mount.scope,
            signal: exec.signal,
            tool: rawName,
            proof,
            onSend: () => {
              sent = true;
            },
            async receive(response) {
              if (!response.ok) return response;
              const reply = (await response.json()) as {
                error?: { data?: { notDispatched?: boolean } };
                result?: { content?: unknown; _meta?: Record<string, unknown> };
              };
              known ||= reply.error?.data?.notDispatched === true;
              const result = reply.result;
              const metadata = result?._meta?.[accountMcpResultKey];
              if (result && metadata !== undefined) {
                const verified = wire.result.parse(metadata);
                if (
                  verified.pin &&
                  !accountMcpGrantMatches(
                    { ...mount.pin, tools: mount.tools },
                    verified.pin,
                  )
                )
                  throw unavailable();
                pin = verified.pin;
                unknown = verified.unknown;
                acknowledge = verified.acknowledgement === operation;
                known =
                  acknowledge || Boolean(unknown || verified.notDispatched);
                if (verified.download && pin) {
                  const expected = pin;
                  const binding = await input.binding(agent, exec.signal);
                  if (
                    !input.finishAttachment ||
                    binding.employeeInstanceId !== expected.employeeInstanceId
                  )
                    throw unavailable();
                  let registrationAttempted = false;
                  const file = await placeMcpAttachment({
                    cwd: binding.cwd,
                    employeeInstanceId: binding.employeeInstanceId,
                    signal: exec.signal,
                    file: verified.download,
                    async authorize() {
                      registrationAttempted = true;
                      await control('allrice/authorize-attachment');
                    },
                  }).finally(async () => {
                    if (registrationAttempted)
                      await input.finishAttachment!(agent.id, operation);
                  });
                  result.content = [
                    { type: 'text', text: JSON.stringify(file) },
                  ];
                }
                delete result._meta;
              }
              return Response.json(reply);
            },
          },
          next,
        );
        if (result.isError && writing && (unknown || (sent && !known))) {
          let confirmed = false;
          if (!unknown && !exec.signal.aborted) {
            const reply = await control('allrice/recover').catch(
              () => undefined,
            );
            const outcome = z
              .object({
                receipt: z.object({ outcome: z.string() }).nullable(),
              })
              .safeParse(reply).data?.receipt?.outcome;
            if (outcome === 'rejected') return result;
            confirmed = outcome === 'succeeded';
          }
          if (!confirmed) {
            // A transport failure can hide even the reservation reply.
            // Remember it for this guest's current task without waiting
            // for a second model call to discover the receipt.
            if (state.task?.taskId === task.taskId) {
              if (state.uncertainWrites?.taskId !== task.taskId)
                state.uncertainWrites = {
                  taskId: task.taskId,
                  apps: new Set(),
                };
              state.uncertainWrites.apps.add(appKey);
            }
            return accountMcpUnknownWriteResult();
          }
          const text = '应用已确认原操作成功，请到对应应用查看结果。';
          return {
            ...result,
            content: [{ type: 'text', text }],
            error: {
              ...result.error,
              message: text,
              info: {
                name: 'Error',
                code: 'TOOL_ALREADY_EXECUTED',
              },
            },
          };
        }
        if (pin && !result.isError) {
          exec.signal.throwIfAborted();
          // rc.4 re-normalizes authored successful results and strips wrapper
          // metadata. Bind the receipt to the already committed native call.
          input.recordResult(agent.session, {
            callId: proof.callId,
            name: proof.name,
            sequence: proof.sequence,
            pin,
          });
        }
        if (acknowledge && !result.isError) {
          let pending = acknowledgements.get(agent);
          if (!pending) acknowledgements.set(agent, (pending = new Map()));
          pending.set(proof.sequence, { proof, mount, rawName });
        }
        return result;
      },
      { global: true },
    );

  return {
    recordModelAttempt(
      sessionId: SessionId,
      executionId: string,
      opening: { id: string; cursor: number; turn: number; step: number },
    ) {
      const agent = ctx.agents.get(sessionId);
      const step = agent?.session
        .snapshotEvents()
        .findLast(
          (event) => event.type === 'step/start' || event.type === 'turn/end',
        );
      if (
        agent &&
        step?.type === 'step/start' &&
        step.data.turn === opening.turn &&
        step.data.step === opening.step &&
        opening.cursor >= step.seq &&
        z.uuid().safeParse(executionId).success
      )
        modelAttempts.set(agent, {
          executionId,
          attemptId: opening.id,
          cursor: opening.cursor,
          anchor: step.seq,
        });
    },
    async prepareModel(requestOptions: GenerateOptions, signal: AbortSignal) {
      const id = requestOptions.sessionId;
      const session = id && ctx.sessions.get(id as SessionId);
      if (!session) return;
      const history = scanMcpHistory(session.snapshotEvents(), z);
      const declared =
        requestOptions.tools?.filter(({ name }) => isAccountMcpTool(name)) ??
        [];
      const assembled =
        requestOptions.signal && assemblyOwners.get(requestOptions.signal);
      const historical = (request: GenerateOptions) => [
        ...(request.toolHistory?.tools ?? []),
        ...(request.toolHistory?.updates.flatMap(
          ({ additions }) => additions,
        ) ?? []),
      ];
      if (
        !declared.length &&
        !(assembled && assembled.mounts.length) &&
        !history.relevant &&
        !historical(requestOptions).some(({ name }) => isAccountMcpTool(name))
      )
        return;

      const candidates = history.project(requestOptions, () => true).pins;
      const current = await catalog(session.id, signal, candidates);
      const currentSources = new Set(
        (current.history ?? []).map(accountMcpPinKey),
      );
      const allowed = (pin: AccountMcpPin) =>
        currentSources.has(accountMcpPinKey(pin));
      const agent = ctx.agents.get(session.id);
      const mounted =
        assembled && assembled.agent === agent ? assembled.mounts : [];
      const staleDirectory = (grants: typeof current.services) =>
        mounted.some(
          ({ pin, tools }) =>
            !grants.some(
              (grant) =>
                accountMcpGrantMatches(grant, pin) &&
                isDeepStrictEqual(grant.tools, tools),
            ),
        );
      // The native loader already contributed its attributed catalogue to
      // this assembly. An outdated assembly has to be generated again.
      if (!requestOptions.purpose && staleDirectory(current.services))
        throw unavailable();
      const projected = history.project(requestOptions, allowed);
      if (agent && requestOptions.signal && projected.pins.length)
        protectedSteps.set(requestOptions.signal, agent);

      function toolCurrent(name: string, grants: typeof current.services) {
        if (!isAccountMcpTool(name)) return true;
        const mounted = agent && mountedFor(agent, name);
        if (!mounted) return false;
        const mount = mounted.mount;
        const grant = grants.find(
          (pin) => accountMcpPinKey(pin) === accountMcpPinKey(mount.pin),
        );
        return (
          grant !== undefined && isDeepStrictEqual(mount.tools, grant.tools)
        );
      }

      const foreground = !requestOptions.purpose;
      const visible = foreground
        ? declared.filter(({ name }) => toolCurrent(name, current.services))
        : [];
      const required = projected.pins;
      const survivingHistory = foreground
        ? historical(requestOptions).filter(({ name }) =>
            isAccountMcpTool(name),
          )
        : [];

      return {
        sources: (outgoing: GenerateOptions) =>
          history.project(outgoing, allowed).pins,
        offered(outgoing: GenerateOptions) {
          if (outgoing.purpose) return [];
          const pins = new Map<string, AccountMcpPin>();
          for (const mount of mounted) {
            if (mount.pin.appKey !== 'feishu')
              pins.set(accountMcpPinKey(mount.pin), mount.pin);
            else
              for (const feishuTool of mount.tools ?? []) {
                const pin = { ...mount.pin, feishuTool };
                pins.set(accountMcpPinKey(pin), pin);
              }
          }
          for (const { name } of [
            ...(outgoing.tools ?? []),
            ...historical(outgoing),
          ]) {
            if (!isAccountMcpTool(name) || !toolCurrent(name, current.services))
              continue;
            const mount = agent && mountedFor(agent, name)?.mount;
            if (!mount) continue;
            const rawName = name.slice(`mcp__${mount.pin.appKey}__`.length);
            const scopes =
              mount.pin.appKey === 'feishu'
                ? rawName === 'load_tools'
                  ? (mount.tools ?? [])
                  : [rawName]
                : [undefined];
            for (const feishuTool of scopes) {
              const pin = { ...mount.pin, ...(feishuTool && { feishuTool }) };
              pins.set(accountMcpPinKey(pin), pin);
            }
          }
          return [...pins.values()];
        },
        project(outgoing: GenerateOptions) {
          const { request: projected } = history.project(outgoing, allowed);
          const visibleTool = ({ name }: { name: string }) =>
            outgoing.purpose
              ? !isAccountMcpTool(name)
              : toolCurrent(name, current.services);
          const tools = projected.tools?.filter(({ name }) =>
            visibleTool({ name }),
          );
          const request =
            tools?.length !== projected.tools?.length
              ? { ...projected, tools }
              : projected;
          if (!historical(request).some((tool) => !visibleTool(tool)))
            return request;

          // The provider can receive a complete current schema set when the
          // native incremental declaration log contains a revoked tool.
          const fresh = { ...request };
          delete fresh.toolHistory;
          return fresh;
        },
        async assertCurrent(active: AbortSignal) {
          if (
            !required.length &&
            !visible.length &&
            !(foreground && mounted.length) &&
            !survivingHistory.some(({ name }) =>
              toolCurrent(name, current.services),
            )
          )
            return;
          const fresh = await catalog(session.id, active, required);
          const freshSources = new Set(
            (fresh.history ?? []).map(accountMcpPinKey),
          );
          if (
            !isDeepStrictEqual(fresh.task, current.task) ||
            (!requestOptions.purpose && staleDirectory(fresh.services)) ||
            required.some((pin) => !freshSources.has(accountMcpPinKey(pin))) ||
            visible.some(({ name }) => !toolCurrent(name, fresh.services)) ||
            survivingHistory.some(
              ({ name }) =>
                toolCurrent(name, current.services) &&
                !toolCurrent(name, fresh.services),
            )
          )
            throw unavailable();
        },
        record(outgoing: GenerateOptions) {
          if (outgoing.purpose === 'session-title') return;
          const { pins } = history.project(outgoing, allowed);
          const kind =
            outgoing.purpose === 'compaction' ? 'compaction' : 'assistant';
          const anchor = session
            .snapshotEvents()
            .findLast(
              ({ type }) =>
                type ===
                (kind === 'assistant' ? 'step/start' : 'compaction/start'),
            );
          if (anchor && (pins.length || history.relevant))
            input.recordDispatch(session, { anchor: anchor.seq, kind, pins });
        },
      };
    },
  };
}
