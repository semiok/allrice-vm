import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWorkerCapabilities } from './runtime-capabilities.js';
import { DSH_DISTRIBUTION_CURRENT_VERSION } from './dsh-distribution.js';

let directory: string;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function fixture(content: string) {
  directory = mkdtempSync(resolve(tmpdir(), 'allrice-capabilities-'));
  symlinkSync(
    resolve(import.meta.dirname, '../../node_modules'),
    resolve(directory, 'node_modules'),
    'dir',
  );
  const path = resolve(directory, 'profile.yml');
  writeFileSync(path, content);
  return path;
}
describe('Worker capability facts', () => {
  it('reads the installed composition, including entries absent from the old UI catalog', () => {
    const result = readWorkerCapabilities(randomUUID());
    expect(result.profileStatus).toBe('read');
    expect(result.version).toBe(DSH_DISTRIBUTION_CURRENT_VERSION);
    expect(result.components.find((c) => c.id === 'agent-loop')).toMatchObject({
      packageName: '@deepseek-ai/dsh-agent-loop',
      version: result.version,
      state: 'configured',
    });
    expect(result.components.find((c) => c.id === 'llm')).toEqual({
      id: 'llm',
      packageName: '@deepseek-ai/dsh-llm',
      version: result.version,
      state: 'configured',
    });
    expect(result.components.find((c) => c.id === 'session-title')?.state).toBe(
      'configured',
    );
    expect(
      result.components.find((c) => c.id === 'allrice-session-reference'),
    ).toMatchObject({
      packageName: '@deepseek-ai/dsh-session-reference',
      version: result.version,
      state: 'configured',
    });
    expect(result.components.every((c) => c.version)).toBe(true);
    expect(
      result.components
        .filter((c) => c.state === 'conditional')
        .map((c) => c.id),
    ).toEqual([
      'native-subagent-spawn',
      'native-subagent-fork',
      'native-approval',
      'native-tool-subagent',
      'native-tool-subagent-fork',
      'native-subagent-control',
    ]);
    expect(
      result.components
        .filter((c) => !['configured', 'conditional'].includes(c.state))
        .map(({ id, state }) => ({ id, state })),
    ).toEqual([
      { id: 'ui-cua', state: 'disabled' },
      { id: 'cua-runtime', state: 'disabled' },
    ]);
  });
  it('does not execute !!js, disclose config, or count disabled/missing/conditional entries as configured', () => {
    const profilePath = fixture(`
- id: enabled
  name: '@deepseek-ai/dsh-session'
  config:
    apiKey: synthetic-secret-never-published
    probe: !!js (() => { throw new Error('must not execute') })()
- id: disabled
  name: '@deepseek-ai/dsh-session'
  disabled: true
- id: conditional
  name: '@deepseek-ai/dsh-session'
  disabled: !!js process.env.SYNTHETIC_FLAG
- id: missing
  name: '@allrice/nonexistent-plugin'
`);
    const result = readWorkerCapabilities(randomUUID(), { profilePath });
    expect(
      result.components
        .filter((c) => c.id !== 'allrice-session-reference')
        .map((c) => c.state),
    ).toEqual(['configured', 'disabled', 'conditional', 'missing']);
    expect(
      result.components.find((c) => c.id === 'allrice-session-reference')
        ?.state,
    ).toBe('configured');
    expect(JSON.stringify(result)).not.toMatch(
      /synthetic-secret|SYNTHETIC_FLAG|must not execute/,
    );
  });
  it('reports a missing shipped projection without exposing a local path', () => {
    const profilePath = fixture(`
- id: llm
  name: './allrice-mcp-model-projection.mjs'
`);
    const result = readWorkerCapabilities(randomUUID(), { profilePath });
    expect(result.profileStatus).toBe('read');
    expect(result.components.find((c) => c.id === 'llm')).toEqual({
      id: 'llm',
      packageName: '@deepseek-ai/dsh-llm',
      version: null,
      state: 'missing',
    });
    expect(JSON.stringify(result)).not.toContain(directory);
  });
  it('reports an unreadable composition and a custom binary as unknown', () => {
    const profilePath = fixture('not-an-entry-list');
    expect(readWorkerCapabilities(randomUUID(), { profilePath })).toMatchObject(
      { profileStatus: 'unavailable', components: [] },
    );
    vi.stubEnv('ALLRICE_DSH_RUNTIME_COMMAND', '/synthetic/runtime');
    expect(readWorkerCapabilities(randomUUID())).toMatchObject({
      profileStatus: 'custom-runtime',
      version: null,
      components: [],
    });
  });
});
