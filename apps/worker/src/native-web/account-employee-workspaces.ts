export type AccountWorkspaceIdentity = Readonly<{
  employeeInstanceId: string;
  workspaceId: string;
}>;
type Workspace = Readonly<{ id: string; path: string }>;
type Layout = Readonly<{
  employeeId: string;
  uid: number;
  previousAccountUid?: number;
}>;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The sealed Guest owns this directory. Only its authenticated control
 * channel adds an employee, using the exact identity authorized by Worker. */
export function createAccountEmployeeWorkspaces(input: {
  lifetime: AbortSignal;
  layout(employeeId: string): Layout;
  provision(
    employeeIds: readonly string[],
    signal: AbortSignal,
  ): void | Promise<void>;
  register(path: string): Promise<Workspace>;
  read(): readonly Workspace[];
}) {
  type Owned = {
    organization: AccountWorkspaceIdentity;
    layout: Layout;
    ready: Promise<Workspace>;
  };
  const employees = new Map<string, Owned>();
  let closed = false;

  function attached(workspace: Workspace) {
    return input
      .read()
      .some(({ id, path }) => id === workspace.id && path === workspace.path);
  }

  async function find(employeeId: string, signal: AbortSignal) {
    input.lifetime.throwIfAborted();
    signal.throwIfAborted();
    const owned = employees.get(employeeId);
    if (!owned || closed) return null;
    const workspace = await owned.ready;
    signal.throwIfAborted();
    return !closed && attached(workspace) ? workspace.id : null;
  }

  return {
    async enroll(identity: AccountWorkspaceIdentity, signal: AbortSignal) {
      input.lifetime.throwIfAborted();
      signal.throwIfAborted();
      const { employeeInstanceId, workspaceId } = identity;
      if (closed || !uuid.test(employeeInstanceId) || !uuid.test(workspaceId))
        throw Error('ACCOUNT_GUEST_WORKSPACE_INVALID');

      let owned = employees.get(employeeInstanceId);
      if (owned && owned.organization.workspaceId !== workspaceId)
        throw Error('ACCOUNT_GUEST_WORKSPACE_MISMATCH');

      if (!owned) {
        const layout = input.layout(employeeInstanceId);
        const previous = layout.previousAccountUid ?? layout.uid;
        if (
          [...employees.values()].some(
            ({ layout: other }) =>
              (other.previousAccountUid ?? other.uid) === previous,
          )
        )
          throw Error('ACCOUNT_GUEST_EMPLOYEE_UID_CONFLICT');

        const path = '/work/employees/' + employeeInstanceId;
        // Share one enrollment even while its physical audit is in flight.
        const ready = Promise.resolve().then(async () => {
          await input.provision([employeeInstanceId], input.lifetime);
          input.lifetime.throwIfAborted();
          if (closed) throw Error('ACCOUNT_GUEST_WORKSPACE_INVALID');
          return input.register(path);
        });
        owned = {
          organization: { employeeInstanceId, workspaceId },
          layout,
          ready: ready.then((workspace) => {
            if (
              workspace.path !== path ||
              !workspace.id ||
              !attached(workspace)
            )
              throw Error('ACCOUNT_GUEST_WORKSPACE_MISMATCH');
            return workspace;
          }),
        };
        employees.set(employeeInstanceId, owned);
        const entry = owned;
        void entry.ready.catch(() => {
          if (employees.get(employeeInstanceId) === entry)
            employees.delete(employeeInstanceId);
        });
      }

      const workspace = await find(employeeInstanceId, signal);
      if (!workspace) throw Error('ACCOUNT_GUEST_WORKSPACE_MISMATCH');
      return workspace;
    },
    employeeWorkspace: find,
    async permits(identity: AccountWorkspaceIdentity, signal: AbortSignal) {
      const entry = employees.get(identity.employeeInstanceId);
      return (
        entry?.organization.workspaceId === identity.workspaceId &&
        (await find(identity.employeeInstanceId, signal)) !== null
      );
    },
    async close() {
      closed = true;
      await Promise.allSettled(
        [...employees.values()].map(({ ready }) => ready),
      );
      employees.clear();
    },
  };
}
