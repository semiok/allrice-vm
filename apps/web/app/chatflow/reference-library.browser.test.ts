import { legacyReferenceFixture } from '../../../../packages/database/src/legacy-reference.fixture.ts';
import {
  getWorkbenchArtifact,
  readArtifactBytes,
} from '../../../../packages/database/src/artifact-review.ts';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RequestContext, ReferenceRevision } from '@allrice/contracts';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import { tenantValidationFixture } from '../../../../packages/database/src/tenant-validation.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  ensureBootstrapPortalPrincipal,
  createSession,
  authenticateSession,
  authenticatePlatformSession,
} from '../../../../packages/database/src/identity.ts';
import {
  createManagedOrganization,
  importOrganizationPeople,
} from '../../../../packages/database/src/organization-administration.ts';
import { processNextReference } from '../../../worker/src/reference-processing.ts';
import {
  claimReferenceProcessing,
  failReferenceProcessing,
} from '../../../../packages/database/src/reference-processing.ts';
import { GET as list, POST as upload } from '../api/v1/references/route';
import {
  GET as saveOptions,
  POST as saveArtifact,
} from '../api/v1/references/artifacts/route';
import { POST as action } from '../api/v1/references/[id]/route';
import { GET as preview } from '../api/v1/references/revisions/[id]/preview/route';
import { GET as download } from '../api/v1/references/revisions/[id]/download/route';
import { GET as companyAssets } from '../api/v1/company-assets/route';
import { mutateCompanyAsset } from '../../../../packages/database/src/company-assets.ts';

