import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type SystemPrompt from '@deepseek-ai/dsh-system-prompt';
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
  if (!definitions.some((definition) => !step.declares(definition))) return;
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

export const inject = ['sessionProjections'];

/** Load the native plugin from the exact Guest CLI installation. */
export async function apply(
  ctx: Context,
  config: { cliPath: string; prompt: PromptConfig },
) {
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
