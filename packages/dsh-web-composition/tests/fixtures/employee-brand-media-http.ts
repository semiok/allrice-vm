import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import {
  BrandMediaExportInputSchema,
  BrandMediaUserCommandSchema,
  WorkbenchFileUploadSchema,
  brandMediaRelease,
  transitionBrandMediaPublication,
  type BrandMediaArticle,
  type BrandMediaExportResult,
  type BrandMediaTopic,
} from '@allrice/contracts';
export const brandMediaFixtureScope = {
  organizationId: '00000000-0000-4000-8000-000000000011',
  personId: '00000000-0000-4000-8000-000000000012',
  workspaceId: '00000000-0000-4000-8000-000000000013',
  employeeInstanceId: '00000000-0000-4000-8000-000000000014',
  threadId: '00000000-0000-4000-8000-000000000015',
};
const scope = brandMediaFixtureScope;
export const brandMediaFixtureEmployee = {
  revision: 1,
  versionId: '00000000-0000-4000-8000-000000000016',
};

export const longTitle =
  '给一直支持纸间小岛的读者的一封信以及跨年度品牌合作稿件的详细排期与素材检查记录';
export const topicTitle = '三个适合冬日提笔的生活片段';
export const brandBody =
  '今年快结束时，我们把散落在桌上的纸张和便签一张一张收起来。\n\n谢谢你愿意把纸间小岛放在书桌的一角。';
export const brandBodyName = '纸间小岛年末手账活动的品牌合作稿件正文.md';
const root = `/api/v1/d-entry/panels/${scope.employeeInstanceId}`;
const workspace = root + '/brand-media/workspace';
const fileRoot = '/api/v1/workbench/files';
const ids = {
  workspaceId: scope.workspaceId,
  instanceId: scope.employeeInstanceId,
};
const added = new Date().toISOString();
const checksum = (bytes: Buffer) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fileId = '00000000-0000-4000-8000-000000000019';

