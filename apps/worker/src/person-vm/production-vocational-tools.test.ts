import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { nilObjectId, vocationalManagedToolNames } from '@allrice/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactReviewError,
  DataAccessError,
  ProjectWorkspaceError,
  requiredVocationalToolRefsDeclared,
  RuntimePolicyError,
  vocationalToolFeatureEnabled,
} from '@allrice/database';
import { HandlerError } from '../errors.js';
import {
  logVocationalToolFailure,
  vocationalTools,
  validateVocationalToolInput,
} from './production-vocational-tools.js';

describe('production vocational tool feature gates and diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('hides cloud-execution-only tools when ALLRICE_CLOUD_RUNNER_ENABLED=0 without breaking sibling tools', () => {
    vi.stubEnv('ALLRICE_ENV', 'development');
    vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '0');
    vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '1');
    vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');

    expect(vocationalToolFeatureEnabled('python.execute')).toBe(false);
    expect(vocationalToolFeatureEnabled('cloud.process.execute')).toBe(false);
    expect(
      vocationalToolFeatureEnabled('workspace.reconciliation.export'),
    ).toBe(false);

    expect(vocationalToolFeatureEnabled('browser.workspace')).toBe(true);
    expect(vocationalToolFeatureEnabled('browser.run')).toBe(true);
    expect(vocationalToolFeatureEnabled('workspace.document.read')).toBe(true);
    expect(vocationalToolFeatureEnabled('workspace.skill.read')).toBe(true);
    expect(vocationalToolFeatureEnabled('workspace.export.create')).toBe(true);
    expect(vocationalToolFeatureEnabled('workspace.project')).toBe(true);

    const scientificRefs = [
      'workspace.document.read',
      'workspace.skill.read',
      'python.execute',
      'workspace.export.create',
    ];
    expect(
      requiredVocationalToolRefsDeclared(
        scientificRefs,
        new Set([
          'workspace.document.read',
          'workspace.skill.read',
          'workspace.export.create',
        ]),
      ),
    ).toBe(true);
    expect(
      requiredVocationalToolRefsDeclared(
        scientificRefs,
        new Set(['workspace.export.create']),
      ),
    ).toBe(false);
  });

  it('hides browser-control-only tools when ALLRICE_BROWSER_CONTROL_ENABLED=0 or runtime policy is disabled', () => {
    vi.stubEnv('ALLRICE_ENV', 'development');
    vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '1');
    vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '0');
    vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');

    expect(vocationalToolFeatureEnabled('browser.workspace')).toBe(false);
    expect(vocationalToolFeatureEnabled('browser.run')).toBe(false);
    expect(vocationalToolFeatureEnabled('python.execute')).toBe(true);
    expect(vocationalToolFeatureEnabled('cloud.process.execute')).toBe(true);

    vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '0');
    expect(vocationalToolFeatureEnabled('python.execute')).toBe(false);
    expect(vocationalToolFeatureEnabled('browser.workspace')).toBe(false);
    expect(vocationalToolFeatureEnabled('workspace.export.create')).toBe(true);
  });

  it('logs exact vetted diagnostic error codes instead of UNKNOWN and preserves ABORTED/UNKNOWN boundaries', () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pythonTool = vocationalTools.find(
      ({ ref }) => ref === 'python.execute',
    )!;
    const browserTool = vocationalTools.find(
      ({ ref }) => ref === 'browser.workspace',
    )!;
    const exportTool = vocationalTools.find(
      ({ ref }) => ref === 'workspace.export.create',
    )!;
    const signal = new AbortController().signal;

    const vettedCases: [string, unknown, string][] = [
      [
        pythonTool.name,
        new RuntimePolicyError('runtime_policy_disabled'),
        'runtime_policy_disabled',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('cloud_grant_unavailable'),
        'cloud_grant_unavailable',
      ],
      [
        browserTool.name,
        new RuntimePolicyError('browser_authority_unavailable'),
        'browser_authority_unavailable',
      ],
      [
        browserTool.name,
        new RuntimePolicyError('static_browser_grant_denied'),
        'static_browser_grant_denied',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('cloud_input_not_authorized'),
        'cloud_input_not_authorized',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('cloud_input_changed'),
        'cloud_input_changed',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('cloud_project_identity_changed'),
        'cloud_project_identity_changed',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('run_or_frozen_configuration_changed'),
        'run_or_frozen_configuration_changed',
      ],
      [
        pythonTool.name,
        new RuntimePolicyError('cloud_worker_lease_changed'),
        'cloud_worker_lease_changed',
      ],
      [
        pythonTool.name,
        new ProjectWorkspaceError('source_unavailable'),
        'source_unavailable',
      ],
      [
        pythonTool.name,
        new ProjectWorkspaceError('source_changed'),
        'source_changed',
      ],
      [
        pythonTool.name,
        new ProjectWorkspaceError('project_mismatch'),
        'project_mismatch',
      ],
      [
        browserTool.name,
        new ArtifactReviewError('artifact_not_found'),
        'artifact_not_found',
      ],
      [browserTool.name, new DataAccessError('not_found'), 'not_found'],
      [
        pythonTool.name,
        new HandlerError('TOOL_NOT_AVAILABLE', 'unavailable', false),
        'TOOL_NOT_AVAILABLE',
      ],
      [
        pythonTool.name,
        new HandlerError('TOOL_SOURCE_CHANGED', 'changed', false),
        'TOOL_SOURCE_CHANGED',
      ],
      [
        exportTool.name,
        new HandlerError('EXPORT_PARENT_INVALID', 'invalid parent', false),
        'EXPORT_PARENT_INVALID',
      ],
      [
        exportTool.name,
        new HandlerError(
          'EXPORT_RECEIPT_NOT_ACCEPTED',
          'invalid receipt',
          false,
        ),
        'EXPORT_RECEIPT_NOT_ACCEPTED',
      ],
      [
        exportTool.name,
        new RuntimePolicyError('d_entry_export_replay_conflict'),
        'd_entry_export_replay_conflict',
      ],
    ];

    for (const [toolName, error, expectedCode] of vettedCases) {
      warnings.mockClear();
      logVocationalToolFailure(toolName, 'admission', signal, error);
      expect(warnings).toHaveBeenCalledWith(
        '[person-vm.vocational] failed',
        expect.objectContaining({
          stage: 'admission',
          errorCode: expectedCode,
          aborted: false,
        }),
      );
    }

    warnings.mockClear();
    logVocationalToolFailure(
      pythonTool.name,
      'admission',
      signal,
      new Error('unvetted internal text with secret'),
    );
    expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
      tool: 'python.execute',
      stage: 'admission',
      errorCode: 'UNKNOWN',
      aborted: false,
    });

    const aborted = new AbortController();
    aborted.abort();
    warnings.mockClear();
    logVocationalToolFailure(
      pythonTool.name,
      'admission',
      aborted.signal,
      new Error('cancelled'),
    );
    expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
      tool: 'python.execute',
      stage: 'admission',
      errorCode: 'ABORTED',
      aborted: true,
    });
  });
});

