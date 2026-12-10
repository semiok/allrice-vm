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
