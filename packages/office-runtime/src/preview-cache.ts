import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { OfficeToPdfResult } from '@deepseek-ai/dsh-office-to-pdf';

const MiB = 1024 * 1024;
const maxPdfBytes = 100 * MiB; // DSH's completed PDF limit.
const maxMetadataBytes = 64 * 1024;
const entryName = /^[a-f0-9]{64}$/u;
const scratchName =
  /^\.office-preview-(?:writing-[a-zA-Z0-9]{6}|evicted-[a-f0-9-]{36})$/u;
const digest = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');

export function officePreviewCacheKey(
  input: { format: string; objectId: string; checksum: string },
  engineVersion: string,
  fontDirsKey: string,
) {
  return digest(
    [
      input.format,
      input.objectId,
      input.checksum,
      engineVersion,
      fontDirsKey,
    ].join('\0'),
  );
}

type Metadata = Omit<OfficeToPdfResult, 'pdf'> & {
  byteLength: number;
  cachedAt: number;
  sha256: string;
};

function isCompletePdf(pdf: Buffer) {
  return (
    /^%PDF-\d\.\d/u.test(pdf.subarray(0, 8).toString('ascii')) &&
    pdf.subarray(-1024).toString('ascii').trimEnd().endsWith('%%EOF')
  );
}

