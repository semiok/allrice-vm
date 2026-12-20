import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  type DEntryIdentity,
  type EmployeeModuleBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  BrandContentError,
  BrandMediaError,
  DataAccessError,
} from '@allrice/database';
import type * as Database from '@allrice/database';
import { GET as brandMedia } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/route';
import { GET as modules } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/modules/route';
import { GET as sceneSkills } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/scene-skills/route';
import { GET as employeeModules } from '../../app/api/v1/employee-instances/[id]/modules/route';
import { POST as addPanelModule } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/modules/route';
import * as historicalScenes from '../../app/api/v1/employee-instances/[id]/scene-skills/route';
import * as historicalSceneFiles from '../../app/api/v1/employee-instances/[id]/scene-skills/files/route';

it('keeps historical Scene reads while retiring Workflow publication and file preview', () => {
  expect(historicalScenes.GET).toBeTypeOf('function');
  expect(historicalSceneFiles.GET).toBeTypeOf('function');
  expect(historicalScenes).not.toHaveProperty('POST');
  expect(historicalSceneFiles).not.toHaveProperty('POST');
});

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  authorize: vi.fn(),
  instance: vi.fn(),
  personalEligibility: vi.fn(),
  personalScenes: vi.fn(),
  publishedScenes: vi.fn(),
  modules: vi.fn(),
  vocationalBindings: vi.fn(),
  brand: vi.fn(),
  begin: vi.fn(),
  thread: vi.fn(),
  generation: vi.fn(),
  proof: vi.fn(),
  policy: vi.fn(),
  details: vi.fn(),
  activeLayers: vi.fn(),
  principal: vi.fn(),
  addModule: vi.fn(),
  admitModule: vi.fn(),
  enableModule: vi.fn(),
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  requireEmployeePanelsAccess: ports.authorize,
  getEmployeeInstance: ports.instance,
  canUsePersonalEmployeeScenes: ports.personalEligibility,
  listPersonalSceneSkills: ports.personalScenes,
  listEmployeeSceneSkills: ports.publishedScenes,
  listEmployeeInstanceModules: ports.modules,
  listVocationalBrandMediaBindings: ports.vocationalBindings,
  readBrandMedia: ports.brand,
  getDatabase: () => ({ begin: ports.begin }),
  authorizeSessionOwner: ports.thread,
  readDEntryReleasePolicy: ports.policy,
  getEmployeeDetails: ports.details,
  readPublishedEmployeeSceneLayers: ports.activeLayers,
  readContentPrincipal: ports.principal,
  addEmployeeInstanceModule: ports.addModule,
  assertEmployeeInstanceModuleReadAccess: ports.admitModule,
  setEmployeeInstanceModuleEnabled: ports.enableModule,
  readApplicationBuiltinModules: async () => [],
}));
vi.mock('../identity/session', () => ({
  getRequestContext: ports.context,
  requireRequestContext: ports.context,
}));

const selection = {
  workspaceId: randomUUID(),
  employeeInstanceId: randomUUID(),
  threadId: randomUUID(),
};
const instanceId = selection.employeeInstanceId;
const identity: DEntryIdentity = {
  ...selection,
  organizationId: randomUUID(),
  personId: randomUUID(),
  employeeRevision: 1,
  employeeVersionId: randomUUID(),
};
const context: RequestContext = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user', id: identity.personId },
  organizationId: identity.organizationId,
  workspaceId: selection.workspaceId,
  memberships: [],
  authenticatedAt: new Date().toISOString(),
};
const target = { instanceId, workspaceId: selection.workspaceId };
const binding: EmployeeModuleBinding = {
  ...target,
  organizationId: identity.organizationId,
  ownerId: identity.personId,
  release: brandMediaRelease,
  revision: 3,
  enabledAt: '2026-11-01T00:00:00.000Z',
  revokedAt: null,
};
const directory = (current = binding) => ({
  modules: [
    {
      descriptor: brandMediaModule,
      binding: current,
      enabled: !current.revokedAt,
    },
  ],
});
const getByName = {
  'scene-skills': sceneSkills,
  modules,
  'brand-media': brandMedia,
};

function get(
  route: keyof typeof getByName,
  filters: Record<string, string | null> = {},
  viewerId: string | null = identity.personId,
) {
  const query = new URLSearchParams({
    workspaceId: selection.workspaceId,
    threadId: selection.threadId,
  });
  for (const [key, value] of Object.entries(filters)) {
    if (value === null) query.delete(key);
    else query.set(key, value);
  }
  const path = `/api/v1/d-entry/panels/${instanceId}/${route}?${query}`;
  return getByName[route](
    new Request('https://allrice.test' + path, {
      headers: viewerId ? { 'x-allrice-expected-viewer-id': viewerId } : {},
    }),
    { params: Promise.resolve({ panelEmployeeInstanceId: instanceId }) },
  );
}

