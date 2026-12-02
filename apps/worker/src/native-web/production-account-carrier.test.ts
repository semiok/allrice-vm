import { describe, expect, it, vi } from 'vitest';
import type { DEntryAccountDirectory } from '@allrice/contracts';
import * as database from '@allrice/database';
import * as profile from '../d-entry/released-profile.js';
import {
  createProductionAccountCarrier,
  projectAccountCatalog,
  projectAccountJobRows,
} from './production-account-carrier.js';

const root = {
  organizationId: 'org',
  workspaceId: 'current-business-space',
  personId: 'person',
  vmId: 'vm',
  employeeInstanceId: 'current-employee',
  threadId: 'current-thread',
  nativeWorkspaceId: 'owned-native-workspace',
  nativeSessionId: 'owned-native-session',
};
const allowed = { roots: [root] } satisfies Pick<
  DEntryAccountDirectory,
  'roots'
>;
const foreignId = 'foreign-native-session';
const nativeWorkspace = {
  workspaceId: root.nativeWorkspaceId,
  sessionIds: [root.nativeSessionId, foreignId],
};

describe('account browser directory', () => {
  it('projects Host-wide Workspace and Session catalogs against current A1 origins', () => {
    for (const type of ['baseline', 'replace']) {
      expect(
        projectAccountCatalog(
          'workspace/follow',
          {
            type,
            value: {
              items: [
                nativeWorkspace,
                { workspaceId: 'foreign-workspace', sessionIds: [foreignId] },
              ],
              archivedSessionIds: [foreignId],
              pinnedSessionIds: [foreignId, root.nativeSessionId],
            },
          },
          allowed,
        ),
      ).toEqual({
        type,
        value: {
          items: [{ ...nativeWorkspace, sessionIds: [root.nativeSessionId] }],
          archivedSessionIds: [],
          pinnedSessionIds: [root.nativeSessionId],
        },
      });
    }
    expect(
      projectAccountCatalog(
        'session/list',
        {
          items: [
            { sessionId: root.nativeSessionId },
            { sessionId: foreignId },
          ],
        },
        allowed,
      ),
    ).toEqual({ items: [{ sessionId: root.nativeSessionId }] });
    expect(
      projectAccountCatalog(
        'workspace/follow',
        {
          type: 'remove',
          workspaceId: 'foreign-workspace',
        },
        allowed,
      ),
    ).toBeUndefined();
  });

  it('rejects incomplete or extra facts in a Remote Event ready frame', () => {
    const frame = {
      type: 'ready',
      clientId: 'remote-client',
      host: { home: '/work' },
    };
    for (const invalid of [
      { type: 'ready' },
      { ...frame, clientId: '' },
      { ...frame, host: { home: '/work', extra: 'wrong scope' } },
      { ...frame, extra: 'wrong scope' },
      JSON.parse(
        '{"type":"ready","clientId":"client","host":{"home":"/work","__proto__":null}}',
      ),
      JSON.parse(
        '{"type":"ready","clientId":"client","host":{"home":"/work"},"__proto__":null}',
      ),
    ])
      expect(() =>
        projectAccountCatalog('$events', invalid, allowed),
      ).toThrow();
  });

  it('does not deliver title, activity or grants for a withdrawn root', () => {
    const event = {
      type: 'emit',
      event: 'api-session/status',
      args: [root.nativeSessionId, true],
    };
    expect(projectAccountCatalog('$events', event, allowed)).toEqual(event);
    expect(
      projectAccountCatalog('$events', event, { roots: [] }),
    ).toBeUndefined();
    expect(
      projectAccountCatalog(
        'session/control',
        {
          type: 'projection',
          sessionId: foreignId,
          key: 'title',
          value: 'Other scope',
          seq: 1,
        },
        allowed,
      ),
    ).toBeUndefined();
    const grant = {
      resource: { kind: 'session', id: root.nativeSessionId },
      actions: ['session/follow'],
    };
    expect(
      projectAccountCatalog(
        'remoteAccess/follow',
        {
          type: 'baseline',
          owner: false,
          grants: [
            { ...grant, resource: { kind: 'session', id: foreignId } },
            grant,
          ],
        },
        allowed,
      ),
    ).toEqual({ type: 'baseline', owner: false, grants: [grant] });
    expect(() =>
      projectAccountCatalog(
        'remoteAccess/follow',
        {
          type: 'baseline',
          owner: true,
        },
        allowed,
      ),
    ).toThrow();
  });
});

