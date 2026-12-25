import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const requireWorker = createRequire(join(root, 'apps/worker/package.json'));
const { chromium } = requireWorker('playwright-core');
const browser = await chromium.launch({
  chromiumSandbox: true,
  headless: true,
  timeout: 30_000,
});
try {
  const page = await browser.newPage({ offline: true });
  await page.setContent('<title>AllRice browser preflight</title>');
  if ((await page.title()) !== 'AllRice browser preflight')
    throw Error('OPS_BROWSER_PREFLIGHT');
} finally {
  await browser.close();
}