beforeEach(() => {
  for (const port of Object.values(ports)) port.mockReset();
  ports.context.mockResolvedValue(context);
  ports.authorize.mockResolvedValue(identity);
  ports.instance.mockResolvedValue({ id: instanceId });
  ports.modules.mockResolvedValue(directory());
});

it('signals workspace loss from either BrandMedia module operation', async () => {
  ports.vocationalBindings.mockRejectedValue(
    new BrandContentError('authority_denied'),
  );
  const origin = 'https://allrice.test';
  ports.authorize.mockRejectedValue(
    new DataAccessError('authorization_denied'),
  );
  ports.principal.mockResolvedValue(null);
  const query = new URLSearchParams({
    workspaceId: selection.workspaceId,
    threadId: selection.threadId,
  });
  const read = await employeeModules(
    new Request(
      `${origin}/api/v1/employee-instances/${instanceId}/modules?${query}&view=vocational&employeeId=${instanceId}`,
      {
        headers: {
          'x-allrice-expected-session-id': context.sessionId!,
          'x-allrice-expected-viewer-id': context.actor.id,
        },
      },
    ),
    { params: Promise.resolve({ id: instanceId }) },
  );
  const write = await addPanelModule(
    new Request(
      `${origin}/api/v1/d-entry/panels/${instanceId}/modules?${query}`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          'x-allrice-expected-viewer-id': context.actor.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: randomUUID(),
          instanceId,
          workspaceId: selection.workspaceId,
          release: brandMediaRelease,
        }),
      },
    ),
    { params: Promise.resolve({ panelEmployeeInstanceId: instanceId }) },
  );
  for (const reply of [read, write]) {
    expect(reply.status).toBe(403);
    expect(reply.headers.get('x-allrice-panel-access-loss')).toBe('workspace');
  }
  expect(ports.vocationalBindings).toHaveBeenCalledExactlyOnceWith(context, [
    instanceId,
  ]);
  expect(ports.modules).not.toHaveBeenCalled();
  expect(ports.addModule).not.toHaveBeenCalled();
});

it.each([undefined, true] as const)(
  'refuses a direct install or enable when workspace access is withdrawn (%s)',
  async (enabled) => {
    ports.authorize
      .mockResolvedValueOnce(identity)
      .mockRejectedValue(new DataAccessError('authorization_denied'));
    ports.principal.mockResolvedValue(null);
    const url =
      `https://allrice.test/api/v1/d-entry/panels/${instanceId}/modules?` +
      new URLSearchParams({
        workspaceId: selection.workspaceId,
        threadId: selection.threadId,
      });
    const request = new Request(url, {
      method: 'POST',
      headers: {
        origin: 'https://allrice.test',
        'x-allrice-expected-viewer-id': context.actor.id,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: randomUUID(),
        instanceId,
        workspaceId: selection.workspaceId,
        release: brandMediaRelease,
        ...(enabled && { enabled, expectedRevision: 3 }),
      }),
    });
    const reply = await addPanelModule(request, {
      params: Promise.resolve({ panelEmployeeInstanceId: instanceId }),
    });
    expect(reply.status).toBe(403);
    expect(reply.headers.get('x-allrice-panel-access-loss')).toBe('workspace');
    expect(ports.addModule).not.toHaveBeenCalled();
    expect(ports.enableModule).not.toHaveBeenCalled();
  },
);

function duringFinalPageCheck(change: () => void) {
  ports.authorize
    .mockResolvedValueOnce(identity)
    .mockResolvedValueOnce(identity)
    .mockImplementationOnce(async () => {
      change();
      return identity;
    });
}

it.each(['scene-skills', 'modules', 'brand-media'] as const)(
  'rejects an unauthorized thread at the %s GET before reading business data',
  async (route) => {
    const threadId = randomUUID();
    ports.authorize.mockRejectedValueOnce(
      new DataAccessError('authorization_denied'),
    );
    const reply = await get(route, { threadId });
    expect(reply.status).toBe(403);
    expect(ports.authorize).toHaveBeenCalledWith(context, {
      ...selection,
      threadId,
    });
    expect(ports.instance).not.toHaveBeenCalled();
    expect(ports.modules).not.toHaveBeenCalled();
    expect(ports.brand).not.toHaveBeenCalled();
  },
);

