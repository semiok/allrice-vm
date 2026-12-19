import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry';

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

/** Apply the employee tool boundary before the native registry mounts presets. */
export default class EmployeeAgentPresets extends AgentPresetRegistry {
  register(definition) {
    return super.register({
      ...definition,
      plugins: managedPlugins(definition.plugins),
    });
  }
}
