import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import uiSource from '../../app/dsh-upstream/upstream.json';
import { nativeDocumentVersion } from './native-document-location';

const checksums = new Map(
  uiSource.componentSets
    .find(({ id }) => id === 'native-document')
    ?.packages?.flatMap((pkg) => ('assets' in pkg ? (pkg.assets ?? []) : []))
    .map(({ path, sha256 }) => [path, sha256]),
);

const compress = promisify(gzip);
const brotli = promisify(brotliCompress);
type AssetEncoding = 'identity' | 'gzip' | 'br';
type Asset = Record<AssetEncoding, { bytes: Buffer; etag: string }>;
const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
type Chunk = 'excel' | 'pdf';
const assets = new Map<Chunk, Promise<Asset>>();

/** One exact upstream chunk per immutable release process. Compression changes
 * transport bytes only, not the DSH parser, worker or license notices. */
function documentAsset(chunk: Chunk) {
  let cached = assets.get(chunk);
  if (!cached) {
    cached = (async () => {
      const path = `node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.${chunk}.js`;
      const bytes = await readFile(join(process.cwd(), path)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return readFile(join(process.cwd(), 'apps/web', path));
        },
      );
      const checksum = sha256(bytes);
      if (checksum !== checksums.get(`lib/client.${chunk}.js`))
        throw Error(
          'The installed DSH document asset does not match the release',
        );
      const [gz, br] = await Promise.all([
        compress(bytes),
        brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
      ]);
      return {
        identity: { bytes, etag: `"${checksum}"` },
        gzip: { bytes: gz, etag: `"${sha256(gz)}"` },
        br: { bytes: br, etag: `"${sha256(br)}"` },
      };
    })().catch((error) => {
      assets.delete(chunk);
      throw error;
    });
    assets.set(chunk, cached);
  }
  return cached;
}

function encoding(value: string | null): 'gzip' | 'br' | 'identity' | null {
  const preferences = new Map<string, number>();
  for (const item of (value ?? '').split(',')) {
    const [name, ...params] = item.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = params
      .find((p) => p.trim().startsWith('q='))
      ?.trim()
      .slice(2);
    const quality =
      q === undefined
        ? 1
        : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q)
          ? Number(q)
          : 0;
    preferences.set(name.trim(), quality);
  }
  const quality = (name: string) =>
    preferences.get(name) ?? preferences.get('*') ?? 0;
  const identity =
    preferences.get('identity') ?? (preferences.get('*') === 0 ? 0 : 1);
  const candidates = ['br', 'gzip'] as const;
  const selected = candidates
    .filter(
      (name) =>
        quality(name) > 0 &&
        quality(name) >= (preferences.get('identity') ?? 0),
    )
    .sort((a, b) => quality(b) - quality(a))[0];
  return selected ?? (identity > 0 ? 'identity' : null);
}

async function documentAssetResponse(chunk: Chunk, request: Request) {
  const versions = new URL(request.url).searchParams.getAll('version');
  if (
    chunk === 'pdf' &&
    versions.length &&
    (versions.length !== 1 || versions[0] !== nativeDocumentVersion)
  )
    return new Response(null, {
      status: 409,
      headers: { 'Cache-Control': 'no-store' },
    });
  const asset = await documentAsset(chunk);
  const selected = encoding(request.headers.get('accept-encoding'));
  if (!selected)
    return new Response(null, {
      status: 406,
      headers: { Vary: 'Accept-Encoding' },
    });
  const { bytes, etag } = asset[selected];
  const headers: Record<string, string> = {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control':
      chunk === 'pdf' && versions.length
        ? 'public, max-age=31536000, immutable, no-transform'
        : 'public, max-age=3600, no-transform',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding',
    ETag: etag,
    ...(selected === 'identity' ? {} : { 'Content-Encoding': selected }),
  };
  const matches = request.headers
    .get('if-none-match')
    ?.split(',')
    .some(
      (item) => item.trim() === '*' || item.trim().replace(/^W\//, '') === etag,
    );
  if (matches) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(bytes), {
    headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
  });
}

export const nativeExcelAssetResponse = (request: Request) =>
  documentAssetResponse('excel', request);
export const nativePdfAssetResponse = (request: Request) =>
  documentAssetResponse('pdf', request);
