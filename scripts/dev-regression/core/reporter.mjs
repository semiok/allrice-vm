import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SUITE_ROOT = path.resolve(THIS_DIR, '..');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SAFE_SCREENSHOT_REL = /^screenshots\/[a-zA-Z0-9._-]+\.png$/;

function formatDurationMs(ms) {
  const n = Number(ms ?? 0);
  if (n < 1000) return `${n}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m${secs}s`;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function embedScreenshots(summary, screenshotBaseDir) {
  const cloned = JSON.parse(JSON.stringify(summary));
  if (!screenshotBaseDir || !fs.existsSync(screenshotBaseDir)) {
    return cloned;
  }
  const realBase = fs.realpathSync(screenshotBaseDir);
  const shotsDirCandidate = path.join(realBase, 'screenshots');
  const realShotsDir = fs.existsSync(shotsDirCandidate)
    ? fs.realpathSync(shotsDirCandidate)
    : null;

  for (const mod of cloned.modules ?? []) {
    for (const sub of mod.submodules ?? []) {
      for (const c of sub.cases ?? []) {
        if (!c.screenshot || typeof c.screenshot !== 'string') continue;
        // Strict relative-path allowlist: screenshots/<safe-name>.png only.
        if (!SAFE_SCREENSHOT_REL.test(c.screenshot) || !realShotsDir) {
          c.screenshot = null;
          continue;
        }
        const candidate = path.resolve(realBase, c.screenshot);
        if (!fs.existsSync(candidate)) continue;
        let realTarget;
        try {
          realTarget = fs.realpathSync(candidate);
        } catch {
          continue;
        }
        // Reject symlinks escaping screenshots/ directory.
        if (!realTarget.startsWith(realShotsDir + path.sep)) {
          c.screenshot = null;
          continue;
        }
        const stat = fs.statSync(realTarget);
        if (!stat.isFile() || stat.size < 24 || stat.size > 4 * 1024 * 1024) {
          continue;
        }
        const buf = fs.readFileSync(realTarget);
        // Verify genuine PNG signature before embedding.
        if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
          continue;
        }
        c.screenshotDataUri = `data:image/png;base64,${buf.toString('base64')}`;
      }
    }
  }
  return cloned;
}

