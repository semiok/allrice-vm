import { beforeEach, expect, it, vi } from 'vitest';
import {
  BrandContentBoardSchema,
  BrandContentMutationReceiptSchema,
  brandContentTemplateKeys,
  type BrandContentBoard,
  type RequestContext,
} from '@allrice/contracts';
import { BrandContentError } from '@allrice/database';
import type * as Database from '@allrice/database';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  read: vi.fn(),
  mutate: vi.fn(),
  packages: vi.fn(),
  register: vi.fn(),
}));
vi.mock('../../../../../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  getBrandContentWorkspace: ports.read,
  mutateBrandContent: ports.mutate,
  listWorkflowPackages: ports.packages,
  registerBrandContentReminder: ports.register,
}));
import { GET, POST } from './route';
import { POST as registerReminder } from './reminder/route';

const id = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const digest = (value: string) => `sha256:${value.repeat(64)}`;
const now = '2026-10-20T03:00:00.000Z';
const scope = { workspaceId: id(1), instanceId: id(2), brandId: id(3) };
const context: RequestContext = {
  requestId: id(4),
  sessionId: id(5),
  actor: { type: 'user', id: id(6) },
  organizationId: id(7),
  workspaceId: scope.workspaceId,
  memberships: [],
  authenticatedAt: now,
};
const article: BrandContentBoard['articles'][number] = {
  id: id(8),
  topicId: id(9),
  topicRevision: 1,
  contextRevisionId: id(10),
  platform: '微信公众号',
  sessionId: id(11),
  revision: 3,
  state: 'awaiting_review',
  currentBundleId: id(12),
  createdAt: now,
  updatedAt: now,
};
const previous: BrandContentBoard['bundles'][number] = {
  id: id(13),
  articleId: article.id,
  number: 1,
  content: { objectId: id(14), versionId: id(15), checksum: digest('a') },
  images: [],
  digest: digest('b'),
  parentBundleId: null,
  changeSummary: '第一版',
  sourceReviewId: null,
  workflow: null,
  createdAt: now,
};
const current: typeof previous = {
  ...previous,
  id: article.currentBundleId,
  number: 2,
  content: { objectId: id(28), versionId: id(16), checksum: digest('c') },
  digest: digest('d'),
  parentBundleId: previous.id,
  changeSummary: '第二版',
};
const pastReview: BrandContentBoard['reviews'][number] = {
  id: id(17),
  articleId: article.id,
  bundleId: previous.id,
  bundleDigest: previous.digest,
  decision: 'approved',
  reason: '第一版已通过',
  decidedBy: context.actor.id,
  createdAt: now,
};
const review: typeof pastReview = {
  ...pastReview,
  id: id(18),
  bundleId: current.id,
  bundleDigest: current.digest,
  reason: '第二版已通过',
};
const approved = {
  ...article,
  revision: article.revision + 1,
  state: 'approved' as const,
};
const board: BrandContentBoard = {
  brand: {
    id: scope.brandId,
    name: '纸间小岛',
    revision: 1,
    contextRevisionId: article.contextRevisionId,
    createdAt: now,
    updatedAt: now,
  },
  contexts: [],
  batches: [],
  topics: [],
  articles: [article],
  bundles: [previous, current],
  reviews: [pastReview],
  plans: [],
  receipts: [],
  truncated: false,
};
const path = `https://allrice.test/api/v1/employee-instances/${scope.instanceId}/brand-content`;
const route = { params: Promise.resolve({ id: scope.instanceId }) };
const post = (body: unknown, url = path) =>
  new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

function readNext(value: BrandContentBoard) {
  ports.read.mockResolvedValueOnce({
    brands: [value.brand],
    board: value,
    packages: [],
    files: [],
  });
}

async function readBoard() {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    brandId: scope.brandId,
  });
  const response = await GET(new Request(`${path}?${query}`), route);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(ports.read).toHaveBeenLastCalledWith(context, scope);
  return BrandContentBoardSchema.parse((await response.json()).board);
}

beforeEach(() => {
  vi.resetAllMocks();
  ports.context.mockResolvedValue(context);
});

