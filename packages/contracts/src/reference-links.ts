import { UuidSchema } from './common.ts';
import { maximumEmployeeFileMentionPdfPage } from './employee-file-mention.ts';

export function encodeReferenceShortId(revisionId: string) {
  const hex = UuidSchema.parse(revisionId).toLowerCase().replaceAll('-', '');
  const bytes = Uint8Array.from({ length: 16 }, (_, i) =>
    Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16),
  );
  return btoa(String.fromCharCode(...bytes))
    .slice(0, 22)
    .replaceAll('+', '-')
    .replaceAll('/', '_');
}

export function decodeReferenceShortId(code: string) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(code)) return;
  const bytes = atob(code.replaceAll('-', '+').replaceAll('_', '/') + '==');
  const hex = Array.from(bytes, (byte) =>
    byte.charCodeAt(0).toString(16).padStart(2, '0'),
  ).join('');
  const value = UuidSchema.safeParse(
    [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-'),
  );
  if (value.success && encodeReferenceShortId(value.data) === code)
    return value.data;
}

export function referenceShortLinkId(pathname: string) {
  return pathname.startsWith('/r/')
    ? decodeReferenceShortId(pathname.slice(3))
    : undefined;
}

/** The URL is only an address. Readers must use their own current identity. */
export function parseReferenceLink(
  link: string,
  trustedOrigins?: ReadonlySet<string>,
):
  | {
      revisionId: string;
      sourceId?: string;
      workspaceId?: string;
      organizationId?: string;
      pdfPage?: number;
    }
  | undefined {
  if (link.length > 2_048) return;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return;
  }
  if (
    (trustedOrigins && !trustedOrigins.has(url.origin)) ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  )
    return;
  const short = referenceShortLinkId(url.pathname);
  const page = /^#page=([1-9]\d{0,4})$/u.exec(url.hash)?.[1];
  const pdfPage = page === undefined ? undefined : Number(page);
  if (
    url.hash.startsWith('#page=') &&
    (pdfPage === undefined || pdfPage > maximumEmployeeFileMentionPdfPage)
  )
    return;
  const pagination = pdfPage === undefined ? {} : { pdfPage };
  if (short && !url.search && (!url.hash || pdfPage !== undefined))
    return { revisionId: short, ...pagination };
  if (url.pathname !== '/chatflow') return;
  const unique = (key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 ? values[0] : undefined;
  };
  const revision = UuidSchema.safeParse(unique('referenceRevision'));
  const source = UuidSchema.safeParse(unique('referenceSource'));
  const workspace = UuidSchema.safeParse(unique('workspaceId'));
  const organization = UuidSchema.safeParse(unique('organizationId'));
  if (
    !revision.success ||
    !source.success ||
    !workspace.success ||
    (url.searchParams.has('organizationId') && !organization.success)
  )
    return;
  return {
    revisionId: revision.data,
    sourceId: source.data,
    workspaceId: workspace.data,
    organizationId: organization.success ? organization.data : undefined,
    ...pagination,
  };
}
