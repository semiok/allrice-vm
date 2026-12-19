import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEntrySelectionInputSchema,
  type RequestContext,
} from '@allrice/contracts';
import { expect } from 'vitest';
import { nativeEntryFixture } from '../src/d-entry/native-entry.fixture.ts';
import { createDEntryPageRpc } from '../src/d-entry/principal-page-rpc.ts';
import { createDEntryScheduleReader } from '../src/d-entry/schedules.ts';

/** The VM endpoint is a fixture. The request handler, schedule routing,
 * workspace authority reads and final HTTP send are the production paths. */
export async function rehearseScheduleDisclosure(input: {
  source: RequestContext;
  targetWorkspace: string;
  targetEmployee: string;
  marker: string;
  assertWorkspace(workspaceId: string): Promise<void>;
  revokeTarget(): Promise<void>;
}) {
  const source = nativeEntryFixture({
    context: input.source,
    identity: {
      organizationId: input.source.organizationId,
      workspaceId: input.source.workspaceId!,
      personId: input.source.actor.id,
      employeeInstanceId: randomUUID(),
      employeeVersionId: randomUUID(),
      employeeRevision: 1,
      threadId: randomUUID(),
    },
  });
  const target = {
    ...source.identity,
    workspaceId: input.targetWorkspace,
    employeeInstanceId: input.targetEmployee,
    threadId: null,
  };
  let deliveredFromWorker = 0;
  let targetDenials = 0;
  const targetOwner = {
    ...source.owner,
    endpoint: {
      ...source.owner.endpoint,
      workspaceId: target.workspaceId,
      employeeInstanceId: target.employeeInstanceId,
    },
    async assertCurrent() {
      try {
        await input.assertWorkspace(target.workspaceId);
      } catch (error) {
        targetDenials++;
        throw error;
      }
    },
    async runSchedule() {
      deliveredFromWorker++;
      return {
        ok: true as const,
        value: [
          {
            id: 'scoped-schedule',
            target: { kind: 'session', sessionId: 'dsh-root' },
            involvedSessionIds: ['dsh-root'],
            updatedAt: '2089-12-31T00:00:00.000Z',
            kind: 'every',
            everySeconds: 60,
            scheduledAt: '2090-01-01T00:00:00.000Z',
            title: 'Target workspace task',
            prompt: input.marker,
            status: 'active',
          },
        ],
      };
    },
  };
  targetOwner.receipt = {
    ...targetOwner.receipt,
    endpoints: [targetOwner.endpoint],
  };
  const authorizeSource = () =>
    input.assertWorkspace(source.identity.workspaceId);
  const readSchedule = createDEntryScheduleReader(
    {
      identity: async (_context, selection) =>
        DEntrySelectionInputSchema.parse(selection).employeeInstanceId ===
        target.employeeInstanceId
          ? target
          : { ...source.identity, threadId: null },
      owners: { resolve: async () => targetOwner },
    },
    {
      context: input.source,
      identity: source.identity,
      binding: source.binding,
      assertCurrent: authorizeSource,
      async readSnapshot() {
        return [];
      },
    },
    // Keep the directory identical across the revocation. The actual target
    // owner check must deny publication even with an unchanged roster.
    async () => [
      {
        id: source.identity.employeeInstanceId,
        workspaceId: source.identity.workspaceId,
        name: 'Source',
      },
      {
        id: target.employeeInstanceId,
        workspaceId: target.workspaceId,
        name: 'Target',
      },
    ],
    async (_context, identity, vmId, nativeSessionId) => {
      if (
        identity.employeeInstanceId !== target.employeeInstanceId ||
        identity.workspaceId !== target.workspaceId ||
        vmId !== source.binding.vmId ||
        nativeSessionId !== 'dsh-root'
      )
        return;
      return {
        ...(await source.deps.root()),
        identity: { ...target, threadId: source.identity.threadId! },
      };
    },
  );
  let revokeOnPublish = false;
  const stop = new AbortController();
  const pageRpc = createDEntryPageRpc(
    {
      async borrow(_token, _input, _scope, signal, run, rejected) {
        try {
          await run(
            {
              root: {},
              assertCurrent: authorizeSource,
              async schedule(
                endpoint: Parameters<typeof readSchedule>[0],
                args: Record<string, unknown>,
                active: AbortSignal,
              ) {
                const result = await readSchedule(endpoint, args, active);
                if (revokeOnPublish) {
                  expect(JSON.stringify(result.result)).toContain(input.marker);
                  await input.revokeTarget();
                }
                return result;
              },
            } as unknown as Parameters<typeof run>[0],
            signal,
          );
        } catch (error) {
          if (!rejected) throw error;
          await rejected(error, signal);
        }
      },
    } as Parameters<typeof createDEntryPageRpc>[0],
    async () => input.source,
    stop.signal,
  );
  const server = createServer((request, response) => {
    void pageRpc
      .handle(request, response)
      .catch((error) => response.destroy(error));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const read = () =>
      fetch(
        `http://127.0.0.1:${port}/internal/d-entry/native-rpc?carrier=page`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer isolated-schedule-fixture',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            organizationId: source.identity.organizationId,
            scopeId: randomUUID(),
            rpcId: randomUUID(),
            selection: source.selection,
            endpoint: 'schedule/catalog',
            payload: { args: {} },
          }),
        },
      );
    const positive = await read();
    expect(positive.status).toBe(200);
    expect(await positive.text()).toContain(input.marker);
    revokeOnPublish = true;
    const revoked = await read();
    expect(revoked.status).toBe(404);
    const body = await revoked.text();
    expect(body).not.toContain(input.marker);
    expect(body).not.toContain('scheduleDirectory');
    expect(body).not.toContain('server-response');
    expect(deliveredFromWorker).toBe(2);
    expect(targetDenials).toBe(1);
    revokeOnPublish = false;
    await authorizeSource();
    const after = await read();
    expect(after.status).toBe(200);
    expect(await after.text()).not.toContain(input.marker);
    expect(deliveredFromWorker).toBe(2);
  } finally {
    stop.abort();
    await pageRpc.close();
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }
}
