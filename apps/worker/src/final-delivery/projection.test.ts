import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserObservationSchema } from '@allrice/contracts';
import { browserScreenshotDelivery } from '../browser-control/delivery.js';
import { normalizeAllRiceManagedFileLinks } from '../harness/dsh/tool-bridge.js';
import { createDeliveryMarkup } from './markup.js';
import {
  checkFinalDelivery,
  type DeliveryArtifact,
  type DeliverySnapshot,
} from './policy.js';
import { projectFinalDeliveryManagedLinks } from './projection.js';

const webRequire = createRequire(
  new URL('../../../web/package.json', import.meta.url),
);
const React = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null): unknown;
};
const { renderToStaticMarkup } = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

const dshMarkdownLabels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: {
      codeLabel: '代码',
      wrapLabel: '自动换行',
      unwrapLabel: '取消换行',
    },
  },
  footnotes: '注释',
};

let cachedMarkdownText: unknown;
async function renderDshMarkdown(text: string): Promise<string> {
  if (!cachedMarkdownText) {
    const entry = webRequire.resolve('@deepseek-ai/dsh-client-ui-primitives');
    const mod = (await import(entry)) as { MarkdownText: unknown };
    cachedMarkdownText = mod.MarkdownText;
  }
  return renderToStaticMarkup(
    React.createElement(cachedMarkdownText, {
      text,
      streaming: false,
      labels: dshMarkdownLabels,
    }),
  );
}

const id = (n: number): string =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const origin = 'https://allrice.bplabs.xyz';
const scope = {
  organizationId: id(1),
  workspaceId: id(2),
  ownerId: id(3),
  sessionId: id(4),
  runId: id(5),
};
const markup = createDeliveryMarkup();

function artifact(n = 10, fileName = 'invoice-review.html'): DeliveryArtifact {
  return {
    scope: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      ownerId: scope.ownerId,
      sessionId: scope.sessionId,
    },
    objectId: id(n),
    versionId: id(n + 1),
    checksum: 'sha256:' + 'a'.repeat(64),
    fileName,
    originRunId: scope.runId,
    state: 'ready',
    immutable: true,
    deletedAt: null,
    retentionUntil: null,
  };
}

function snapshot(
  artifacts: readonly DeliveryArtifact[] = [artifact()],
): DeliverySnapshot {
  return {
    scope: { ...scope },
    authorization: 'current',
    complete: true,
    now: '2026-12-09T12:00:00.000Z',
    ownedRunIds: [scope.runId],
    explicitReferenceVersionIds: [],
    artifacts,
    checks: [],
    requirements: artifacts.map((entry, idx) => ({
      id: `req-${idx}`,
      expected: {
        objectId: entry.objectId,
        versionId: entry.versionId,
        checksum: entry.checksum,
      },
      source: 'current_run',
      requireLink: true,
      requiredChecks: [],
    })),
  };
}

