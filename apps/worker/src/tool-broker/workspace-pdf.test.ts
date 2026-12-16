import { createRequire } from 'node:module';
import type PptxGenJSModule from 'pptxgenjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  makeObjectKey,
  type ExecutionContext,
  type StorageObject,
} from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import JSZip from 'jszip';
import { Document, Packer, Paragraph } from 'docx';
import { processNextReference } from '../reference-processing.js';
import { officeMediaTypes } from '../office/package.js';
import { readWorkspaceDocument } from './handlers/workspace.js';
import type * as Database from '@allrice/database';

const PptxGenJS: typeof PptxGenJSModule.default = createRequire(
  import.meta.url,
)('pptxgenjs');
const {
  getToolBrokerFile,
  recordToolBrokerAudit,
  claimReferenceProcessing,
  finishReferenceProcessing,
  failReferenceProcessing,
} = vi.hoisted(() => ({
  getToolBrokerFile: vi.fn(),
  recordToolBrokerAudit: vi.fn(async () => undefined),
  claimReferenceProcessing: vi.fn(),
  finishReferenceProcessing: vi.fn(),
  failReferenceProcessing: vi.fn(),
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  getToolBrokerFile,
  recordToolBrokerAudit,
  claimReferenceProcessing,
  finishReferenceProcessing,
  failReferenceProcessing,
}));
import { executeRiceTool } from '../tool-broker.js';

const roots: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function inputFor(
  fileName = '02-ruled-invoice-table.pdf',
  content?: { bytes: Buffer; mediaType: string },
) {
  const bytes =
    content?.bytes ??
    (await readFile(
      new URL(`../../../../tests/fixtures/pdf/${fileName}`, import.meta.url),
    ));
  const actor = randomUUID(),
    org = randomUUID(),
    workspace = randomUUID(),
    objectId = randomUUID();
  const context: ExecutionContext = {
    executionId: randomUUID(),
    runId: randomUUID(),
    jobId: randomUUID(),
    worker: { type: 'worker', id: randomUUID() },
    delegatedBy: { type: 'user', id: actor },
    organizationId: org,
    workspaceId: workspace,
    startedAt: new Date().toISOString(),
    policySnapshot: {
      id: randomUUID(),
      organizationId: org,
      subjectId: actor,
      version: 1,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      memberships: [],
      grants: [],
    },
  };
  const object: StorageObject = {
    id: objectId,
    organizationId: org,
    workspaceId: workspace,
    ownerId: actor,
    key: makeObjectKey({
      organizationId: org,
      workspaceId: workspace,
      ownerId: actor,
      category: 'uploads',
      objectId,
    }),
    checksum: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    mediaType: content?.mediaType ?? 'application/pdf',
    sizeBytes: bytes.length,
    retentionUntil: null,
    deletedAt: null,
    immutable: false,
  };
  const storageRoot = await mkdtemp(join(tmpdir(), 'allrice-pdf-broker-'));
  roots.push(storageRoot);
  await new LocalStorageAdapter(storageRoot).put(
    object,
    new Blob([new Uint8Array(bytes)]).stream(),
  );
  const file = {
    object,
    fileName,
    visibility: 'private',
    artifactVersionId: null,
    artifactVersion: null,
  };
  getToolBrokerFile.mockResolvedValue(file);
  return {
    context,
    object,
    file,
    storageRoot,
    capabilities: ['storage:read'] as const,
    call: {
      id: randomUUID(),
      name: 'workspace.document.read',
      arguments: { objectId, includeStructure: true } as Record<
        string,
        unknown
      >,
    },
  };
}

