import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  exportDEntryWorkspaceData: vi.fn(),
  exportDEntryReconciliation: vi.fn(),
  createDEntryReconciliationExport: vi.fn(),
  executeDEntryProjectWorkspace: vi.fn(),
  publishDEntryReconciliationExport: vi.fn(),
  withDEntryDataAction: vi.fn(),
}));

vi.mock('@allrice/database', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getDatabase: vi.fn(() => ({})),
    createDEntryReconciliationExport: mocks.createDEntryReconciliationExport,
    executeDEntryProjectWorkspace: mocks.executeDEntryProjectWorkspace,
    publishDEntryReconciliationExport: mocks.publishDEntryReconciliationExport,
    withDEntryDataAction: mocks.withDEntryDataAction,
  };
});

vi.mock('./handlers/delivery.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    exportDEntryWorkspaceData: mocks.exportDEntryWorkspaceData,
  };
});

import {
  DEntryVocationalInputError,
  prepareDEntryVocationalBackend,
  skillResourceRejection,
} from './d-entry-vocational-backends.js';
import { exportDEntryReconciliation } from './handlers/reconciliation.js';

const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const origin = 'https://allrice.bplabs.xyz';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ALLRICE_PUBLIC_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('builds a correction from the pins that survive delivery', () => {
  const source = (name: string, revision: string, path: string) => ({
    revision,
    source: {
      name,
      tier: 'market' as const,
      resources: [{ path, bytes: 10, checksum: 'sha256:' + '1'.repeat(64) }],
    },
  });
  const revoked = source('revoked', 'old', 'references/revoked.txt');
  const current = source('current', 'current', 'references/current.txt');
  const unknown = new DEntryVocationalInputError(
    '当前无法读取该技能。',
    'TOOL_SKILL_NOT_AVAILABLE',
    'wrong',
  );
  expect(
    skillResourceRejection(unknown, [revoked, current], undefined),
  ).toMatchObject({
    skillSource: { name: 'revoked', revision: 'old' },
  });
  const result = skillResourceRejection(unknown, [current], undefined);
  expect(result.text).toContain('references/current.txt');
  expect(result.text).not.toContain('revoked');
  expect(result).toMatchObject({
    skillSource: { name: 'current', revision: 'current' },
  });
  const missing = new DEntryVocationalInputError(
    '当前技能没有该资源路径。',
    'TOOL_SKILL_RESOURCE_NOT_FOUND',
    'revoked',
  );
  expect(skillResourceRejection(missing, [current], undefined)).toEqual({
    outcome: 'rejected',
    code: missing.code,
    text: missing.message,
  });
});

it.each([
  ['word', 'docx'],
  ['excel', 'xlsx'],
  ['powerpoint', 'pptx'],
])(
  'points %s/%s to the authorized three-format Office guide',
  (alias, format) => {
    const resources = ['docx', 'xlsx', 'pptx'].map((name) => ({
      path: `references/${name}.md`,
      bytes: 100,
      checksum: 'sha256:' + '1'.repeat(64),
    }));
    const office = {
      revision: 'current',
      source: { name: 'office', tier: 'builtin' as const, resources },
    };
    for (const skill of [alias, format, 'office']) {
      const error = new DEntryVocationalInputError(
        '当前无法读取该技能。',
        skill === 'office'
          ? 'TOOL_SKILL_RESOURCE_NOT_FOUND'
          : 'TOOL_SKILL_NOT_AVAILABLE',
        skill,
      );
      expect(skillResourceRejection(error, [office], office)).toMatchObject({
        text: '当前无法读取该技能。 请使用原生 skill 加载 office，正文包含 Word、Excel 和 PowerPoint 对应的 docx、xlsx、pptx 指南。',
        skillSource: { name: 'office', revision: 'current' },
      });
    }
  },
);

it('classifies skill resource errors before reading any bytes and retains the checksum guard', async () => {
  const bytes = Buffer.from('authorized resource');
  const checksum = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const readSkillAsset = vi.fn(async () => bytes);
  const source = {
    name: 'authorized-skill',
    directory: 'authorized-directory',
    resources: [
      { path: 'small.txt', bytes: bytes.length, checksum },
      { path: 'large.txt', bytes: 64_001, checksum },
    ],
  };
  mocks.withDEntryDataAction.mockImplementation((_tx, _input, _tool, execute) =>
    execute(
      {},
      {
        skills: [{ source, revision: 'current' }],
        readSkillAsset,
      },
    ),
  );
  const read = async (skill: string, path: string) => {
    const input = {
      runId: id(1),
      workerId: 'worker-1',
      requestId: id(2),
      storageRoot: '/tmp/unused',
      signal: new AbortController().signal,
      transaction: {},
      arguments: { skill, path },
      claim: { tool: 'workspace.skill.read' },
    } as unknown as Parameters<typeof prepareDEntryVocationalBackend>[0];
    const db = {
      begin: async (operation: (tx: unknown) => unknown) => operation({}),
    };
    return (
      await prepareDEntryVocationalBackend(input, {
        db: db as unknown as NonNullable<
          Parameters<typeof prepareDEntryVocationalBackend>[1]
        >['db'],
      })
    )();
  };
  await expect(read('unavailable', 'small.txt')).rejects.toMatchObject({
    code: 'TOOL_SKILL_NOT_AVAILABLE',
    skill: 'unavailable',
    message: '当前无法读取该技能。',
  });
  await expect(read(source.name, 'missing.txt')).rejects.toMatchObject({
    code: 'TOOL_SKILL_RESOURCE_NOT_FOUND',
    skill: source.name,
    message: '当前技能没有该资源路径。',
  });
  await expect(read(source.name, 'large.txt')).rejects.toMatchObject({
    code: 'TOOL_SKILL_RESOURCE_TOO_LARGE',
    skill: source.name,
  });
  expect(readSkillAsset).not.toHaveBeenCalled();
  await expect(read(source.name, 'small.txt')).resolves.toEqual({
    skill: source.name,
    path: 'small.txt',
    checksum,
    content: bytes.toString(),
  });
  readSkillAsset.mockResolvedValueOnce(Buffer.alloc(bytes.length));
  await expect(read(source.name, 'small.txt')).rejects.toThrow(
    'official_skill_resource_changed',
  );
});

