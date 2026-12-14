import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Database from '@allrice/database';
import type { WorkbenchArtifact } from '@allrice/contracts';
const ports = vi.hoisted(() => ({
  read: vi.fn(),
  storage: { get: vi.fn() },
  office: vi.fn(),
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  readArtifactBytes: ports.read,
}));
vi.mock('./node-office-preview', () => ({
  previewOfficePdf: ports.office,
}));
vi.mock('../storage/runtime', () => ({
  getStorageAdapter: () => ports.storage,
}));
import { readStaticArtifactPreview } from './static-artifact-preview';
import { previewExtension } from '../chatflow/document-preview-policy';
const object = {
  id: 'object',
  sizeBytes: 100,
  checksum: 'sha256:' + 'a'.repeat(64),
  mediaType: 'application/octet-stream',
} as WorkbenchArtifact['object'];
beforeEach(() => {
  vi.resetAllMocks();
  ports.read.mockResolvedValue(Buffer.from('fixture'));
  ports.office.mockResolvedValue({
    pdf: Buffer.from('%PDF-fixture'),
    missingFonts: [],
  });
});
const file = (
  name: string,
  sizeBytes = 100,
  mediaType = 'application/octet-stream',
) => ({
  kind: 'file' as const,
  version: { fileName: name },
  object: { ...object, sizeBytes, mediaType },
});
describe('native preview dispatch', () => {
  it.each(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico'])(
    'uses native image mode for %s and the 32 MiB complete-file cap',
    async (extension) => {
      const result = await readStaticArtifactPreview(
        file(`image.${extension}`, 9_000_000),
      );
      expect(result.kind).toBe('image');
      expect(ports.read).toHaveBeenCalledWith(
        ports.storage,
        expect.anything(),
        32 * 1024 * 1024,
      );
    },
  );
  it.each(['doc', 'docx', 'ppt', 'pptx'])(
    'uses DSH PDF conversion for %s, preserving the immutable source',
    async (extension) => {
      const result = await readStaticArtifactPreview(
        file(`office.${extension}`, 9_000_000),
      );
      expect(result).toMatchObject({ kind: 'pdf', converted: true });
      expect(ports.office).toHaveBeenCalledWith(
        expect.objectContaining({
          objectId: 'object',
          checksum: object.checksum,
          format: extension,
        }),
      );
    },
  );
  it.each(['xlsx', 'xls', 'csv', 'tsv'])(
    'uses the browser spreadsheet parser for %s',
    async (format) => {
      const result = await readStaticArtifactPreview(file(`book.${format}`));
      expect(result).toMatchObject({ kind: 'spreadsheet', format });
      expect(ports.office).not.toHaveBeenCalled();
    },
  );
  it.each(['docx', 'pptx'])(
    'marks failed %s conversion as retryable without changing its download reason',
    async (extension) => {
      ports.office.mockRejectedValueOnce(
        new Error('synthetic converter failure'),
      );
      expect(
        await readStaticArtifactPreview(file(`office.${extension}`)),
      ).toEqual({
        kind: 'download_only',
        reason: '文档转换暂不可用，请重试预览或下载查看。',
        retryable: true,
      });
    },
  );
  it.each([
    ['large.png', 32 * 1024 * 1024 + 1],
    ['large.pdf', 32 * 1024 * 1024 + 1],
    ['large.xlsx', 16 * 1024 * 1024 + 1],
    ['large.docx', 50 * 1024 * 1024 + 1],
  ] as const)('rejects oversized %s before storage IO', async (name, size) => {
    const preview = await readStaticArtifactPreview(file(name, size));
    expect(preview).toMatchObject({
      kind: 'download_only',
    });
    expect(preview).not.toHaveProperty('retryable');
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.office).not.toHaveBeenCalled();
  });
  it.each(['html', 'htm'])(
    'returns isolated HTML bytes for %s',
    async (extension) => {
      expect(
        await readStaticArtifactPreview(file(`page.${extension}`)),
      ).toMatchObject({ kind: 'html' });
    },
  );
  it.each([
    'source.py',
    'source.ts',
    'source.tsx',
    'source.js',
    'source.mjs',
    'source.yaml',
    'source.yml',
    'source.toml',
    'source.sh',
    'source.sql',
    'sample.cif',
    'sample.xyz',
    'sample.pdb',
    'sample.poscar',
    'sample.vasp',
    'refs.bib',
    'report.tex',
    'POSCAR',
    'source.json',
    'source.xml',
    'source.unknown',
  ])('reads %s as paged text even when MIME is generic', async (name) => {
    const bytes = Buffer.from('text\n中文');
    const input = file(name, bytes.length);
    input.object.checksum = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    ports.storage.get.mockResolvedValue(new Blob([bytes]).stream());
    expect(await readStaticArtifactPreview(input)).toMatchObject({
      kind: 'text',
      text: 'text\n中文',
      offset: 1,
      lines: 2,
      eof: true,
    });
  });
  it.each(['zip', 'mp4', 'avif'])(
    'keeps unsupported binary %s out of the text reader',
    async (extension) => {
      const preview = await readStaticArtifactPreview(
        file(`file.${extension}`),
      );
      expect(preview).toMatchObject({ kind: 'download_only' });
      expect(preview).not.toHaveProperty('retryable');
      expect(ports.storage.get).not.toHaveBeenCalled();
    },
  );
});

