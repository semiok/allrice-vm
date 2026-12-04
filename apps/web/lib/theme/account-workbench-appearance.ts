import type { Appearance } from '@allrice/contracts';

/** A device-local view of the last appearance accepted by the native Host.
 * This function also runs in the pre-paint script and must be self-contained. */
export function accountWorkbenchAppearance(viewer: string, save?: Appearance) {
  const key = 'allrice:account-workbench-appearance:' + viewer;
  try {
    if (save) localStorage.setItem(key, save);
    const value = localStorage.getItem(key);
    return value === 'light' || value === 'dark' || value === 'system'
      ? value
      : null;
  } catch {
    return null;
  }
}
