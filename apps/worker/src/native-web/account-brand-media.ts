import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { ContextSnapshotSection } from '@deepseek-ai/dsh-llm/message';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SkillProviderControl } from '@deepseek-ai/dsh-skill';
import type { SkillCatalogSource } from '@deepseek-ai/dsh-tool-skill';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type { AccountBrandMediaGrantReceipt } from './account-capabilities/brand-media-wire.js';
import {
  projectedBrandRequests,
  readAccountToolDisclosure,
  type AccountToolDisclosure,
} from './account-capabilities/tool-disclosure.js';
const providerName = 'allrice-brand-media';
const contextName = 'allrice:brand-media';
const unavailable = 'D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE';
type BrandMediaFailureStage =
  | 'tool-registration'
  | 'tool-execution-scope'
  | 'tool-model-proof'
  | 'tool-current-grant'
  | 'search-current-grant'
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
  return Error(unavailable);
}
const isVocationalTool = (name: string) =>
  name.startsWith('mcp__allrice__vocational_');

export type AccountBrandMediaDescriptor = Readonly<{
  readTool: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;
  writeTool?: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;
  toolNames: readonly string[];
  skillName: string;
  skillContent: string;
}>;

type AccountBrandMediaAuthority = {
  input(agent: Agent): string | undefined;
  grant(
    agent: Agent,
    signal: AbortSignal,
    phase: 'assembly' | 'dispatch',
    prepared?: AccountBrandMediaGrantReceipt,
  ): Promise<string | null>;
  read(
    agent: Agent,
    grant: string,
    input: unknown,
    signal: AbortSignal,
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
  const { readTool, writeTool, toolNames, skillName, skillContent } =
    descriptor;
  const mounted = new WeakMap<Agent, ToolDefinition>();
  const readerPublished = new WeakMap<Agent, boolean>();
  const writers = new WeakMap<Agent, ToolDefinition>();
  const catalog = new WeakMap<Agent, SkillProviderControl>();
  const assembled = new WeakMap<
    AbortSignal,
    { agent: Agent; grant: string | null }
  >();
  const permitted = new WeakMap<AbortSignal, { agent: Agent; grant: string }>();
  const vocationalBlocked = new WeakMap<AbortSignal, Agent>();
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
  const listening = new WeakMap<Agent, string>();
  const turns = new WeakMap<
    Agent,
    { input: string; grant: string | null; usedBrandMedia: boolean }
  >();
  const isAiRoot = (agent: Agent) =>
    authority.rootKind?.(agent) === 'brand-media';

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
          const grant = listening.get(agent);
          const signal = options.signal
            ? AbortSignal.any([options.signal, lifetime])
            : lifetime;
          const current =
            grant && (await authority.grant(agent, signal, 'assembly'));
          return current && current === grant
            ? [{ ...skill, rank: 100, locator: grant }]
            : [];
        },
        async get(candidate, options) {
          const signal = options.signal
            ? AbortSignal.any([options.signal, lifetime])
            : lifetime;
          const grant = listening.get(agent);
          if (
            !grant ||
            candidate.locator !== grant ||
            (await authority.grant(agent, signal, 'dispatch')) !== grant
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
        listening.get(agent)
          ? `已授权读取品牌自媒体记录。用 ${skillName} 技能了解流程。选入、变更文章和发布等操作由品牌自媒体面板确认。`
          : '',
    });
    mounted.set(agent, definition);
    return true;
  }

  function mountWriter(agent: Agent) {
    if (!writeTool || !isAiRoot(agent) || writers.has(agent)) return false;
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

  return {
    isAiRoot,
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
      if (name === writeTool?.name && listening.has(agent))
        return writers.get(agent);
      if (
        name === readTool.name &&
        !isAiRoot(agent) &&
        ((retainReader && readerPublished.get(agent)) || listening.has(agent))
      )
        return mounted.get(agent);
    },
    async observe(
      agent: Agent,
      signal?: AbortSignal,
      readGrant = true,
      prepared?: AccountBrandMediaGrantReceipt,
      assemblySignal?: AbortSignal,
    ) {
      if (signal) {
        assembled.delete(signal);
        permitted.delete(signal);
        aiApprovals.delete(signal);
      }
      const readSignal = assemblySignal ?? signal;
      const active = readSignal
        ? AbortSignal.any([readSignal, lifetime])
        : lifetime;
      active.throwIfAborted();
      const previous = listening.get(agent);
      listening.delete(agent);
      if (!readGrant) {
        if (previous) catalog.get(agent)?.invalidate();
        if (readerPublished.has(agent) || isAiRoot(agent)) return false;
        // On a cold automated turn, keep the last native header's matching
        // reader schema for presentation. No execution grant is installed.
        const retained = agent.session
          .requestHeader()
          ?.tools?.some(
            (schema) =>
              schema.name === readTool.name &&
              schema.description === readTool.description &&
              !schema.deferLoading &&
              isDeepStrictEqual(schema.parameters, readTool.parameters),
          );
        readerPublished.set(agent, Boolean(retained));
        return retained ? mount(agent) : false;
      }
      const grant = await authority.grant(agent, active, 'assembly', prepared);
      active.throwIfAborted();
      if (previous !== grant) catalog.get(agent)?.invalidate();
      if (signal) assembled.set(signal, { agent, grant });
      const aiRoot = isAiRoot(agent);
      readerPublished.set(agent, Boolean(grant && !aiRoot));
      if (!grant) return false;
      const changed = aiRoot ? mountWriter(agent) : mount(agent);
      listening.set(agent, grant);
      return changed;
    },
    requiresGrant(name: string, args: unknown) {
      return (
        toolNames.includes(name) ||
        (name === 'skill' && hasSkillName(args, skillName))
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
      if (vocationalBlocked.get(signal) === agent) throw Error(unavailable);
    },
    async execute<T>(
      agent: Agent,
      assembledSignal: AbortSignal,
      signal: AbortSignal,
      next: () => Promise<T>,
    ) {
      const proof = permitted.get(assembledSignal);
      if (proof?.agent !== agent)
        throw accountBrandMediaUnavailable('tool-model-proof');
      if ((await authority.grant(agent, signal, 'dispatch')) !== proof.grant)
        throw accountBrandMediaUnavailable('tool-current-grant');
      signal.throwIfAborted();
      const turn = turns.get(agent);
      if (turn?.grant === proof.grant) turn.usedBrandMedia = true;
      vocationalBlocked.set(assembledSignal, agent);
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
    ) {
      if (request.signal) {
        permitted.delete(request.signal);
        aiApprovals.delete(request.signal);
      }
      const proof =
        !request.purpose && request.signal && assembled.get(request.signal);
      const caller = dispatchSignal ?? request.signal;
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime;
      const input = proof ? authority.input(proof.agent) : undefined;
      const currentInput = input
        ? request.messages.findIndex(
            ({ id, role, source }) =>
              id === input && role === 'user' && source?.kind === 'user',
          )
        : -1;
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
        proof &&
        proof.grant &&
        input &&
        currentInput >= 0 &&
        proof.agent.id === request.sessionId &&
        (await authority.grant(proof.agent, signal, 'dispatch')) === proof.grant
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
      const aiRoot = proof && isAiRoot(proof.agent);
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
      const turn = proof && turns.get(proof.agent);
      const hideVocational =
        brandDerived ||
        Boolean(turn && turn.input === input && turn.usedBrandMedia);
      // These physical backends do not hold a BrandMedia grant. After a
      // brand read, keep its derived data within the authorized tool path.
      if (proof && request.signal) {
        if (hideVocational) vocationalBlocked.set(request.signal, proof.agent);
        else vocationalBlocked.delete(request.signal);
      }
      // Team may have removed the only visible BrandMedia call. Use the
      // pre-projection messages to decide whether to inspect the native log.
      const historyInput = beforeTeam.get(request) ?? request.messages;
      const history =
        request.sessionId &&
        (automationInputId ||
          request.purpose === 'compaction' ||
          historyInput.some(
            (message) =>
              hasBrandCall(message) ||
              ['compact-checkpoint', 'goal', 'schedule'].includes(
                message.source?.kind ?? '',
              ),
          )) &&
        (await ctx.get('sessionController')?.inspect(request.sessionId, signal))
          ?.events;
      const projected = projectAccountBrandMediaRequest(
        request,
        Boolean(admitted),
        join,
        descriptor,
        currentInput,
        hideVocational,
        {
          automationInputId,
          disclosure: history
            ? readAccountToolDisclosure(
                history,
                (name, args) =>
                  toolNames.includes(name) ||
                  isBrandSkillCall(name, args, skillName),
              )
            : undefined,
        },
      );
      if (history && (!admitted || !hideVocational))
        projectedBrandRequests.add(projected);
      return {
        request: projected,
        ...(admitted && { grant: admitted.grant }),
      };
    },
  };
}