function policyMeaning(
  candidate: string,
  facts: DeliverySnapshot,
  managedOrigins: readonly string[],
) {
  const decision = checkFinalDelivery({
    candidate,
    expectedScope: scope,
    snapshot: facts,
    markup,
    managedOrigins,
  });
  return {
    decision,
    meaning: JSON.stringify({
      status: decision.status,
      linked: decision.linked,
      issues: decision.issues.map(({ code, reason, requirementId }) => ({
        code,
        reason,
        requirementId,
      })),
    }),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('final-delivery managed link projection and real DSH MarkdownText rendering', () => {
  it('proves relative /api/v1/files links degrade in DSH MarkdownText while projected same-origin links render as clickable anchors', async () => {
    const file = artifact(10, '发票审核原型.html');
    const relativeMarkdown = `已完成原型制作：[下载发票审核原型（HTML）](/api/v1/files/${file.objectId}/download?name=${encodeURIComponent(file.fileName)})`;

    // Baseline: unprojected relative URL is stripped by DSH MarkdownText sanitizeUrl.
    const degradedHtml = await renderDshMarkdown(relativeMarkdown);
    expect(degradedHtml).toContain('下载发票审核原型（HTML）');
    expect(degradedHtml).not.toContain('<a ');
    expect(degradedHtml).not.toContain('href=');

    // Projected with trusted public origin: renders as a real clickable <a>.
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const projected = normalizeAllRiceManagedFileLinks(relativeMarkdown);
    const expectedHref = `${origin}/api/v1/files/${file.objectId}/download?name=${encodeURIComponent(file.fileName)}`;
    expect(projected).toBe(
      `已完成原型制作：[下载发票审核原型（HTML）](${expectedHref})`,
    );

    const clickableHtml = await renderDshMarkdown(projected);
    expect(clickableHtml).toContain(`<a href="${expectedHref}"`);
    expect(clickableHtml).toContain('target="_blank"');
    expect(clickableHtml).toContain('rel="noopener noreferrer"');
    expect(clickableHtml).toContain('下载发票审核原型（HTML）');

    // Deterministic policy equivalence between native and projected text.
    const facts = snapshot([file]);
    const nativeResult = policyMeaning(relativeMarkdown, facts, [origin]);
    const projectedResult = policyMeaning(projected, facts, [origin]);
    expect(nativeResult.decision.status).toBe('valid');
    expect(projectedResult.decision.status).toBe('valid');
    expect(projectedResult.meaning).toBe(nativeResult.meaning);
  });

  it('renders browser screenshot delivery downloadUrl as a clickable anchor in real DSH MarkdownText when ALLRICE_PUBLIC_URL is set', async () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const screenshotId = id(20);
    const observation = BrowserObservationSchema.parse({
      version: 1,
      id: id(21),
      profileId: id(22),
      fence: 1,
      revision: 1,
      url: 'https://example.com/',
      title: 'Example',
      text: 'Example',
      elements: [],
      screenshotObjectId: screenshotId,
      capturedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      pageDigest: 'sha256:' + '1'.repeat(64),
    });
    const delivered = browserScreenshotDelivery({
      status: 'succeeded',
      observation,
    });
    const expectedHref = `${origin}/api/v1/files/${screenshotId}/download?name=browser-${observation.id}.png`;
    expect(delivered.screenshot?.downloadUrl).toBe(expectedHref);

    const html = await renderDshMarkdown(
      `[查看页面截图](${delivered.screenshot!.downloadUrl})`,
    );
    expect(html).toContain(`<a href="${expectedHref}"`);
    expect(html).toContain('查看页面截图');
  });

  it('upgrades sandbox:, escaped-slash, reference-style, image, nested, and parenthesized managed links without touching code or blockquotes', async () => {
    const doc = artifact(30, 'report(1).html');
    const img = artifact(32, 'preview.png');
    const nativeText = [
      `1. [sandbox 交付](sandbox:/api/v1/files/${doc.objectId}/download)`,
      `2. [转义斜杠](/api\\/v1\\/files\\/${doc.objectId}/download)`,
      `3. [带括号文件名](/api/v1/files/${doc.objectId}/download?name=report(1).html "最终版")`,
      '4. [引用样式][proto]',
      `5. [![缩略图](/api/v1/files/${img.objectId}/download?name=preview.png)](/api/v1/files/${doc.objectId}/download)`,
      `6. [已是同源](${origin}/api/v1/files/${doc.objectId}/download)`,
      `7. 行内代码：\`[示例](/api/v1/files/${doc.objectId}/download)\``,
      '',
      '```md',
      `[代码块示例](/api/v1/files/${doc.objectId}/download)`,
      '```',
      '',
      `> [引用块示例](/api/v1/files/${doc.objectId}/download)`,
      '',
      `[proto]: /api/v1/files/${doc.objectId}/download "原型标题"`,
    ].join('\n');

    const projected = projectFinalDeliveryManagedLinks(nativeText, {
      publicOrigin: origin,
    });
    // Idempotent on second pass.
    expect(
      projectFinalDeliveryManagedLinks(projected, { publicOrigin: origin }),
    ).toBe(projected);

    expect(projected).toContain(
      `1. [sandbox 交付](${origin}/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `2. [转义斜杠](${origin}/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `3. [带括号文件名](<${origin}/api/v1/files/${doc.objectId}/download?name=report(1).html> "最终版")`,
    );
    expect(projected).toContain(
      `5. [![缩略图](${origin}/api/v1/files/${img.objectId}/download?name=preview.png)](${origin}/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `6. [已是同源](${origin}/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `\`[示例](/api/v1/files/${doc.objectId}/download)\``,
    );
    expect(projected).toContain(
      `[代码块示例](/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `> [引用块示例](/api/v1/files/${doc.objectId}/download)`,
    );
    expect(projected).toContain(
      `[proto]: ${origin}/api/v1/files/${doc.objectId}/download "原型标题"`,
    );

    const html = await renderDshMarkdown(projected);
    expect(html).toContain(
      `<a href="${origin}/api/v1/files/${doc.objectId}/download"`,
    );
    expect(html).toContain(
      `<a href="${origin}/api/v1/files/${doc.objectId}/download?name=report(1).html"`,
    );

    const facts = snapshot([doc, img]);
    const nativeResult = policyMeaning(nativeText, facts, [origin]);
    const projectedResult = policyMeaning(projected, facts, [origin]);
    expect(nativeResult.decision.status).toBe('valid');
    expect(projectedResult.decision.status).toBe('valid');
    expect(projectedResult.meaning).toBe(nativeResult.meaning);
  });

  it('never rewrites foreign origins, javascript:, protocol-relative URLs, or tampered objectIds, and keeps final-delivery strictly rejecting them', async () => {
    const file = artifact(40, 'invoice.html');
    const facts = snapshot([file]);
    const validLink = `[正品](${origin}/api/v1/files/${file.objectId}/download)`;

    const attacks = [
      `[钓鱼外域](https://evil.example/api/v1/files/${file.objectId}/download)`,
      '[脚本注入](javascript:alert(1))',
      `[脚本路径](javascript:/api/v1/files/${file.objectId}/download)`,
      `[篡改对象](${origin}/api/v1/files/${id(999)}/download)`,
      `[无协议双斜杠](//allrice.bplabs.xyz/api/v1/files/${file.objectId}/download)`,
      `[非法查询](/api/v1/files/${file.objectId}/download?version=old)`,
      `[锚点片段](/api/v1/files/${file.objectId}/download#x)`,
    ];

    for (const attack of attacks) {
      const candidate = `${validLink}\n\n${attack}`;
      const projected = projectFinalDeliveryManagedLinks(candidate, {
        publicOrigin: origin,
      });
      // None of the unsafe/foreign/invalid URLs are silently rewritten to trusted URLs.
      expect(projected).toBe(candidate);

      const nativeResult = policyMeaning(candidate, facts, [origin]);
      const projectedResult = policyMeaning(projected, facts, [origin]);
      expect(nativeResult.decision.status).toBe('invalid_response');
      expect(projectedResult.decision.status).toBe('invalid_response');
      expect(
        projectedResult.decision.issues.map((issue) => issue.code),
      ).toContain('invalid_delivery_link');
      expect(projectedResult.meaning).toBe(nativeResult.meaning);
    }

    // DSH MarkdownText also renders javascript: links as inert text, never an anchor.
    const scriptHtml = await renderDshMarkdown('[脚本](javascript:alert(1))');
    expect(scriptHtml).not.toContain('<a ');
    expect(scriptHtml).not.toContain('javascript:');
  });

  it('preserves relative links when ALLRICE_PUBLIC_URL is unset for backward compatibility', () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', '');
    const file = artifact(50, 'notes.md');
    expect(
      normalizeAllRiceManagedFileLinks(
        `[报告](sandbox:/api/v1/files/${file.objectId}/download)\n[DSH 临时文件](sandbox:/tmp/a.md)`,
      ),
    ).toBe(
      `[报告](/api/v1/files/${file.objectId}/download)\n[DSH 临时文件](sandbox:/tmp/a.md)`,
    );
  });
});