it('rejects a stale review and rereads the exact approved version after an idempotent retry', async () => {
  const input = {
    ...scope,
    operation: 'article.review',
    requestId: id(19),
    articleId: article.id,
    expectedRevision: article.revision,
    bundleDigest: current.digest,
    decision: review.decision,
    reason: review.reason,
  };
  const receipt = BrandContentMutationReceiptSchema.parse({
    operation: input.operation,
    requestId: input.requestId,
    replayed: false,
    result: {
      brandId: scope.brandId,
      entityId: article.id,
      revision: approved.revision,
      state: approved.state,
      bundleDigest: review.bundleDigest,
      reviewId: review.id,
    },
  });
  ports.mutate
    .mockRejectedValueOnce(new BrandContentError('version_conflict'))
    .mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce({ ...receipt, replayed: true });

  readNext(board);
  const initial = await readBoard();
  expect(initial.articles).toEqual([article]);
  expect(initial.reviews).toEqual([pastReview]);
  expect(initial.bundles).toEqual([previous, current]);

  const stale = { ...input, requestId: id(20), bundleDigest: previous.digest };
  const conflict = await POST(post(stale), route);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'CONFLICT' } });

  for (const replayed of [false, true]) {
    const response = await POST(post(input), route);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      receipt: { ...receipt, replayed },
    });
  }
  expect(ports.mutate.mock.calls).toEqual([
    [context, stale],
    [context, input],
    [context, input],
  ]);

  readNext({ ...board, articles: [approved], reviews: [pastReview, review] });
  const updated = await readBoard();
  expect(updated.articles).toEqual([approved]);
  expect(updated.bundles).toEqual([previous, current]);
  expect(updated.reviews).toEqual([pastReview, review]);
  expect(ports.read).toHaveBeenCalledTimes(2);
});

it('preserves a schedule after a failed registration and exposes only the actual reminder receipt', async () => {
  const plan: BrandContentBoard['plans'][number] = {
    id: id(21),
    articleId: article.id,
    bundleId: current.id,
    bundleDigest: current.digest,
    reviewId: review.id,
    revision: 1,
    platform: article.platform,
    plannedAt: '2026-10-21T02:00:00.000Z',
    timezone: 'Asia/Shanghai',
    publisher: '发布者',
    notes: '',
    state: 'planned',
    reminderStatus: 'not_registered',
    automationId: null,
    automationRunId: null,
    runId: null,
    reminderMessageId: null,
    createdAt: now,
    updatedAt: now,
  };
  const input = {
    ...scope,
    planId: plan.id,
    expectedRevision: plan.revision,
    requestId: id(22),
  };
  const workflow = { workflowRevisionId: id(23), packageDigest: digest('e') };
  const entry = {
    package: {
      manifest: { templateKey: brandContentTemplateKeys.handoff },
      workflow: { id: workflow.workflowRevisionId },
      checksum: workflow.packageDigest,
    },
    binding: { enabled: true, workflowRevisionId: workflow.workflowRevisionId },
  };
  ports.packages.mockResolvedValue([
    {
      ...entry,
      package: {
        ...entry.package,
        workflow: { id: id(24) },
        checksum: digest('f'),
      },
    },
    entry,
  ]);
  const registration = {
    planId: plan.id,
    revision: plan.revision + 1,
    status: 'registered',
    automationId: id(25),
    messageId: null,
    replayed: false,
  };
  ports.register
    .mockRejectedValueOnce(new BrandContentError('reminder_unavailable'))
    .mockResolvedValueOnce(registration)
    .mockResolvedValueOnce({ ...registration, replayed: true });
  const reminderPath = `${path}/reminder`;
  const saved = {
    ...board,
    articles: [approved],
    reviews: [pastReview, review],
  };

  const browserPin = await registerReminder(
    post({ ...input, workflow }, reminderPath),
    route,
  );
  expect(browserPin.status).toBe(400);
  expect(ports.packages).not.toHaveBeenCalled();
  expect(ports.register).not.toHaveBeenCalled();

  const unavailable = await registerReminder(post(input, reminderPath), route);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({
    error: { code: 'DEPENDENCY_UNAVAILABLE', retryable: false },
  });
  readNext({ ...saved, plans: [plan] });
  expect((await readBoard()).plans).toEqual([plan]);

  for (const replayed of [false, true]) {
    const response = await registerReminder(post(input, reminderPath), route);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ ...registration, replayed });
  }
  expect(ports.register.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [context, input, { workflow }]),
  );

  const registered = {
    ...plan,
    revision: registration.revision,
    automationId: registration.automationId,
    reminderStatus: 'registered' as const,
  };
  readNext({ ...saved, plans: [registered] });
  expect((await readBoard()).plans).toEqual([registered]);

  const delivered = {
    ...registered,
    revision: registered.revision + 1,
    reminderStatus: 'reminded' as const,
    automationRunId: id(26),
    reminderMessageId: id(27),
  };
  readNext({ ...saved, plans: [delivered] });
  const result = await readBoard();
  expect(result.plans).toEqual([delivered]);
  expect(result.articles).toEqual([approved]);
  expect(result.receipts).toEqual([]);
  expect(ports.read).toHaveBeenCalledTimes(3);
});
