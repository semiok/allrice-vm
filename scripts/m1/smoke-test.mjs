#!/usr/bin/env node
// Six real end-to-end checks as an ordinary employee, through the actual web UI
// (headless Chrome): chat, continue (a follow-up in --continue-session, an earlier
// run's session), office (.docx), csv (Python chart), browser (cloud browser),
// reminder (fires within ~2 minutes). Real model calls — not a unit test.
//
//   node smoke-test.mjs --url http://127.0.0.1:3311 [--worker-url http://127.0.0.1:3312] --creds <file>
//                       [--only chat,reminder] [--out <dir>] [--expect-sha <sha>] [--continue-session <id>]
//
// Writes <out>/result.json (with the session each check used) and one screenshot per
// check; exit code 1 if any check fails. The bash wrapper (smoke-test) picks the session
// to continue and checks the database afterwards.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  readSmokeReply,
  readSmokeCsvReply,
  readSmokeCsvProof,
  findSmokeCsvDelivery,
  fetchSmokeCsvPng,
  validateSmokeCsvPng,
  decodeSmokeCsvPng,
} from './smoke-reply.mjs';
import { startSmokeWork } from './smoke-entry.mjs';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (acc, v, i, a) =>
        v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc,
      [],
    ),
);
const ALL = ['chat', 'continue', 'office', 'csv', 'browser', 'reminder'];
const only = args.only
  ? args.only
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : ALL;
for (const c of only)
  if (!ALL.includes(c)) {
    console.error(`unknown check: ${c}`);
    process.exit(2);
  }
const preflight = Object.hasOwn(args, 'preflight');
if (!preflight && !args.url) {
  console.error('smoke-test.mjs requires --url unless running --preflight');
  process.exit(2);
}
const base = args.url?.replace(/\/$/, '') ?? null;
const out =
  args.out ??
  path.join(
    os.homedir(),
    'allrice-qa',
    '_smoke',
    new Date().toISOString().replace(/[:.]/g, '-'),
  );

