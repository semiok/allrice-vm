import { describe, expect, it } from 'vitest';
import type { DEntryAccountDirectory } from '@allrice/contracts';
import {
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
