import { randomUUID } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryAccountWorkbenchRoot,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { createStageAAccountWorkbenchOwner } from './account-workbench-owner.js';
import { deferred } from './native-entry.fixture.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  openDEntryAccountThread: vi.fn(),
  requireDEntryNativeIdentity: vi.fn(),
  readDEntryAccountDirectory: vi.fn(),
}));

it('retires the account document only after its admitted rename settles', async () => {
  const root: DEntryAccountWorkbenchRoot = {
    threadId: randomUUID(),
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    nativeWorkspaceId: 'native-workspace',
    nativeSessionId: 'native-root',
  };
  const identity: DEntryIdentity = {
    organizationId: root.organizationId,
    personId: root.personId,
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const host: DEntryAccountHostKey = {
    organizationId: root.organizationId,
    personId: root.personId,
    vmId: root.vmId,
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const context: RequestContext = {
    requestId: randomUUID(),
    organizationId: root.organizationId,
    workspaceId: root.workspaceId,
    actor: { type: 'user', id: root.personId },
    sessionId: randomUUID(),
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
  vi.mocked(database.openDEntryAccountThread).mockResolvedValueOnce(root);
  vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValueOnce(
    identity,
  );
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
    roots: [root],
    workspace: {
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      viewerId: root.personId,
      employees: [],
      sessions: [],
    },
  });
  const jobId = randomUUID();
  type Runtime = Parameters<
    typeof createStageAAccountWorkbenchOwner
  >[0]['runtime'];
  const runtime = {
    service: {
      async start() {},
      async resolve() {
        return host;
      },
      async assertCurrentBinding() {},
    },
    async runningControl() {
      return { host, jobId };
    },
    async openWorkbenchRoot() {
      return root;
    },
  } as unknown as Runtime;
  const reply = deferred<Response>();
  const rpc = vi.fn(() => reply.promise);
  const close = vi.fn(async () => {});
  const lifetime = new AbortController().signal;
  const unexpected = async () => {
    throw Error('Unexpected native operation during account retirement');
  };
  const owner = createStageAAccountWorkbenchOwner({
    runtime,
    lifetime,
    openCarrier: async () => ({
      host,
      jobId,
      profile: {
        manifestSha256: 'a'.repeat(64),
        graph: {
          rev: 'fixture',
          release: { version: '0.2.1-rc.2' },
          entries: [],
          batches: [],
        },
        injections: [],
      },
      revoked: lifetime,
      assertCurrent: async () => {},
      rpc,
      close,
      bundle: unexpected,
      mux: unexpected,
      task: { prompt: unexpected },
    }),
  });
  try {
    const { accountId } = await owner.bootstrap(context, root, lifetime);
    const document = (await owner.lookup(accountId))!;
    const request = { accountId, endpoint: 'session/rename', envelope: '{}' };
    const renamed = document.rpc(context, request, document.revoked);
    const retiring = document.retire!();
    await Promise.resolve();
    expect(await owner.lookup(accountId)).toBeUndefined();
    expect(document.revoked.aborted).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(() => document.rpc(context, request, lifetime)).toThrow();
    expect(rpc).toHaveBeenCalledOnce();
    const accepted = Response.json({ title: 'Renamed', seq: 7 });
    reply.resolve(accepted);
    await expect(renamed).resolves.toBe(accepted);
    await retiring;
    expect(document.revoked.aborted).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    reply.resolve(Response.json(null));
    await owner.close();
  }
});
