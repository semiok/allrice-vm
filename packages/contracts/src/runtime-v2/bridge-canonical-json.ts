/** JSON canonical form used for immutable transport fingerprints, not permission. */
export function canonicalRuntimeBridgeJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, canonicalRuntimeBridgeJson).join(',')}]`;
  }
  if (
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalRuntimeBridgeJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  }
  throw new Error('Non-JSON Bridge value');
}