const ports = vi.hoisted(() => ({ context: vi.fn(), storage: vi.fn() }));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: ports.storage,
}));
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'reference drawer -> real HTTP -> fixed storage -> Worker -> preview/download',
  () => {
    let f: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>,
      browser: Browser,
      server: Server,
      origin: string;
    let admin: RequestContext,
      adminToken: string,
      owner: RequestContext,
      ownerToken: string,
      reader: RequestContext,
      readerToken: string;
    const failures: string[] = [];
    beforeAll(async () => {
      f = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(f.db);
      ports.storage.mockReturnValue(runtimeFixtureStorage(f.db));
      const p = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'allrice-platform',
        organizationName: 'Platform',
        workspaceSlug: 'control-plane',
        workspaceName: 'Control Plane',
        email: 'reference-browser@example.test',
        displayName: 'Platform',
        role: 'member',
      });
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', p.user.email);
      adminToken = (await createSession(p.user.id)).token;
      admin = (await authenticatePlatformSession(adminToken))!;
      const company = await createManagedOrganization(admin, {
        name: 'Reference browser fixture',
      });
      const people = await importOrganizationPeople(
        admin,
        company.organizationId,
        {
          people: [
            {
              username: 'owner-' + randomUUID(),
              displayName: 'Owner',
              contentMaintenanceLevel: 'company',
            },
            { username: 'reader-' + randomUUID(), displayName: 'Reader' },
          ],
        },
      );
      ownerToken = (await createSession(people.created[0]!.userId)).token;
      readerToken = (await createSession(people.created[1]!.userId)).token;
      owner = {
        ...(await authenticateSession(ownerToken))!,
        workspaceId: company.defaultWorkspaceId,
      };
      reader = {
        ...(await authenticateSession(readerToken))!,
        workspaceId: company.defaultWorkspaceId,
      };
      ports.context.mockImplementation(async (req: Request) => {
        const token = req.headers
          .get('cookie')
          ?.match(/fixture_session=([^;]+)/)?.[1];
        if (!token) return null;
        return token === adminToken
          ? authenticatePlatformSession(token)
          : authenticateSession(token, {
              workspaceId:
                req.headers.get('x-workspace-id') ??
                new URL(req.url).searchParams.get('workspaceId') ??
                company.defaultWorkspaceId,
            });
      });
      const { build } =
        await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
      const built = await build({
        absWorkingDir: process.cwd(),
        entryPoints: ['apps/web/test/reference-library-page.tsx'],
        bundle: true,
        format: 'esm',
        splitting: true,
        platform: 'browser',
        write: false,
        outdir: '/unused-reference-library',
        jsx: 'automatic',
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
        define: {
          'process.env.NODE_ENV': '"development"',
          'process.env': '{}',
        },
      });
      const assets = new Map<string, Uint8Array>(
        built.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
      );
      server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, origin),
            parts = url.pathname.split('/');
          if (url.pathname.startsWith('/api/')) {
            const bytes: Buffer[] = [];
            for await (const c of req) bytes.push(Buffer.from(c));
            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers))
              if (typeof v === 'string') headers.set(k, v);
            const request = new Request(url, {
              method: req.method,
              headers,
              ...(bytes.length
                ? { body: Buffer.concat(bytes).toString('utf8') }
                : {}),
            });
            const result =
              parts[3] === 'company-assets'
                ? await companyAssets(request)
                : parts[3] !== 'references'
                  ? new Response(null, { status: 404 })
                  : !parts[4]
                    ? req.method === 'POST'
                      ? await upload(request)
                      : await list(request)
                    : parts[4] === 'artifacts'
                      ? req.method === 'POST'
                        ? await saveArtifact(request)
                        : await saveOptions(request)
                      : parts[4] === 'revisions'
                        ? parts[6] === 'preview'
                          ? await preview(request, {
                              params: Promise.resolve({ id: parts[5]! }),
                            })
                          : await download(request, {
                              params: Promise.resolve({ id: parts[5]! }),
                            })
                        : await action(request, {
                            params: Promise.resolve({ id: parts[4]! }),
                          });
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(Buffer.from(await result.arrayBuffer()));
            return;
          }
          const asset = assets.get(url.pathname);
          res.writeHead(200, {
            'Content-Type': url.pathname.endsWith('.js')
              ? 'application/javascript'
              : url.pathname.endsWith('.css')
                ? 'text/css'
                : 'text/html',
          });
          res.end(
            asset ??
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/reference-library-page.css"></head><body style="margin:0;background:white"><div id="root"></div><script type="module" src="/reference-library-page.js"></script></body></html>',
          );
        } catch (e) {
          failures.push(String(e));
          res.writeHead(500);
          res.end('{}');
        }
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('address');
      origin = 'http://127.0.0.1:' + address.port;
      const { chromium } = createRequire(
        resolve(process.cwd(), 'apps/worker/package.json'),
      )('playwright-core');
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 120000);
    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await f?.close();
      expect(failures).toEqual([]);
    }, 30000);
    async function pageFor(token = ownerToken, width = 1440) {
      const c = await browser.newContext({ viewport: { width, height: 960 } });
      await c.addCookies([
        { name: 'fixture_session', value: token, url: origin },
      ]);
      const page = await c.newPage();
      await page.goto(
        origin +
          (token === adminToken
            ? '/?platform=1'
            : '/?workspaceId=' + owner.workspaceId),
      );
      return page;
    }
    async function api(path = '', token = ownerToken, init: RequestInit = {}) {
      return fetch(origin + '/api/v1/references' + path, {
        ...init,
        headers: {
          origin,
          cookie: 'fixture_session=' + token,
          'content-type': 'application/json',
        },
      });
    }
    async function references(token = ownerToken) {
      return (
        await (
          await api(
            '?workspaceId=' +
              (token === adminToken ? admin.workspaceId : owner.workspaceId),
            token,
          )
        ).json()
      ).references as ReferenceRevision[];
    }
    async function postFile(
      name: string,
      text: Buffer | string,
      mediaType = 'text/plain',
    ) {
      const result = await api('', ownerToken, {
        method: 'POST',
        body: JSON.stringify({
          workspaceId: owner.workspaceId,
          requestId: randomUUID(),
          scope: 'personal',
          fileName: name,
          purpose: 'isolated processing check',
          mediaType,
          contentBase64: Buffer.from(text).toString('base64'),
        }),
      });
      expect(result.status).toBe(201);
      return (await result.json()) as { sourceId: string; revisionId: string };
    }
    it.each([1440, 390])(
      'opens a migrated fixed revision and fills existing template parameters at %ipx',
      async (width) => {
        const a = await tenantValidationFixture(f.db);
        const token = (await createSession(a.context.actor.id)).token;
        const ctx = {
          ...(await authenticateSession(token))!,
          workspaceId: a.context.workspaceId,
        };
        await f.db`insert into allrice_organization_people(organization_id,user_id,display_name,content_maintenance_level) values(${ctx.organizationId},${ctx.actor.id},'Publisher','company')`;
        const storage = runtimeFixtureStorage(f.db),
          assetId = randomUUID();
        let asset = await mutateCompanyAsset(
          ctx,
          ctx.organizationId,
          {
            operation: 'save',
            assetId,
            expectedRevision: 0,
            content: {
              kind: 'template',
              title: '月度汇总',
              body: '使用本次期间数据',
              category: '',
              appliesToEmployeeIds: [],
              taskKeywords: ['周报', '遗留关键词'],
              sourceVersionId: a.artifact.artifactId,
              slots: [
                {
                  key: 'period',
                  label: '期间',
                  required: true,
                  multiline: false,
                },
              ],
            },
          },
          storage,
        );
        const fixed = asset.latest;
        asset = await mutateCompanyAsset(
          ctx,
          ctx.organizationId,
          { operation: 'publish', assetId, expectedRevision: asset.revision },
          storage,
        );
        await mutateCompanyAsset(
          ctx,
          ctx.organizationId,
          {
            operation: 'save',
            assetId,
            expectedRevision: asset.revision,
            content: { ...fixed.content, title: '新草稿不代替共享版' },
          },
          storage,
        );
        const c = await browser.newContext({
          viewport: { width, height: 900 },
        });
        await c.addCookies([
          { name: 'fixture_session', value: token, url: origin },
        ]);
        const page = await c.newPage();
        try {
          await page.goto(origin + '/?workspaceId=' + ctx.workspaceId);
          await page
            .getByRole('button', { name: '填写参数与选用', exact: true })
            .click();
          await page
            .getByRole('button', { name: '选用此修订', exact: true })
            .click();
          await page.getByLabel('期间', { exact: true }).fill('2026-10');
          await page
            .getByRole('button', { name: '加入消息草稿', exact: true })
            .click();
          await expect
            .poll(() => page.getByLabel('已填写的范本引用').textContent())
            .not.toBe('');
          expect(
            JSON.parse(
              (await page.getByLabel('已填写的范本引用').textContent())!,
            ),
          ).toEqual({
            assetId,
            revisionId: fixed.id,
            digest: fixed.digest,
            parameters: { period: '2026-10' },
          });
          expect(await page.getByLabel('公司资料修订').inputValue()).toBe(
            fixed.id,
          );
          await page
            .getByRole('button', { name: '历史资料与草稿', exact: true })
            .click();
          await page
            .getByRole('dialog', { name: '历史资料与草稿', exact: true })
            .waitFor();
          await page
            .getByText('新草稿不代替共享版', { exact: true })
            .first()
            .waitFor();
          await page
            .getByRole('button', { name: '查看范本', exact: true })
            .click();
          expect(
            await page.getByText('适用任务：周报、遗留关键词').count(),
          ).toBe(0);
          await page
            .getByRole('button', { name: '编辑范本草稿', exact: true })
            .click();
          expect(await page.getByLabel('范本推荐关键词').count()).toBe(0);
          await page
            .getByLabel('范本用途与说明')
            .fill('编辑用途不清除历史关键词');
          const save = page.waitForResponse(
            (response) =>
              response.url().includes('/api/v1/company-assets') &&
              response.request().method() === 'POST',
          );
          await page
            .getByRole('button', { name: '保存范本草稿', exact: true })
            .click();
          const response = await save;
          expect(response.status()).toBe(200);
          expect(
            response.request().postDataJSON().content.taskKeywords,
          ).toEqual(fixed.content.taskKeywords);
          expect((await response.json()).latest.content).toMatchObject({
            body: '编辑用途不清除历史关键词',
            taskKeywords: fixed.content.taskKeywords,
          });
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
        } finally {
          await c.close();
          await f.db`update allrice_organizations set archived_at=clock_timestamp() where id=${ctx.organizationId}`;
        }
      },
      45000,
    );
    it('saves a new template with empty legacy keywords and no recommendation input', async () => {
      const a = await tenantValidationFixture(f.db);
      const token = (await createSession(a.context.actor.id)).token;
      const c = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      await c.addCookies([
        { name: 'fixture_session', value: token, url: origin },
      ]);
      const page = await c.newPage();
      try {
        await page.goto(
          `${origin}/?workspaceId=${a.context.workspaceId}&templateVersionId=${a.artifact.artifactId}`,
        );
        expect(await page.getByLabel('范本推荐关键词').count()).toBe(0);
        await page.getByLabel('范本用途与说明').fill('填写实际期间并核对数据');
        const save = page.waitForResponse(
          (response) =>
            response.url().includes('/api/v1/company-assets') &&
            response.request().method() === 'POST',
        );
        await page
          .getByRole('button', { name: '保存范本草稿', exact: true })
          .click();
        const response = await save;
        expect(response.status()).toBe(200);
        expect(response.request().postDataJSON().content.taskKeywords).toEqual(
          [],
        );
        expect((await response.json()).latest.content.taskKeywords).toEqual([]);
      } finally {
        await c.close();
      }
    });
    it.each([1440, 390])(
      'removes the retired artifact save dialog while preserving an existing owner fixed revision at %ipx',
      async (width) => {
        const a = await tenantValidationFixture(f.db);
        const token = (await createSession(a.context.actor.id)).token;
        await f.db`insert into allrice_organization_people(organization_id,user_id,display_name,content_maintenance_level) values(${a.context.organizationId},${a.context.actor.id},'Publisher','company')`;
        const ctx = (await authenticateSession(token, {
          organizationId: a.context.organizationId,
          workspaceId: a.context.workspaceId!,
        }))!;
        const original = await getWorkbenchArtifact(
          ctx,
          a.task.chatSessionId!,
          a.artifact.artifactId,
          f.db,
        );
        const bytes = await readArtifactBytes(
          runtimeFixtureStorage(f.db),
          original.object,
        );
        const saved = await legacyReferenceFixture(
          ctx,
          {
            workspaceId: ctx.workspaceId,
            requestId: randomUUID(),
            scope: 'personal',
            fileName: original.version.fileName,
            purpose: 'Synthetic exact-version reference',
            mediaType: original.object.mediaType,
            contentBase64: bytes.toString('base64'),
          },
          f.db,
          {
            versionId: a.artifact.artifactId,
            snapshot: {
              fileName: original.version.fileName,
              version: original.version.version,
              checksum: original.object.checksum,
            },
          },
        );
        await runtimeFixtureStorage(f.db).put(
          saved.object,
          new Blob([new Uint8Array(saved.bytes)]).stream(),
        );
        await f.db`update allrice_storage_objects set state='ready' where id=${saved.object.id}`;
        const c = await browser.newContext({
          viewport: { width, height: 900 },
        });
        await c.addCookies([
          { name: 'fixture_session', value: token, url: origin },
        ]);
        const page = await c.newPage();
        try {
          await page.goto(
            origin +
              '/?workspaceId=' +
              a.context.workspaceId +
              '&artifactId=' +
              a.artifact.artifactId,
          );
          await page
            .getByRole('button', { name: '查看参考资料', exact: true })
            .waitFor();
          for (const name of ['可见范围', '设为参考资料', '保存为参考资料'])
            expect(
              await page.getByRole('button', { name, exact: true }).count(),
            ).toBe(0);
          expect(
            await page
              .getByRole('dialog', { name: '保存为参考资料', exact: true })
              .count(),
          ).toBe(0);
          await processNextReference(f.storageRoot);
          await page
            .getByRole('button', { name: '查看参考资料', exact: true })
            .click();
          await page
            .getByRole('button', { name: 'evidence.txt', exact: true })
            .click();
          await page
            .getByText('Isolated fixture, not a real model answer.', {
              exact: false,
            })
            .first()
            .waitFor();
          const visiblePreview = await page
            .getByRole('region', { name: '参考资料预览' })
            .boundingBox();
          expect(visiblePreview!.y).toBeGreaterThanOrEqual(0);
          expect(visiblePreview!.y).toBeLessThan(400);
          expect(
            await page
              .getByRole('region', { name: '参考资料预览' })
              .evaluate((el) => el === document.activeElement),
          ).toBe(true);
          expect(
            await page
              .getByRole('dialog', { name: '参考资料', exact: true })
              .evaluate((dialog) => {
                const bounds = dialog.getBoundingClientRect();
                return [
                  ...dialog.querySelectorAll('fieldset,input,select'),
                ].every((control) => {
                  const box = control.getBoundingClientRect();
                  return box.left >= bounds.left && box.right <= bounds.right;
                });
              }),
          ).toBe(true);
          const download = await api(
            '/revisions/' +
              saved.revisionId +
              '/download?workspaceId=' +
              a.context.workspaceId,
            token,
          );
          expect(download.status).toBe(200);
          expect(
            'sha256:' +
              createHash('sha256')
                .update(Buffer.from(await download.arrayBuffer()))
                .digest('hex'),
          ).toBe(a.artifact.digest);
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
          ).toBe(true);
          await page
            .getByRole('dialog')
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          expect(
            await page
              .getByRole('button', { name: '保存为参考资料', exact: true })
              .count(),
          ).toBe(0);
          expect(
            (
              await f.db`select count(*)::int n from allrice_knowledge_revisions where source_artifact_version_id=${a.artifact.artifactId}`
            )[0]!.n,
          ).toBe(1);
        } finally {
          await c.close();
        }
      },
      30000,
    );
    it('uploads a personal file and reads historical versions while shared creation, update and restore stay retired', async () => {
      const page = await pageFor();
      await page.getByLabel('资料保存范围').waitFor();
      expect(
        await page
          .getByLabel('资料保存范围')
          .locator('option')
          .allTextContents(),
      ).toEqual(['个人']);
      await page.getByLabel('上传参考文件').setInputFiles({
        name: '口径.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('已确认回款为 1000 元。'),
      });
      await page.getByRole('button', { name: '保存资料', exact: true }).click();
      await page
        .getByRole('button', { name: '口径.txt', exact: true })
        .waitFor();
      expect(await processNextReference(f.storageRoot)).toBe(true);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByText('个人 · v1 · 处理完成', { exact: true }).waitFor();
      await page.getByRole('button', { name: '口径.txt', exact: true }).click();
      await page
        .getByText('已确认回款为 1000 元。', { exact: false })
        .first()
        .waitFor();
      const one = (await references()).find((r) => r.fileName === '口径.txt')!;
      const path =
        '/revisions/' +
        one.revisionId +
        '/download?workspaceId=' +
        owner.workspaceId;
      const own = await api(path);
      expect(own.status).toBe(200);
      expect(await own.text()).toBe('已确认回款为 1000 元。');
      expect((await api(path, readerToken)).status).toBe(404);
      expect(
        await page
          .getByRole('button', { name: '更新文件', exact: true })
          .count(),
      ).toBe(0);
      const update = {
        workspaceId: owner.workspaceId,
        requestId: randomUUID(),
        sourceId: one.sourceId,
        expectedRevision: 1,
        scope: 'personal',
        fileName: '口径.txt',
        mediaType: 'text/plain',
        contentBase64: Buffer.from('已确认回款为 1200 元。').toString('base64'),
      };
      expect(
        (
          await api('', ownerToken, {
            method: 'POST',
            body: JSON.stringify(update),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api('', ownerToken, {
            method: 'POST',
            body: JSON.stringify({
              ...update,
              requestId: randomUUID(),
              sourceId: undefined,
              expectedRevision: undefined,
              scope: 'company',
            }),
          })
        ).status,
      ).toBe(403);
      const historical = await legacyReferenceFixture(owner, update, f.db);
      await runtimeFixtureStorage(f.db).put(
        historical.object,
        new Blob([new Uint8Array(historical.bytes)]).stream(),
      );
      await f.db`update allrice_storage_objects set state='ready' where id=${historical.object.id}`;
      await processNextReference(f.storageRoot);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByRole('button', { name: '口径.txt', exact: true }).click();
      await page.getByLabel('参考资料版本').selectOption(one.revisionId);
      await page
        .getByText('已确认回款为 1000 元。', { exact: false })
        .first()
        .waitFor();
      const history = await (
        await api(
          '?workspaceId=' + owner.workspaceId + '&sourceId=' + one.sourceId,
        )
      ).json();
      expect(
        history.references.map((r: ReferenceRevision) => r.revision),
      ).toEqual([2, 1]);
      expect(
        await page
          .getByRole('button', { name: '更新文件', exact: true })
          .count(),
      ).toBe(0);
      expect(
        (
          await api('/' + one.sourceId, ownerToken, {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: owner.workspaceId,
              requestId: randomUUID(),
              expectedRevision: 2,
              action: 'archive',
            }),
          })
        ).status,
      ).toBe(200);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.getByText('个人 · v2 · 已停用', { exact: true }).waitFor();
      expect(
        await page.getByRole('button', { name: '恢复', exact: true }).count(),
      ).toBe(0);
      expect(
        (
          await api('/' + one.sourceId, ownerToken, {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: owner.workspaceId,
              requestId: randomUUID(),
              expectedRevision: 2,
              action: 'restore',
            }),
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await f.db`select count(*)::int n from allrice_runs where organization_id=${owner.organizationId}`
        )[0]!.n,
      ).toBe(0);
      await page.context().close();
    });
    it.each([1440, 390])(
      'retries the original newly-supported CSV from the ordinary drawer at %ipx',
      async (width) => {
        for (let n = 0; n < 50; n++) {
          const claim = await claimReferenceProcessing();
          if (!claim) break;
          await failReferenceProcessing(claim, 'controlled queue drain');
        }
        const name = `恢复CSV-${width}.csv`,
          bytes = Buffer.from('部门,金额\n运营,12000\n财务,18000\n'),
          saved = await postFile(name, bytes, 'text/csv');
        const old = await claimReferenceProcessing();
        expect(old!.revisionId).toBe(saved.revisionId);
        await failReferenceProcessing(
          old!,
          'earlier format not supported',
          true,
        );
        expect(
          (await references()).find((r) => r.revisionId === saved.revisionId),
        ).toMatchObject({
          processing: 'unsupported',
          canRetryProcessing: true,
        });
        const page = await pageFor();
        await page.setViewportSize({ width, height: 1000 });
        const card = page
          .getByRole('button', { name, exact: true })
          .locator('..');
        const [response] = await Promise.all([
          page.waitForResponse(
            (r) =>
              r.url().endsWith('/references/' + saved.sourceId) &&
              r.request().method() === 'POST',
            { timeout: 10000 },
          ),
          card
            .getByRole('button', { name: '重试处理', exact: true })
            .click({ timeout: 5000 }),
        ]);
        expect(response.status()).toBe(200);
        await processNextReference(f.storageRoot);
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        expect(
          (await references()).find((r) => r.revisionId === saved.revisionId),
        ).toMatchObject({
          processing: 'ready',
          revision: 1,
          checksum:
            'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        });
        const [object] =
          await f.db`select o.id from allrice_storage_objects o join allrice_knowledge_revisions r on r.file_object_id=o.id where r.id=${saved.revisionId}`;
        expect(object!.id).toBe(old!.object.id);
        expect(
          (
            await f.db`select count(*)::int n from allrice_knowledge_revisions where knowledge_source_id=${saved.sourceId}`
          )[0]!.n,
        ).toBe(1);
        await page.getByRole('button', { name, exact: true }).click();
        const selected = page.getByRole('combobox', {
          name: '参考资料版本',
          exact: true,
        });
        await selected.waitFor({ timeout: 5000 });
        expect(await selected.inputValue()).toBe(saved.revisionId);
        // The management fixture checks the real retry/download boundary;
        // the native spreadsheet module is covered by its viewer suite and Dev.
        const pendingDownload = page.waitForEvent('download', {
          timeout: 10000,
        });
        await page
          .getByRole('link', { name: '下载', exact: true })
          .click({ timeout: 5000 });
        const download = await pendingDownload,
          path = await download.path();
        expect(path).toBeTruthy();
        expect(await readFile(path!)).toEqual(bytes);
        await page.context().close();
      },
      30000,
    );
    it('keeps corrupt/empty/unsupported files out of the index and retries the original bytes and version', async () => {
      const bytes = Buffer.from('固定文件应校验后索引。'),
        saved = await postFile('重试.txt', bytes);
      const [object] =
        await f.db`select o.* from allrice_storage_objects o join allrice_knowledge_revisions r on r.file_object_id=o.id where r.id=${saved.revisionId}`;
      await writeFile(
        join(f.storageRoot, object!.object_key),
        Buffer.from('tampered'),
      );
      await processNextReference(f.storageRoot);
      expect(
        (await references()).find((r) => r.revisionId === saved.revisionId)
          ?.processing,
      ).toBe('failed');
      expect(
        (
          await f.db`select count(*)::int n from allrice_knowledge_documents where knowledge_revision_id=${saved.revisionId}`
        )[0]!.n,
      ).toBe(0);
      await writeFile(join(f.storageRoot, object!.object_key), bytes);
      const page = await pageFor();
      const [retried] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().endsWith('/references/' + saved.sourceId) &&
            r.request().method() === 'POST',
        ),
        page.getByRole('button', { name: '重试处理' }).click(),
      ]);
      expect(retried.status()).toBe(200);
      await processNextReference(f.storageRoot);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      expect(
        (await references()).find((r) => r.revisionId === saved.revisionId)
          ?.processing,
      ).toBe('ready');
      expect(
        (await references()).find((r) => r.revisionId === saved.revisionId)
          ?.checksum,
      ).toBe('sha256:' + createHash('sha256').update(bytes).digest('hex'));
      const empty = await postFile('空白.txt', ' \n ');
      await processNextReference(f.storageRoot);
      expect(
        (await references()).find((r) => r.revisionId === empty.revisionId)
          ?.failure,
      ).toBe('资料没有可检索的文本');
      const binary = await postFile(
        '保存.bin',
        Buffer.from([0, 1, 2]),
        'application/octet-stream',
      );
      await processNextReference(f.storageRoot);
      expect(
        (await references()).find((r) => r.revisionId === binary.revisionId)
          ?.processing,
      ).toBe('unsupported');
      const file = await api(
        '/revisions/' +
          binary.revisionId +
          '/download?workspaceId=' +
          owner.workspaceId,
      );
      expect(Buffer.from(await file.arrayBuffer())).toEqual(
        Buffer.from([0, 1, 2]),
      );
      await page.context().close();
    });
    it('uses the same platform-admin upload and readonly employee view, including mobile layout', async () => {
      const page = await pageFor(adminToken);
      await page.getByRole('button', { name: '管理平台参考资料' }).click();
      expect(await page.getByLabel('资料保存范围').inputValue()).toBe(
        'platform',
      );
      await page.getByLabel('上传参考文件').setInputFiles({
        name: '平台准则.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('文件交付前核对单位与来源。'),
      });
      await page.getByRole('button', { name: '保存资料', exact: true }).click();
      await page.getByRole('button', { name: '平台准则.txt' }).waitFor();
      await processNextReference(f.storageRoot);
      const mobile = await pageFor(readerToken, 390);
      await mobile.getByRole('button', { name: '平台准则.txt' }).waitFor();
      expect(
        await mobile
          .getByRole('button', { name: '更新文件', exact: true })
          .count(),
      ).toBe(0);
      await mobile.getByRole('button', { name: '平台准则.txt' }).click();
      await mobile
        .getByText('文件交付前核对单位与来源。', { exact: false })
        .first()
        .waitFor();
      expect(
        await mobile.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      expect(
        (await references(readerToken)).some((r) => r.fileName === '重试.txt'),
      ).toBe(false);
      const privateFile = (await references()).find(
        (r) => r.fileName === '重试.txt',
      )!;
      for (const tail of ['preview', 'download'])
        expect(
          (
            await api(
              '/revisions/' +
                privateFile.revisionId +
                '/' +
                tail +
                '?workspaceId=' +
                reader.workspaceId,
              readerToken,
            )
          ).status,
        ).toBe(404);
      await page.context().close();
      await mobile.context().close();
    });
    it('rechecks authorization after preview IO and rejects an already loaded version after login revocation', async () => {
      const file = await postFile(
        '登录撤销.txt',
        'NO_BYTES_AFTER_SESSION_REVOKE',
      );
      const storage = runtimeFixtureStorage(f.db),
        original = storage.get.bind(storage);
      const read = vi
        .spyOn(storage, 'get')
        .mockImplementationOnce(async (object) => {
          const stream = await original(object);
          await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${owner.sessionId}`;
          return stream;
        });
      const response = await api(
        '/revisions/' +
          file.revisionId +
          '/preview?workspaceId=' +
          owner.workspaceId,
        ownerToken,
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(
        'NO_BYTES_AFTER_SESSION_REVOKE',
      );
      read.mockRestore();
      expect(
        (
          await api(
            '/revisions/' +
              file.revisionId +
              '/download?workspaceId=' +
              owner.workspaceId,
            ownerToken,
          )
        ).status,
      ).toBe(401);
    });
  },
);
