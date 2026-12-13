import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';

const mode = process.argv[2];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

if (!mode) {
  const cache = await mkdtemp(join(tmpdir(), 'allrice-office-preview-cache-'));
  const run = (scenario) =>
    JSON.parse(
      execFileSync(process.execPath, [import.meta.filename, scenario], {
        env: {
          ...process.env,
          ALLRICE_OFFICE_PREVIEW_CACHE_DIR: scenario === 'warm' ? 'off' : cache,
          ALLRICE_OFFICE_PREVIEW_WARMUP: 'on',
          NODE_ENV: 'production',
        },
        encoding: 'utf8',
        timeout: 180_000,
      }),
    );

  try {
    const cold = run('cold');
    const warm = run('warm');
    const restarted = run('restarted');
    const originalFiles = cold.files;
    for (const [index, hit] of restarted.files.entries()) {
      assert.equal(hit.pdfSha256, originalFiles[index].pdfSha256);
      assert.equal(hit.cacheKey, originalFiles[index].cacheKey);
      assert.equal(hit.generation, originalFiles[index].generation);
      assert.deepEqual(hit.missingFonts, originalFiles[index].missingFonts);
    }
    const entries = await readdir(cache);
    assert.equal(entries.length, 2);
    for (const entry of entries)
      await writeFile(
        join(cache, entry, entry + '.pdf'),
        '%PDF-1.7\ntruncated',
      );
    const repair = run('repair');
    const nextRestart = run('restarted');
    assert.deepEqual(
      nextRestart.files.map((file) => file.pdfSha256),
      repair.files.map((file) => file.pdfSha256),
    );
    console.log(
      JSON.stringify({ cold, warm, restarted, repair, nextRestart }, null, 2),
    );
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
} else {
  const {
    closeOfficePreviewRuntime,
    previewOfficePdf,
    warmOfficePreviewRuntime,
  } = await import('../../packages/office-runtime/dist/preview.js');
  const { readPdfDocument } =
    await import('../../packages/office-runtime/dist/pdf-reader.js');
  const files = [];
  let warmupMs;
  if (mode === 'warm') {
    const start = performance.now();
    await warmOfficePreviewRuntime();
    warmupMs = Math.round(performance.now() - start);
  }
  try {
    for (const format of ['docx', 'pptx']) {
      const bytes = await readFile(
        new URL(`./fixtures/office/fixed.${format}`, import.meta.url),
      );
      let sourceReads = 0;
      const start = performance.now();
      const converted = await previewOfficePdf({
        objectId: 'office-preview-cache-' + format,
        checksum: 'sha256:' + hash(bytes),
        sizeBytes: bytes.byteLength,
        format,
        priority:
          mode === 'cold' && format === 'pptx' ? 'background' : 'foreground',
        async read(signal, maximum) {
          if (mode === 'restarted')
            assert.fail('A restarted process must not read the source');
          signal.throwIfAborted();
          assert.ok(bytes.byteLength <= maximum);
          sourceReads++;
          return bytes;
        },
      });
      const elapsedMs = Math.round(performance.now() - start);
      assert.equal(sourceReads, mode === 'restarted' ? 0 : 1);
      const pdfSha256 = hash(converted.pdf);
      const parsed = await readPdfDocument({
        bytes: Uint8Array.from(converted.pdf),
      });
      assert.match(parsed.text.replace(/\s+/g, ''), /中文|2026/);
      files.push({
        format,
        sourceBytes: bytes.byteLength,
        elapsedMs,
        sourceReads,
        pdfSha256,
        cacheKey: converted.cacheKey,
        generation: converted.generation,
        missingFonts: converted.missingFonts,
      });
    }
  } finally {
    await closeOfficePreviewRuntime();
  }
  await setImmediate();
  const active = process
    .getActiveResourcesInfo()
    .filter((name) => ['ProcessWrap', 'MessagePort', 'Timeout'].includes(name));
  assert.deepEqual(active, []);
  console.log(JSON.stringify({ mode, files, warmupMs, active }));
}
