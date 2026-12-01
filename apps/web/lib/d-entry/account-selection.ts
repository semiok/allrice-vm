import {
  DEntrySelectionInputSchema,
  type DEntrySelectionInput,
} from '@allrice/contracts';

export function accountSelectionCookie(
  organizationId: string,
  personId: string,
) {
  return 'allrice4-selection-' + organizationId + '-' + personId;
}

export function readAccountSelection(value: string | undefined) {
  if (!value) return null;
  try {
    const saved = DEntrySelectionInputSchema.parse(
      JSON.parse(decodeURIComponent(value)),
    );
    return saved.threadId ? saved : null;
  } catch {
    return null;
  }
}

export function saveAccountSelection(
  organizationId: string,
  personId: string,
  selection: DEntrySelectionInput,
) {
  if (!selection.threadId) return;
  const value = encodeURIComponent(JSON.stringify(selection));
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie =
    accountSelectionCookie(organizationId, personId) +
    '=' +
    value +
    '; Path=/chatflow/4.0; Max-Age=2592000; SameSite=Lax' +
    secure;
}
