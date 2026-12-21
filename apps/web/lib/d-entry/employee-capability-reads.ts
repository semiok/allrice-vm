import { isDeepStrictEqual } from 'node:util';
import {
  BrandMediaReadInputSchema,
  brandMediaModule,
  brandMediaPluginPublished,
  brandMediaRelease,
  type BrandMediaArticle,
  type BrandMediaReadResult,
  type BrandMediaWorkspaceReadResult,
} from '@allrice/contracts';
import {
  BrandMediaError,
  DataAccessError,
  EmployeeModuleError,
  ReferenceLibraryError,
  canUsePersonalEmployeeScenes,
  getEmployeeInstance,
  listEmployeeInstanceModules,
  listEmployeeSceneSkills,
  listPersonalSceneSkills,
  readBrandMedia,
  readDEntryBrandMediaForPublication,
  hasDEntryAccountHttpPublication,
  sameEmployeeModuleRelease,
} from '@allrice/database';
import { brandMediaErrorResponse } from '../brand-media/responses';
import { workbenchFileError, workbenchFileHeaders } from '../workbench-files';
import { requireEmployeePanelsContext } from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';
import { readBrandMediaPanelJson } from './employee-brand-media-http';

type Scope = Awaited<ReturnType<typeof requireEmployeePanelsContext>>;

// Pass named readers and rechecks so the row-lock audit can follow both.
function guardedRead<Data, Evidence>(
  read: (
    scope: Scope,
    request: Request,
  ) => Promise<{ data: Data; evidence: Evidence }>,
  recheck: (current: Scope, evidence: Evidence, data: Data) => Promise<void>,
  businessError = workbenchFileError,
) {
  return async (request: Request, { params }: PanelRoute) => {
    try {
      const { panelEmployeeInstanceId } = await params;
      const scope = await requireEmployeePanelsContext(
        request,
        panelEmployeeInstanceId,
        false,
      );
      if (
        !scope.selection.threadId ||
        !request.headers.get('x-allrice-expected-viewer-id')
      )
        throw new DataAccessError('authorization_denied');
      const { data, evidence } = await read(scope, request);
      const { context } = await scope.current();
      // A current page identity does not establish current business access.
      await recheck({ ...scope, context }, evidence, data);
      request.signal.throwIfAborted();
      return Response.json(data, { headers: workbenchFileHeaders });
    } catch (error) {
      const response =
        error instanceof ReferenceLibraryError
          ? workbenchFileError(error)
          : businessError(error);
      for (const [header, value] of Object.entries(workbenchFileHeaders))
        response.headers.set(header, value);
      return response;
    }
  };
}

async function sceneCatalog({ context, selection }: Scope) {
  const instanceId = selection.employeeInstanceId;
  const instance = await getEmployeeInstance(context, instanceId);
  if (await canUsePersonalEmployeeScenes(instance)) {
    const catalog = await listPersonalSceneSkills(context, instanceId);
    if (catalog.instanceId !== instanceId)
      throw new DataAccessError('authorization_denied');
    return { source: 'personal' as const, catalog };
  }
  const catalog = await listEmployeeSceneSkills(context, instanceId);
  if (catalog.instanceId !== instanceId)
    throw new DataAccessError('authorization_denied');
  return { source: 'published' as const, catalog };
}

export function projectSceneCatalog({
  source,
  catalog,
}: Awaited<ReturnType<typeof sceneCatalog>>) {
  if (source === 'personal')
    return {
      source,
      instanceId: catalog.instanceId,
      revision: catalog.revision,
      skills: catalog.skills.map(
        ({ sceneId, name, description, version, revision }) => ({
          sceneId,
          name,
          description,
          version,
          revision,
        }),
      ),
    };
  return {
    source,
    instanceId: catalog.instanceId,
    skills: catalog.skills.map(
      ({ pin, scene, bundleVersion, bundleChecksum, contentChecksum }) => ({
        pin,
        name: scene.name,
        description: scene.appliesWhen,
        bundleVersion,
        bundleChecksum,
        contentChecksum,
      }),
    ),
  };
}

async function readScenes(scope: Scope) {
  const evidence = await sceneCatalog(scope);
  return { data: projectSceneCatalog(evidence), evidence };
}

async function recheckScenes(
  current: Scope,
  observed: Awaited<ReturnType<typeof sceneCatalog>>,
) {
  // The source readers still own package and reference access.
  if (!isDeepStrictEqual(observed, await sceneCatalog(current)))
    throw new DataAccessError('authorization_denied');
}

export const readCapabilityScenes = guardedRead(readScenes, recheckScenes);

const moduleTarget = ({ selection }: Scope) => ({
  workspaceId: selection.workspaceId,
  instanceId: selection.employeeInstanceId,
});

/** Read through the module's owner gate as well as the D Entry page gate. */
async function currentBrandBinding(scope: Scope) {
  const target = moduleTarget(scope);
  const { modules } = await listEmployeeInstanceModules(scope.context, target);
  const entry = modules.find(
    ({ descriptor }) => descriptor.id === brandMediaRelease.moduleId,
  );
  const binding = entry?.binding;
  if (
    !entry?.enabled ||
    !binding ||
    binding.revokedAt ||
    !sameEmployeeModuleRelease(binding.release, brandMediaRelease)
  )
    return null;
  if (
    binding.ownerId !== scope.context.actor.id ||
    binding.organizationId !== scope.context.organizationId ||
    binding.workspaceId !== target.workspaceId ||
    binding.instanceId !== target.instanceId
  )
    throw new DataAccessError('authorization_denied');
  return binding;
}

