import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type * as NativeMcp from '@deepseek-ai/dsh-mcp-client';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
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
  accountMcpPath,
  accountMcpPinKey,
  accountMcpResultKey,
  accountMcpScopeHeader,
  accountMcpWire,
  encodeMcpHeader,
  isAccountMcpTool,
  type AccountMcpCall,
  type AccountMcpPin,
  type AccountMcpResultRecord,
} from './wire.js';
import { scanMcpHistory, type McpModelDispatch } from './history.js';

type Mount = {
  pin: AccountMcpPin;
  tools?: readonly string[] | undefined;
  scope: string;
  instance: NativeMcp.McpServerInstance;
  status: NativeMcp.McpConnectionStatusHandle;
};
type AgentState = {
  task: { taskId: string; claimId: string } | null;
  allowed: boolean;
  mounts: Map<string, Mount>;
  host?: NativeMcp.McpClientHost;
  pending?: Promise<boolean>;
};
const unavailable = () =>
  Error('应用权限暂时无法确认。请重试，或在职业技能的 MCP 服务中检查连接。');

function committedCall(
  exec: ToolDispatchExecution,
  agent: Agent,
  task: NonNullable<AgentState['task']>,
) {
  const events = agent.session.snapshotEvents();
  const step = events.findLast(
    (event) => event.type === 'step/start' || event.type === 'turn/end',
  );
  if (
    step?.type !== 'step/start' ||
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
  return {
    ...task,
    nativeSessionId: agent.id,
    callId: exec.callId,
    name: exec.name,
    assistantId: assistant.data.message.id,
    assistantSequence: assistant.seq,
    sequence: call.seq,
    depth: agent.session.header.origin === 'subagent' ? 1 : 0,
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
  const completedAssemblies = new WeakSet<object>();
  const assemblyOwners = new WeakMap<
    AbortSignal,
    { agent: Agent; task: NonNullable<AgentState['task']> }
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
  ) {
    if (!input.enabled) return { task: null, services: [] };
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.any([lifetime, signal]),
      redirect: 'error',
      headers: {
        ...initializeHeaders,
        [accountMcpScopeHeader]: scopeFor(id),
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

  async function catalog(id: string, signal: AbortSignal) {
    // A short read may lose a commit/transport reply. Retry the read once
    // without clearing mounts or treating missing evidence as revocation.
    try {
      return wire.catalog.parse(await request(id, 'allrice/catalog', signal));
    } catch {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      return wire.catalog.parse(await request(id, 'allrice/catalog', signal));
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
  ) {
    const grants = await catalog(agent.id, signal).catch(() => {
      state.allowed = false;
      throw unavailable();
    });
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
    for (const pin of desired.values()) {
      signal.throwIfAborted();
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
          tools: pin.tools,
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
      let state = states.get(agent);
      if (!state) {
        state = { allowed: false, task: null, mounts: new Map() };
        states.set(agent, state);
      }
      const current = state;
      const previous = current.pending;
      const work = (previous ?? Promise.resolve())
        .catch(() => {})
        .then(() => reconcile(agent, current, active));
      current.pending = work;
      try {
        const changed = await work;
        if (context.signal && current.allowed && current.task)
          assemblyOwners.set(context.signal, { agent, task: current.task });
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
        const proof = committedCall(exec, agent, task);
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

        let pin: AccountMcpPin | undefined;
        let unknown: string | undefined;
        const result = await transport.call(
          {
            scope: mount.scope,
            signal: exec.signal,
            tool: rawName,
            proof: encodeMcpHeader(proof),
            async receive(response) {
              if (!response.ok) return response;
              const reply = (await response.json()) as {
                result?: { content?: unknown; _meta?: Record<string, unknown> };
              };
              const result = reply.result;
              const metadata = result?._meta?.[accountMcpResultKey];
              if (result && metadata !== undefined) {
                const verified = wire.result.parse(metadata);
                if (
                  verified.pin &&
                  accountMcpPinKey(verified.pin) !== accountMcpPinKey(mount.pin)
                )
                  throw unavailable();
                pin = verified.pin;
                unknown = verified.unknown;
                if (verified.download && pin) {
                  const expected = pin;
                  const binding = await input.binding(agent, exec.signal);
                  const file = await placeMcpAttachment({
                    cwd: binding.cwd,
                    employeeInstanceId: binding.employeeInstanceId,
                    signal: exec.signal,
                    file: verified.download,
                    async authorize() {
                      if (
                        binding.employeeInstanceId !==
                        expected.employeeInstanceId
                      )
                        throw unavailable();
                      const current = await catalog(agent.id, exec.signal);
                      if (
                        !current.services.some(
                          (pin) =>
                            accountMcpPinKey(pin) ===
                            accountMcpPinKey(expected),
                        )
                      )
                        throw unavailable();
                    },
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
        if (unknown && result.isError)
          return {
            ...result,
            error: {
              ...result.error,
              info: { name: 'Error', code: 'TOOL_OUTCOME_UNKNOWN' },
            },
          };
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
        return result;
      },
      { global: true },
    );

  return {
    async prepareModel(requestOptions: GenerateOptions, signal: AbortSignal) {
      const id = requestOptions.sessionId;
      const session = id && ctx.sessions.get(id as SessionId);
      if (!session) return;
      const history = scanMcpHistory(session.snapshotEvents(), z);
      const declared =
        requestOptions.tools?.filter(({ name }) => isAccountMcpTool(name)) ??
        [];
      const historical = (request: GenerateOptions) => [
        ...(request.toolHistory?.tools ?? []),
        ...(request.toolHistory?.updates.flatMap(
          ({ additions }) => additions,
        ) ?? []),
      ];
      if (
        !declared.length &&
        !history.relevant &&
        !historical(requestOptions).some(({ name }) => isAccountMcpTool(name))
      )
        return;

      const current = await catalog(session.id, signal);
      const allowed = new Set(current.services.map(accountMcpPinKey));
      const agent = ctx.agents.get(session.id);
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

      if (declared.some(({ name }) => !toolCurrent(name, current.services)))
        throw unavailable();
      const required = new Set(projected.pins.map(accountMcpPinKey));
      const survivingHistory = historical(requestOptions).filter(({ name }) =>
        isAccountMcpTool(name),
      );

      return {
        project(outgoing: GenerateOptions) {
          const { request } = history.project(outgoing, allowed);
          if (
            !historical(request).some(
              ({ name }) => !toolCurrent(name, current.services),
            )
          )
            return request;

          // The provider can receive a complete current schema set when the
          // native incremental declaration log contains a revoked tool.
          const updates = new Set(
            request.toolHistory?.updates.map(({ messageId }) => messageId),
          );
          const fresh = {
            ...request,
            messages: request.messages.filter(
              (message) => !message.id || !updates.has(message.id),
            ),
          };
          delete fresh.toolHistory;
          return fresh;
        },
        async assertCurrent(active: AbortSignal) {
          if (
            !required.size &&
            !declared.length &&
            !survivingHistory.some(({ name }) =>
              toolCurrent(name, current.services),
            )
          )
            return;
          const fresh = await catalog(session.id, active);
          const keys = new Set(fresh.services.map(accountMcpPinKey));
          if (
            !isDeepStrictEqual(fresh.task, current.task) ||
            [...required].some((key) => !keys.has(key)) ||
            declared.some(({ name }) => !toolCurrent(name, fresh.services)) ||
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
