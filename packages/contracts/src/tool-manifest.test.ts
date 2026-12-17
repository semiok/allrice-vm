import { describe, expect, it } from 'vitest';
import {
  isTeamReturnVocationalTool,
  isTeamReturnVocationalToolName,
  vocationalManagedToolNames,
} from './vocational-managed-tools.ts';

import {
  allRiceToolManifest,
  withEmployeeCustomizationTools,
} from './tool-manifest.ts';

describe('AllRice tool manifest', () => {
  it('allows exactly the delivery tools in the Team return scope', () => {
    const allowed = [
      'workspace.document.read',
      'workspace.export.create',
      'workspace.skill.read',
    ];
    expect(
      vocationalManagedToolNames.filter(isTeamReturnVocationalTool).sort(),
    ).toEqual(allowed);
    const wireName = (ref: string) =>
      'mcp__allrice__vocational_' + ref.replaceAll('.', '_');
    expect(
      [
        ...vocationalManagedToolNames.map(wireName),
        wireName('author.personal.skill'),
        'mcp__allrice__memory_read',
        'mcp__allrice__memory_remember',
        'materials_project_query',
      ]
        .filter(isTeamReturnVocationalToolName)
        .sort(),
    ).toEqual(allowed.map(wireName));
  });

  it('registers native reconciliation, frozen resources, MCP and cloud execution', () => {
    const canonicalNames = allRiceToolManifest.map(
      (tool) => tool.canonicalName,
    );
    const nativeTools = allRiceToolManifest.filter(
      (tool) => tool.transport !== 'envelope',
    );
    const brokerNativeTools = allRiceToolManifest.filter(
      (tool) => tool.transport === 'dsh_broker_native',
    );
    const envelopeTools = allRiceToolManifest.filter(
      (tool) => tool.transport === 'envelope',
    );
    const searchTools = allRiceToolManifest.filter(
      (tool) => tool.transport === 'dsh_search',
    );
    expect(
      canonicalNames.filter((name) => name.startsWith('assistant.')),
    ).toEqual([]);
    const wireNames = nativeTools.map((tool) =>
      'dshWireName' in tool ? tool.dshWireName : undefined,
    );

    expect(new Set(canonicalNames).size).toBe(canonicalNames.length);
    expect(nativeTools.length).toBeGreaterThan(0);
    expect(brokerNativeTools).toHaveLength(
      nativeTools.length - searchTools.length,
    );
    expect(
      brokerNativeTools
        .filter((t) => t.canonicalName.startsWith('local.mcp.'))
        .map((t) => ({
          name: t.canonicalName,
          risk: t.risk,
          capability: t.capability,
        })),
    ).toEqual([
      {
        name: 'local.mcp.discover',
        risk: 'side_effect',
        capability: 'secret:use',
      },
      { name: 'local.mcp.call', risk: 'side_effect', capability: 'secret:use' },
    ]);
    expect(
      brokerNativeTools
        .filter((tool) =>
          ['local.process.status', 'local.process.stop'].includes(
            tool.canonicalName,
          ),
        )
        .map((tool) => ({
          name: tool.canonicalName,
          wireName: 'dshWireName' in tool ? tool.dshWireName : undefined,
          capability: tool.capability,
          risk: tool.risk,
        })),
    ).toEqual([
      {
        name: 'local.process.status',
        wireName: 'local_process_status',
        capability: 'storage:write',
        risk: 'read_only',
      },
      {
        name: 'local.process.stop',
        wireName: 'local_process_stop',
        capability: 'storage:write',
        risk: 'managed_write',
      },
    ]);
    expect(envelopeTools.map((tool) => tool.canonicalName)).toEqual([
      'automation.create',
    ]);
    expect(
      allRiceToolManifest.find(
        (tool) => tool.canonicalName === 'workspace.file.read',
      ),
    ).toMatchObject({
      transport: 'dsh_broker_native',
      dshWireName: 'workspace_file_read',
      risk: 'read_only',
      capability: 'storage:read',
    });
    expect(searchTools.map((tool) => tool.canonicalName)).toEqual([
      'web.search',
    ]);
    expect(wireNames.every(Boolean)).toBe(true);
    expect(new Set(wireNames).size).toBe(wireNames.length);
    expect(
      brokerNativeTools.find(
        (tool) => tool.canonicalName === 'browser.workspace',
      ),
    ).toMatchObject({
      dshWireName: 'browser_workspace',
      capability: 'network:outbound',
      risk: 'side_effect',
    });
    expect(
      brokerNativeTools.find(
        (tool) => tool.canonicalName === 'local.browser.workspace',
      ),
    ).toMatchObject({
      capability: 'network:outbound',
      risk: 'side_effect',
      dshWireName: 'local_browser_workspace',
    });
  });

  it('defines capability and risk metadata for every canonical tool', () => {
    expect(
      allRiceToolManifest.find((t) => t.canonicalName === 'local.preview.open'),
    ).toMatchObject({
      capability: 'network:outbound',
      transport: 'dsh_broker_native',
      dshWireName: 'local_preview_open',
    });
    for (const tool of allRiceToolManifest) {
      expect(tool.capability).toBeTruthy();
      expect(tool.risk).toBeTruthy();
      if (tool.transport === 'envelope') {
        expect('dshWireName' in tool).toBe(false);
      } else {
        expect('dshWireName' in tool).toBe(true);
      }
    }
  });
});

it('ignores published intrinsic grants and gives general instances only private style/install tools', () => {
  const declared = [
    'workspace.file.read',
    'workspace.brand_content.read',
    'workspace.employee.profile.update',
  ];
  expect(
    withEmployeeCustomizationTools(
      declared,
      ['storage:read', 'storage:write'],
      'general',
    ),
  ).toEqual([
    'workspace.file.read',
    'workspace.personal_skill.install',
    'workspace.personal_skill.version',
    'workspace.employee.profile.update',
  ]);
  expect(
    withEmployeeCustomizationTools(declared, ['storage:read'], 'general'),
  ).toEqual(['workspace.file.read']);
  expect(
    withEmployeeCustomizationTools(declared, ['storage:read', 'storage:write']),
  ).toEqual(['workspace.file.read']);
  const custom = withEmployeeCustomizationTools(
    declared,
    ['storage:read', 'storage:write'],
    'custom',
  );
  expect(custom).toContain('workspace.brand_content.read');
  for (const stage of [
    'inspect',
    'save_candidate',
    'restore_candidate',
    'test',
    'test_status',
    'prepare_activation',
    'activate',
  ])
    expect(custom).not.toContain(`workspace.employee.method.${stage}`);
});