describe('bounded Office read preserves available text without claiming full-text readiness', () => {
  it.each(['missing', 'sparse'] as const)(
    'reads the same %s chart-cache PPTX through the real broker while the real Worker rejects full text',
    async (cache) => {
      const presentation = new PptxGenJS();
      const intro = presentation.addSlide();
      intro.addText('可读首页\n已有正文仍应可读', { x: 1, y: 1, w: 8, h: 1 });
      const slide = presentation.addSlide();
      slide.addText('可读图表页', { x: 1, y: 0.2, w: 8, h: 0.5 });
      slide.addChart(
        'bar',
        [{ name: '收入', labels: ['九月', '十月'], values: [12, 20] }],
        { x: 1, y: 1, w: 8, h: 4 },
      );
      const binary = await presentation.write({ outputType: 'nodebuffer' });
      if (!Buffer.isBuffer(binary))
        throw new Error('Expected native PPTX buffer');
      const out = {
        bytes: Buffer.from(binary),
        mediaType:
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      };
      const zip = await JSZip.loadAsync(out.bytes);
      const charts = zip.file(/^ppt\/charts\/chart\d+\.xml$/);
      expect(charts).toHaveLength(1);
      const chart = charts[0];
      if (!chart) throw new Error('Expected the unique native chart fixture');
      const xml = await chart.async('string');
      expect(xml).toContain('<c:numCache>');
      const changed = xml.replace(
        /<c:numCache>[\s\S]*?<\/c:numCache>/g,
        (value) =>
          cache === 'missing'
            ? ''
            : value.replace(/<c:pt idx="1">[\s\S]*?<\/c:pt>/, ''),
      );
      expect(changed).not.toBe(xml);
      const changedCaches =
        changed.match(/<c:numCache>[\s\S]*?<\/c:numCache>/g) ?? [];
      if (cache === 'missing') expect(changedCaches).toHaveLength(0);
      else {
        expect(changedCaches.length).toBeGreaterThan(0);
        for (const value of changedCaches) {
          expect(value).toContain('<c:ptCount val="2"/>');
          expect(value).not.toContain('<c:pt idx="1">');
        }
      }
      zip.file(chart.name, changed);
      const bytes = await zip.generateAsync({ type: 'nodebuffer' });
      const input = await inputFor('chart.pptx', {
        bytes,
        mediaType: out.mediaType,
      });
      input.call.arguments.includeStructure = false;
      input.call.arguments.maxCharacters = 1000;
      const result = await executeRiceTool({
        ...input,
        capabilities: [...input.capabilities],
      });
      const parsed = JSON.parse(result.modelContent);
      expect(parsed.text).toContain('已有正文仍应可读');
      expect(parsed.text).toContain('可读图表页');
      expect(
        parsed.units.map((unit: { pageNumber: number }) => unit.pageNumber),
      ).toEqual([1, 2]);
      expect(parsed.truncated).toBe(true);
      expect(parsed.warnings).toContain(
        '部分图表正文未完整提取；以下仅为已提取文字，不代表全文。',
      );
      input.call.arguments.pages = [1];
      const compatible = await executeRiceTool({
        ...input,
        capabilities: [...input.capabilities],
      });
      expect(JSON.parse(compatible.modelContent)).toEqual({
        ...parsed,
        warnings: [
          ...parsed.warnings,
          expect.stringContaining('本次未执行分页渲染检查'),
        ],
      });
      const claim = {
        revisionId: randomUUID(),
        token: randomUUID(),
        fileName: 'chart.pptx',
        object: { ...input.object, immutable: true },
      };
      claimReferenceProcessing.mockResolvedValueOnce(claim);
      expect(await processNextReference(input.storageRoot)).toBe(true);
      expect(finishReferenceProcessing).not.toHaveBeenCalled();
      expect(failReferenceProcessing).toHaveBeenCalledExactlyOnceWith(
        claim,
        '图表正文暂不能完整提取，尚不可全文检索；原文件已保留。',
        true,
      );
    },
  );
});

