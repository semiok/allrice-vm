import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type SystemPrompt from '@deepseek-ai/dsh-system-prompt';

type Assembly = NonNullable<Parameters<SystemPrompt['assemble']>[0]>;
type PromptConfig = {
  includeHarnessIdentity?: boolean;
  personaPrefix?: string;
};

const toolDeclarations = new WeakMap<Assembly, readonly ToolSchema[]>();
const assemblySources = new WeakMap<object, object>();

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
        // A preview without a loop-owned ToolStep may refresh the registry
        // during assembly. Loop-owned steps keep their captured definitions.
        if (context.toolStep === undefined && selected.size) {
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
  const { default: Native } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-system-prompt')).href
  )) as { default: typeof SystemPrompt };
  await ctx.plugin(accountSystemPrompt(Native), config.prompt).await();
}
