#!/usr/bin/env node
// Six real end-to-end checks as an ordinary employee, through the actual web UI
// (headless Chrome): chat, continue (a follow-up in --continue-thread, an earlier
// run's session), office (.docx), csv (Python chart), browser (cloud browser),
// reminder (fires within ~2 minutes). Real model calls — not a unit test.
//
//   node smoke-test.mjs --url http://127.0.0.1:3311 [--worker-url http://127.0.0.1:3312] --creds <file>
//                       [--only chat,reminder] [--out <dir>] [--expect-sha <sha>] [--continue-thread <selection-json>]
//
// Writes <out>/result.json (with the session each check used) and one screenshot per
// check; exit code 1 if any check fails. The bash wrapper (smoke-test) picks the session
// to continue and checks the database afterwards.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readSmokeReply,
  readSmokeCsvProof,
  readSmokeOfficeProof,
  findSmokeCsvDelivery,
  downloadSmokeDelivery,
  downloadSmokeDocx,
  validateSmokeCsvPng,
  decodeSmokeCsvPng,
} from './smoke-reply.mjs';
import {
  openSmokeThread,
  smokeConversation,
  smokeNativeConversation,
  smokeDraftLabel,
  smokeSendLabel,
  smokeThread,
  startSmokeWork,
} from './smoke-entry.mjs';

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
const publicOrigin = args['public-origin']
  ? new URL(args['public-origin']).origin
  : undefined;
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
const replyAfter = (prompt, marker) =>
  page.locator(smokeConversation).evaluate(readSmokeReply, { prompt, marker });

async function ask(prompt, expectedNativeSessionId) {
  const existing = smokeThread(page);
  const surface = page.locator(
    expectedNativeSessionId
      ? smokeNativeConversation(expectedNativeSessionId)
      : existing
        ? smokeConversation
        : '[data-allrice-session-draft]',
  );
  const editor = existing
    ? surface.locator('[data-composer-input][contenteditable="true"]')
    : surface.getByRole('textbox', { name: smokeDraftLabel, exact: true });
  const send = surface.getByRole('button', {
    name: smokeSendLabel,
    exact: true,
  });
  if (expectedNativeSessionId) {
    if ((await editor.innerText()).trim())
      throw Error('continue_editor_not_empty');
    await editor.click();
    await page.keyboard.insertText(prompt);
    if ((await editor.innerText()).trim() !== prompt)
      throw Error('continue_editor_insertion_unconfirmed');
    await Promise.all([
      page
        .waitForRequest(
          (request) => {
            if (
              new URL(request.url()).pathname !==
                '/api/v1/d-entry/account/rpc' ||
              request.method() !== 'POST'
            )
              return false;
            const { endpoint, envelope } = request.postDataJSON();
            if (endpoint !== 'session/prompt' || typeof envelope !== 'string')
              return false;
            const native = JSON.parse(envelope).payload?.args?.request;
            return (
              native?.sessionId === expectedNativeSessionId &&
              native.content?.some(
                (part) => part.type === 'text' && part.text === prompt,
              )
            );
          },
          { timeout: 30_000 },
        )
        .catch((cause) => {
          throw Error('continue_prompt_wire_unconfirmed', { cause });
        }),
      send.click(),
    ]);
  } else {
    await editor.fill(prompt);
    await send.click();
  }
}