it('publishes the D-Entry export parent contract and admits a summary on creation', () => {
  const tool = vocationalTools.find(
    ({ ref }) => ref === 'workspace.export.create',
  )!;
  expect(tool.description).toContain('新建成果时省略 parentObjectId');
  expect(tool.parameters).toMatchObject({
    properties: {
      parentObjectId: {
        description: expect.stringContaining('最新版本的真实 objectId'),
      },
      changeSummary: { description: expect.stringContaining('新建或修订') },
    },
  });
  const validate = new AjvJsonSchemaValidator().getValidator(tool.parameters);
  const create = {
    fileName: 'summary.docx',
    format: 'docx',
    content: 'First draft',
    changeSummary: 'Initial publication',
  };
  for (const args of [create, { ...create, parentObjectId: nilObjectId }]) {
    expect(validate(args).valid).toBe(true);
    expect(() => validateVocationalToolInput(tool.name, args)).not.toThrow();
  }
  expect(() =>
    validateVocationalToolInput(tool.name, {
      ...create,
      parentObjectId: 'invalid',
    }),
  ).toThrow('parentObjectId');
});

it('publishes the PDF-only pages contract and keeps exact page validation', () => {
  const tool = vocationalTools.find(
    ({ ref }) => ref === 'workspace.document.read',
  )!;
  expect(tool.description).toContain('DOCX、XLSX、PPTX 必须省略 pages');
  expect(tool.description).toContain('includeStructure: true');
  expect(tool.parameters).toMatchObject({
    properties: {
      pages: {
        description: expect.stringContaining('仅 PDF 文档支持按页读取'),
      },
    },
  });
  const validate = new AjvJsonSchemaValidator().getValidator(tool.parameters);
  const objectId = '882a9d77-ce63-4f46-89d1-631a41ee9f15';
  for (const args of [
    { objectId, includeStructure: true },
    { objectId, pages: [1] },
  ]) {
    expect(validate(args).valid).toBe(true);
    expect(() => validateVocationalToolInput(tool.name, args)).not.toThrow();
  }
  for (const pages of [[], [0], [-1], [1.5], ['1'], Array(11).fill(1)]) {
    const args = { objectId, pages };
    expect(validate(args).valid).toBe(false);
    expect(() => validateVocationalToolInput(tool.name, args)).toThrow('pages');
  }
});

