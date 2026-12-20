import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions, ToolSchema } from '@deepseek-ai/dsh-llm';
import type {
  default as SystemPrompt,
  joinContextSections,
} from '@deepseek-ai/dsh-system-prompt';
import type { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import type { ToolDefinition, ToolsService } from '@deepseek-ai/dsh-tools';

type Assembly = NonNullable<Parameters<SystemPrompt['assemble']>[0]>;
type PromptConfig = {
  includeHarnessIdentity?: boolean;
  personaPrefix?: string;
};

const toolDeclarations = new WeakMap<Assembly, readonly ToolSchema[]>();
const assemblySources = new WeakMap<object, object>();
const refreshedSteps = new WeakMap<ToolStep, ToolStep>();

export function accountPromptToolStep(step: ToolStep): ToolStep {
  return refreshedSteps.get(step) ?? step;
}

/** Capture approved replacements without mutating the original loop step. */
export function refreshAccountPromptToolStep(
  step: ToolStep,
  definitions: readonly ToolDefinition[],
) {
  if (!definitions.some((definition) => !step.declares(definition))) {
    refreshedSteps.delete(step);
    return;
  }
  const declared = new Map(step.declarations.map((tool) => [tool.name, tool]));
  for (const definition of definitions)
    declared.set(definition.name, definition);
  // Use the Agent's native class. This file runs on the retained work disk,
  // outside the sealed CLI's package tree.
  const NativeStep = step.constructor as typeof ToolStep;
  const refreshed = NativeStep.capture(
    { getAll: () => [...declared.values()] },
    step.agent,
  );
  refreshedSteps.set(step, refreshed);
}

/** Send the same checked step to the native batch service that runs it. */
export function accountTools(Native: typeof ToolsService): typeof ToolsService {
  return class AccountTools extends Native {
    override execute(input: Parameters<ToolsService['execute']>[0]) {
      const replacement = input.toolStep && refreshedSteps.get(input.toolStep);
      return super.execute(
        replacement && replacement.agent === input.agent
          ? { ...input, toolStep: replacement }
          : input,
      );
    }
  };
}

/** Recover the exact input that entered an active native prompt assembly. */
export function accountPromptAssemblySource(context: object): object {
  return assemblySources.get(context) ?? context;
}

/** Record the declarations admitted after the account assembly checks. */
export function admitAccountPromptTools(
  context: Assembly,
  tools: readonly ToolSchema[],
) {
  toolDeclarations.set(context, tools);
}

/** Keep the native presentation and system writes. Publish the checked account
 * declarations before DSH uses them for request headers or model calls. */
export function accountSystemPrompt(
  Native: typeof SystemPrompt,
): typeof SystemPrompt {
  return class AccountSystemPrompt extends Native {
    private readonly assembling = new WeakSet<Assembly>();
    private readonly guarded = new WeakSet<
      Awaited<ReturnType<SystemPrompt['assemble']>>
    >();

    override refreshContext(
      ...args: Parameters<SystemPrompt['refreshContext']>
    ) {
      const refreshed = super.refreshContext(...args);
      if (!this.guarded.has(args[0])) return refreshed;
      // RC.4 can restore required contexts after the original assembly.
      // Keep only the subagent contexts admitted for this native step.
      const names = new Set(args[0].contexts.map(({ name }) => name));
      return {
        ...refreshed,
        contexts: refreshed.contexts.filter(
          ({ name }) =>
            (name !== 'subagent:identity' && name !== 'tool:subagent:depth') ||
            names.has(name),
        ),
      };
    }

    override async assemble(input: Assembly = {}) {
      if (input.agent === undefined) return super.assemble(input);
      // Reassembly of the same step keeps the proof key. Independent calls
      // receive their own key even if a caller reuses an input object.
      if (this.assembling.has(input)) return super.assemble(input);
      const context = { ...input };
      this.assembling.add(context);
      assemblySources.set(context, accountPromptAssemblySource(input));
      try {
        const prompt = await super.assemble(context);
        context.signal?.throwIfAborted();
        const admitted = toolDeclarations.get(context);
        if (!admitted) return prompt;
        const selected = new Map(admitted.map((tool) => [tool.name, tool]));
        const tools = prompt.tools.flatMap(({ name }) => {
          const tool = selected.get(name);
          selected.delete(name);
          return tool ? [tool] : [];
        });
        // Include only new declarations already pinned by the loop's
        // execution step, or explicitly admitted in a standalone preview.
        if (
          selected.size &&
          (!context.toolStep || refreshedSteps.has(context.toolStep))
        ) {
          tools.push(...selected.values());
          tools.sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
          );
        }
        const checked = { ...prompt, tools: structuredClone(tools) };
        this.guarded.add(checked);
        return checked;
      } finally {
        assemblySources.delete(context);
        toolDeclarations.delete(context);
        this.assembling.delete(context);
      }
    }
  };
}