it('rejects an owned child Job catalog in the account mux before acquiring a Guest scope', async () => {
  const childId = 'owned-child';
  const source = { ...root, preset: { agentPreset: 'employee-v1' } };
  const acquirePrincipal = vi.fn();
  const stop = new AbortController();
  const openNative =
    vi.fn<Parameters<typeof createProductionAccountCarrier>[0]>();
  openNative.mockResolvedValue({
    host: root,
    revoked: stop.signal,
    assertCurrent: vi.fn(async () => {}),
    owner: { acquirePrincipal },
  } as unknown as Awaited<ReturnType<typeof openNative>>);
  const open = createProductionAccountCarrier(openNative);
  const input = {
    initial: root,
    workspaceId: root.workspaceId,
    signal: stop.signal,
  } as Parameters<typeof open>[0];
  vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
    directory: 'sealed-fixture',
  } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
  vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
    injections: [],
  } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
  vi.spyOn(database, 'readDEntryAccountDirectory').mockResolvedValue(
    allowed as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
  );
  const origins = vi.spyOn(database, 'readDEntryEmployeeSessionOrigin');
  origins.mockImplementation(
    async ({ nativeSessionId }) =>
      ({
        binding: {
          ...source,
          nativeSessionId,
          parentNativeSessionId:
            nativeSessionId === childId ? root.nativeSessionId : null,
        },
      }) as Awaited<
        ReturnType<typeof database.readDEntryEmployeeSessionOrigin>
      >,
  );
  const pin = vi
    .spyOn(database, 'requireDEntryAccountSessionChangeRoot')
    .mockResolvedValue({
      rootNativeSessionId: root.nativeSessionId,
      rootOriginDigest: 'root-origin',
    } as Awaited<
      ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
    >);
  try {
    const carrier = await open(input);
    let replied!: () => void;
    const reply = new Promise<void>((resolve) => {
      replied = resolve;
    });
    const send = vi.fn<(frame: string) => Promise<void>>(async () => replied());
    await expect(
      carrier.mux({
        signal: stop.signal,
        current: vi.fn(async () => input.context),
        publish: vi.fn(),
        send,
        incoming: (async function* () {
          yield {
            type: 'open' as const,
            streamId: 'child-job-catalog',
            endpoint: 'job/list',
            payload: { args: { request: { sessionId: childId } } },
          };
          await reply;
        })(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(
      origins.mock.calls.map(([address]) => address.nativeSessionId),
    ).toEqual([childId, root.nativeSessionId]);
    expect(pin).toHaveBeenCalledOnce();
    expect(acquirePrincipal).not.toHaveBeenCalled();
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({
      type: 'error',
      streamId: 'child-job-catalog',
      error: { code: 'gateway/forbidden' },
    });
    await carrier.close();
  } finally {
    stop.abort();
    vi.restoreAllMocks();
  }
});

it('projects native Job rows only for the authorized session with no private spill path', () => {
  const job = {
    id: 'example-job',
    kind: 'bash',
    label: 'Owned command',
    owner: root.nativeSessionId,
    status: 'running',
    startedAt: 1,
    output: { earliest: 0, total: 1, spillPaths: ['/private/log'] },
  };
  const wire = {
    type: 'rows',
    jobs: [
      job,
      { ...job, id: 'global', owner: undefined },
      { ...job, id: 'foreign', owner: foreignId },
    ],
  };
  expect(projectAccountJobRows(wire, root.nativeSessionId)).toEqual({
    type: 'rows',
    jobs: [{ ...job, output: { earliest: 0, total: 1 } }],
  });
  expect(projectAccountJobRows(wire, 'other-empty-session')).toEqual({
    type: 'rows',
    jobs: [],
  });
});
