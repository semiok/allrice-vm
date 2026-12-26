import {
  DEntrySelectionInputSchema,
  sameDEntryIdentity,
  type RequestContext,
  type StoragePort,
} from '@allrice/contracts';
import {
  createDeliverablesPort,
  createEnterpriseMaterialsPort,
  BrandContentError,
  DataAccessError,
  EmployeeInstanceError,
  EmployeeWorkspaceAccessLost,
  getDatabase,
  IdentityError,
  ReferenceLibraryError,
  readContentPrincipal,
  requireEmployeePanelsAccess,
  createApplicationBuiltinModuleAuthority,
  type BuiltinModuleAuthority,
  type BuiltinModuleId,
} from '@allrice/database';
import { accountDisabledProblem } from '../api-problem';
import { getRequestContext } from '../identity/session';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { getStorageAdapter } from '../storage/runtime';
import { brandMediaPortalDeadline } from './brand-media-portal';

export interface EmployeePanelsDependencies {
  context(request: Request): Promise<RequestContext | null>;
  authorize: typeof requireEmployeePanelsAccess;
  storage(): StoragePort;
  builtinModules: BuiltinModuleAuthority;
}
export const employeePanelsDependencies: EmployeePanelsDependencies = {
  context: (request) =>
    getRequestContext(request, undefined, request.signal, true),
  authorize: requireEmployeePanelsAccess,
  storage: getStorageAdapter,
  builtinModules: createApplicationBuiltinModuleAuthority('web'),
};

export class EmployeePanelAccessLost extends DataAccessError {
  constructor(
    readonly scope: 'login' | 'workspace' | 'employee',
    code: 'authorization_denied' | 'not_found' = 'authorization_denied',
  ) {
    super(code);
  }
}

// Preserve the existing 409 precondition contract while distinguishing identity
// loss from business conflicts (e.g. an outdated publication revision).
class PanelViewerChanged extends ReferenceLibraryError {
  constructor() {
    super('request_conflict');
  }
}

export function withEmployeePanelAccessLoss(
  response: Response,
  error: unknown,
) {
  if (error instanceof IdentityError && error.code === 'account_disabled')
    return accountDisabledProblem(error.loginSessionId);
  const scope =
    error instanceof PanelViewerChanged ||
    (error instanceof DataAccessError &&
      error.code === 'authentication_required')
      ? 'login'
      : error instanceof EmployeePanelAccessLost
        ? error.scope
        : error instanceof IdentityError &&
            error.code === 'tenant_context_invalid'
          ? 'workspace'
          : error instanceof EmployeeInstanceError &&
              error.code === 'instance_archived'
            ? 'employee'
            : undefined;
  if (scope) response.headers.set('x-allrice-panel-access-loss', scope);
  return response;
}

type PanelTransaction = Parameters<
  Parameters<ReturnType<typeof getDatabase>['begin']>[1]
>[0];

/** Attach the check to the existing owner transaction, before it can commit. */
export function withEmployeePanelWriteCheck(
  check: (tx: PanelTransaction) => void | Promise<void>,
) {
  const db = getDatabase();
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'begin') return Reflect.get(target, property, receiver);
      return <T>(write: (tx: PanelTransaction) => Promise<T>) =>
        db.begin(async (tx) => {
          const result = await write(tx);
          await check(tx);
          return result;
        });
    },
  });
}

export async function qualifyEmployeePanel<T>(
  read: () => Promise<T>,
  context: RequestContext,
  tx?: Parameters<typeof readContentPrincipal>[1],
) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof EmployeePanelAccessLost) throw error;
    if (error instanceof EmployeeWorkspaceAccessLost)
      throw new EmployeePanelAccessLost('workspace');
    if (
      (error instanceof DataAccessError &&
        (error.code === 'authorization_denied' ||
          error.code === 'not_found')) ||
      (error instanceof BrandContentError && error.code === 'authority_denied')
    ) {
      if (!(await readContentPrincipal(context, tx)))
        throw new EmployeePanelAccessLost('workspace');
      throw new EmployeePanelAccessLost(
        'employee',
        error instanceof DataAccessError && error.code === 'not_found'
          ? 'not_found'
          : 'authorization_denied',
      );
    }
    throw error;
  }
}

async function readPanelLogin(
  request: Request,
  dependencies: Pick<EmployeePanelsDependencies, 'context'>,
) {
  try {
    return await dependencies.context(request);
  } catch (error) {
    if (
      error instanceof IdentityError &&
      error.code === 'tenant_context_invalid'
    )
      throw new EmployeePanelAccessLost('workspace');
    if (error instanceof IdentityError && error.code !== 'account_disabled')
      throw new EmployeePanelAccessLost('login');
    throw error;
  }
}

function requirePanelWorkspace(context: RequestContext, workspaceId: string) {
  if (context.workspaceId === workspaceId) return;
  if (
    context.workspaceId !== null ||
    !context.memberships.some(
      (member) =>
        member.active &&
        member.userId === context.actor.id &&
        member.organizationId === context.organizationId &&
        (member.workspaceId === null || member.workspaceId === workspaceId),
    )
  )
    throw new EmployeePanelAccessLost('workspace');
}

