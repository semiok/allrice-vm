import { expect, it } from 'vitest';
import { employeePresetDefinition } from './employee-instructions.js';

it('retains approved tools and treats employee profile braces as literal JSON text', () => {
  const read = { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' };
  const nativePersona = {
    id: 'persona',
    name: '@deepseek-ai/dsh-persona',
    config: { prefix: 'native default' },
  };
  const roster = [nativePersona, read];
  const preset = employeePresetDefinition(
    {
      agentPreset: 'employee-v1',
      employeeRevision: 1,
      employeeVersionId: 'version',
      instructions: '- 名称: "{{model}} {{未知}}"',
    },
    roster,
  );
  expect(preset.id).toBe('employee-v1');
  expect(preset.plugins[0]).toBe(read);
  const persona = preset.plugins.find(({ id }) => id === 'persona');
  expect(persona).toMatchObject({ config: { complete: false } });
  const prefix = persona?.config?.prefix;
  expect(typeof prefix).toBe('string');
  expect(prefix).not.toContain('{{');
  expect(JSON.parse(String(prefix).split(': ')[1]!)).toBe('{{model}} {{未知}}');
  expect(nativePersona.config.prefix).toBe('native default');
});
