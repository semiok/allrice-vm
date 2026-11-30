import type { DEntryEmployeePresetSnapshot } from '@allrice/contracts';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';

/** Account profiles can register several immutable presets against the same
 * composed infrastructure. Reuse the callers' approved native plugin roster. */
export function employeePresetDefinition(
  snapshot: DEntryEmployeePresetSnapshot,
  plugins: PresetDefinition['plugins'],
): PresetDefinition {
  // Employee identity is scoped inside the Agent preset. The account-level
  // profile supplies the remaining policy/tools and no employee personality.
  const basePersona = plugins.find(
    (entry) => entry.name === '@deepseek-ai/dsh-persona',
  );
  return {
    id: snapshot.agentPreset,
    name: snapshot.agentPreset,
    plugins: [
      ...plugins.filter((entry) => entry.name !== '@deepseek-ai/dsh-persona'),
      {
        ...basePersona,
        id: basePersona?.id ?? 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          ...basePersona?.config,
          prefix: snapshot.instructions
            .replaceAll('{', '\\u007b')
            .replaceAll('}', '\\u007d'),
          complete: false,
        },
      },
    ],
  };
}