describe('4.2 vocational backend downloadUrl origin qualification', () => {
  it('emits full same-origin downloadUrl with Markdown-safe parentheses for workspace.export.create when ALLRICE_PUBLIC_URL is set and relative when unset', async () => {
    const objectId = id(10);
    const versionId = id(11);
    const fileName = '1) 发票审核(终版.html';
    mocks.exportDEntryWorkspaceData.mockResolvedValue({
      version: { id: versionId, fileName, version: 1 },
      object: { id: objectId, checksum: 'sha256:' + 'a'.repeat(64) },
    });

    const input = {
      runId: id(1),
      workerId: 'worker-1',
      requestId: id(2),
      storageRoot: '/tmp/unused',
      signal: new AbortController().signal,
      transaction: {},
      arguments: {
        format: 'html',
        fileName,
        content: '<html><body>ok</body></html>',
      },
      claim: { tool: 'workspace.export.create' },
    } as unknown as Parameters<typeof prepareDEntryVocationalBackend>[0];

    const expectedEncodedName = encodeURIComponent(fileName).replace(
      /[()]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );

    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const dispatchAbsolute = await prepareDEntryVocationalBackend(input);
    expect(await dispatchAbsolute()).toMatchObject({
      objectId,
      versionId,
      fileName,
      downloadUrl: `${origin}/api/v1/files/${objectId}/download?name=${expectedEncodedName}`,
    });

    vi.stubEnv('ALLRICE_PUBLIC_URL', '');
    const dispatchRelative = await prepareDEntryVocationalBackend(input);
    expect(await dispatchRelative()).toMatchObject({
      downloadUrl: `/api/v1/files/${objectId}/download?name=${expectedEncodedName}`,
    });
  });

  it('qualifies workspace.project artifact downloadUrls (normalizing legacy workspaceId) without mutating foreign links', async () => {
    const objectId = id(20);
    const foreignObjectId = id(22);
    const relativeUrl = `/api/v1/files/${objectId}/download?workspaceId=${id(2)}&name=bundle(1).zip`;
    const foreignUrl = `https://evil.example/api/v1/files/${foreignObjectId}/download`;
    mocks.executeDEntryProjectWorkspace.mockResolvedValue({
      project: { projectId: id(3) },
      sourceDigest: 'sha256:' + 'b'.repeat(64),
      artifacts: [
        {
          artifactId: id(21),
          versionId: id(21),
          objectId,
          fileName: 'bundle(1).zip',
          checksum: 'sha256:' + 'c'.repeat(64),
          downloadUrl: relativeUrl,
        },
        {
          artifactId: id(23),
          versionId: id(23),
          objectId: foreignObjectId,
          fileName: 'external.zip',
          checksum: 'sha256:' + 'e'.repeat(64),
          downloadUrl: foreignUrl,
        },
      ],
      executed: false,
      saved: true,
    });

    const input = {
      runId: id(1),
      workerId: 'worker-1',
      requestId: id(2),
      storageRoot: '/tmp/unused',
      signal: new AbortController().signal,
      transaction: {},
      arguments: {
        action: 'deliver',
        project: {
          projectId: id(3),
          snapshot: {
            kind: 'artifact',
            id: id(4),
            checksum: 'sha256:' + 'b'.repeat(64),
          },
        },
      },
      claim: { tool: 'workspace.project' },
    } as unknown as Parameters<typeof prepareDEntryVocationalBackend>[0];

    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const dispatch = await prepareDEntryVocationalBackend(input);
    expect(await dispatch()).toMatchObject({
      artifacts: [
        {
          objectId,
          downloadUrl: `${origin}/api/v1/files/${objectId}/download?name=bundle%281%29.zip`,
        },
        {
          objectId: foreignObjectId,
          downloadUrl: foreignUrl,
        },
      ],
    });
  });

  it('qualifies exportDEntryReconciliation downloadUrl with ALLRICE_PUBLIC_URL', async () => {
    const objectId = id(30);
    const fileName = '对账结果.xlsx';
    mocks.publishDEntryReconciliationExport.mockResolvedValue({
      version: { id: id(31), fileName, version: 1 },
      object: { id: objectId },
      sourceObjectId: id(32),
      sourceChecksum: 'sha256:' + 'd'.repeat(64),
    });

    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const result = await exportDEntryReconciliation(
      {} as Parameters<typeof exportDEntryReconciliation>[0],
      '/tmp/unused',
    );
    expect(result.downloadUrl).toBe(
      `${origin}/api/v1/files/${objectId}/download?name=${encodeURIComponent(fileName)}`,
    );
  });
});