describe('Office page argument compatibility through the Tool Broker', () => {
  it.each([undefined, true])(
    'bounds the body and units by 24,000 characters with includeStructure=%s',
    async (includeStructure) => {
      // A structured heading can outgrow the remaining character budget.
      const length = includeStructure ? 23_985 : 25_000;
      const bytes = await Packer.toBuffer(
        new Document({
          sections: [
            {
              children: [
                new Paragraph('原稿正文 '.padEnd(length, 'a')),
                new Paragraph('超出原字符上限的内容'),
              ],
            },
          ],
        }),
      );
      const input = await inputFor('review.pdf', {
        bytes,
        mediaType: officeMediaTypes.docx,
      });
      const args = {
        objectId: input.object.id,
        pages: [1],
        includeStructure,
        maxCharacters: 300_000,
      };
      const result = await readWorkspaceDocument({
        input: { ...input, capabilities: [...input.capabilities] },
        arguments: args,
      });
      const parsed = JSON.parse(result.modelContent);
      expect(parsed).toMatchObject({
        kind: 'docx',
        truncated: true,
        text: expect.stringContaining('原稿正文'),
        warnings: expect.arrayContaining([
          expect.stringContaining('已忽略仅适用于 PDF 的 pages 参数'),
          expect.stringContaining('本次未执行分页渲染检查'),
        ]),
      });
      expect(parsed.text.length).toBeLessThanOrEqual(24_000);
      expect(parsed.text.length).toBeGreaterThan(23_000);
      expect(result.modelContent).not.toContain('超出原字符上限的内容');
      expect(getToolBrokerFile).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects invalid pages, non-Office MIME and unsupported local reads before storage', async () => {
    const office = await inputFor('review.docx', {
      bytes: Buffer.from('Office fixture'),
      mediaType: officeMediaTypes.docx,
    });
    const text = await inputFor('looks-like-office.docx', {
      bytes: Buffer.from('Text fixture'),
      mediaType: 'text/plain',
    });
    const get = vi.spyOn(LocalStorageAdapter.prototype, 'get');
    try {
      getToolBrokerFile.mockResolvedValue(office.file);
      for (const pages of [[], [0], [-1], [1.5], ['1'], Array(11).fill(1)]) {
        const args = { objectId: office.object.id, pages };
        await expect(
          executeRiceTool({
            ...office,
            call: { ...office.call, arguments: args },
            capabilities: [...office.capabilities],
          }),
        ).rejects.toMatchObject({
          code: 'TOOL_INPUT_INVALID',
          fields: ['pages'],
        });
      }
      await expect(
        executeRiceTool({
          ...office,
          call: {
            ...office.call,
            arguments: {
              objectId: office.object.id,
              pages: [1],
              location: 'local',
            },
          },
          capabilities: [...office.capabilities],
        }),
      ).rejects.toMatchObject({ code: 'TOOL_LOCATION_UNSUPPORTED' });
      await expect(
        executeRiceTool({
          ...office,
          call: {
            ...office.call,
            arguments: {
              objectId: office.object.id,
              pages: [1],
              location: ['local'],
            },
          },
          capabilities: [...office.capabilities],
        }),
      ).rejects.toMatchObject({ code: 'TOOL_INPUT_INVALID' });
      getToolBrokerFile.mockResolvedValue(text.file);
      text.call.arguments.pages = [1];
      await expect(
        executeRiceTool({ ...text, capabilities: [...text.capabilities] }),
      ).rejects.toMatchObject({
        code: 'TOOL_INPUT_INVALID',
        fields: ['pages'],
        message: expect.stringContaining('请省略 pages'),
      });
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });

  it('blocks compatibility output if access or checksum changes after parsing', async () => {
    const bytes = await Packer.toBuffer(
      new Document({ sections: [{ children: [new Paragraph('受保护正文')] }] }),
    );
    const input = await inputFor('review.docx', {
      bytes,
      mediaType: officeMediaTypes.docx,
    });
    input.call.arguments.pages = [1];
    const request = { ...input, capabilities: [...input.capabilities] };
    const denied = Error('authorization_denied');
    getToolBrokerFile
      .mockResolvedValueOnce(input.file)
      .mockRejectedValueOnce(denied);
    await expect(executeRiceTool(request)).rejects.toBe(denied);
    getToolBrokerFile.mockResolvedValueOnce(input.file).mockResolvedValueOnce({
      ...input.file,
      object: { ...input.object, checksum: `sha256:${'0'.repeat(64)}` },
    });
    await expect(executeRiceTool(request)).rejects.toMatchObject({
      code: 'TOOL_SOURCE_CHANGED',
    });
    expect(getToolBrokerFile).toHaveBeenCalledTimes(4);
  });
});

describe('PDF through the existing read-only Tool Broker', () => {
  it('returns verified source and raw grid values without write or Python authority', async () => {
    const input = await inputFor();
    const versionId = randomUUID();
    getToolBrokerFile.mockResolvedValueOnce({
      object: input.object,
      fileName: 'invoice.pdf',
      artifactVersionId: versionId,
      artifactVersion: 2,
    });
    const result = await executeRiceTool({
      ...input,
      capabilities: [...input.capabilities],
    });
    const parsed = JSON.parse(result.modelContent);
    expect(parsed.source).toEqual({
      objectId: input.object.id,
      checksum: input.object.checksum,
      sizeBytes: input.object.sizeBytes,
      artifactVersionId: versionId,
      artifactVersion: 2,
    });
    expect(parsed.execution).toEqual({ location: 'cloud', backend: 'worker' });
    expect(parsed.tables[0].pageNumber).toBe(1);
    expect(
      parsed.tables[0].rows.map((row: { cells: string[] }) => row.cells[0]),
    ).toContain('00123');
    expect(result.modelContent).toContain('-200.00');
    expect(result.modelContent).toContain('缺失不是零');
    expect(getToolBrokerFile).toHaveBeenCalledWith(
      input.context,
      input.object.id,
    );
  });

  it('selects the physical page and retains source for an upload with no artifact version', async () => {
    const input = await inputFor('01-chinese-multipage-digital.pdf');
    input.call.arguments.pages = [2];
    const result = await executeRiceTool({
      ...input,
      capabilities: [...input.capabilities],
    });
    const parsed = JSON.parse(result.modelContent);
    expect(parsed.requestedPages).toEqual([2]);
    expect(
      parsed.units.map((unit: { pageNumber: number }) => unit.pageNumber),
    ).toEqual([2]);
    expect(parsed.source).not.toHaveProperty('artifactVersionId');
    expect(result.modelContent).toContain('星河实验室');
    expect(result.modelContent).not.toContain('青松办公室');
    expect(result.modelContent).not.toContain('远山资料室');
  });

  it('refuses changed bytes rather than reporting their old source checksum', async () => {
    const input = await inputFor();
    await writeFile(join(input.storageRoot, input.object.key), 'changed');
    await expect(
      executeRiceTool({ ...input, capabilities: [...input.capabilities] }),
    ).rejects.toMatchObject({ code: 'TOOL_SOURCE_CHANGED' });
  });

  it('rejects a requested page past the end of the PDF', async () => {
    const input = await inputFor();
    input.call.arguments.pages = [999];
    await expect(
      executeRiceTool({ ...input, capabilities: [...input.capabilities] }),
    ).rejects.toMatchObject({ code: 'PDF_PAGE_OUT_OF_RANGE' });
  });

  it('keeps capability and source authorization failures before parsing', async () => {
    const input = await inputFor();
    await expect(
      executeRiceTool({ ...input, capabilities: [] }),
    ).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(getToolBrokerFile).not.toHaveBeenCalled();
    getToolBrokerFile.mockRejectedValueOnce(new Error('authorization_denied'));
    await expect(
      executeRiceTool({ ...input, capabilities: [...input.capabilities] }),
    ).rejects.toThrow('authorization_denied');
  });

  it('does not mark empty extraction as a successful read', async () => {
    const input = await inputFor('04-scanned-image-only.pdf');
    const result = await executeRiceTool({
      ...input,
      capabilities: [...input.capabilities],
    });
    expect(JSON.parse(result.modelContent).quality).toBe('no_extractable_text');
    expect(result.summary).toContain('未提取到文本');
    expect(result.summary).not.toContain('已解析');
  });
});