it('fuzzes published and admitted arguments for all 13 managed vocational tools', () => {
  const id = '882a9d77-ce63-4f46-89d1-631a41ee9f15';
  const nil = '00000000-0000-0000-0000-000000000000';
  const checksum = 'sha256:' + 'a'.repeat(64);
  const zero = 'sha256:' + '0'.repeat(64);
  const input = { path: 'input.csv', objectId: id, checksum };
  type ToolRef = (typeof vocationalManagedToolNames)[number];
  type FuzzCase = {
    args: Record<string, unknown>;
    path: string[];
    accepted?: unknown[];
    runtimeOnly?: string;
  };
  const cases: Record<ToolRef, FuzzCase> = {
    'wechat.article.search': {
      args: { query: 'public news' },
      path: ['limit'],
      accepted: [undefined],
    },
    'wechat.article.read': {
      args: { url: 'https://mp.weixin.qq.com/s/fixture' },
      path: ['url'],
    },
    'browser.workspace': {
      args: { command: 'close', workspaceId: id, fence: 1 },
      path: ['workspaceId'],
      runtimeOnly: nil,
    },
    'browser.run': { args: { url: 'https://example.org' }, path: ['url'] },
    'workspace.document.read': {
      args: { objectId: id },
      path: ['objectId'],
      runtimeOnly: nil,
    },
    'workspace.skill.read': {
      args: { skill: 'office', path: 'references/docx.md' },
      path: ['path'],
      accepted: [nil, zero],
    },
    'python.execute': {
      args: { script: 'print(1)', inputs: [input] },
      path: ['inputs', '0', 'objectId'],
      runtimeOnly: nil,
    },
    'workspace.export.create': {
      args: { fileName: 'report.txt', format: 'text', content: 'report' },
      path: ['parentObjectId'],
      accepted: [undefined, nil],
    },
    'cloud.process.execute': {
      args: {
        frozenScript: {
          skill: 'business-reconciliation',
          path: 'scripts/reconcile.mjs',
        },
        inputs: [input],
      },
      path: ['inputs', '0', 'checksum'],
      runtimeOnly: zero,
    },
    'workspace.reconciliation.export': {
      args: { artifactId: id, fileName: 'recon.xlsx' },
      path: ['artifactId'],
      runtimeOnly: nil,
    },
    'market.quote': { args: { symbol: 'SPY' }, path: ['symbol'] },
    'market.history': {
      args: { symbol: 'SPY' },
      path: ['interval'],
      accepted: [undefined],
    },
    'workspace.project': {
      args: { action: 'service_stop', serviceId: id },
      path: ['serviceId'],
      runtimeOnly: nil,
    },
  };
  const validator = new AjvJsonSchemaValidator();
  function fuzz(ref: ToolRef, row: FuzzCase) {
    const tool = vocationalTools.find((definition) => definition.ref === ref)!;
    const published = validator.getValidator(tool.parameters);
    expect(published(row.args).valid, ref).toBe(true);
    expect(
      () => validateVocationalToolInput(tool.name, row.args),
      ref,
    ).not.toThrow();
    for (const value of [undefined, null, '', nil, zero]) {
      const candidate = structuredClone(row.args);
      const field = row.path.at(-1)!;
      let entry = candidate;
      for (const key of row.path.slice(0, -1))
        entry = entry[key] as Record<string, unknown>;
      if (value === undefined) delete entry[field];
      else entry[field] = value;
      const valid = row.accepted?.includes(value) ?? false;
      expect(
        published(candidate).valid,
        `${ref} ${row.path.join('.')} ${String(value)}`,
      ).toBe(
        valid || (row.runtimeOnly !== undefined && row.runtimeOnly === value),
      );
      const check = () => validateVocationalToolInput(tool.name, candidate);
      if (valid) expect(check).not.toThrow();
      else expect(check).toThrow(HandlerError);
    }
  }
  for (const ref of vocationalManagedToolNames) fuzz(ref, cases[ref]);
  const project = {
    projectId: id,
    snapshot: { kind: 'artifact', id, checksum },
  };
  const bundle = {
    action: 'deliver',
    project,
    baseline: project,
    parentObjectId: id,
  };
  for (const path of [
    ['project', 'snapshot', 'id'],
    ['baseline', 'snapshot', 'checksum'],
    ['parentObjectId'],
  ]) {
    fuzz('workspace.project', {
      args: bundle,
      path,
      accepted: path.length === 1 ? [undefined] : [],
      runtimeOnly: path.at(-1) === 'checksum' ? zero : nil,
    });
  }
  const verification = {
    command: 'verify',
    artifact: { versionId: id, checksum },
    plan: { version: 1, steps: [{ type: 'title_equals', expected: 'Report' }] },
  };
  for (const field of ['versionId', 'checksum'])
    fuzz('browser.workspace', {
      args: verification,
      path: ['artifact', field],
      runtimeOnly: field === 'checksum' ? zero : nil,
    });
  fuzz('workspace.reconciliation.export', {
    args: { artifactId: id, fileName: 'recon.xlsx', parentObjectId: id },
    path: ['parentObjectId'],
    accepted: [undefined, nil],
  });
  fuzz('python.execute', {
    args: {
      ...cases['python.execute'].args,
      outputs: [
        {
          path: 'output.csv',
          fileName: 'output.csv',
          format: 'csv',
          parentObjectId: id,
        },
      ],
    },
    path: ['outputs', '0', 'parentObjectId'],
    accepted: [undefined],
    runtimeOnly: nil,
  });
  fuzz('market.history', {
    args: { symbol: 'SPY', range: '1mo' },
    path: ['range'],
    accepted: [undefined],
  });
  const exportTool = vocationalTools.find(
    ({ ref }) => ref === 'workspace.export.create',
  )!;
  expect(exportTool.parameters).not.toHaveProperty('properties.receipt');
  expect(() =>
    validateVocationalToolInput(exportTool.name, {
      ...cases['workspace.export.create'].args,
      receipt: zero,
    }),
  ).toThrow(expect.objectContaining({ code: 'EXPORT_RECEIPT_NOT_ACCEPTED' }));
  const author = vocationalTools.find(
    ({ ref }) => ref === 'workspace.skill.author',
  )!;
  for (const [field, value] of [
    ['installationId', nil],
    ['resourcePin', zero],
  ] as const) {
    const args = { operation: 'update', [field]: value };
    expect(validator.getValidator(author.parameters)(args).valid).toBe(true);
    expect(() => validateVocationalToolInput(author.name, args)).toThrow(
      HandlerError,
    );
  }
});