it('requires a selected thread and expected viewer before reading the module directory', async () => {
  expect((await get('modules', { threadId: null })).status).toBe(403);
  expect((await get('modules', {}, null)).status).toBe(403);
  expect(ports.modules).not.toHaveBeenCalled();
});

it('reads the authorized personal workflow catalog without carrying runtime data', async () => {
  ports.personalEligibility.mockResolvedValue(true);
  const row = {
    sceneId: randomUUID(),
    name: 'Review reports',
    description: 'Review completed drafts',
    version: 'v1',
    revision: 2,
  };
  ports.personalScenes.mockResolvedValue({
    instanceId,
    revision: 4,
    skills: [
      {
        ...row,
        nativeName: 'private-runtime-name',
        metadata: { internal: true },
        content: 'hidden steps',
        resources: ['private/path'],
      },
    ],
  });
  const reply = await get('scene-skills');
  expect(reply.status).toBe(200);
  expect(reply.headers.get('cache-control')).toBe('private, no-store');
  expect(await reply.json()).toEqual({
    source: 'personal',
    instanceId,
    revision: 4,
    skills: [row],
  });
  expect(ports.personalScenes).toHaveBeenCalledWith(context, instanceId);
  expect(ports.publishedScenes).not.toHaveBeenCalled();
});

it('rejects withdrawn scene access with the same page identity', async () => {
  ports.personalEligibility.mockResolvedValue(true);
  const catalog = {
    instanceId,
    revision: 4,
    skills: [
      {
        sceneId: randomUUID(),
        name: 'Private scene',
        description: 'Protected package',
      },
    ],
  };
  ports.personalScenes.mockResolvedValue(catalog);
  const freshContext = { ...context, requestId: randomUUID() };
  ports.context
    .mockResolvedValueOnce(context)
    .mockResolvedValueOnce(context)
    .mockResolvedValueOnce(freshContext);
  duringFinalPageCheck(() =>
    ports.personalScenes.mockResolvedValue({ ...catalog, skills: [] }),
  );
  const reply = await get('scene-skills');
  expect(reply.status).toBe(403);
  expect(await reply.json()).not.toHaveProperty('skills');
  expect(ports.personalScenes.mock.calls).toEqual([
    [context, instanceId],
    [freshContext, instanceId],
  ]);
});

it('reads published workflow metadata through the published source and discards it when the employee changes', async () => {
  ports.personalEligibility.mockResolvedValue(false);
  const pin = {
    setId: randomUUID(),
    revisionId: randomUUID(),
    sceneId: randomUUID(),
    sourceRevisionId: randomUUID(),
  };
  const bundle = {
    bundleVersion: '1.0.1',
    bundleChecksum: 'sha256:' + 'a'.repeat(64),
    contentChecksum: 'sha256:' + 'b'.repeat(64),
  };
  const catalog = {
    instanceId,
    skills: [
      {
        pin,
        ...bundle,
        scene: {
          name: 'Scan accounts',
          appliesWhen: 'Monthly close',
          references: [{ internal: true }],
        },
        content: 'private steps',
      },
    ],
  };
  ports.publishedScenes.mockResolvedValue(catalog);
  const reply = await get('scene-skills');
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({
    source: 'published',
    instanceId,
    skills: [
      { pin, ...bundle, name: 'Scan accounts', description: 'Monthly close' },
    ],
  });
  expect(ports.personalScenes).not.toHaveBeenCalled();

  ports.publishedScenes.mockRejectedValueOnce(new DataAccessError('not_found'));
  const withdrawn = await get('scene-skills');
  expect(withdrawn.status).toBe(404);
  expect(await withdrawn.json()).not.toHaveProperty('skills');
  expect(ports.personalScenes).not.toHaveBeenCalled();

  ports.publishedScenes.mockImplementationOnce(async () => {
    ports.authorize.mockResolvedValue({ ...identity, employeeRevision: 2 });
    return catalog;
  });
  const stale = await get('scene-skills');
  expect(stale.status).toBe(403);
  expect(await stale.json()).not.toHaveProperty('skills');
  expect(ports.publishedScenes).toHaveBeenLastCalledWith(context, instanceId);
});

it('lists the published BrandMedia descriptor from a current installation', async () => {
  const reply = await get('modules');
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({
    instanceId,
    modules: [
      {
        displayName: brandMediaModule.displayName,
        release: brandMediaRelease,
        revision: binding.revision,
        employee: {
          revision: identity.employeeRevision,
          versionId: identity.employeeVersionId,
        },
      },
    ],
  });
  expect(ports.modules.mock.calls).toEqual([
    [context, target],
    [context, target],
  ]);
  expect(ports.brand).not.toHaveBeenCalled();
});