const retiredSections = new Map<
  string,
  Parameters<SystemPrompt['getSectionOrder']>[0]
>([
  ['harness:identity', 'HARNESS_IDENTITY'],
  ['harness:source', 'HARNESS_SOURCE'],
  ['app:web-surface', 'WEB_SURFACE'],
]);

/** Retained RC.4 journals can still have the upstream blocks in their
 * additive history. Remove only those attributed sections at model egress. */
export function withoutLegacyHarnessPrompt(
  request: GenerateOptions,
  join: typeof joinContextSections,
): GenerateOptions {
  let changed = false;
  const messages = request.messages.map(
    (message): GenerateOptions['messages'][number] => {
      if (
        message.role === 'system' &&
        message.source.kind === 'system-prompt' &&
        message.source.sections
      ) {
        const removed = new Set<number>();
        const sections = message.source.sections.filter((section) => {
          if (!retiredSections.has(section.name)) return true;
          if (section.state === 'active') removed.add(section.contentIndex);
          for (const index of section.noticeIndex ?? []) removed.add(index);
          return false;
        });
        if (sections.length === message.source.sections.length) return message;
        changed = true;
        return {
          ...message,
          content: message.content.map((block, index) =>
            removed.has(index) ? { type: 'text', text: '' } : block,
          ),
          source: { ...message.source, sections },
        };
      }
      if (
        message.role === 'user' &&
        message.id !== undefined &&
        message.source.kind === 'runtime-context' &&
        message.source.form === 'snapshot'
      ) {
        const sections = message.source.sections.filter(
          ({ name }) => !retiredSections.has(name),
        );
        if (sections.length === message.source.sections.length) return message;
        changed = true;
        return {
          ...message,
          content: [{ type: 'text', text: join(sections) }],
          source: { ...message.source, sections },
        };
      }
      return message;
    },
  );
  return changed ? { ...request, messages } : request;
}

export const inject = ['sessionProjections'];

/** Load the native plugin from the exact Guest CLI installation. */
export async function apply(
  ctx: Context,
  config:
    | { cliPath: string; prompt: PromptConfig }
    | { employeePersonaGuidance: string },
) {
  if ('employeePersonaGuidance' in config) {
    await ctx.inject(['systemPrompt'], (scope) => {
      const prompt = scope.systemPrompt;
      prompt.section({
        name: 'allrice:employee-persona-guidance',
        order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
        text: `Employee persona takes priority over conversation history. ${config.employeePersonaGuidance}`,
        interpolate: false,
      });
      // Empty replacements retire upstream instructions in a retained session
      // without adding a system block to a fresh employee session.
      for (const [name, order] of retiredSections) {
        prompt.section({
          name,
          order: prompt.getSectionOrder(order),
          text: '',
          replacement: '',
        });
      }
    });
    return;
  }
  const cli = createRequire(config.cliPath);
  const sdk = createRequire(
    cli.resolve('@deepseek-ai/dsh-sdk-minimal/package.json'),
  );
  const [{ default: Prompt }, { default: Tools }] = await Promise.all([
    import(
      pathToFileURL(sdk.resolve('@deepseek-ai/dsh-system-prompt')).href
    ) as Promise<{ default: typeof SystemPrompt }>,
    import(
      pathToFileURL(sdk.resolve('@deepseek-ai/dsh-tools')).href
    ) as Promise<{ default: typeof ToolsService }>,
  ]);
  await ctx.plugin(accountSystemPrompt(Prompt), config.prompt).await();
  await ctx.plugin(accountTools(Tools), {}).await();
}