export async function authenticateEmployeePanelRequest(
  request: Request,
  panelEmployeeInstanceId: string,
  dependencies: Pick<
    EmployeePanelsDependencies,
    'context'
  > = employeePanelsDependencies,
) {
  const authenticated = await readPanelLogin(request, dependencies);
  if (!authenticated) throw new DataAccessError('authentication_required');
  const expectedLogin = request.headers.get('x-allrice-expected-session-id');
  if (expectedLogin !== null && expectedLogin !== authenticated.sessionId)
    throw new EmployeePanelAccessLost('login');
  const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
  if (expectedViewer !== null && expectedViewer !== authenticated.actor.id)
    throw new PanelViewerChanged();
  const params = new URL(request.url).searchParams;
  const selection = DEntrySelectionInputSchema.parse({
    workspaceId: params.get('workspaceId') ?? authenticated.workspaceId,
    employeeInstanceId: panelEmployeeInstanceId,
    ...(params.has('threadId') ? { threadId: params.get('threadId') } : {}),
  });
  requirePanelWorkspace(authenticated, selection.workspaceId);
  // A Cookie may be tenant-wide. The selected workspace still needs the real
  // current membership, employee ownership and release checks below.
  const context = {
    ...authenticated,
    workspaceId: authenticated.workspaceId ?? selection.workspaceId,
  };
  return { context, selection };
}

/** current() resolves the original Cookie again. A caller that supplies its
 * own later recheck can reuse its admitted scope through the first phase. */
export async function requireEmployeePanelsContext(
  request: Request,
  panelEmployeeInstanceId: string,
  write: boolean,
  dependencies = employeePanelsDependencies,
  options?: { recheck: 'caller' },
) {
  if (write && !sameOriginBrowserWrite(request))
    throw new DataAccessError('authorization_denied');
  const { context, selection } = await authenticateEmployeePanelRequest(
    request,
    panelEmployeeInstanceId,
    dependencies,
  );
  const identity = await qualifyEmployeePanel(
    () => dependencies.authorize(context, selection),
    context,
  );
  function assertPortalCredential() {
    request.signal.throwIfAborted();
    // Legacy portals require a signed Cookie in addition to the database
    // login. Its expiry can be checked inside a write without another checkout.
    brandMediaPortalDeadline(request, context, selection.workspaceId);
  }
  if (write) assertPortalCredential();
  async function assertWriteCurrent(
    tx: NonNullable<Parameters<typeof readContentPrincipal>[1]>,
  ) {
    assertPortalCredential();
    const principal = await readContentPrincipal(context, tx);
    if (!principal) throw new EmployeePanelAccessLost('workspace');
    // A read-only member still has access to the workspace and its files.
    if (!principal.writable) throw new DataAccessError('authorization_denied');
    assertPortalCredential();
  }
  async function current(candidate: RequestContext, signal: AbortSignal) {
    signal.throwIfAborted();
    const authenticated = await readPanelLogin(request, dependencies);
    if (
      !authenticated ||
      authenticated.actor.id !== context.actor.id ||
      authenticated.sessionId !== context.sessionId
    )
      throw new EmployeePanelAccessLost('login');
    requirePanelWorkspace(authenticated, selection.workspaceId);
    const fresh = {
      ...authenticated,
      workspaceId: authenticated.workspaceId ?? selection.workspaceId,
    };
    if (
      fresh.organizationId !== context.organizationId ||
      fresh.workspaceId !== context.workspaceId
    )
      throw new EmployeePanelAccessLost('workspace');
    if (
      candidate.sessionId !== context!.sessionId ||
      candidate.actor.id !== context!.actor.id ||
      candidate.organizationId !== context!.organizationId ||
      candidate.workspaceId !== selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const next = await qualifyEmployeePanel(
      () => dependencies.authorize(fresh, selection),
      fresh,
    );
    if (!sameDEntryIdentity(identity, next))
      throw new EmployeePanelAccessLost('employee');
    assertPortalCredential();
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
      const next = await dependencies
        .authorize(candidate, selection, transaction)
        .catch((cause: unknown) => {
          // The locked principal read already established the denial boundary.
          // Do not acquire another connection or re-read it after a failure.
          if (cause instanceof EmployeePanelAccessLost) throw cause;
          if (cause instanceof EmployeeWorkspaceAccessLost)
            throw new EmployeePanelAccessLost('workspace');
          if (
            cause instanceof DataAccessError &&
            (cause.code === 'authorization_denied' ||
              cause.code === 'not_found')
          )
            throw new EmployeePanelAccessLost('employee', cause.code);
          throw cause;
        });
      if (!sameDEntryIdentity(identity, next))
        throw new EmployeePanelAccessLost('employee');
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
  if (!options) await current(context, request.signal);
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
    assertPortalCredential,
    assertWriteCurrent,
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