async function requireSameBrandBinding(
  scope: Scope,
  expected: Awaited<ReturnType<typeof currentBrandBinding>>,
) {
  const current = await currentBrandBinding(scope);
  if (expected && !current) throw new EmployeeModuleError('module_unavailable');
  if (!isDeepStrictEqual(expected, current))
    throw new EmployeeModuleError('module_version_conflict');
}

async function readModuleDirectory(scope: Scope) {
  const { identity } = scope;
  const binding = brandMediaPluginPublished
    ? await currentBrandBinding(scope)
    : null;
  return {
    data: {
      instanceId: scope.selection.employeeInstanceId,
      modules: binding
        ? [
            {
              displayName: brandMediaModule.displayName,
              release: binding.release,
              revision: binding.revision,
              employee: {
                revision: identity.employeeRevision,
                versionId: identity.employeeVersionId,
              },
            },
          ]
        : [],
    },
    evidence: binding,
  };
}

export const readCapabilityModules = guardedRead(
  readModuleDirectory,
  async (scope, binding) => {
    if (brandMediaPluginPublished)
      await requireSameBrandBinding(scope, binding);
  },
  brandMediaErrorResponse,
);

function savedArticle({
  id,
  topicId,
  title,
  revision,
  createdAt,
  updatedAt,
  publication,
}: BrandMediaArticle) {
  return {
    id,
    topicId,
    title,
    revision,
    createdAt,
    updatedAt,
    publication: { state: publication.state, schedule: publication.schedule },
  };
}

function projectBrandRecords(
  result: BrandMediaReadResult | BrandMediaWorkspaceReadResult,
) {
  // Preserve saved record identities, titles and calendar facts. Bodies,
  // provenance and asset pins stay with the source reader.
  if (result.view === 'topics')
    return {
      view: result.view,
      items: result.items.map(
        ({ id, candidate, revision, createdAt, updatedAt }) => ({
          id,
          title: candidate.title,
          revision,
          createdAt,
          updatedAt,
        }),
      ),
      nextCursor: result.nextCursor,
    };
  if (result.view === 'article')
    return {
      view: result.view,
      article: savedArticle(result.article),
    };
  return {
    view: result.view,
    items: result.items.map(savedArticle),
    ...(result.view === 'articles' ? { nextCursor: result.nextCursor } : {}),
  };
}

function brandRecordInput(scope: Scope, request: Request) {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const query = new URL(request.url).searchParams;
  query.delete('workspaceId');
  query.delete('threadId');
  if (query.has('instanceId'))
    throw new DataAccessError('authorization_denied');
  const { cursor, ...fields } = Object.fromEntries(query);
  return BrandMediaReadInputSchema.parse({
    ...moduleTarget(scope),
    ...fields,
    ...(cursor === undefined ? {} : { cursor: JSON.parse(cursor) }),
  });
}

async function readSavedBrandRecords(scope: Scope, request: Request) {
  const input = brandRecordInput(scope, request);
  const binding = await currentBrandBinding(scope);
  if (!binding) throw new EmployeeModuleError('module_unavailable');
  const data = projectBrandRecords(await readBrandMedia(scope.context, input));
  return { data, evidence: { input, binding } };
}

type SavedBrandRead = Awaited<ReturnType<typeof readSavedBrandRecords>>;

async function recheckBrandRecords(
  current: Scope,
  { input, binding }: SavedBrandRead['evidence'],
  data: SavedBrandRead['data'],
) {
  const records = projectBrandRecords(
    await readBrandMedia(current.context, input),
  );
  if (!isDeepStrictEqual(data, records))
    throw new BrandMediaError('version_conflict');
  await requireSameBrandBinding(current, binding);
}

const readBrandMediaDirect = guardedRead(
  readSavedBrandRecords,
  recheckBrandRecords,
  brandMediaErrorResponse,
);

export async function readCapabilityBrandMedia(
  request: Request,
  route: PanelRoute,
) {
  if (!hasDEntryAccountHttpPublication())
    return readBrandMediaDirect(request, route);
  try {
    const { panelEmployeeInstanceId } = await route.params;
    const scope = await requireEmployeePanelsContext(
      request,
      panelEmployeeInstanceId,
      false,
    );
    if (
      !scope.selection.threadId ||
      !request.headers.get('x-allrice-expected-viewer-id')
    )
      throw new DataAccessError('authorization_denied');
    const input = brandRecordInput(scope, request);
    const { context, identity } = await scope.current();
    const binding = await currentBrandBinding({ ...scope, context });
    if (!binding) throw new EmployeeModuleError('module_unavailable');
    return await readBrandMediaPanelJson(
      request,
      context,
      { identity, bindingRevision: binding.revision, signal: request.signal },
      async (tx, access) => {
        const view = await readDEntryBrandMediaForPublication(
          tx,
          context,
          input,
          access,
          true,
        );
        return { ...view, data: projectBrandRecords(view.data) };
      },
      async () => projectBrandRecords(await readBrandMedia(context, input)),
    );
  } catch (error) {
    const response =
      error instanceof ReferenceLibraryError
        ? workbenchFileError(error)
        : brandMediaErrorResponse(error);
    for (const [header, value] of Object.entries(workbenchFileHeaders))
      response.headers.set(header, value);
    return response;
  }
}
