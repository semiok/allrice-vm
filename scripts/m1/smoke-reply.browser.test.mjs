import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URLSearchParams } from 'node:url';
import {
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  describe,
  expect,
  it,
} from 'vitest';
import { crc32 } from 'node:zlib';
import {
  readSmokeReply,
  findSmokeCsvDelivery,
  downloadSmokeDelivery,
  downloadSmokeDocx,
  isSmokeDeliveryDownload,
  validateSmokeCsvPng,
  decodeSmokeCsvPng,
  verifySmokeDocx,
} from './smoke-reply.mjs';
import {
  openSmokeThread,
  smokeConversation,
  smokeEditor,
  smokeAttachmentInput,
  smokeThread,
  startSmokeWork,
} from './smoke-entry.mjs';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const selection = {
  threadId: id(1),
  workspaceId: id(2),
  employeeInstanceId: id(3),
};
const nativeSessionId = 'dsh-smoke-native-session';
const prompt = '冒烟测试：按渠道汇总这个 CSV，画一张柱状图。';
const generator = (kind, turn, content, attributes = '') =>
  `<div data-chat-flow-kind="${kind}" data-chat-turn="${turn}" ${attributes}>${content}</div>`;
const user = (turn, text) =>
  generator('user', turn, `<div data-message-bubble>${text}</div>`);
const assistant = (turn, text, attributes) =>
  generator(
    'assistant-step',
    turn,
    `<div data-text-interaction-source>${text}</div>`,
    attributes,
  );
const done = (turn) =>
  generator(
    'turn-process',
    turn,
    `<button data-turn-process="${turn}">已完成，用时 8 秒</button>`,
  );
const file = '渠道汇总.png';
const card = (name) =>
  `<div data-presented-file><button aria-label="侧栏预览 ${name}">预览</button></div>`;
const tail = (turn, name) =>
  generator(
    'turn-tail',
    turn,
    `<div data-turn-tail="${turn}">${card(name)}</div>`,
  );
const conversation = (rows, phase = 'active') =>
  `<div data-conversation-content data-conversation-variant="main" data-conversation-session="${nativeSessionId}" data-content-phase="${phase}">${rows}</div>`;

