import { inspectNativeSession } from './native-session-observation.js';
import {
  accountMemoryFrameProjection,
  hasRecordedBrandHistory,
  projectAccountBrandMediaRequest,
} from './account-capabilities/history-projection.js';
import {
  hasSkillName,
  isBrandSkillCall,
  brandMediaContextName as contextName,
} from './account-capabilities/brand-media-wire.js';
export { projectAccountBrandMediaRequest } from './account-capabilities/history-projection.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { BrandMediaHistoryProof } from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { NativeCompactionInput } from './account-capabilities/capability-policy.js';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SkillProviderControl } from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-tool-skill';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type { AccountBrandMediaGrantReceipt } from './account-capabilities/brand-media-wire.js';
import { provedResourceResultLookup } from './account-capabilities/skill-history.js';
import {
  brandMediaHistoryGrants,
  brandMediaHistoryKey,
  brandMediaHistoryLimit,
  isEmployeeMaterialHistoryCandidate,
  projectedBrandRequests,
  readAccountToolDisclosure,
  readBrandMediaHistoryProof,
  type BrandMediaFrame,
} from './account-capabilities/tool-disclosure.js';
const providerName = 'allrice-brand-media';
const unavailable = 'D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE';
type BrandMediaFailureStage =
  | 'tool-registration'
  | 'tool-execution-scope'
  | 'tool-model-proof'
  | 'tool-current-grant'
  | 'search-current-grant'
  | 'history-current-source'
  | 'grant-http'
  | 'read-origin'
  | 'read-http';
export function logAccountBrandMediaUnavailable(
  stage: BrandMediaFailureStage,
  status?: number,
) {
  console.warn('[person-vm] native BrandMedia unavailable', {
    stage,
    ...(status !== undefined && { status }),
  });
}
export function accountBrandMediaUnavailable(
  stage: BrandMediaFailureStage,
  status?: number,
) {
  logAccountBrandMediaUnavailable(stage, status);
  if (stage === 'read-http' && status === 422)
    return Error(
      '请按本次操作提交一个非空结果：选题用 candidates，撰稿或改稿用 draft，配图用 image=true。其余字段省略或传 null。',
    );
  return Error(unavailable);
}
export class BrandMediaAuthorityUnconfirmed extends Error {
  constructor() {
    super('暂时无法复核品牌自媒体权限，请重试本次请求。');
  }
}

export type AccountBrandMediaDescriptor = Readonly<{
  readTool: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;
  writeTool?: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;
  toolNames: readonly string[];
  skillName: string;
  skillContent: string;
}>;

/** The shared descriptor uses the Broker's defineTool parameter DSL. The
 * staged Guest directly registers ToolDefinition, which takes JSON Schema. */
function nativeToolParameters(
  parameters: Record<string, unknown>,
): ToolDefinition['parameters'] {
  type Property = {
    required?: true;
    properties?: Record<string, Property>;
    items?: Property;
  };
  function object(properties: Record<string, Property>) {
    const required = Object.keys(properties).filter(
      (name) => properties[name]?.required,
    );
    return {
      properties: Object.fromEntries(
        Object.entries(properties).map(([name, node]) => [name, value(node)]),
      ),
      ...(required.length > 0 && { required }),
    };
  }
  function value({
    properties,
    items,
    ...schema
  }: Property): Record<string, unknown> {
    delete schema.required;
    return {
      ...schema,
      ...(properties && object(properties)),
      ...(items && { items: value(items) }),
    };
  }
  return {
    type: 'object',
    additionalProperties: false,
    ...object(parameters as Record<string, Property>),
  };
}

type AccountBrandMediaAuthority = {
  input(agent: Agent): string | undefined;
  grant(
    agent: Agent,
    signal: AbortSignal,
    phase: 'assembly' | 'dispatch',
    prepared?: AccountBrandMediaGrantReceipt,
    compactionInput?: NativeCompactionInput,
  ): Promise<string | null>;
  read(
    agent: Agent,
    grant: string | undefined,
    input: unknown,
    signal: AbortSignal,
    compactionInput?: NativeCompactionInput,
  ): Promise<unknown>;
  rootKind?(
    agent: Agent,
  ): 'ordinary' | 'brand-media' | 'unconfirmed' | undefined;
  pendingAi?(agent: Agent, signal: AbortSignal): Promise<boolean>;
  submit?(agent: Agent, output: unknown, signal: AbortSignal): Promise<unknown>;
};