async function waitForReply(prompt, timeout) {
  await page.locator(smokeConversation).waitFor({ timeout });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const reply = await replyAfter(prompt);
    if (reply.completed && smokeThread(page)) return reply;
    await page.waitForTimeout(500);
  }
  throw Error('native_turn_did_not_complete');
}
async function run(prompt, timeout = 180_000, expectedNativeSessionId) {
  await ask(prompt, expectedNativeSessionId);
  return waitForReply(prompt, timeout);
}
async function check(name, fn) {
  if (!only.includes(name)) return;
  const started = Date.now();
  const before = smokeThread(page)?.threadId;
  log(`${name} …`);
  let r;
  try {
    r = await fn();
  } catch (e) {
    r = { pass: false, detail: e.message.split('\n')[0] };
  }
  const selection = smokeThread(page);
  if (selection && (selection.threadId !== before || r.continued)) {
    r.selection = selection;
    r.threadId = selection.threadId;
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
    const prompt = `冒烟测试 ${tag}：请用一句话介绍你自己。`;
    const { text } = await run(prompt);
    return { prompt, pass: text.replace(/\s+/g, '').length > 20 };
  });
  await check('continue', async () => {
    const selection =
      args['continue-thread'] && JSON.parse(args['continue-thread']);
    if (!selection) {
      // Establish the first seed when the smoke account has no prior receipt.
      await newWork();
      const prompt = `冒烟测试 ${tag}：请用一句话介绍你自己，供下次续聊。`;
      const { text } = await run(prompt);
      return {
        prompt,
        pass: text.replace(/\s+/g, '').length > 20,
        detail: 'first continuation seed',
      };
    }
    const expectedNativeSessionId = args['expected-native-session-id'];
    await openSmokeThread(page, base, selection, expectedNativeSessionId);
    const prompt = `冒烟测试 ${tag}：接着上面的对话，用一句话说说你上一条回复讲了什么。`;
    const { text, nativeSessionId } = await run(
      prompt,
      180_000,
      expectedNativeSessionId,
    );
    // The accepted follow-up must survive a fresh entry document.
    await openSmokeThread(page, base, selection, expectedNativeSessionId);
    const restored = await waitForReply(prompt, 30_000);
    return {
      prompt,
      continued: true,
      pass:
        text.replace(/\s+/g, '').length > 20 &&
        nativeSessionId === expectedNativeSessionId &&
        restored.nativeSessionId === expectedNativeSessionId &&
        restored.text === text &&
        smokeThread(page)?.threadId === selection.threadId,
    };
  });
  await check('office', async () => {
    await newWork();
    const prompt = `冒烟测试 ${tag}：生成一份 Word 文档，标题《冒烟测试》，正文两句话，并作为交付物提供下载。`;
    const reply = await run(prompt, 420_000);
    const selection = smokeThread(page);
    if (!selection) throw Error('office_docx_thread_missing');
    const deadline = Date.now() + 20_000;
    let proof;
    do {
      proof = readSmokeOfficeProof({
        ...reply,
        threadId: selection.threadId,
        prompt,
        account: creds.username,
      });
      if (proof?.objects.length) break;
      await page.waitForTimeout(750);
    } while (Date.now() < deadline);
    const delivery = await downloadSmokeDocx(
      page,
      page.locator(smokeConversation),
      base,
      selection,
      reply,
      { publicOrigin, proof },
    );
    return {
      prompt,
      pass: true,
      delivery,
      taskId: proof.taskId,
      requestId: proof.requestId,
    };
  });
  await check('csv', async () => {
    await newWork();
    const file = path.join(out, `渠道数据-${tag}.csv`);
    fs.writeFileSync(
      file,
      '日期,渠道,曝光,点击,下单\n2026-10-01,微信,1200,80,9\n2026-10-01,抖音,1500,95,7\n2026-10-02,微信,1100,70,8\n2026-10-02,抖音,1600,99,6\n2026-10-03,小红书,900,60,5\n',
    );
    await page
      .locator('[data-allrice-session-draft] input[type="file"]')
      .setInputFiles(file);
    await page
      .getByRole('button', {
        name: '移除附件 ' + path.basename(file),
        exact: true,
      })
      .waitFor();
    const prompt = `冒烟测试 ${tag}：按渠道汇总这个 CSV，画一张 PNG 柱状图，并把图片作为交付物提供下载。`;
    const observed = await run(prompt, 420_000);
    const selection = smokeThread(page);
    const { threadId } = selection;
    const input = { ...observed, threadId, prompt, account: creds.username };
    // Native turn history can become visible just ahead of the terminal PG receipt.
    let proof;
    const deadline = Date.now() + 20_000;
    do {
      proof = readSmokeCsvProof(input);
      if (proof?.objects.length) break;
      await page.waitForTimeout(750);
    } while (Date.now() < deadline);
    const delivery = findSmokeCsvDelivery({ observed, proof, threadId });
    const tail = page
      .locator(smokeConversation)
      .locator(`[data-turn-tail="${observed.turn}"]`);
    await tail
      .getByRole('button', {
        name: '侧栏预览 ' + delivery.fileName,
        exact: true,
      })
      .click();
    const [response, download] = await downloadSmokeDelivery(
      page,
      base,
      selection,
      delivery,
    );
    if (!response.ok())
      throw Error(`csv_png_download_http_${response.status()}`);
    if (
      download.suggestedFilename() !== delivery.fileName ||
      (await download.failure())
    )
      throw Error('csv_png_download_failed');
    const bytes = fs.readFileSync(await download.path());
    const png = validateSmokeCsvPng(
      bytes,
      delivery,
      response.headers()['content-type'],
    );
    const decoded = await page.evaluate(decodeSmokeCsvPng, [...bytes]);
    if (decoded.width !== png.width || decoded.height !== png.height)
      throw Error('csv_png_decode_mismatch');
    await openSmokeThread(page, base, selection, observed.nativeSessionId);
    const reloaded = await waitForReply(prompt, 30_000);
    findSmokeCsvDelivery({ observed: reloaded, proof, threadId });
    return {
      pass: true,
      prompt,
      taskId: proof.taskId,
      requestId: proof.requestId,
      runId: delivery.runId,
      png: { objectId: delivery.id, ...png },
    };
  });
  await check('browser', async () => {
    await newWork();
    const prompt = `冒烟测试 ${tag}：请用云端浏览器打开 https://example.com ，告诉我页面标题。`;
    const { text } = await run(prompt, 300_000);
    return { prompt, pass: /Example Domain/.test(text) };
  });
  await check('reminder', async () => {
    await newWork();
    const marker = `冒烟提醒-${tag}`;
    const prompt = `1 分钟后提醒我：${marker}。`;
    const { nativeSessionId } = await run(prompt);
    const selection = smokeThread(page);
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const { delivered } = await replyAfter(prompt, marker);
      if (delivered) return { prompt, pass: true };
      await page.waitForTimeout(5_000);
    }
    await openSmokeThread(page, base, selection, nativeSessionId);
    const { delivered } = await replyAfter(prompt, marker);
    return {
      prompt,
      pass: delivered,
      detail: delivered ? '' : 'reminder did not fire within 3 minutes',
    };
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