async function readFile(
  path: string,
  limit: number,
  options: {
    expectedBytes?: number;
    validate?: (bytes: Buffer) => boolean;
    signal?: AbortSignal;
  },
) {
  const { expectedBytes, validate, signal } = options;
  signal?.throwIfAborted();
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.size <= 0 ||
      info.size > limit ||
      (expectedBytes !== undefined && info.size !== expectedBytes)
    )
      return;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(bytes.length - offset, 4 * MiB),
      );
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if (validate) {
      if (!validate(bytes)) return;
      const now = new Date();
      await file.utimes(now, now).catch(() => {});
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function positiveLimit(value: string | undefined, fallback: number) {
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

export function configuredOfficePreviewCache() {
  const directory = process.env.ALLRICE_OFFICE_PREVIEW_CACHE_DIR;
  if (directory === 'off' || (!directory && process.env.NODE_ENV === 'test'))
    return;
  return new OfficePreviewCache(
    directory ||
      join(
        process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
        '_cache',
        'office-pdf-preview-v1',
      ),
    positiveLimit(
      process.env.ALLRICE_OFFICE_PREVIEW_CACHE_MAX_BYTES,
      512 * MiB,
    ),
    positiveLimit(process.env.ALLRICE_OFFICE_PREVIEW_CACHE_MAX_ENTRIES, 500),
  );
}

export class OfficePreviewCache {
  private readonly writes = new Map<string, Promise<void>>();
  private readingBytes = 0;
  private writingBytes = 0;
  private trimming?: Promise<void>;
  private needsTrim = false;

  constructor(
    private readonly directory: string,
    private readonly maxBytes: number,
    private readonly maxEntries: number,
  ) {}

  private async ownsDirectory() {
    const info = await lstat(this.directory);
    const uid = process.getuid?.();
    return (
      info.isDirectory() &&
      (uid === undefined || (info.uid === uid && (info.mode & 0o022) === 0))
    );
  }

  async read(
    key: string,
    signal?: AbortSignal,
  ): Promise<OfficeToPdfResult | undefined> {
    if (!entryName.test(key)) return;
    try {
      const entry = join(this.directory, key);
      if (!(await this.ownsDirectory()) || !(await lstat(entry)).isDirectory())
        return;
      const json = await readFile(
        join(entry, key + '.meta.json'),
        maxMetadataBytes,
        { signal },
      );
      if (!json) return;
      const meta: Metadata | null = JSON.parse(json.toString('utf8'));
      if (
        !meta ||
        !Number.isSafeInteger(meta.byteLength) ||
        !Number.isSafeInteger(meta.cachedAt) ||
        typeof meta.cacheKey !== 'string' ||
        typeof meta.generation !== 'string' ||
        !Array.isArray(meta.missingFonts) ||
        !meta.missingFonts.every((font) => typeof font === 'string')
      )
        return;
      const pdf = await this.readPdf(join(entry, key + '.pdf'), meta, signal);
      if (!pdf) return;
      return {
        pdf,
        missingFonts: meta.missingFonts,
        cacheKey: meta.cacheKey,
        generation: meta.generation,
      };
    } catch {
      // Cache misses include partial reads, eviction and unavailable storage.
      return;
    }
  }

  private async readPdf(path: string, meta: Metadata, signal?: AbortSignal) {
    const bytes = meta.byteLength;
    const limit = Math.min(maxPdfBytes, this.maxBytes);
    if (bytes <= 0 || this.readingBytes + bytes > limit) return;
    this.readingBytes += bytes;
    try {
      return await readFile(path, limit, {
        expectedBytes: bytes,
        validate: (pdf) => isCompletePdf(pdf) && digest(pdf) === meta.sha256,
        signal,
      });
    } finally {
      this.readingBytes -= bytes;
    }
  }

  write(key: string, result: OfficeToPdfResult) {
    // DSH already coalesces conversions. Bound copies waiting for a slow disk.
    const bytes = result.pdf.byteLength;
    if (
      !entryName.test(key) ||
      this.writes.has(key) ||
      this.writes.size >= 4 ||
      this.writingBytes + bytes > Math.min(this.maxBytes, maxPdfBytes)
    )
      return;
    // Returned PDF bytes are caller-owned, so disk writes need an owned copy.
    const pdf = Buffer.from(result.pdf);
    this.writingBytes += bytes;
    const task = this.publish(key, pdf, result)
      .catch(() => {})
      .then(() => this.requestTrim())
      .finally(() => {
        this.writes.delete(key);
        this.writingBytes -= bytes;
      });
    this.writes.set(key, task);
  }

  async whenIdle() {
    await Promise.all(this.writes.values());
    await this.trimming;
  }

  private async publish(key: string, pdf: Buffer, result: OfficeToPdfResult) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await this.ownsDirectory())) return;
    const meta = JSON.stringify({
      missingFonts: result.missingFonts,
      byteLength: pdf.length,
      cachedAt: Date.now(),
      sha256: digest(pdf),
      cacheKey: result.cacheKey,
      generation: result.generation,
    } satisfies Metadata);
    const metaBytes = Buffer.byteLength(meta);
    if (metaBytes > maxMetadataBytes || pdf.length + metaBytes > this.maxBytes)
      return;

    const temporary = await mkdtemp(
      join(this.directory, '.office-preview-writing-'),
    );
    try {
      const options = { flag: 'wx', mode: 0o600 } as const;
      await writeFile(join(temporary, key + '.pdf'), pdf, options);
      await writeFile(join(temporary, key + '.meta.json'), meta, options);
      const entry = join(this.directory, key);
      // Both files become visible in one rename. An old or damaged pair can
      // only be removed as a unit, including during cross-process eviction.
      try {
        await rename(temporary, entry);
      } catch (error) {
        if (
          !['EEXIST', 'ENOTEMPTY'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error;
        // An explicitly configured directory may already contain other data.
        if (
          !(
            await lstat(join(entry, key + '.meta.json')).catch(() => undefined)
          )?.isFile()
        )
          return;
        await this.remove(entry);
        await rename(temporary, entry);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async remove(entry: string) {
    const retired = join(
      this.directory,
      '.office-preview-evicted-' + randomUUID(),
    );
    await rename(entry, retired).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rm(retired, { recursive: true, force: true });
  }

  private requestTrim() {
    this.needsTrim = true;
    return (this.trimming ??= (async () => {
      while (this.needsTrim) {
        this.needsTrim = false;
        const needsRescan = await this.trim().catch(() => false);
        if (needsRescan) await this.trim().catch(() => {});
      }
      this.trimming = undefined;
    })());
  }

  private async trim() {
    if (!(await this.ownsDirectory())) return false;
    const files = [];
    let bytes = 0;
    for (const entry of await readdir(this.directory, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const path = join(this.directory, entry.name);
      if (scratchName.test(entry.name)) {
        const info = await lstat(path).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > 5 * 60_000)
          await rm(path, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (!entryName.test(entry.name)) continue;
      const pdf = await lstat(join(path, entry.name + '.pdf')).catch(
        () => undefined,
      );
      const meta = await lstat(join(path, entry.name + '.meta.json')).catch(
        () => undefined,
      );
      if (!pdf?.isFile() || !meta?.isFile()) continue;
      const size = pdf.size + meta.size;
      files.push({
        path,
        pdf: join(path, entry.name + '.pdf'),
        touched: pdf.mtimeMs,
        inode: pdf.ino,
        size,
      });
      bytes += size;
    }
    files.sort((a, b) => a.touched - b.touched);
    let count = files.length;
    for (const entry of files) {
      if (count <= this.maxEntries && bytes <= this.maxBytes) break;
      const current = await lstat(entry.pdf).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        },
      );
      if (!current) {
        count--;
        bytes -= entry.size;
        continue;
      }
      // Readers or a concurrent writer may have updated the entry since scan.
      if (current.mtimeMs !== entry.touched || current.ino !== entry.inode)
        continue;
      try {
        await this.remove(entry.path);
        count--;
        bytes -= entry.size;
      } catch {
        // The next write will retry trimming an unavailable entry.
      }
    }
    return count > this.maxEntries || bytes > this.maxBytes;
  }
}