/** Managed mutations require the independently admitted page action. */
export function createAccountBrandMedia(
  ctx: Context,
  authority: AccountBrandMediaAuthority,
  lifetime: AbortSignal,
  descriptor: AccountBrandMediaDescriptor,
) {
  const { toolNames, skillName, skillContent } = descriptor;
  const readTool = {
    ...descriptor.readTool,
    description:
      '仅在用户要求查看品牌自媒体库的已有记录时使用。view 必须是 topics（选题列表）、articles（文章列表）、article（单篇文章，传 articleId）或 calendar（排期）。使用返回的准确 ID 和 revision。读取不会选入或发布。',
    parameters: nativeToolParameters(descriptor.readTool.parameters),
  };
  const writeTool = descriptor.writeTool && {
    ...descriptor.writeTool,
    parameters: nativeToolParameters(descriptor.writeTool.parameters),
  };
  const mounted = new WeakMap<Agent, ToolDefinition>();
  const readerPublished = new WeakMap<Agent, boolean>();
  const writers = new WeakMap<Agent, ToolDefinition>();
  const catalog = new WeakMap<Agent, SkillProviderControl>();
  const assembled = new WeakMap<
    AbortSignal,
    { agent: Agent; grant: string | null; human: boolean; memory: boolean }
  >();
  const permitted = new WeakMap<AbortSignal, { agent: Agent; grant: string }>();
  const protectedContext = new WeakMap<
    AbortSignal,
    { agent: Agent; blocksTransfer: boolean }
  >();
  const toolScope = new AsyncLocalStorage<{
    agent: Agent;
    grant: string;
    write: boolean;
  }>();
  const aiApprovals = new WeakSet<AbortSignal>();
  const beforeTeam = new WeakMap<
    GenerateOptions,
    GenerateOptions['messages']
  >();
  const listening = new WeakMap<
    Agent,
    { grant: string; signal?: AbortSignal }
  >();
  const turns = new WeakMap<
    Agent,
    {
      input: string;
      grant: string | null;
      usedBrandMedia: boolean;
      replayed?: true;
    }
  >();
  const isAiRoot = (agent: Agent) =>
    authority.rootKind?.(agent) === 'brand-media';
  function takeListing(agent: Agent, signal?: AbortSignal) {
    if (signal) {
      assembled.delete(signal);
      permitted.delete(signal);
      aiApprovals.delete(signal);
      protectedContext.delete(signal);
    }
    const previous = listening.get(agent)?.grant;
    listening.delete(agent);
    return previous;
  }
  function currentListing(agent: Agent) {
    const current = listening.get(agent);
    return current?.signal?.aborted ? undefined : current;
  }

  function mount(agent: Agent) {
    if (mounted.has(agent)) return false;
    if (ctx.tools.get(readTool.name, agent))
      throw accountBrandMediaUnavailable('tool-registration');
    const tools = agent.ctx.get('tools');
    const skills = agent.ctx.get('skills');
    const prompt = agent.ctx.get('systemPrompt');
    if (!tools || !skills || !prompt)
      throw accountBrandMediaUnavailable('tool-registration');
    const definition: ToolDefinition = {
      ...readTool,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }];
        },
      },
      async execute(args, execution) {
        if (execution.agent !== agent)
          throw accountBrandMediaUnavailable('tool-execution-scope');
        const proof = toolScope.getStore();
        if (proof?.agent !== agent)
          throw accountBrandMediaUnavailable('tool-execution-scope');
        const properties = readTool.parameters.properties;
        const viewSchema =
          properties && typeof properties === 'object' && 'view' in properties
            ? properties.view
            : undefined;
        const view =
          args && typeof args === 'object' && 'view' in args
            ? args.view
            : undefined;
        if (
          viewSchema &&
          typeof viewSchema === 'object' &&
          'enum' in viewSchema &&
          Array.isArray(viewSchema.enum) &&
          !viewSchema.enum.includes(view)
        )
          throw Error(`view 必须为 ${viewSchema.enum.join(' | ')}。`);
        const signal = AbortSignal.any([lifetime, execution.signal]);
        const value = await authority.read(agent, proof.grant, args, signal);
        signal.throwIfAborted();
        return value;
      },
    };
    const skill = {
      name: skillName,
      description: '查看品牌自媒体选题、文章和发布记录的使用说明。',
      invocation: { modelInvocable: true, userInvocable: false },
      source: 'allrice-managed',
      provider: providerName,
    };
    tools.register(definition);
    skills.registerProvider((control) => {
      catalog.set(agent, control);
      return {
        name: providerName,
        async list(options) {
          const listing = currentListing(agent);
          const signal = options.signal
            ? AbortSignal.any([options.signal, lifetime])
            : lifetime;
          const current =
            listing && (await authority.grant(agent, signal, 'assembly'));
          return current &&
            current === listing?.grant &&
            currentListing(agent) === listing
            ? [{ ...skill, rank: 100, locator: current }]
            : [];
        },
        async get(candidate, options) {
          const signal = options.signal
            ? AbortSignal.any([options.signal, lifetime])
            : lifetime;
          const listing = currentListing(agent);
          if (
            !listing ||
            candidate.locator !== listing.grant ||
            (await authority.grant(agent, signal, 'dispatch')) !==
              listing.grant ||
            currentListing(agent) !== listing
          )
            return undefined;
          signal.throwIfAborted();
          return { ...skill, content: skillContent };
        },
      };
    });
    prompt.context({
      name: contextName,
      order: 200,
      required: true,
      interpolate: false,
      text: () =>
        currentListing(agent)
          ? `仅当用户要求查看品牌自媒体库中已有选题、文章或排期时，才用 ${skillName} 技能了解读取流程。选入、变更文章和发布由品牌自媒体面板确认。`
          : '',
    });
    mounted.set(agent, definition);
    return true;
  }

  function mountWriter(agent: Agent) {
    if (!writeTool || writers.has(agent)) return false;
    const tools = agent.ctx.get('tools');
    if (!tools || ctx.tools.get(writeTool.name, agent))
      throw accountBrandMediaUnavailable('tool-registration');
    const definition: ToolDefinition = {
      ...writeTool,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, result) {
          return [{ type: 'text', text: JSON.stringify(result) }];
        },
      },
      async execute(output, execution) {
        const proof = toolScope.getStore();
        if (
          !authority.submit ||
          execution.agent !== agent ||
          proof?.agent !== agent ||
          !proof.write
        )
          throw accountBrandMediaUnavailable('tool-execution-scope');
        const signal = AbortSignal.any([lifetime, execution.signal]);
        return authority.submit(agent, output, signal);
      },
    };
    tools.register(definition);
    writers.set(agent, definition);
    return true;
  }

  function classify(
    events: readonly SessionEvent[],
    sessionId: SessionId,
    grant: string | null,
    restoreHistory: boolean,
  ) {
    return readAccountToolDisclosure(
      events,
      (name, args) =>
        toolNames.includes(name) || isBrandSkillCall(name, args, skillName),
      'brand-media',
      {
        sessionId,
        grant,
        readTool: readTool.name,
        dataTools: toolNames,
        restoreHistory,
        ...(restoreHistory && {
          provedResourceResult: provedResourceResultLookup(events, sessionId),
        }),
      },
    );
  }

  return {
    isAiRoot,
    hasRestorableHistory(
      request: GenerateOptions,
      events: readonly SessionEvent[],
    ) {
      if (!request.sessionId || !hasRecordedBrandHistory(events)) return false;
      const { brandFrames } = classify(events, request.sessionId, null, false);
      return request.messages.some(({ id }) => {
        const frame = id && brandFrames.get(id);
        return (
          frame &&
          frame.confirmedBrand &&
          !frame.unproven &&
          (frame.memoryDigest !== undefined || frame.checkpoint)
        );
      });
    },
    withdrawTools(
      agent: Agent,
      signal: AbortSignal | undefined,
      retain: boolean,
    ) {
      if (takeListing(agent, signal)) catalog.get(agent)?.invalidate();
      if (!retain) readerPublished.delete(agent);
    },
    isOrdinaryRoot(agent: Agent) {
      return (authority.rootKind?.(agent) ?? 'ordinary') === 'ordinary';
    },
    hasAssemblyGrant(agent: Agent, signal: AbortSignal | undefined) {
      const observation = signal && assembled.get(signal);
      return observation?.agent === agent && Boolean(observation.grant);
    },
    noteTeamProjection(input: GenerateOptions, projected: GenerateOptions) {
      if (input.messages !== projected.messages)
        beforeTeam.set(projected, input.messages);
    },
    permitsTool(agent: Agent, name: string) {
      const kind = authority.rootKind?.(agent);
      // Only an admitted BrandMedia model call can produce a page action.
      // A transient optional-plugin read leaves ordinary tools to their guards.
      if (kind === 'brand-media') return name === writeTool?.name;
      return name !== writeTool?.name;
    },
    definition(agent: Agent, name: string, retainReader = false) {
      if (name === writeTool?.name && currentListing(agent))
        return writers.get(agent);
      if (
        name === readTool.name &&
        !isAiRoot(agent) &&
        ((retainReader && readerPublished.get(agent)) || currentListing(agent))
      )
        return mounted.get(agent);
    },
    async observe(
      agent: Agent,
      signal?: AbortSignal,
      readGrant = true,
      prepared?: AccountBrandMediaGrantReceipt,
      assemblySignal?: AbortSignal,
      human = true,
      memory = false,
    ) {
      const readSignal = assemblySignal ?? signal;
      const active = readSignal
        ? AbortSignal.any([readSignal, lifetime])
        : lifetime;
      active.throwIfAborted();
      const previous = takeListing(agent, signal);
      const initialKind = authority.rootKind?.(agent);
      const aiRoot = initialKind === 'brand-media';
      const rootMemory =
        memory && agent.session?.header?.parentSession === undefined;
      if (signal && rootMemory && !aiRoot && (!readGrant || !human))
        assembled.set(signal, { agent, grant: null, human: false, memory });
      if (!readGrant) {
        if (previous) catalog.get(agent)?.invalidate();
        if (readerPublished.has(agent) || aiRoot) return false;
        // On a cold automated turn, keep the last native header's matching
        // reader schema for presentation. No execution grant is installed.
        const retained = agent.session.requestHeader()?.tools?.some(
          (schema) =>
            schema.name === readTool.name &&
            // r1-exempt(own-text): Compare the saved native tool description with this module's fixed schema.
            schema.description === readTool.description &&
            !schema.deferLoading &&
            isDeepStrictEqual(schema.parameters, readTool.parameters),
        );
        readerPublished.set(agent, Boolean(retained));
        return retained ? mount(agent) : false;
      }
      if (!human && !aiRoot && initialKind !== 'unconfirmed') {
        if (previous) catalog.get(agent)?.invalidate();
        readerPublished.set(agent, false);
        return false;
      }
      const grant = await authority.grant(agent, active, 'assembly', prepared);
      active.throwIfAborted();
      const currentAiRoot = isAiRoot(agent);
      const currentGrant = human || currentAiRoot ? grant : null;
      if (previous !== currentGrant) catalog.get(agent)?.invalidate();
      if (signal)
        assembled.set(signal, {
          agent,
          grant: currentGrant,
          human,
          memory: rootMemory && !currentAiRoot,
        });
      readerPublished.set(agent, Boolean(currentGrant && !currentAiRoot));
      if (!currentGrant) return false;
      const changed = currentAiRoot ? mountWriter(agent) : mount(agent);
      listening.set(agent, { grant: currentGrant, signal });
      return changed;
    },
    requiresGrant(name: string, args: unknown) {
      return (
        toolNames.includes(name) ||
        (name === 'skill' && hasSkillName(args, skillName))
      );
    },
    hasDispatchGrant(agent: Agent, signal: AbortSignal, name: string) {
      return (
        !signal.aborted &&
        permitted.get(signal)?.agent === agent &&
        (isAiRoot(agent)
          ? name === writeTool?.name && aiApprovals.has(signal)
          : name === readTool.name || name === 'skill')
      );
    },
    searchGrant(agent: Agent, input: string | undefined) {
      const turn = turns.get(agent);
      if (turn?.usedBrandMedia && turn.input === input) {
        if (turn.grant === null)
          throw accountBrandMediaUnavailable('search-current-grant');
        return turn.grant;
      }
    },
    assertVocationalAllowed(agent: Agent, signal: AbortSignal) {
      if (protectedContext.get(signal)?.agent === agent)
        throw Error(unavailable);
    },
    hasProtectedContext(agent: Agent, signal: AbortSignal) {
      return protectedContext.get(signal)?.agent === agent;
    },
    blocksProtectedTransfer(agent: Agent, signal: AbortSignal) {
      const proof = protectedContext.get(signal);
      return proof?.agent === agent && proof.blocksTransfer;
    },
    async execute<T>(
      agent: Agent,
      assembledSignal: AbortSignal,
      signal: AbortSignal,
      next: () => Promise<T>,
      onDenied?: () => void,
    ) {
      const proof = permitted.get(assembledSignal);
      if (proof?.agent !== agent) {
        onDenied?.();
        throw accountBrandMediaUnavailable('tool-model-proof');
      }
      if ((await authority.grant(agent, signal, 'dispatch')) !== proof.grant) {
        onDenied?.();
        throw accountBrandMediaUnavailable('tool-current-grant');
      }
      signal.throwIfAborted();
      const turn = turns.get(agent);
      if (turn?.grant === proof.grant) turn.usedBrandMedia = true;
      protectedContext.set(assembledSignal, {
        agent,
        blocksTransfer:
          protectedContext.get(assembledSignal)?.blocksTransfer === true,
      });
      return toolScope.run(
        { ...proof, write: aiApprovals.has(assembledSignal) },
        next,
      );
    },
    async prepare(
      request: GenerateOptions,
      join: typeof joinContextSections,
      automationInputId?: string,
      dispatchSignal?: AbortSignal,
      personalMemoryInput?: string,
      past?: {
        events: readonly SessionEvent[];
        restoreFor?: Agent;
        compactionInput?: NativeCompactionInput | undefined;
      },
    ) {
      if (request.purpose === 'session-title' && request.sessionId) {
        const agent = ctx.get('agents')?.get(request.sessionId);
        // DSH already persists its fallback before the auxiliary call. The
        // hidden page action only admits assistant work at the Worker.
        if (agent && isAiRoot(agent))
          throw new DOMException(
            '品牌自媒体页内任务使用原生后备标题',
            'AbortError',
          );
      }
      if (request.signal) {
        permitted.delete(request.signal);
        aiApprovals.delete(request.signal);
      }
      const historyOnly = Boolean(past?.restoreFor);
      const assembly = past?.restoreFor
        ? { agent: past.restoreFor, grant: null, human: true, memory: true }
        : !request.purpose && request.signal && assembled.get(request.signal);
      const aiRoot = !historyOnly && assembly && isAiRoot(assembly.agent);
      const proof =
        assembly && (assembly.human || aiRoot) ? assembly : undefined;
      const caller = dispatchSignal ?? request.signal;
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime;
      const compactionInput =
        historyOnly &&
        request.purpose === 'compaction' &&
        past?.compactionInput?.sessionId === proof?.agent.id
          ? past?.compactionInput
          : undefined;
      const input = proof
        ? (authority.input(proof.agent) ?? compactionInput?.messageId)
        : undefined;
      const findInput = (messageId: string | undefined) =>
        messageId
          ? request.messages.findIndex(
              ({ id, role, source }) =>
                id === messageId && role === 'user' && source?.kind === 'user',
            )
          : -1;
      const currentInput =
        historyOnly && request.purpose === 'compaction' && input
          ? request.messages.length
          : findInput(input);
      const lastUserInput =
        currentInput >= 0
          ? currentInput
          : request.messages.findLastIndex(
              ({ role, source }) => role === 'user' && source?.kind === 'user',
            );
      const hasBrandCall = (message: GenerateOptions['messages'][number]) =>
        message.role === 'assistant' &&
        message.content.some(
          (block) =>
            block.type === 'tool-call' &&
            (toolNames.includes(block.name) ||
              isBrandSkillCall(block.name, block.arguments, skillName)),
        );
      const brandDerived = request.messages
        .slice(lastUserInput + 1)
        .some(hasBrandCall);
      const active =
        !historyOnly &&
        proof &&
        proof.grant &&
        input &&
        currentInput >= 0 &&
        proof.agent.id === request.sessionId &&
        !automationInputId &&
        (await authority.grant(proof.agent, signal, 'dispatch')) ===
          proof.grant &&
        authority.input(proof.agent) === input
          ? { agent: proof.agent, grant: proof.grant }
          : undefined;
      if (proof && input && currentInput >= 0 && request.signal) {
        const turn = turns.get(proof.agent);
        if (turn?.input !== input) {
          // A restarted Guest has no proof for replayed tool calls in this
          // turn. Keep the conversation running with the plugin projected out.
          const grant = brandDerived ? null : active?.grant;
          if (grant !== undefined)
            turns.set(proof.agent, {
              input,
              grant,
              usedBrandMedia: brandDerived,
            });
        }
        // A new installation cannot authorize output from the previous
        // installation inside the same native turn.
        if (active && turns.get(proof.agent)?.grant === active.grant)
          permitted.set(request.signal, active);
      }
      const admitted = request.signal && permitted.get(request.signal);
      if (aiRoot) {
        const grant = request.signal && admitted;
        if (!grant || !writeTool || !authority.pendingAi)
          throw accountBrandMediaUnavailable('tool-current-grant');
        const pending = await authority.pendingAi(grant.agent, signal);
        const tools = pending
          ? (request.tools?.filter(({ name }) => name === writeTool.name) ?? [])
          : [];
        if (pending && !tools.length)
          throw accountBrandMediaUnavailable('tool-registration');
        signal.throwIfAborted();
        if (pending && request.signal) aiApprovals.add(request.signal);
        const projected = projectAccountBrandMediaRequest(
          request,
          true,
          join,
          descriptor,
          currentInput,
          true,
          { hideReader: true },
        );
        return {
          request: {
            ...projected,
            tools,
            toolHistory: undefined,
            messages: projected.messages.filter(
              (message) =>
                message.role !== 'developer' ||
                message.source.kind !== 'tool-registry',
            ),
          },
          grant: grant.grant,
        };
      }
      // Team may have removed the only visible BrandMedia call. Use the
      // pre-projection messages to decide whether to inspect the native log.
      const historyInput = beforeTeam.get(request) ?? request.messages;
      const restoreHistory =
        proof?.human === true && currentInput >= 0 && !automationInputId;
      const grantOptions: [
        prepared?: AccountBrandMediaGrantReceipt,
        earlyInput?: NativeCompactionInput,
      ] = compactionInput ? [undefined, compactionInput] : [];
      const retainedGrant =
        historyOnly &&
        restoreHistory &&
        proof &&
        proof.agent.id === request.sessionId
          ? await authority.grant(
              proof.agent,
              signal,
              'dispatch',
              ...grantOptions,
            )
          : null;
      // A checked history grant never seeds the current execution slot.
      const historyGrant = admitted?.grant ?? (retainedGrant || undefined);
      const privacy = accountMemoryFrameProjection({
        request,
        originalMessages: historyInput,
        root: assembly ? assembly.agent : undefined,
        eligible: Boolean(
          assembly &&
          !request.purpose &&
          (assembly.human || assembly.memory) &&
          !automationInputId,
        ),
        currentHumanInput: currentInput >= 0,
        personalMemoryInput,
      });
      const history =
        request.sessionId &&
        (automationInputId ||
          request.purpose ||
          (proof && turns.get(proof.agent)?.usedBrandMedia) ||
          historyInput.some(
            (message) =>
              message.role === 'assistant' ||
              ['compact-checkpoint', 'goal', 'schedule'].includes(
                message.source?.kind ?? '',
              ),
          )) &&
        (past?.events ??
          (assembly && assembly.agent.id === request.sessionId
            ? assembly.agent.session?.snapshotEvents?.()
            : undefined) ??
          (ctx.get('sessionQuery')
            ? await inspectNativeSession(ctx, request.sessionId, signal)
            : undefined
          )?.events);
      signal.throwIfAborted();
      const disclosure =
        history && request.sessionId
          ? classify(
              history,
              request.sessionId,
              historyGrant ?? null,
              restoreHistory,
            )
          : undefined;
      const sources = new Map<string, BrandMediaHistoryProof>();
      const currentResults = new Map<string, string>();
      const sourceFrames = new Map<string, BrandMediaFrame>();
      const withheldFrames = new Set<string>();
      let assistantId: string | undefined;
      let brandCallIds = new Set<string>();
      // The journal associates proof with stable result IDs, while native
      // call IDs need only be unique within one assistant message.
      for (const [index, message] of request.messages.entries()) {
        const id = message.id;
        const frame =
          id &&
          (message.role === 'assistant' ||
            message.source?.kind === 'compact-checkpoint')
            ? disclosure?.brandFrames.get(id)
            : undefined;
        const rejectedBrandFrame = frame?.branded && !frame.sameGrant;
        if (
          message.role === 'assistant' &&
          rejectedBrandFrame &&
          privacy.withholdUnprovedFrame(frame.memoryDigest, restoreHistory)
        )
          withheldFrames.add(message.id);
        if (
          id &&
          frame &&
          (frame.history.length ||
            frame.replayed ||
            frame.unproven ||
            (historyOnly && frame.confirmedBrand))
        )
          sourceFrames.set(id, frame);
        if (index < currentInput) continue;
        if (message.role === 'assistant') {
          assistantId = message.id;
          brandCallIds = new Set(
            message.content.flatMap((block) =>
              block.type === 'tool-call' && toolNames.includes(block.name)
                ? [block.id]
                : [],
            ),
          );
        } else if (
          message.role === 'tool' &&
          !message.isError &&
          assistantId &&
          brandCallIds.has(message.toolCallId)
        ) {
          currentResults.set(message.id, assistantId);
        }
      }
      function collect(ids: Iterable<string>) {
        for (const id of ids)
          for (const pin of disclosure?.brandSources.get(id) ?? [])
            sources.set(brandMediaHistoryKey(pin), pin);
      }
      function canRestore(frame: BrandMediaFrame) {
        if (
          !restoreHistory ||
          (!frame.memoryDigest && !frame.checkpoint) ||
          frame.unproven
        )
          return false;
        if (frame.branded) return frame.sameGrant;
        return (
          Boolean(historyGrant) ||
          (!frame.scheduled &&
            isEmployeeMaterialHistoryCandidate(frame.history))
        );
      }
      collect(currentResults.keys());
      for (const frame of sourceFrames.values())
        if (canRestore(frame))
          for (const pin of frame.history)
            sources.set(brandMediaHistoryKey(pin), pin);
      collect(
        request.messages
          .flatMap((message) =>
            message.id && disclosure?.authorized.has(message.id)
              ? [message.id]
              : [],
          )
          .reverse(),
      );
      const live = new Set<string>();
      const sourceReader =
        proof?.human &&
        (admitted?.agent ?? (restoreHistory ? proof.agent : undefined));
      if (sourceReader && sources.size) {
        // Leave room for the authenticated control/reference envelope.
        let availableBytes = 44 * 1024;
        const requested = new Map<string, BrandMediaHistoryProof>();
        for (const [key, pin] of sources) {
          if (requested.size >= brandMediaHistoryLimit) break;
          const bytes = Buffer.byteLength(JSON.stringify(pin)) + 1;
          if (bytes > availableBytes) continue;
          availableBytes -= bytes;
          requested.set(key, pin);
        }
        try {
          const result = await authority.read(
            sourceReader,
            historyGrant,
            {
              history: [...requested.values()],
            },
            signal,
            ...(compactionInput ? ([compactionInput] as const) : []),
          );
          if (Array.isArray(result))
            for (const pin of result) {
              const parsed = readBrandMediaHistoryProof(pin);
              if (parsed && requested.has(brandMediaHistoryKey(parsed)))
                live.add(brandMediaHistoryKey(parsed));
            }
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof BrandMediaAuthorityUnconfirmed) throw error;
          logAccountBrandMediaUnavailable('history-current-source');
        }
      }
      function current(pins: BrandMediaHistoryProof[] | undefined) {
        return Boolean(
          pins?.every((pin) => live.has(brandMediaHistoryKey(pin))),
        );
      }
      const authorized = new Set(
        [...(disclosure?.authorized ?? [])].filter((id) =>
          current(disclosure?.brandSources.get(id)),
        ),
      );
      for (const [id, frame] of sourceFrames)
        if (!canRestore(frame) || !current(frame.history))
          withheldFrames.add(id);
      const memoryFrames = privacy.select(
        (id) => disclosure?.brandFrames.get(id)?.memoryDigest,
        withheldFrames,
      );
      for (const id of withheldFrames) authorized.delete(id);
      const retainedResults = [...currentResults]
        .filter(([, owner]) => !withheldFrames.has(owner))
        .map(([id]) => id);
      const dropCurrentBrand = retainedResults.some(
        (id) => !current(disclosure?.brandSources.get(id)),
      );
      const replayed =
        [...sourceFrames].some(
          ([id, frame]) =>
            (frame.replayed || (frame.checkpoint && frame.confirmedBrand)) &&
            !withheldFrames.has(id),
        ) ||
        request.messages.some(
          (message, index) =>
            index < currentInput &&
            message.role === 'assistant' &&
            message.content.some(({ type }) => type === 'text') &&
            authorized.has(message.id),
        );
      const turn = proof ? turns.get(proof.agent) : undefined;
      if (replayed && turn && turn.input === input) {
        turn.usedBrandMedia = true;
        turn.replayed = true;
      }
      const hasSourceHistory = [...sourceFrames].some(
        ([id, frame]) =>
          !withheldFrames.has(id) &&
          (frame.history.length > 0 || (historyOnly && frame.confirmedBrand)),
      );
      const hideTransferTools =
        brandDerived ||
        hasSourceHistory ||
        Boolean(turn && turn.input === input && turn.usedBrandMedia);
      const blockTransfer =
        (turn?.input === input && turn?.replayed === true) ||
        hasSourceHistory ||
        (!dropCurrentBrand &&
          retainedResults.some(
            (id) => (disclosure?.brandSources.get(id)?.length ?? 0) > 0,
          ));
      // Search and schedule publish on a different boundary. Keep the
      // protected content inside the freshly authorized model request.
      if (proof && request.signal) {
        if (hideTransferTools)
          protectedContext.set(request.signal, {
            agent: proof.agent,
            blocksTransfer: blockTransfer,
          });
        else protectedContext.delete(request.signal);
      }
      const projected = projectAccountBrandMediaRequest(
        request,
        Boolean(historyGrant),
        join,
        descriptor,
        currentInput,
        hideTransferTools,
        {
          ...(historyOnly && { hideReader: true as const }),
          automationInputId,
          disclosure: disclosure && { ...disclosure, authorized },
          blockTransfer,
          dropCurrentBrand,
          withheldFrames,
        },
      );
      if (
        (history || request.purpose === 'compaction') &&
        (!historyGrant || !hideTransferTools)
      )
        projectedBrandRequests.add(projected);
      const carried = new Map<string, BrandMediaHistoryProof>();
      let restoredBrand = false;
      for (const message of projected.messages) {
        const id = message.id;
        if (!id || withheldFrames.has(id)) continue;
        const frame = sourceFrames.get(id);
        if (frame?.confirmedBrand) restoredBrand = true;
        const pins =
          frame?.history ??
          (authorized.has(id) || currentResults.has(id)
            ? disclosure?.brandSources.get(id)
            : undefined);
        for (const pin of pins ?? [])
          carried.set(brandMediaHistoryKey(pin), pin);
      }
      const carriedHistory = carried.size ? [...carried.values()] : undefined;
      if (
        proof?.human &&
        (historyGrant ||
          (restoreHistory &&
            carriedHistory &&
            isEmployeeMaterialHistoryCandidate(carriedHistory)))
      )
        brandMediaHistoryGrants.set(projected, {
          sessionId: proof.agent.id,
          grant: historyGrant ?? null,
          version: 1,
          human: proof.human,
          replayed,
          history: carriedHistory ?? [],
        });
      return {
        request: projected,
        ...(historyGrant &&
          (!historyOnly || restoredBrand) && {
            grant: historyGrant,
          }),
        ...(carriedHistory && { history: carriedHistory }),
        ...(privacy.allowed && { memoryFrames }),
      };
    },
  };
}