async function docxFixture(defect) {
  const root = await mkdtemp(join(tmpdir(), 'allrice-docx-fixture-'));
  try {
    await mkdir(join(root, '_rels'));
    await mkdir(join(root, 'word'));
    const parts = {
      '[Content_Types].xml':
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>冒烟测试</w:t></w:r></w:p></w:body></w:document>',
    };
    if (defect === 'truncated-document')
      parts['word/document.xml'] = parts['word/document.xml'].replace(
        '</w:document>',
        '',
      );
    if (defect === 'relationship-type')
      parts['_rels/.rels'] = parts['_rels/.rels'].replace(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
        'https://example.invalid/officeDocument',
      );
    await Promise.all(
      Object.entries(parts).map(([part, value]) =>
        writeFile(join(root, part), value),
      ),
    );
    execFileSync('zip', ['-q', 'sample.docx', ...Object.keys(parts)], {
      cwd: root,
    });
    return await readFile(join(root, 'sample.docx'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

suite(
  '4.x smoke through native conversation controls and turn evidence',
  () => {
    const { chromium } = createRequire(
      new URL('../../apps/web/package.json', import.meta.url),
    )('playwright-core');
    let browser, page;
    beforeAll(async () => {
      browser = await chromium.launch({
        executablePath:
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 60_000);
    beforeEach(async () => {
      page = await browser.newPage();
    });
    afterEach(async () => {
      await page?.close();
    });
    afterAll(async () => {
      await browser?.close();
    });

    it.each(['active', 'hero'])(
      'starts a native draft from %s and reopens the exact thread',
      async (previousPhase) => {
        const queries = [];
        let hasHistory = false;
        const nativeEditor =
          '<div role="textbox" data-composer-input contenteditable="true"></div><input type="file" hidden>';
        const warmEditor = nativeEditor.replace(
          'type="file"',
          'type="file" disabled',
        );
        const reuse = previousPhase === 'hero';
        const server = createServer((request, response) => {
          const url = new URL(request.url, 'http://localhost');
          if (request.method !== 'GET') return response.writeHead(405).end();
          if (url.pathname !== '/') return response.writeHead(404).end();
          queries.push(Object.fromEntries(url.searchParams));
          const history = hasHistory && url.searchParams.size === 0;
          const previous = conversation(
            reuse ? nativeEditor : '<p>历史会话</p>',
            previousPhase,
          );
          const employeePicker = `
          <style>
            #chat-sidebar section button { pointer-events: none; }
            #chat-sidebar section:hover button { pointer-events: auto; }
          </style>
          <div id="chat-sidebar">
            <section aria-label="其他员工">
              <span data-row-key="workspace:${id(4)}"></span>
              <button onclick="throw Error('Other employee selected')">和 其他员工 开新会话</button>
            </section>
            <section aria-label="目标员工">
              <span data-row-key="workspace:${selection.employeeInstanceId}"></span>
              <button id="plus">和 目标员工 开新会话</button>
            </section>
          </div>
          <script>
            history.replaceState(null, '', '/?${new URLSearchParams(selection)}');
            setTimeout(() => {
              document.querySelector('#conversation-seat').innerHTML = ${JSON.stringify(previous)};
            }, 150);
            document.querySelector('#plus').onclick = () => {
              const composer = document.querySelector('[data-conversation-content]');
              history.pushState(null, '', '/?${new URLSearchParams({ workspaceId: selection.workspaceId, employeeInstanceId: selection.employeeInstanceId, mode: 'draft' })}');
              composer.dataset.contentPhase = 'hero';
              composer.innerHTML = ${JSON.stringify(warmEditor)};
              composer.querySelector('[data-composer-input]').focus();
              if (!${reuse}) {
                setTimeout(() => {
                  composer.dataset.conversationSession = 'dsh-smoke-new-session';
                }, 250);
              }
            };
          </script>`;
          response
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(
              history
                ? '<div id="conversation-seat"></div>' + employeePicker
                : conversation(nativeEditor),
            );
        }).listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = 'http://127.0.0.1:' + server.address().port;
        try {
          await startSmokeWork(page, origin);
          expect(smokeThread(page)).toBeNull();
          const native = page.locator(smokeConversation);
          expect(await native.locator(smokeEditor).innerText()).toBe('');
          await native.locator(smokeAttachmentInput).setInputFiles({
            name: 'smoke.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('name,value\nsample,1'),
          });
          expect(
            await native
              .locator(smokeAttachmentInput)
              .evaluate((input) => input.files?.[0]?.name),
          ).toBe('smoke.csv');
          await openSmokeThread(page, origin, selection, nativeSessionId);
          expect(smokeThread(page)).toEqual(selection);
          expect(queries).toEqual([{}, selection]);
          hasHistory = true;
          await startSmokeWork(page, origin);
          expect(await native.getAttribute('data-conversation-session')).toBe(
            reuse ? nativeSessionId : 'dsh-smoke-new-session',
          );
          expect(await native.getAttribute('data-content-phase')).toBe('hero');
          expect(smokeThread(page)).toBeNull();
          expect(queries).toEqual([{}, selection, {}]);

          const input = native.locator('input[type="file"]');
          expect(await input.isDisabled()).toBe(true);
          expect(await native.locator(smokeAttachmentInput).count()).toBe(0);
          await input.evaluate((element) => {
            element.addEventListener('change', () => {
              if (element.disabled || !element.files?.[0]) return;
              const remove = element.ownerDocument.createElement('button');
              remove.textContent = '移除文件 ' + element.files[0].name;
              element.after(remove);
            });
          });
          await Promise.all([
            native.locator(smokeAttachmentInput).setInputFiles({
              name: 'warm.csv',
              mimeType: 'text/csv',
              buffer: Buffer.from('name,value\nsample,1'),
            }),
            input.evaluate(async (element) => {
              await new Promise((resolve) =>
                globalThis.setTimeout(resolve, 50),
              );
              element.disabled = false;
            }),
          ]);
          await native
            .getByRole('button', {
              name: '移除文件 warm.csv',
              exact: true,
            })
            .waitFor();
        } finally {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      },
      30_000,
    );

    it('pairs only the exact native turn and ignores earlier process text and sidebar cards', async () => {
      await page.setContent(
        conversation(
          user(1, 'old prompt') +
            assistant(1, 'old reply') +
            tail(1, 'old.png') +
            user(2, prompt) +
            done(2) +
            assistant(
              2,
              'hidden reasoning',
              'data-chat-group-part="reasoning"',
            ) +
            assistant(2, 'process output', 'data-turn-process-member') +
            assistant(2, '图表已交付。') +
            tail(2, file),
        ) + `<aside>${prompt}${card('wrong.png')}</aside>`,
      );
      const observed = await page
        .locator(smokeConversation)
        .evaluate(readSmokeReply, { prompt });
      expect(observed).toMatchObject({
        nativeSessionId,
        turn: 2,
        text: '图表已交付。',
        completed: true,
        files: [file],
        delivered: false,
      });
      const absent = await page
        .locator(smokeConversation)
        .evaluate(readSmokeReply, { prompt: 'missing' });
      expect(absent).toMatchObject({
        turn: null,
        text: '',
        completed: false,
        files: [],
      });
      const object = { id: id(4), fileName: file };
      expect(
        findSmokeCsvDelivery({
          threadId: selection.threadId,
          observed,
          proof: {
            nativeSessionId,
            threadId: selection.threadId,
            turn: 2,
            objects: [object],
          },
        }),
      ).toEqual(object);
    }, 30_000);

    it('uses the latest exact prompt without borrowing a reply or a file from another turn', async () => {
      await page.setContent(
        conversation(
          user(1, prompt) +
            assistant(1, '已经完成') +
            done(1) +
            tail(1, file) +
            user(2, prompt) +
            assistant(
              2,
              '<a href="/chart.png">旧链接</a>',
              'data-turn-process-member',
            ) +
            user(3, 'unrelated') +
            assistant(3, '另一轮的回复') +
            done(3) +
            tail(3, file),
        ),
      );
      expect(
        await page
          .locator(smokeConversation)
          .evaluate(readSmokeReply, { prompt }),
      ).toMatchObject({
        turn: 2,
        completed: false,
        text: '',
        files: [],
      });
      await page.setContent(
        conversation(user(1, 'other')) +
          `<aside>${prompt}${card(file)}</aside>`,
      );
      expect(
        await page
          .locator(smokeConversation)
          .evaluate(readSmokeReply, { prompt }),
      ).toMatchObject({
        turn: null,
        completed: false,
        text: '',
        files: [],
      });
    }, 30_000);

    it('requires the marker in the reply on the later schedule turn', async () => {
      const marker = '冒烟提醒-scope';
      const trigger = generator(
        'turn-trigger',
        3,
        '<section data-turn-trigger><button>自动化任务</button></section>',
      );
      const rows = user(2, prompt) + assistant(2, marker) + trigger;
      await page.setContent(
        conversation(rows + assistant(3, marker, 'data-turn-process-member')),
      );
      const read = () =>
        page
          .locator(smokeConversation)
          .evaluate(readSmokeReply, { prompt, marker });
      expect((await read()).delivered).toBe(false);
      await page.setContent(
        conversation(rows + assistant(3, '已到约定时间：' + marker)),
      );
      expect((await read()).delivered).toBe(true);
    }, 30_000);

    it.each(['reply-link', 'presented-file'])(
      'downloads an authenticated real DOCX from the exact turn (%s)',
      async (source) => {
        const fileName = '冒烟测试（4）.docx';
        const objectId = id(4);
        const bytes = await docxFixture();
        const checksum =
          'sha256:' + createHash('sha256').update(bytes).digest('hex');
        let catalogSession = selection.threadId;
        let catalogChecksum = checksum;
        const publicOrigin = 'https://workbench-smoke.test';
        const formal = `/api/v1/files/${objectId}/download?name=${encodeURIComponent(fileName)}`;
        const scoped = `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables/${objectId}/download?${new URLSearchParams(selection)}`;
        const catalog = `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables?${new URLSearchParams({ ...selection, objectId })}`;
        const requested = [];
        const server = createServer((request, response) => {
          if (request.url === '/')
            return response
              .writeHead(200, { 'Content-Type': 'text/html' })
              .end('');
          if (request.url === '/favicon.ico')
            return response.writeHead(204).end();
          requested.push(request.url);
          if (!request.headers.cookie?.includes('smoke_auth=yes'))
            return response.writeHead(401).end();
          if (request.url === catalog)
            return response
              .writeHead(200, { 'Content-Type': 'application/json' })
              .end(
                JSON.stringify({
                  files: [
                    {
                      objectId,
                      origin: 'business-deliverable',
                      sizeBytes: bytes.length,
                      checksum: catalogChecksum,
                      sources: [{ ...selection, sessionId: catalogSession }],
                    },
                  ],
                }),
              );
          if (request.url !== (source === 'reply-link' ? formal : scoped))
            return response.writeHead(404).end();
          return response
            .writeHead(200, {
              'Content-Type':
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'Content-Disposition':
                "attachment; filename*=UTF-8''" + encodeURIComponent(fileName),
            })
            .end(bytes);
        }).listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = 'http://127.0.0.1:' + server.address().port;
        try {
          await page.goto(origin);
          await page
            .context()
            .addCookies([
              { url: origin, name: 'smoke_auth', value: 'yes', httpOnly: true },
            ]);
          await page.setContent(
            conversation(
              user(1, 'old prompt') +
                assistant(
                  1,
                  '<a href="/api/v1/files/' + id(5) + '/download">old.docx</a>',
                ) +
                user(2, prompt) +
                done(2) +
                (source === 'reply-link'
                  ? assistant(
                      2,
                      `<a href="https://unrelated.invalid${formal}">outside.docx</a><a href="${publicOrigin}${formal}"><svg aria-hidden="true"></svg>下载 Word 文档</a>`,
                    )
                  : assistant(2, '文档已生成') + tail(2, fileName)),
            ) +
              `<header aria-label="文件操作" hidden><span>${fileName}</span><button aria-label="下载"></button></header>`,
          );
          await page.evaluate(
            ({ fileName, scoped }) => {
              const { document } = globalThis;
              const toolbar = document.querySelector('header');
              document
                .querySelector('[data-turn-tail="2"] button')
                ?.addEventListener('click', () => {
                  toolbar.hidden = false;
                });
              toolbar.querySelector('button').onclick = async () => {
                const response = await fetch(scoped);
                const link = document.createElement('a');
                link.href = URL.createObjectURL(await response.blob());
                link.download = fileName;
                link.click();
                URL.revokeObjectURL(link.href);
              };
            },
            { fileName, scoped },
          );
          const transcript = page.locator(smokeConversation);
          const observed = await transcript.evaluate(readSmokeReply, {
            prompt,
          });
          if (source === 'reply-link')
            expect(observed.fileLinks).toContainEqual({
              href: publicOrigin + formal,
              text: '下载 Word 文档',
            });
          const proof = {
            threadId: selection.threadId,
            nativeSessionId,
            turn: observed.turn,
            taskId: id(7),
            requestId: id(8),
            objects: [
              {
                id: objectId,
                runId: id(9),
                checksum,
                sizeBytes: bytes.length,
                fileName,
              },
            ],
          };
          await expect(
            downloadSmokeDocx(page, transcript, origin, selection, observed, {
              publicOrigin,
              proof,
            }),
          ).resolves.toMatchObject({
            source,
            fileName,
            sizeBytes: bytes.length,
          });
          expect(requested).toEqual([
            ...(source === 'reply-link'
              ? [catalog, formal]
              : [scoped, catalog]),
          ]);
          catalogSession = id(5);
          await expect(
            downloadSmokeDocx(page, transcript, origin, selection, observed, {
              publicOrigin,
              proof,
            }),
          ).rejects.toThrow(
            source === 'reply-link'
              ? 'office_docx_delivery_missing'
              : 'office_docx_delivery_unconfirmed',
          );
          catalogSession = selection.threadId;
          catalogChecksum = 'sha256:' + '0'.repeat(64);
          await expect(
            downloadSmokeDocx(page, transcript, origin, selection, observed, {
              publicOrigin,
              proof,
            }),
          ).rejects.toThrow('office_docx_delivery_unconfirmed');
          await expect(
            verifySmokeDocx(page, Buffer.from('PK fake docx')),
          ).rejects.toThrow('office_docx_not_zip');
          await expect(
            verifySmokeDocx(page, bytes.subarray(0, -32)),
          ).rejects.toThrow();
          await expect(
            verifySmokeDocx(page, await docxFixture('truncated-document')),
          ).rejects.toThrow('office_docx_invalid_ooxml');
          await expect(
            verifySmokeDocx(page, await docxFixture('relationship-type')),
          ).rejects.toThrow('office_docx_invalid_ooxml');
        } finally {
          server.close();
          await once(server, 'close');
        }
      },
      30_000,
    );

    it('downloads from the PNG toolbar when both preview download buttons are visible', async () => {
      const origin = 'https://smoke-files.invalid';
      const objectId = id(4);
      const path = `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables/${objectId}/download`;
      await page.route(origin + '/', (route) =>
        route.fulfill({ body: '<html></html>', contentType: 'text/html' }),
      );
      await page.goto(origin);
      const bytes = Buffer.from(
        (
          await page.evaluate(() => {
            const canvas = globalThis.document.createElement('canvas');
            canvas.width = canvas.height = 1;
            return canvas.toDataURL();
          })
        ).split(',')[1],
        'base64',
      );
      await page.context().addCookies([
        {
          url: origin,
          name: 'smoke_auth',
          value: 'yes',
          httpOnly: true,
          secure: true,
        },
      ]);
      await page.route(origin + path + '?**', async (route) => {
        if (
          !(await route.request().allHeaders()).cookie?.includes(
            'smoke_auth=yes',
          )
        )
          return route.fulfill({ status: 401 });
        return route.fulfill({
          contentType: 'image/png',
          headers: { 'cache-control': 'private, no-store' },
          body: bytes,
        });
      });
      const href = origin + path + '?' + new URLSearchParams(selection);
      await page.setContent(
        `<header aria-label="文件操作"><span>${file}</span><button aria-label="下载"></button></header>
         <footer><button>下载</button></footer>`,
      );
      await page.evaluate(
        ({ href, file }) => {
          const document = globalThis.document;
          document.querySelector('header button').onclick = async () => {
            const response = await fetch(href);
            const link = document.createElement('a');
            const url = globalThis.URL.createObjectURL(await response.blob());
            link.href = url;
            link.download = file;
            document.body.append(link);
            link.click();
            link.remove();
            globalThis.setTimeout(() => globalThis.URL.revokeObjectURL(url), 0);
          };
          document.querySelector('footer button').onclick = () => {
            document.body.dataset.footerClicked = '1';
          };
        },
        { href, file },
      );
      expect(
        await page.getByRole('button', { name: '下载', exact: true }).count(),
      ).toBe(2);
      const [response, download] = await downloadSmokeDelivery(
        page,
        origin,
        selection,
        { id: objectId, fileName: file },
      );
      expect(response.ok()).toBe(true);
      expect(download.suggestedFilename()).toBe(file);
      expect(
        await page.locator('body').getAttribute('data-footer-clicked'),
      ).toBeNull();
      expect(
        isSmokeDeliveryDownload(
          response,
          origin,
          { ...selection, threadId: id(9) },
          objectId,
        ),
      ).toBe(false);
      expect(
        isSmokeDeliveryDownload(
          response,
          'https://foreign.invalid',
          selection,
          objectId,
        ),
      ).toBe(false);
      const metadata = {
        sizeBytes: bytes.length,
        checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        mediaType: 'image/png',
      };
      expect(await download.failure()).toBeNull();
      const downloaded = await readFile(await download.path());
      expect(
        validateSmokeCsvPng(
          downloaded,
          metadata,
          response.headers()['content-type'],
        ),
      ).toMatchObject({ width: 1, height: 1 });
      expect(await page.evaluate(decodeSmokeCsvPng, [...downloaded])).toEqual({
        width: 1,
        height: 1,
      });
      await page.context().clearCookies();
      expect(
        await page.evaluate(
          (href) => fetch(href).then((result) => result.status),
          href,
        ),
      ).toBe(401);
    }, 30_000);
    it('rejects a valid PNG container whose image data cannot be decoded', async () => {
      const url = await page.evaluate(() => {
        const canvas = globalThis.document.createElement('canvas');
        canvas.width = canvas.height = 1;
        return canvas.toDataURL('image/png');
      });
      const bytes = Buffer.from(url.split(',')[1], 'base64');
      for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = bytes.readUInt32BE(offset),
          end = offset + length + 12;
        if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
          bytes.fill(0, offset + 8, end - 4);
          bytes.writeUInt32BE(
            crc32(bytes.subarray(offset + 4, end - 4)),
            end - 4,
          );
        }
        offset = end;
      }
      expect(
        validateSmokeCsvPng(
          bytes,
          {
            sizeBytes: bytes.length,
            mediaType: 'image/png',
            checksum:
              'sha256:' + createHash('sha256').update(bytes).digest('hex'),
          },
          'image/png',
        ),
      ).toMatchObject({ width: 1, height: 1 });
      await expect(
        page.evaluate(decodeSmokeCsvPng, [...bytes]),
      ).rejects.toThrow();
    }, 30_000);
  },
);