export async function startBrandMediaBrowserApi() {
  const seed = Buffer.from(brandBody);
  const files = new Map([
    [fileId, { name: brandBodyName, type: 'text/markdown', bytes: seed }],
  ]);
  const topic: BrandMediaTopic = {
    ...ids,
    id: randomUUID(),
    revision: 1,
    createdAt: added,
    updatedAt: added,
    candidate: { title: topicTitle, summary: '记录冬天的生活故事。' },
    direction: '年末主题',
    references: [],
    sourceRunId: randomUUID(),
  };
  const articleId = '00000000-0000-4000-8000-000000000016';
  const draft: BrandMediaArticle = {
    ...ids,
    id: articleId,
    revision: 1,
    createdAt: added,
    updatedAt: added,
    topicId: topic.id,
    title: longTitle,
    requirements: '',
    references: [],
    images: [],
    body: {
      objectId: fileId,
      versionId: randomUUID(),
      checksum: checksum(seed),
    },
    publication: { state: 'draft', schedule: null, links: null },
  };
  const month = added.slice(0, 7);
  const calendar: BrandMediaArticle[] = [
    {
      ...draft,
      id: randomUUID(),
      title: '从一页笔记开始，把年末的生活重新理一遍',
      publication: {
        state: 'scheduled',
        schedule: { plannedAt: month + '-16T12:00:00.000Z', timezone: 'UTC' },
        links: null,
      },
    },
    {
      ...draft,
      id: randomUUID(),
      title: '小店一周年，三位老朋友的手账故事',
      publication: {
        state: 'published',
        schedule: { plannedAt: month + '-25T12:00:00.000Z', timezone: 'UTC' },
        links: { wechat: 'https://example.com/post', xiaohongshu: null },
      },
    },
  ];
  const articles = new Map(
    [draft, ...calendar].map((record) => [record.id, record]),
  );
  const pendingTopics = new Set([topic.id]);
  const streams = new Set<ServerResponse>();
  const calls = { writes: 0, uploads: 0, denied: 0, previews: 0, downloads: 0 };
  const uploadRequests: string[] = [];
  const uploadReceipts = new Map<string, string>();
  const exportReceipts = new Map<string, BrandMediaExportResult>();
  const expiredUploads = new Set<string>();
  let interruptUpload = false;
  let expireUpload = false;
  let enabled = true;
  const server = createServer(async (request, response) => {
    function json(body: unknown, status = 200) {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(body));
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    try {
      if (request.headers.origin) {
        response.setHeader(
          'Access-Control-Allow-Origin',
          request.headers.origin,
        );
        response.setHeader('Access-Control-Allow-Credentials', 'true');
        response.setHeader(
          'Access-Control-Allow-Headers',
          'content-type,x-allrice-expected-viewer-id,x-allrice-module-binding-revision,x-allrice-organization-id,x-allrice-workspace-id,x-allrice-employee-revision,x-allrice-employee-version-id',
        );
      }
      if (request.method === 'OPTIONS') return json({}, 204);

      if (
        url.searchParams.get('workspaceId') !== scope.workspaceId ||
        request.headers['x-allrice-expected-viewer-id'] !== scope.personId
      )
        return json({}, 403);
      if (url.pathname === root + '/modules')
        return json({
          instanceId: scope.employeeInstanceId,
          modules: enabled
            ? [
                {
                  revision: 1,
                  release: brandMediaRelease,
                  employee: brandMediaFixtureEmployee,
                },
              ]
            : [],
        });
      if (
        url.pathname.startsWith(workspace) &&
        (!enabled ||
          url.searchParams.get('threadId') !== scope.threadId ||
          request.headers['x-allrice-module-binding-revision'] !== '1' ||
          request.headers['x-allrice-employee-revision'] !==
            String(brandMediaFixtureEmployee.revision) ||
          request.headers['x-allrice-employee-version-id'] !==
            brandMediaFixtureEmployee.versionId)
      ) {
        calls.denied++;
        return json({}, 403);
      }

      if (url.pathname === workspace + '/events') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
        });
        response.write('event: ready\ndata: {}\n\n');
        streams.add(response);
        response.on('close', () => streams.delete(response));
        return;
      }
      if (url.pathname === workspace + '/context')
        return json({
          brands: [{ id: scope.employeeInstanceId, name: '纸间小岛' }],
          publicationPlatforms: ['wechat', 'xiaohongshu'],
          truncated: false,
        });
      if (url.pathname === fileRoot) {
        const id = url.searchParams.get('objectId') ?? '';
        const file = files.get(id);
        return json({
          viewerId: scope.personId,
          employees: [],
          nextCursor: null,
          files: file
            ? [
                {
                  objectId: id,
                  workspaceId: scope.workspaceId,
                  fileName: file.name,
                  mediaType: file.type,
                  checksum: checksum(file.bytes),
                  sizeBytes: file.bytes.length,
                  createdAt: added,
                  ownedByMe: true,
                  canMaintain: true,
                  revision: 1,
                  sharing: {
                    scope: 'personal',
                    departmentIds: [],
                    departmentNames: [],
                  },
                  category: 'upload',
                  sessionIds: [],
                  artifact: null,
                  isReference: false,
                  reference: null,
                  origin: 'user-upload',
                  sources: [],
                  favorite: false,
                },
              ]
            : [],
        });
      }
      if (url.pathname.startsWith(fileRoot + '/')) {
        const [id, action] = url.pathname.slice(fileRoot.length + 1).split('/');
        const file = id && files.get(id);
        if (!file) return json({}, 404);
        if (!action)
          return json({
            viewerId: scope.personId,
            objectId: id,
            checksum: checksum(file.bytes),
            fileName: file.name,
          });
        if (action === 'preview') {
          calls.previews++;
          if (file.type === 'application/pdf')
            return json({ kind: 'pdf', base64: file.bytes.toString('base64') });
          return json({
            kind: 'text',
            text: file.bytes.toString('utf8'),
            mediaType: file.type,
          });
        }
        if (action !== 'download') return json({}, 404);
        calls.downloads++;
        response.writeHead(200, {
          'Content-Type': file.type,
          'Content-Length': file.bytes.length,
        });
        return response.end(file.bytes);
      }
      if (request.method === 'GET' && url.pathname === workspace) {
        const view = url.searchParams.get('view');
        const state = url.searchParams.get('state');
        if (view === 'calendar')
          return json({
            view,
            items: [...articles.values()].filter((item) =>
              item.publication.schedule?.plannedAt.startsWith(
                url.searchParams.get('month') ?? '',
              ),
            ),
          });
        if (view === 'topics')
          return json({
            view,
            items: pendingTopics.has(topic.id) ? [topic] : [],
            nextCursor: null,
          });
        if (view === 'articles')
          return json({
            view,
            items: [...articles.values()].filter(
              (item) => !state || item.publication.state === state,
            ),
            nextCursor: null,
          });
        if (view === 'article') {
          const record = articles.get(url.searchParams.get('articleId') ?? '');
          return record ? json({ view, article: record }) : json({}, 404);
        }
      }

      if (request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        if (!enabled) {
          calls.denied++;
          return json({}, 403);
        }
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (url.pathname === workspace + '/files') {
          const input = WorkbenchFileUploadSchema.omit({
            workspaceId: true,
          }).parse(raw);
          uploadRequests.push(input.requestId);
          if (expireUpload) {
            expireUpload = false;
            expiredUploads.add(input.requestId);
          }
          if (expiredUploads.has(input.requestId))
            return json(
              {
                error: {
                  code: 'RESOURCE_NOT_FOUND',
                  message: '该上传已不可继续，请重新发起。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
              410,
            );
          let id = uploadReceipts.get(input.requestId);
          if (!id) {
            id = randomUUID();
            uploadReceipts.set(input.requestId, id);
            files.set(id, {
              name: input.fileName,
              type: input.mediaType,
              bytes: Buffer.from(input.contentBase64, 'base64'),
            });
            calls.uploads++;
          }
          if (interruptUpload) {
            interruptUpload = false;
            response.writeHead(200, {
              'Content-Type': 'application/json',
              'Content-Length': '128',
            });
            response.write('{"objectId":');
            interrupt();
            setImmediate(() => response.destroy());
            return;
          }
          return json({ objectId: id });
        }
        if (url.pathname === workspace + '/export') {
          const input = BrandMediaExportInputSchema.parse({ ...raw, ...ids });
          const prior = exportReceipts.get(input.requestId);
          if (prior) return json({ ...prior, replayed: true });
          const current = articles.get(input.articleId);
          if (!current) return json({}, 404);
          if (current.revision !== input.expectedRevision) return json({}, 409);
          if (
            current.publication.state !== 'scheduled' &&
            current.publication.state !== 'published'
          )
            return json(
              {
                error: {
                  code: 'CONFLICT',
                  message: '请先为文章排期或标记已发布，再导出为交付成果。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
              409,
            );
          if (!current.body)
            return json(
              {
                error: {
                  code: 'CONFLICT',
                  message: '文章暂无正文，请先生成正文后再导出为交付成果。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
              409,
            );
          const bodyFile = files.get(current.body.objectId);
          const markdownBytes = Buffer.from(
            `# ${current.title}\n\n${bodyFile?.bytes.toString('utf8') ?? ''}\n`,
          );
          const objectId = randomUUID();
          const versionId = randomUUID();
          const fileName = `${current.title.slice(0, 80)}.md`;
          files.set(objectId, {
            name: fileName,
            type: 'text/markdown',
            bytes: markdownBytes,
          });
          const exported: BrandMediaExportResult = {
            articleId: current.id,
            articleRevision: current.revision,
            sessionId: scope.threadId,
            deliverable: {
              objectId,
              versionId,
              seriesId: versionId,
              fileName,
              format: 'markdown',
              mediaType: 'text/markdown',
              sizeBytes: markdownBytes.byteLength,
              checksum: checksum(markdownBytes),
              role: 'article',
            },
            images: [],
            replayed: false,
          };
          exportReceipts.set(input.requestId, exported);
          calls.writes++;
          return json(exported);
        }
        const input = BrandMediaUserCommandSchema.parse({ ...raw, ...ids });
        let article: BrandMediaArticle;
        if (input.operation === 'article.start') {
          if (!pendingTopics.delete(input.topicId)) return json({}, 409);
          article = {
            ...draft,
            id: randomUUID(),
            title: topic.candidate.title,
            body: null,
            topicId: topic.id,
          };
        } else {
          if (!('articleId' in input)) return json({}, 422);
          const previous = articles.get(input.articleId);
          if (!previous || previous.revision !== input.expectedRevision)
            return json({}, 409);
          article = { ...previous, revision: previous.revision + 1 };
          if (input.operation === 'article.publication') {
            try {
              article.publication = transitionBrandMediaPublication(
                previous.publication,
                input.change,
              );
            } catch {
              return json({}, 409);
            }
          } else if (input.operation === 'article.references')
            article.references = input.references;
          else if (input.operation === 'article.image.add')
            article.images = [...article.images, input.image];
          else return json({}, 422);
        }
        articles.set(article.id, article);
        calls.writes++;
        return json({ result: { kind: 'article', article }, replayed: false });
      }
      json({}, 404);
    } catch (error) {
      json(
        { issue: error instanceof Error ? error.message : String(error) },
        500,
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw Error('Browser fixture has no address');
  function interrupt() {
    for (const response of streams) response.end();
  }
  function revoke() {
    enabled = false;
    interrupt();
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    calls,
    uploadRequests,
    interruptNextUpload() {
      interruptUpload = true;
    },
    expireNextUpload() {
      expireUpload = true;
    },
    interrupt,
    revoke,
    async close() {
      revoke();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
