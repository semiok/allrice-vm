import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path) =>
  readFileSync(new URL('../' + path, import.meta.url), 'utf8');

it('declares proprietary AllRice distribution and retains the separate Apache attribution', () => {
  expect(JSON.parse(read('package.json')).license).toBe('UNLICENSED');
  const license = read('LICENSE');
  expect(license).toContain('AllRice Commercial Proprietary License');
  expect(license).toContain('All Rights Reserved');
  expect(license).toContain('written');
  expect(read('LICENSES/Apache-2.0.txt')).toContain(
    'Version 2.0, January 2004',
  );
  const notices = read('THIRD_PARTY_NOTICES.md');
  for (const path of [
    'LICENSES/Apache-2.0.txt',
    'LICENSES/buffers-MIT.txt',
    'apps/web/app/login/fonts/Manrope-OFL.txt',
    'skills/vocational/SOURCES-LICENSES.tsv',
    'skills/industry/materials-phase1/SOURCES-LICENSES.tsv',
  ]) {
    expect(notices).toContain('](' + path + ')');
    expect(read(path)).not.toBe('');
  }
  expect(notices).toContain('Copyright (c) 2026 DeepSeek');
});
