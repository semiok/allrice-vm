/**
 * Worker-side trusted public site origin and managed file download URL helpers.
 *
 * Reuses the existing deployment environment setting `ALLRICE_PUBLIC_URL`
 * (never hardcoding a domain and never trusting inbound HTTP Host headers).
 * When unset or malformed, fails closed to `null` / relative paths so legacy
 * tests and unconfigured local runs remain backward-compatible without ever
 * emitting untrusted or non-HTTP(S) origins.
 */

const MANAGED_FILE_PATH_PREFIX = '/api/v1/files/';

/**
 * Validates and normalizes an explicit public site origin (`http:` or `https:`
 * only, no credentials, no extra path/query/hash). Returns `null` on invalid or
 * empty input.
 */
export function parseTrustedPublicOrigin(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !url.origin ||
    url.origin === 'null'
  )
    return null;
  return url.origin;
}

/** Reads the Worker's configured trusted public site origin from `ALLRICE_PUBLIC_URL`. */
export function configuredPublicOrigin(raw?: string | null): string | null {
  return parseTrustedPublicOrigin(
    raw === undefined ? process.env.ALLRICE_PUBLIC_URL : raw,
  );
}

/** Returns the Worker's trusted managed origins allowlist (0 or 1 canonical origin). */
export function configuredManagedOrigins(
  raw?: string | null,
): readonly string[] {
  const origin = configuredPublicOrigin(raw);
  return origin ? [origin] : [];
}

/**
 * Constructs a managed file download URL for tool receipts and delivery repair.
 * Emits an absolute `http(s)://<origin>/api/v1/files/<objectId>/download` URL
 * when a trusted public origin is configured (required by DSH `MarkdownText`
 * `sanitizeUrl`), and falls back to relative `/api/v1/files/...` when unset.
 */
export function managedFileDownloadUrl(
  objectId: string,
  options: {
    fileName?: string;
    publicOrigin?: string | null;
  } = {},
): string {
  const query =
    options.fileName !== undefined
      ? `?name=${encodeURIComponent(options.fileName)}`
      : '';
  const path = `${MANAGED_FILE_PATH_PREFIX}${objectId}/download${query}`;
  const origin =
    options.publicOrigin !== undefined
      ? parseTrustedPublicOrigin(options.publicOrigin)
      : configuredPublicOrigin();
  return origin ? `${origin}${path}` : path;
}

/**
 * Qualifies an already-constructed relative `/api/v1/files/...` URL returned by
 * lower-layer storage/database helpers with the trusted public origin when
 * configured. Leaves non-relative or non-managed URLs untouched.
 */
export function qualifyManagedFileDownloadUrl(
  url: string,
  publicOrigin?: string | null,
): string {
  if (!url.startsWith(MANAGED_FILE_PATH_PREFIX)) return url;
  const origin =
    publicOrigin !== undefined
      ? parseTrustedPublicOrigin(publicOrigin)
      : configuredPublicOrigin();
  if (!origin) return url;
  try {
    const resolved = new URL(url, origin);
    if (
      resolved.origin !== origin ||
      !resolved.pathname.startsWith(MANAGED_FILE_PATH_PREFIX)
    )
      return url;
    return `${origin}${url}`;
  } catch {
    return url;
  }
}

/**
 * Qualifies relative `/api/v1/files/...` `downloadUrl` fields on artifact
 * payloads returned from lower-layer database helpers without mutating inputs.
 */
export function qualifyArtifactDownloadUrls<T>(
  value: T,
  publicOrigin?: string | null,
): T {
  const origin =
    publicOrigin !== undefined
      ? parseTrustedPublicOrigin(publicOrigin)
      : configuredPublicOrigin();
  if (!origin || !value || typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.map((item) =>
      qualifyArtifactDownloadUrls(item, origin),
    ) as unknown as T;
  const record = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  if (typeof record.downloadUrl === 'string') {
    const qualified = qualifyManagedFileDownloadUrl(record.downloadUrl, origin);
    if (qualified !== record.downloadUrl) {
      next.downloadUrl = qualified;
      changed = true;
    }
  }
  const artifacts = record.artifacts;
  if (Array.isArray(artifacts)) {
    const qualifiedArtifacts = artifacts.map((item) =>
      qualifyArtifactDownloadUrls(item, origin),
    );
    if (qualifiedArtifacts.some((item, i) => item !== artifacts[i])) {
      next.artifacts = qualifiedArtifacts;
      changed = true;
    }
  }
  return changed ? (next as T) : value;
}
