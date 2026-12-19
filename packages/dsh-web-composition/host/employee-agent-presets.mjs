import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** @typedef {import('@deepseek-ai/dsh-agent-preset-registry').PresetDefinition} Preset */

/**
 * @param {Preset['plugins']} plugins
 * @returns {Preset['plugins']}
 */
function managedPlugins(plugins) {
  return plugins
    .filter(({ name }) => name !== '@deepseek-ai/dsh-plugin-manager/tools')
    .map((entry) => {
      const group =
        entry.group === true ||
        entry.name === 'cordis:group' ||
        entry.name === '@deepseek-ai/cordis-plugin-group';
      return group && Array.isArray(entry.config)
        ? { ...entry, config: managedPlugins(entry.config) }
        : entry;
    });
}

export const inject = ['profileContext'];

/**
 * @param {import('@deepseek-ai/cordis').Context & { profileContext: import('@deepseek-ai/dsh-app-boot').ProfileContext }} ctx
 * @param {{ default?: string, selectedDefault?: string }} config
 */
export async function apply(ctx, config) {
  // Native scope identities belong to the Host's module instance, even when
  // the employee profile resides in a separate pnpm installation.
  const host = createRequire(ctx.profileContext.installAnchor);
  const base = createRequire(
    host.resolve('@deepseek-ai/dsh-base/package.json'),
  );
  const { default: AgentPresetRegistry } =
    /** @type {typeof import('@deepseek-ai/dsh-agent-preset-registry')} */ (
      await import(
        pathToFileURL(base.resolve('@deepseek-ai/dsh-agent-preset-registry'))
          .href
      )
    );

  class EmployeeAgentPresets extends AgentPresetRegistry {
    /** @override @param {Preset} definition */
    register(definition) {
      return super.register({
        ...definition,
        plugins: managedPlugins(definition.plugins),
      });
    }
  }
  await ctx.plugin(EmployeeAgentPresets, config).await();
}