function writeResult(result) {
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const temporary = path.join(out, `result.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(result, null, 1), { mode: 0o600 });
  fs.renameSync(temporary, path.join(out, 'result.json'));
}

function notRun(reason) {
  writeResult({
    status: 'NOT_RUN',
    reason,
    url: base,
    at: new Date().toISOString(),
    expectedSha: args['expect-sha'] ?? null,
    passed: 0,
    failed: 0,
    results: [],
    out,
  });
  console.error(`[smoke-test] NOT_RUN / ${reason} (${out}/result.json)`);
  process.exit(2);
}

let creds;
try {
  if (!args.creds) notRun('MISSING_CREDENTIALS');
  creds = JSON.parse(fs.readFileSync(args.creds, 'utf8'));
} catch (error) {
  notRun(
    error.code === 'ENOENT' ? 'MISSING_CREDENTIALS' : 'INVALID_CREDENTIALS',
  );
}
if (
  !creds ||
  typeof creds.username !== 'string' ||
  !creds.username.trim() ||
  typeof creds.password !== 'string' ||
  !creds.password.trim()
)
  notRun('INVALID_CREDENTIALS');

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let pwDir;
try {
  fs.accessSync(chrome, fs.constants.X_OK);
  // Installed M1 tools have no workspace node_modules. During preflight the
  // staged release must provide the browser client that smoke will need.
  const releases = path.join(os.homedir(), 'allrice40-dev-releases');
  const roots = args['release-root']
    ? [args['release-root']]
    : fs.readdirSync(releases).map((release) => path.join(releases, release));
  const require = createRequire(import.meta.url);
  pwDir = roots
    .map((root) => path.join(root, 'node_modules/.pnpm'))
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) =>
      fs
        .readdirSync(dir)
        .filter((pkg) => pkg.startsWith('playwright-core@'))
        .map((pkg) => path.join(dir, pkg, 'node_modules/playwright-core')),
    )
    .find((dir) => {
      try {
        return Boolean(require.resolve(dir));
      } catch {
        return false;
      }
    });
} catch {
  notRun('BROWSER_UNAVAILABLE');
}
if (!pwDir) notRun('BROWSER_UNAVAILABLE');
if (preflight) process.exit(0);
fs.mkdirSync(out, { recursive: true, mode: 0o700 });

const { chromium } = createRequire(import.meta.url)(pwDir);

const tag = Date.now().toString(36);
const t0 = Date.now();
const log = (...a) =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const browser = await chromium
  .launch({
    executablePath: chrome,
    headless: true,
  })
  .catch(() => notRun('BROWSER_UNAVAILABLE'));
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
});
const page = await ctx.newPage();
const results = [];
// The version actually serving the run: Web and Worker are read at the start and at the
// end. Unknown, different between the two, changed during the run, or not the expected
// version (--expect-sha) all fail the run, so a pass always belongs to one known version.
const readySha = async (url) => {
  try {
    const j = await (await fetch(url)).json();
    return j.status === 'ready' ? (j.identity?.sourceSha ?? '') : '';
  } catch {
    return '';
  }
};
const workerBase = (args['worker-url'] ?? '').replace(/\/$/, '');
const versions = async () => ({
  web: await readySha(`${base}/api/health/ready`),
  worker: workerBase
    ? await readySha(`${workerBase}/health/ready`)
    : '(not checked)',
});
const versionStart = await versions();

async function login() {
  await page.goto(`${base}/login`, { waitUntil: 'networkidle' });
  await page.fill('input[name="username"]', creds.username);
  await page.fill('input[name="password"]', creds.password);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), {
      timeout: 30_000,
    }),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForLoadState('networkidle').catch(() => {});
}
const newWork = () => startSmokeWork(page, base);
// Send, then wait until the run's stop button has appeared and stayed gone for 3s.
async function ask(text, timeoutMs) {
  await page.locator('textarea').first().fill(text);
  const sent = Date.now();
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const stop = page.locator(
    'button[aria-label*="停止"], button:has-text("停止")',
  );
  let seen = false,
    gone = 0;
  while (Date.now() - sent < timeoutMs) {
    const running = await stop
      .first()
      .isVisible()
      .catch(() => false);
    if (running) {
      seen = true;
      gone = 0;
    } else if (seen) {
      gone ||= Date.now();
      if (Date.now() - gone > 3000) break;
    }
    await page.waitForTimeout(500);
  }
  return {
    seconds: Math.round((Date.now() - sent) / 1000),
    finished: seen && gone > 0,
  };
}
const sessionOf = () => {
  try {
    return new URL(page.url()).searchParams.get('session');
  } catch {
    return null;
  }
};
const replyAfter = (prompt, marker) =>
  page
    .locator('[data-chat-scroll]')
    .evaluate(readSmokeReply, { prompt, marker });
async function check(name, fn) {
  if (!only.includes(name)) return;
  const started = Date.now();
  const before = sessionOf();
  log(`${name} …`);
  let r;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, detail: e.message.split('\n')[0] };
  }
  // The session the check worked in; the wrapper records its origin from the database.
  if (!('sessionId' in r)) {
    const after = sessionOf();
    r.sessionId = after && after !== before ? after : null;
  }
  r.seconds = Math.round((Date.now() - started) / 1000);
  await page
    .screenshot({ path: path.join(out, `${name}.png`), fullPage: true })
    .catch(() => {});
  results.push({ check: name, ...r });
  log(
    `${name} ${r.skipped ? 'SKIP' : r.pass ? 'PASS' : 'FAIL'} (${r.seconds}s) ${r.detail ?? ''}`,
  );
}

try {
  await login();
  log('logged in');
  await check('chat', async () => {
    await newWork();
    const q = `冒烟测试 ${tag}：请用一句话介绍你自己。`;
    const run = await ask(q, 180_000);
    const { text: reply, timing } = await replyAfter(q);
    const pass =
      run.finished &&
      /用时/.test(timing) &&
      reply.replace(/\s+/g, '').length > 20;
    return {
      pass,
      detail: pass
        ? ''
        : `finished=${run.finished} reply=${reply.slice(0, 120).replace(/\s+/g, ' ')}`,
    };
  });
  await check('continue', async () => {
    const earlier = args['continue-session'];
    if (!earlier) {
      // Nothing to continue yet: leave a session for the next run.
      await newWork();
      const run = await ask(`冒烟测试 ${tag}：请用一句话介绍你自己。`, 180_000);
      return {
        pass: run.finished,
        skipped: true,
        sessionId: run.finished ? sessionOf() : null,
        detail: run.finished
          ? 'no earlier smoke session; started one for the next run'
          : 'no earlier smoke session, and starting one did not finish',
      };
    }
    await page
      .goto(`${base}/chatflow?session=${encodeURIComponent(earlier)}`, {
        waitUntil: 'networkidle',
      })
      .catch(() => {});
    await page.waitForTimeout(1500);
    if (sessionOf() !== earlier)
      return {
        pass: false,
        sessionId: earlier,
        detail: `could not open session ${earlier}`,
      };
    const q = `冒烟测试 ${tag}：接着上面的对话，用一句话说说你上一条回复讲了什么。`;
    const run = await ask(q, 180_000);
    const { text: reply, timing } = await replyAfter(q);
    const pass =
      run.finished &&
      /用时/.test(timing) &&
      reply.replace(/\s+/g, '').length > 20;
    return {
      pass,
      sessionId: earlier,
      continued: true,
      prompt: q,
      detail: pass
        ? ''
        : `finished=${run.finished} reply=${reply.slice(0, 120).replace(/\s+/g, ' ')}`,
    };
  });
  await check('office', async () => {
    await newWork();
    const q = `冒烟测试 ${tag}：生成一份 Word 文档，标题《冒烟测试》，正文两句话，直接给我下载。`;
    const run = await ask(q, 420_000);
    const { text, links } = await replyAfter(q);
    const reply = [text, ...links].join('\n');
    const pass = run.finished && /\.docx/.test(reply);
    return {
      pass,
      detail: pass
        ? ''
        : `finished=${run.finished} reply=${reply.slice(0, 160).replace(/\s+/g, ' ')}`,
    };
  });
  await check('csv', async () => {
    await newWork();
    const file = path.join(out, `渠道数据-${tag}.csv`);
    fs.writeFileSync(
      file,
      '日期,渠道,曝光,点击,下单\n2026-10-01,微信,1200,80,9\n2026-10-01,抖音,1500,95,7\n2026-10-02,微信,1100,70,8\n2026-10-02,抖音,1600,99,6\n2026-10-03,小红书,900,60,5\n',
    );
    await page.locator('input[type="file"]').first().setInputFiles(file);
    await page.waitForTimeout(2500);
    const q = `冒烟测试 ${tag}：按渠道汇总这个 CSV，画一张柱状图。`;
    const run = await ask(q, 420_000);
    if (!run.finished) return { pass: false, detail: 'csv_run_not_finished' };
    const sessionId = sessionOf();
    const observed = await page
      .locator('[data-chat-scroll]')
      .evaluate(readSmokeCsvReply, { prompt: q });
    const proof = readSmokeCsvProof({
      ...observed,
      sessionId,
      prompt: q,
      account: creds.username,
    });
    // Reuse the parser already installed with the same release as Playwright.
    // Installed M1 tools themselves have no workspace node_modules.
    const webRequire = createRequire(
      path.join(path.resolve(pwDir, '../../../../..'), 'apps/web/package.json'),
    );
    const { fromMarkdown } = await import(
      pathToFileURL(webRequire.resolve('mdast-util-from-markdown')).href
    );
    const delivery = findSmokeCsvDelivery({
      observed,
      proof,
      sessionId,
      base,
      fromMarkdown,
    });
    const response = await page.evaluate(fetchSmokeCsvPng, delivery.href);
    if (!response.ok) throw Error(`csv_png_download_http_${response.status}`);
    const bytes = Buffer.from(response.bytes);
    const png = validateSmokeCsvPng(bytes, delivery.object, response.mediaType);
    const decoded = await page.evaluate(decodeSmokeCsvPng, [...bytes]);
    if (decoded.width !== png.width || decoded.height !== png.height)
      throw Error('csv_png_decode_mismatch');
    return {
      pass: true,
      sessionId,
      userMessageId: proof.userMessageId,
      assistantMessageId: proof.assistantMessageId,
      runId: proof.runId,
      png: { objectId: delivery.id, evidence: delivery.kind, ...png },
    };
  });
  await check('browser', async () => {
    await newWork();
    const q = `冒烟测试 ${tag}：请用云端浏览器打开 https://example.com ，告诉我页面标题。`;
    const run = await ask(q, 300_000);
    const { text: reply } = await replyAfter(q);
    const pass = run.finished && /Example Domain/.test(reply);
    return {
      pass,
      detail: pass
        ? ''
        : `finished=${run.finished} reply=${reply.slice(0, 160).replace(/\s+/g, ' ')}`,
    };
  });
  await check('reminder', async () => {
    await newWork();
    const marker = `冒烟提醒-${tag}`;
    const q = `1 分钟后提醒我：${marker}。`;
    const run = await ask(q, 180_000);
    const { text, automation } = await replyAfter(q);
    const created = [text, automation].join('\n');
    if (!run.finished || !/(待执行|一次性)/.test(created))
      return {
        pass: false,
        detail: `not scheduled: ${created.slice(0, 160).replace(/\s+/g, ' ')}`,
      };
    const session = page.url();
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(10_000);
      await page.goto(session, { waitUntil: 'networkidle' }).catch(() => {});
      // The model words the delivered reminder freely, so do not match its text:
      // a fired task adds an "自动化任务 … 查看任务" run entry to the conversation,
      // followed by a reply that carries this run's unique marker.
      const { delivered } = await replyAfter(q, marker);
      if (delivered) return { pass: true };
    }
    return { pass: false, detail: 'reminder did not fire within 3 minutes' };
  });
} catch (e) {
  results.push({
    check: 'setup',
    pass: false,
    detail: e.message.split('\n')[0],
  });
  await page
    .screenshot({ path: path.join(out, 'setup-error.png'), fullPage: true })
    .catch(() => {});
} finally {
  await browser.close();
}
const versionEnd = await versions();
{
  const seen = [versionStart.web, versionEnd.web];
  if (workerBase) seen.push(versionStart.worker, versionEnd.worker);
  // `--expect-sha` given without a value fails rather than falling back to Web's version.
  const expected = (
    'expect-sha' in args ? (args['expect-sha'] ?? '') : (versionStart.web ?? '')
  ).toLowerCase();
  // Every report must be the same full SHA; a short SHA (7+ hex digits) then names it.
  const sha = seen[0] ?? '';
  const pass =
    /^[0-9a-f]{40}$/.test(sha) &&
    seen.every((v) => v === sha) &&
    (expected === sha ||
      (/^[0-9a-f]{7,39}$/.test(expected) && sha.startsWith(expected)));
  results.push({
    check: 'version',
    pass,
    detail: pass
      ? expected
      : `expected ${expected || '?'}; web ${versionStart.web || '?'} -> ${versionEnd.web || '?'}, worker ${versionStart.worker || '?'} -> ${versionEnd.worker || '?'}`,
  });
}
const failed = results.filter((r) => !r.pass);
const summary = {
  status: failed.length ? 'FAILED' : 'PASSED',
  url: base,
  account: creds.username,
  at: new Date().toISOString(),
  expectedSha: args['expect-sha'] ?? null,
  versionStart,
  versionEnd,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
  out,
};
writeResult(summary);
log(`${summary.passed}/${results.length} passed — ${out}`);
process.exit(failed.length ? 1 : 0);
