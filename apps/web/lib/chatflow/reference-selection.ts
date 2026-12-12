import { ReferenceSelectionErrorSchema } from '@allrice/contracts';

export const referenceSelectionMessage = '引用失败，文件可能被调整权限或移除';

export class ReferenceSelectionUnavailableError extends Error {
  constructor(readonly referenceRevisionIds: string[]) {
    super(referenceSelectionMessage);
  }
}

export type PanelAccessLoss = 'login' | 'workspace' | 'employee' | 'item';

export function panelFailure(cause: unknown) {
  // Unknown writes keep their original receipt contract. Inspect the nested
  // HTTP failure for access loss without classifying the write as rejected.
  const seen = new Set<unknown>();
  while (cause && typeof cause === 'object' && !seen.has(cause)) {
    if (cause instanceof DOMException && cause.name === 'AbortError') break;
    seen.add(cause);
    const {
      status,
      accessLoss,
      cause: next,
    } = cause as {
      status?: number;
      accessLoss?: PanelAccessLoss;
      cause?: unknown;
    };
    if (status === 401 || accessLoss === 'login')
      return { status: 401, accessLoss: 'login' as const };
    if (
      accessLoss === 'workspace' ||
      accessLoss === 'employee' ||
      accessLoss === 'item'
    )
      return { status: status === 404 ? 404 : 403, accessLoss };
    if (typeof status === 'number') return { status, accessLoss: undefined };
    cause = next;
  }
  return { status: undefined, accessLoss: undefined };
}

export function referenceReadDenied(cause: unknown) {
  const { status } = panelFailure(cause);
  return (
    cause instanceof ReferenceSelectionUnavailableError ||
    status === 401 ||
    status === 403 ||
    status === 404
  );
}

/** This one DTO identifies failed pins; other conflicts keep their existing handling. */
export async function checkReferenceSelectionFailure(
  response: Response,
  requestedRevisionIds: readonly string[],
) {
  if (response.status !== 409 || !requestedRevisionIds.length) return;
  const parsed = ReferenceSelectionErrorSchema.safeParse(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
  if (!parsed.success) return;
  const ids = parsed.data.error.referenceRevisionIds;
  if (
    new Set(ids).size === ids.length &&
    ids.every((id) => requestedRevisionIds.includes(id))
  )
    throw new ReferenceSelectionUnavailableError(ids);
}
