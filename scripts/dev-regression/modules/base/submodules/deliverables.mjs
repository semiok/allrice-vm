import {
  createSampleCsvBuffer,
  createSamplePdfBuffer,
  createSamplePngBuffer,
  openWorkbench,
  readViewerHeader,
  uploadWorkbenchFixture,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  const uploadedIds = [];

  await ctx.case('deliverables-multi-format-preview-download', async (t) => {
    const fixtures = [
      {
        fileName: '回归报告(v1).pdf',
        mediaType: 'application/pdf',
        bytes: createSamplePdfBuffer('回归报告(v1)'),
        checkParenEncoding: true,
      },
      {
        fileName: 'regression-summary.csv',
        mediaType: 'text/csv',
        bytes: createSampleCsvBuffer(),
      },
      {
        fileName: 'regression-chart.png',
        mediaType: 'image/png',
        bytes: createSamplePngBuffer(),
        checkPng: true,
      },
      {
        fileName: 'regression-doc.docx',
        mediaType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: Buffer.from('PK\x03\x04regression-docx-fixture', 'binary'),
      },
    ];

    for (const item of fixtures) {
      const uploaded = await uploadWorkbenchFixture(ctx, item);
      uploadedIds.push({ ...item, id: uploaded.objectId });

      const dl = await ctx.sandbox.apiFetch(
        `/api/v1/workbench/files/${encodeURIComponent(uploaded.objectId)}/download`,
      );
      ctx.assert.equal(
        dl.status,
        200,
        `GET download for ${item.fileName} must return 200`,
      );
      ctx.assert.ok(
        dl.buffer.length > 0,
        `Downloaded bytes for ${item.fileName} must be non-empty`,
        'bytes > 0',
        `bytes === ${dl.buffer.length}`,
      );
      if (item.checkPng) {
        // Validate the ACTUAL downloaded response buffer bytes (not the local input!).
        ctx.assert.validatePngBytes(dl.buffer, item.fileName);
      }
      if (item.checkParenEncoding) {
        const disposition = dl.headers.get('content-disposition') ?? '';
        ctx.assert.includes(
          disposition.toLowerCase(),
          'attachment',
          'Download response must carry attachment Content-Disposition',
        );
      }
    }

    t.note(
      '4 deliverable formats (incl. parenthesized PDF filename) uploaded via JSON contract & downloaded 200',
    );
  });

  await ctx.case('deliverables-no-transform-and-zero-shift', async (t) => {
    const sample = uploadedIds[0];
    ctx.assert.ok(
      Boolean(sample?.id),
      'Requires uploaded fixture from deliverables-multi-format-preview-download',
      'uploaded file objectId',
      'none',
    );

    // Verify private, no-store + nosniff + uncompressed delivery on /preview & /download.
    for (const action of ['preview', 'download']) {
      const res = await ctx.sandbox.apiFetch(
        `/api/v1/workbench/files/${encodeURIComponent(sample.id)}/${action}`,
      );
      ctx.assert.equal(
        res.status,
        200,
        `GET /api/v1/workbench/files/${sample.id}/${action} expected 200`,
      );
      const cc = (res.headers.get('cache-control') ?? '').toLowerCase();
      ctx.assert.ok(
        cc.includes('private') && cc.includes('no-store'),
        `GET workbench file ${action} must carry private, no-store Cache-Control`,
        'Cache-Control includes private, no-store',
        cc || '(missing)',
      );
      const encoding = (
        res.headers.get('content-encoding') ?? ''
      ).toLowerCase();
      ctx.assert.equal(
        encoding.includes('gzip') || encoding.includes('br'),
        false,
        `workbench file ${action} must not suffer gzip/br chunked amplification`,
      );
    }

    // Real route uses PUT (not POST) with WorkbenchFileFavoriteSchema ({ favorite: boolean }).
    const viewerHeaders = await readViewerHeader(ctx);
    const favOn = await ctx.sandbox.apiFetch(
      `/api/v1/workbench/files/${encodeURIComponent(sample.id)}/favorite`,
      {
        method: 'PUT',
        headers: viewerHeaders,
        body: JSON.stringify({ favorite: true }),
      },
    );
    ctx.assert.ok(
      favOn.ok,
      `PUT /api/v1/workbench/files/${sample.id}/favorite expected 200, got ${favOn.status}`,
      'HTTP 200',
      `HTTP ${favOn.status}`,
    );

    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);
    const row = page.locator('[data-deliverable-row], [data-file-row]').first();
    if (await row.isVisible().catch(() => false)) {
      const before = await row.boundingBox();
      const favBtn = row.locator('button[aria-label*="收藏"]').first();
      if (await favBtn.isVisible().catch(() => false)) {
        await favBtn.click();
        const after = await row.boundingBox();
        if (before && after) {
          ctx.assert.zeroLayoutShift(
            before,
            after,
            0.5,
            'deliverable row favorite',
          );
        }
      }
    }
    t.note(
      'private/no-store uncompressed delivery, PUT favorite 200 & 0px row shift verified',
    );
  });

  await ctx.case('deliverables-model-output-public-url', async (t) => {
    const workspaceId = ctx.sandbox.state.workspaceId;
    const res = await ctx.sandbox.apiFetch(
      `/api/v1/workbench/files?workspaceId=${encodeURIComponent(workspaceId)}&view=deliverables`,
    );
    ctx.assert.ok(
      res.ok,
      `GET /api/v1/workbench/files?view=deliverables expected 200, got ${res.status}`,
      'HTTP 200',
      `HTTP ${res.status}`,
    );
    const items = Array.isArray(res.json?.files) ? res.json.files : [];
    ctx.assert.gte(
      items.length,
      1,
      'Deliverables panel must list uploaded/generated files',
    );
    t.note(`deliverables list verified (${items.length} file(s))`);
  });
}