export function renderMarkdownReport(summary) {
  const c = summary.counts ?? {};
  const vl = summary.versionLock ?? {};
  const cr = summary.cleanupReceipt ?? {};
  const lines = [];

  lines.push(`# AllRice Dev 模块化功能全回归报告 (${summary.runId})`);
  lines.push('');
  lines.push(
    `- **结论**：${summary.ok ? 'PASS' : 'FAIL'}（实跑通过 ${c.passedSubmodules ?? 0}/${c.executedSubmodules ?? 0}，失败 ${c.failedSubmodules ?? 0}，跳过/门控 ${c.skippedSubmodules ?? 0}）`,
  );
  lines.push(
    `- **环境与档位**：\`${summary.targetMode}\` (\`${summary.env?.webUrl ?? ''}\`) · \`tier=${summary.tier}\` · 耗时 \`${formatDurationMs(summary.durationMs)}\``,
  );
  lines.push(
    `- **版本锁**：\`${vl.code ?? 'UNKNOWN'}\` (\`${vl.shortSha ?? 'unknown'}\`)${vl.reasons?.length ? ` — ${vl.reasons.join('; ')}` : ''}`,
  );
  lines.push(
    `- **安全隔离与清理**：固定轮换槽 \`${cr.orgName ?? 'N/A'}\` · HTTP API 清理 \`${cr.stepsSucceeded ?? 0}/${cr.stepsAttempted ?? 0}\` · \`poolRestored=${Boolean(cr.poolRestored)}\` · 零触碰真实同事账号`,
  );
  lines.push(
    `- **静默异常统计**：Console/PageError \`${c.consoleErrorCount ?? 0}\` · HTTP 5xx \`${c.http5xxCount ?? 0}\``,
  );
  if (summary.fatalSetupError) {
    lines.push(`- **前置错误**：\`${summary.fatalSetupError}\``);
  }
  lines.push('');
  lines.push('## 两级模块回归总表');
  lines.push('');
  lines.push('| 一级模块 | 二级子模块 | 状态 | 耗时 | 说明 |');
  lines.push('| --- | --- | --- | ---: | --- |');
  for (const mod of summary.modules ?? []) {
    for (const sub of mod.submodules ?? []) {
      const badge =
        sub.status === 'pass'
          ? 'PASS'
          : sub.status === 'fail'
            ? 'FAIL'
            : sub.featureGate
              ? 'SKIP (gated)'
              : 'SKIP';
      const safeNote = String(sub.note ?? '')
        .replace(/\|/g, '\\|')
        .replace(/\n/g, ' ');
      lines.push(
        `| \`${mod.id}\` | \`${sub.id}\` (${sub.name}) | **${badge}** | ${formatDurationMs(sub.durationMs)} | ${safeNote} |`,
      );
    }
  }

  const failures = (summary.modules ?? []).flatMap((m) =>
    m.submodules.flatMap((s) =>
      s.cases
        .filter((item) => item.status === 'fail')
        .map((item) => ({ mod: m, sub: s, item })),
    ),
  );

  if (failures.length > 0) {
    lines.push('');
    lines.push('## 失败诊断明细');
    lines.push('');
    for (const { sub, item } of failures) {
      lines.push(`### \`${sub.id}#${item.id}\` — ${item.title}`);
      lines.push(`- **现象**：${item.reason}`);
      lines.push(`- **EXPECTED**：\`${item.expected ?? '—'}\``);
      lines.push(`- **ACTUAL**：\`${item.actual ?? item.reason}\``);
      lines.push(
        `- **Console / 5xx**：${(item.consoleErrors?.length ?? 0) + (item.pageErrors?.length ?? 0)} / ${item.httpErrors?.length ?? 0}`,
      );
      if (item.screenshot) lines.push(`- **截图**：\`${item.screenshot}\``);
      if (item.sourceRefs?.length) {
        lines.push(
          `- **源码锚点**：${item.sourceRefs.map((r) => `\`${r}\``).join(', ')}`,
        );
      }
      lines.push(`- **单点复跑**：\`${sub.rerunCommand}\``);
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

export function renderHtmlReport(summary, screenshotBaseDir, options = {}) {
  const suiteRoot = path.resolve(options.suiteRoot ?? DEFAULT_SUITE_ROOT);
  const templatePath = path.join(suiteRoot, 'templates/report.html.tmpl');
  const template = fs.readFileSync(templatePath, 'utf8');
  const portable = embedScreenshots(summary, screenshotBaseDir);
  return template
    .replaceAll('{{RUN_ID}}', escapeHtml(summary.runId ?? 'dev-regression'))
    .replace('{{REPORT_JSON}}', () => safeJsonForHtmlScript(portable));
}

export function writeReports(summary, outDir, options = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const screenshotBaseDir = options.screenshotBaseDir ?? outDir;
  const resultJsonPath = path.join(outDir, 'result.json');
  const reportMdPath = path.join(outDir, 'REPORT.md');
  const reportHtmlPath = path.join(outDir, 'report.html');
  const wave2Path = path.join(outDir, 'wave2-timing.json');

  fs.writeFileSync(resultJsonPath, `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(reportMdPath, renderMarkdownReport(summary));
  fs.writeFileSync(
    reportHtmlPath,
    renderHtmlReport(summary, screenshotBaseDir, options),
  );
  fs.writeFileSync(
    wave2Path,
    `${JSON.stringify(summary.wave2Timing ?? { schemaVersion: 1 }, null, 2)}\n`,
  );

  return {
    resultJsonPath,
    reportMdPath,
    reportHtmlPath,
    wave2Path,
  };
}
