/** The existing-session prompt shape that DSH records as a retry. */
export function isNativeContinuationRequest(request: unknown) {
  return (
    request !== null &&
    typeof request === 'object' &&
    'mode' in request &&
    request.mode === 'queue' &&
    'content' in request &&
    Array.isArray(request.content) &&
    request.content.length === 0
  );
}

/** Durable native execution evidence. It carries no human text evidence. */
export function isNativeContinuationInput({
  source,
  content,
}: {
  source?: { kind: string };
  content?: readonly unknown[];
}) {
  if (
    source?.kind !== 'retry' ||
    !('rpcId' in source) ||
    typeof source.rpcId !== 'string' ||
    !source.rpcId ||
    !('principal' in source) ||
    !Array.isArray(content) ||
    content.length !== 0
  )
    return false;
  const principal = source.principal;
  return (
    principal !== null &&
    typeof principal === 'object' &&
    'kind' in principal &&
    principal.kind === 'allrice-d-entry' &&
    'scopeId' in principal &&
    typeof principal.scopeId === 'string' &&
    principal.scopeId.length > 0
  );
}
