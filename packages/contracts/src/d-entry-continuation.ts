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