export function projectAccountBrandMediaRequest(
  request: GenerateOptions,
  allowed: boolean,
  join: typeof joinContextSections,
  { readTool, toolNames, skillName }: AccountBrandMediaDescriptor,
  currentInput = -1,
  hideVocational = false,
  projection: {
    automationInputId?: string;
    disclosure?: AccountToolDisclosure;
    hideReader?: true;
  } = {},
): GenerateOptions {
  const showReader = allowed && !projection.hideReader;
  const keep = ({ name }: { name: string }) =>
    (!hideVocational || !isVocationalTool(name)) &&
    (!toolNames.includes(name) || (showReader && name === readTool.name));
  const removedUpdates = new Set<string>();
  const revokedCalls = new Set<string>();
  const redactedRepeatedTools = new Set<string>();
  let brandHistory = false;
  const messages = request.messages.flatMap(
    (message, index): GenerateOptions['messages'] => {
      const source = message.source;
      const allowHistory = allowed && index >= currentInput;
      if (
        message.role === 'user' &&
        (source?.kind === 'user' ||
          (message.id &&
            (message.id === projection.automationInputId ||
              projection.disclosure?.boundaries.has(message.id)) &&
            ['schedule', 'goal'].includes(source?.kind ?? '')))
      )
        brandHistory = false;
      if (
        !allowHistory &&
        message.id &&
        projection.disclosure?.hidden.has(message.id)
      )
        return [];
      if (message.role === 'assistant') {
        // Native tool call IDs can repeat when a later assistant replies.
        // Associate the following results only with their owning assistant.
        revokedCalls.clear();
        const calls = message.content.filter(
          (block) => block.type === 'tool-call',
        );
        const isBrandCall = (call: (typeof calls)[number]) =>
          toolNames.includes(call.name) ||
          isBrandSkillCall(call.name, call.arguments, skillName);
        const projected =
          message.id && projection.disclosure?.projectedReplies.has(message.id);
        const afterBrandCall = !projected && brandHistory;
        brandHistory =
          !projected && (afterBrandCall || calls.some(isBrandCall));
        if (allowHistory) return [message];
        const ordinary = calls.filter((call) => {
          // Any later model step can carry a prior result into a tool.
          // Preserve independent calls in the first assistant frame.
          if (
            !afterBrandCall &&
            !isBrandCall(call) &&
            !(
              brandHistory &&
              (call.name === 'web_search' || isVocationalTool(call.name))
            )
          )
            return true;
          revokedCalls.add(call.id);
          return false;
        });
        for (const { name } of ordinary) redactedRepeatedTools.delete(name);
        for (const { id, name } of calls)
          if (revokedCalls.has(id)) redactedRepeatedTools.add(name);
        // Text and replay state from a reply after a BrandMedia call can
        // restate its result. Keep the Session transcript, but project only
        // unrelated structured calls from this part of the model history.
        if (!revokedCalls.size && !brandHistory) return [message];
        if (!ordinary.length) return [];
        // The original replay envelope can reproduce removed calls. Preserve
        // only neutral calls which still have results, using normal encoding.
        const { provider, model } = message.source;
        return [
          {
            ...message,
            content: ordinary,
            source: { kind: 'model' as const, provider, model },
          },
        ];
      }
      if (message.role === 'tool' && revokedCalls.has(message.toolCallId))
        return [];
      if (
        !allowHistory &&
        message.role === 'user' &&
        source?.kind === 'repeat-tool-reminder' &&
        source.form === 'notice' &&
        typeof source.summary === 'string'
      ) {
        const separator = source.summary.lastIndexOf(' × ');
        if (
          brandHistory ||
          (separator >= 0 &&
            redactedRepeatedTools.has(source.summary.slice(0, separator)))
        )
          return [];
      }
      if (
        (!allowHistory || projection.hideReader) &&
        message.role === 'user' &&
        source?.kind === 'skill-invocation' &&
        source.name === skillName
      )
        return [];
      if (
        !showReader &&
        message.role === 'user' &&
        message.id !== undefined &&
        source?.kind === 'skill-catalog'
      ) {
        const entries = source.entries.filter(({ name }) => name !== skillName);
        if (entries.length !== source.entries.length)
          return [
            {
              ...message,
              source: { ...source, entries },
              content: [{ type: 'text', text: renderSkillCatalog(entries) }],
            },
          ];
      }
      if (!showReader && message.role === 'user' && message.id !== undefined) {
        const snapshot = readRuntimeContextSnapshot(source);
        if (snapshot) {
          const sections = snapshot.filter(({ name }) => name !== contextName);
          if (sections.length === snapshot.length) return [message];
          const projection = { ...message.source, sections };
          return sections.length
            ? [
                {
                  ...message,
                  source: projection,
                  content: [{ type: 'text', text: join(sections) }],
                },
              ]
            : [];
        }
      }
      if (
        message.role !== 'developer' ||
        message.source.kind !== 'tool-registry'
      )
        return [message];
      const content = message.content.filter(
        (block) =>
          (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
          keep({ name: block.toolName }),
      );
      if (!content.length) removedUpdates.add(message.id);
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const history = request.toolHistory;
  return {
    ...request,
    messages,
    ...(request.tools && { tools: request.tools.filter(keep) }),
    ...(history && {
      toolHistory: {
        tools: history.tools.filter(keep),
        updates: history.updates
          .filter(({ messageId }) => !removedUpdates.has(messageId))
          .map((update) => ({
            ...update,
            additions: update.additions.filter(keep),
          })),
      },
    }),
  };
}

function readRuntimeContextSnapshot(
  source: unknown,
): readonly ContextSnapshotSection[] | undefined {
  if (
    !source ||
    typeof source !== 'object' ||
    !('kind' in source) ||
    source.kind !== 'runtime-context' ||
    !('form' in source) ||
    source.form !== 'snapshot' ||
    !('sections' in source) ||
    !Array.isArray(source.sections) ||
    !source.sections.every(
      (section: unknown): section is ContextSnapshotSection =>
        !!section &&
        typeof section === 'object' &&
        'name' in section &&
        typeof section.name === 'string' &&
        'text' in section &&
        typeof section.text === 'string',
    )
  )
    return;
  return source.sections;
}

function hasSkillName(args: unknown, skillName: string) {
  return (
    typeof args === 'object' &&
    args !== null &&
    'name' in args &&
    args.name === skillName
  );
}

function isBrandSkillCall(name: string, args: string, skillName: string) {
  if (name !== 'skill') return false;
  try {
    return hasSkillName(JSON.parse(args), skillName);
  } catch {
    return false;
  }
}

function renderSkillCatalog(entries: SkillCatalogSource['entries']) {
  return (
    'Available skills (use the skill tool by its exact name):\n' +
    entries.map(({ name, description }) => `${name}: ${description}`).join('\n')
  );
}