describe('n4 authorized fixed-resource preview', () => {
  function authorized(name: string, text = '中文\n第二行\n') {
    const data = Buffer.from(text);
    const resource = {
      open: vi.fn(async () => new Blob([data]).stream()),
      bytes: vi.fn(async () => data),
    };
    return {
      kind: 'file' as const,
      version: { fileName: name },
      object: {
        id: 'fixed-object',
        checksum: 'sha256:' + createHash('sha256').update(data).digest('hex'),
        sizeBytes: data.length,
        mediaType: 'application/octet-stream',
      },
      resource,
    };
  }
  it.each([
    ['file.pdf', 'pdf'],
    ['file.png', 'image'],
    ['file.html', 'html'],
    ['file.csv', 'spreadsheet'],
    ['file.tsv', 'spreadsheet'],
    ['file.xls', 'spreadsheet'],
    ['file.xlsx', 'spreadsheet'],
  ])('reads %s only from the authorized resource', async (name, kind) => {
    const input = authorized(name!);
    expect(await readStaticArtifactPreview(input)).toMatchObject({ kind });
    expect(input.resource.bytes).toHaveBeenCalledTimes(1);
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.storage.get).not.toHaveBeenCalled();
  });
  it.each([
    ['diagram.SvG', 'text/html'],
    ['diagram.svg', 'application/octet-stream'],
    ['diagram.html', 'image/svg+xml; charset=utf-8'],
    ['diagram', 'image/svg+xml'],
  ])(
    'treats SVG as plain source by filename or MIME (%s, %s)',
    async (name, mediaType) => {
      const text =
        '<svg xmlns="http://www.w3.org/2000/svg"><title>Diagram</title></svg>';
      const input = authorized(name, text);
      input.object.mediaType = mediaType;
      expect(previewExtension(name, mediaType)).toBe('svg');
      expect(await readStaticArtifactPreview(input)).toMatchObject({
        kind: 'text',
        mediaType: 'text/plain',
        text,
      });
      expect(input.resource.bytes).not.toHaveBeenCalled();
      expect(input.resource.open).toHaveBeenCalledOnce();
    },
  );
  it.each(['html', 'svg', 'csv', 'tsv'])(
    'source view for %s uses the same complete UTF-8 stream and line offsets',
    async (extension) => {
      const input = authorized(
        'source.' + extension,
        '第一行\n第二行\n第三行\n',
      );
      expect(
        await readStaticArtifactPreview(input, { source: true, offset: 2 }),
      ).toMatchObject({
        kind: 'text',
        text: '第二行\n第三行',
        offset: 2,
        eof: true,
      });
      expect(input.resource.open).toHaveBeenCalledTimes(1);
      expect(input.resource.bytes).not.toHaveBeenCalled();
      expect(ports.storage.get).not.toHaveBeenCalled();
    },
  );
  it.each(['doc', 'docx', 'ppt', 'pptx'])(
    'passes fixed %s bytes and the converter signal to the existing DSH Office runtime',
    async (extension) => {
      const input = authorized('office.' + extension);
      const stop = new AbortController();
      ports.office.mockImplementationOnce(
        async (request: {
          signal: AbortSignal;
          read(signal: AbortSignal, maximum: number): Promise<Buffer>;
        }) => {
          expect(request.signal).toBe(stop.signal);
          await request.read(stop.signal, 50 * 1024 * 1024);
          return { pdf: Buffer.from('%PDF-converted'), missingFonts: [] };
        },
      );
      expect(
        await readStaticArtifactPreview(input, { signal: stop.signal }),
      ).toMatchObject({
        kind: 'pdf',
        converted: true,
        base64: Buffer.from('%PDF-converted').toString('base64'),
      });
      expect(input.resource.bytes).toHaveBeenCalledWith(50 * 1024 * 1024);
      expect(ports.read).not.toHaveBeenCalled();
    },
  );
  it('does not turn an authorized source denial into a successful Office fallback', async () => {
    const input = authorized('office.docx'),
      denial = Error('object no longer accessible');
    input.resource.bytes.mockRejectedValueOnce(denial);
    ports.office.mockImplementationOnce(
      (request: {
        read(signal: AbortSignal, maximum: number): Promise<Buffer>;
      }) => request.read(new AbortController().signal, 50 * 1024 * 1024),
    );
    await expect(readStaticArtifactPreview(input)).rejects.toBe(denial);
    expect(ports.storage.get).not.toHaveBeenCalled();
  });
  it('retains genuine converter failure as a retryable download fallback', async () => {
    const input = authorized('office.docx');
    ports.office.mockRejectedValueOnce(Error('converter unavailable'));
    expect(await readStaticArtifactPreview(input)).toMatchObject({
      kind: 'download_only',
      retryable: true,
    });
    expect(ports.read).not.toHaveBeenCalled();
  });
  it('cannot render source text for a binary PDF or image', async () => {
    for (const name of ['scan.pdf', 'photo.png']) {
      const input = authorized(name);
      expect(
        await readStaticArtifactPreview(input, { source: true }),
      ).toMatchObject({ kind: 'download_only' });
      expect(input.resource.bytes).not.toHaveBeenCalled();
      expect(input.resource.open).not.toHaveBeenCalled();
    }
  });
});
