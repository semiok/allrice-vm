import type * as OfficePreview from '@allrice/office-runtime/preview';

// Turbopack can bundle symlinked workspaces despite serverExternalPackages.
// Ask Node for the installed module that the HTTP startup path also uses.
export function previewOfficePdf(
  input: Parameters<typeof OfficePreview.previewOfficePdf>[0],
) {
  const { createRequire } = process.getBuiltinModule('node:module')!;
  const load = createRequire(import.meta.url);
  const office = load(
    '@allrice/office-runtime/preview',
  ) as typeof OfficePreview;
  return office.previewOfficePdf(input);
}