it('withholds the published directory when the final page identity is revoked', async () => {
  ports.authorize
    .mockResolvedValueOnce(identity)
    .mockResolvedValueOnce(identity)
    .mockRejectedValue(new DataAccessError('authorization_denied'));
  const reply = await get('modules');
  expect(reply.status).toBe(403);
  expect(await reply.json()).not.toHaveProperty('modules');
  expect(ports.modules).toHaveBeenCalledExactlyOnceWith(context, target);
  expect(ports.brand).not.toHaveBeenCalled();
});

const savedTopic = {
  id: randomUUID(),
  revision: 2,
  createdAt: '2026-10-01T01:00:01.200001Z',
  updatedAt: '2026-10-02T01:00:01.200001Z',
};
const topicPage = {
  view: 'topics',
  nextCursor: { id: savedTopic.id, createdAt: savedTopic.createdAt },
  items: [
    {
      ...savedTopic,
      candidate: { title: 'Saved idea', summary: 'Internal notes' },
      direction: 'Old input',
      sourceRunId: randomUUID(),
      references: [{ private: true }],
    },
  ],
};

it('reads pinned saved brand records without returning old runs, attachments, or generated text', async () => {
  ports.brand.mockResolvedValue(topicPage);
  const reply = await get('brand-media', { view: 'topics' });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({
    view: 'topics',
    nextCursor: topicPage.nextCursor,
    items: [{ ...savedTopic, title: 'Saved idea' }],
  });
  expect(ports.brand).toHaveBeenCalledWith(context, {
    ...target,
    view: 'topics',
  });
  expect(ports.modules).toHaveBeenCalledTimes(2);
  expect(ports.brand).toHaveBeenCalledTimes(2);

  const article = {
    ...savedTopic,
    topicId: savedTopic.id,
    id: randomUUID(),
    title: 'Saved article',
  };
  const schedule = {
    plannedAt: '2026-12-01T08:00:00.000Z',
    timezone: 'Asia/Shanghai',
  };
  ports.brand.mockResolvedValue({
    view: 'calendar',
    items: [
      {
        ...article,
        requirements: 'Old input',
        body: { objectId: randomUUID() },
        images: [{ internal: true }],
        publication: {
          state: 'published',
          schedule,
          links: { wechat: 'https://example.test' },
        },
      },
    ],
  });
  const calendar = await get('brand-media', {
    view: 'calendar',
    month: '2026-12',
    timezone: 'Asia/Shanghai',
  });
  expect(calendar.status).toBe(200);
  expect(await calendar.json()).toEqual({
    view: 'calendar',
    items: [{ ...article, publication: { state: 'published', schedule } }],
  });
});

it.each([
  {
    state: 'revoked',
    change: { revokedAt: '2026-11-27T00:00:00.000Z' },
    status: 403,
  },
  { state: 'changed', change: { revision: binding.revision + 1 }, status: 409 },
])(
  'withholds completed brand data when its binding was $state during the final page check',
  async ({ change, status }) => {
    ports.brand.mockResolvedValue(topicPage);
    duringFinalPageCheck(() => {
      ports.modules.mockResolvedValue(directory({ ...binding, ...change }));
    });
    const reply = await get('brand-media', { view: 'topics' });
    expect(reply.status).toBe(status);
    expect(reply.headers.get('cache-control')).toBe('private, no-store');
    expect(await reply.json()).not.toHaveProperty('items');
    expect(ports.brand).toHaveBeenCalledTimes(2);
    expect(ports.modules).toHaveBeenCalledTimes(2);
  },
);

it('withholds saved brand data if the source reader loses access during the final page check', async () => {
  ports.brand.mockResolvedValue(topicPage);
  duringFinalPageCheck(() =>
    ports.brand.mockRejectedValue(new BrandMediaError('source_unavailable')),
  );
  const reply = await get('brand-media', { view: 'topics' });
  expect(reply.status).toBe(409);
  expect(await reply.json()).not.toHaveProperty('items');
  expect(ports.brand).toHaveBeenCalledTimes(2);
});

it.each(['runs', 'help'])(
  'rejects the unexposed brand %s operation',
  async (view) => {
    expect((await get('brand-media', { view })).status).toBe(422);
    expect(ports.modules).not.toHaveBeenCalled();
    expect(ports.brand).not.toHaveBeenCalled();
  },
);
