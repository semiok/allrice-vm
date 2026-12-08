import {
  DEntrySelectionInputSchema,
  sameDEntryIdentity,
  type RequestContext,
  type StoragePort,
} from '@allrice/contracts';
import {
  createDeliverablesPort,
  createEnterpriseMaterialsPort,
  DataAccessError,
  IdentityError,
  ReferenceLibraryError,
  requireEmployeePanelsAccess,
  createApplicationBuiltinModuleAuthority,
  type BuiltinModuleAuthority,
  type BuiltinModuleId,
} from '@allrice/database';
import { getRequestContext } from '../identity/session';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { getStorageAdapter } from '../storage/runtime';

export interface EmployeePanelsDependencies {
  context(request: Request): Promise<RequestContext | null>;
  authorize: typeof requireEmployeePanelsAccess;
  storage(): StoragePort;
  builtinModules: BuiltinModuleAuthority;
}
export const employeePanelsDependencies: EmployeePanelsDependencies = {
  context: getRequestContext,
  authorize: requireEmployeePanelsAccess,
  storage: getStorageAdapter,
  builtinModules: createApplicationBuiltinModuleAuthority('web'),
};

async function readPanelLogin(
  request: Request,
  authenticate: EmployeePanelsDependencies['context'],
) {
  try {
    return await authenticate(request);
  } catch (error) {
    if (error instanceof IdentityError)
      throw new DataAccessError('authorization_denied');
    throw error;
  }
}

export async function authenticateEmployeePanelRequest(
  request: Request,
  panelEmployeeInstanceId: string,
  authenticate = employeePanelsDependencies.context,
) {
  const authenticated = await readPanelLogin(request, authenticate);
  if (!authenticated) throw new DataAccessError('authentication_required');
  const expectedLogin = request.headers.get('x-allrice-expected-session-id');
  if (expectedLogin !== null && expectedLogin !== authenticated.sessionId)
    throw new DataAccessError('authorization_denied');
  const params = new URL(request.url).searchParams;
  const selection = DEntrySelectionInputSchema.parse({
    workspaceId: params.get('workspaceId') ?? authenticated.workspaceId,
    employeeInstanceId: panelEmployeeInstanceId,
    ...(params.has('threadId') ? { threadId: params.get('threadId') } : {}),
  });
  // A Cookie may be tenant-wide. The selected workspace still needs the real
  // current membership, employee ownership and release checks below.
  const context = {
    ...authenticated,
    workspaceId: authenticated.workspaceId ?? selection.workspaceId,
  };
  return { context, selection };
}

/** Each current() resolves the original Cookie again. Read handlers that
 * supply a final current() can skip repeating admission before business I/O. */
export async function requireEmployeePanelsContext(
  request: Request,
  panelEmployeeInstanceId: string,
  write: boolean,
  dependencies = employeePanelsDependencies,
  options?: { finalReadCheck: true },
) {
  if (write && !sameOriginBrowserWrite(request))
    throw new DataAccessError('authorization_denied');
  const { context, selection } = await authenticateEmployeePanelRequest(
    request,
    panelEmployeeInstanceId,
    dependencies.context,
  );
  const identity = await dependencies.authorize(context, selection);
  const expected = request.headers.get('x-allrice-expected-viewer-id');
  if (expected !== null && expected !== context.actor.id)
    throw new ReferenceLibraryError('request_conflict');
  async function current(candidate: RequestContext, signal: AbortSignal) {
    signal.throwIfAborted();
    const authenticated = await readPanelLogin(request, dependencies.context);
    const fresh = authenticated && {
      ...authenticated,
      workspaceId: authenticated.workspaceId ?? selection.workspaceId,
    };
    if (
      !fresh ||
      fresh.sessionId !== context!.sessionId ||
      fresh.actor.id !== context!.actor.id ||
      fresh.organizationId !== context!.organizationId ||
      fresh.workspaceId !== context!.workspaceId ||
      candidate.sessionId !== context!.sessionId ||
      candidate.actor.id !== context!.actor.id ||
      candidate.organizationId !== context!.organizationId ||
      candidate.workspaceId !== selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const next = await dependencies.authorize(fresh, selection);
    if (!sameDEntryIdentity(identity, next))
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    return { context: fresh, identity: next };
  }
  async function currentModule(
    moduleId: BuiltinModuleId,
    candidate: RequestContext,
    signal: AbortSignal,
    transaction?: Parameters<typeof requireEmployeePanelsAccess>[2],
  ) {
    signal.throwIfAborted();
    if (transaction) {
      // At the storage finalizer, the qualification and its writers must
      // share the same database transaction and hold the same rows.
      const next = await dependencies.authorize(
        candidate,
        selection,
        transaction,
      );
      if (!sameDEntryIdentity(identity, next))
        throw new DataAccessError('authorization_denied');
      signal.throwIfAborted();
      return;
    }
    await dependencies.builtinModules.require(
      { moduleId, context, identity },
      signal,
    );
    // Re-read the request authority after the asynchronous build policy check.
    await current(candidate, signal);
  }
  if (write || !options?.finalReadCheck) await current(context, request.signal);
  // Metadata-only management does not depend on opening the byte backend.
  // Each I/O still delegates to the real configured storage producer.
  const storage: StoragePort = {
    get: (object) => dependencies.storage().get(object),
    put: (object, content) => dependencies.storage().put(object, content),
    delete: (object) => dependencies.storage().delete(object),
    exists: (object) => dependencies.storage().exists(object),
  };
  return {
    context,
    identity,
    selection,
    current: (signal = request.signal) => current(context, signal),
    requireDeliverables: (signal: AbortSignal) =>
      currentModule('deliverables', context, signal),
    materials: createEnterpriseMaterialsPort({
      storage,
      requireCurrentAccess: (candidate, signal, transaction) =>
        currentModule('enterprise-materials', candidate, signal, transaction),
    }),
    deliverables: createDeliverablesPort({
      storage,
      requireCurrentAccess: (candidate, signal, transaction) =>
        currentModule('deliverables', candidate, signal, transaction),
    }),
  };
}
