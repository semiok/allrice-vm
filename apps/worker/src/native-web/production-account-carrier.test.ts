import { describe, expect, it, vi } from 'vitest';
import type { DEntryAccountDirectory } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import {
  authorizeAccountNativeRpc,
  projectAccountCatalog,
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

describe('account browser model controls', () => {
  const signal = new AbortController().signal;
  const authorize = () =>
    vi.fn(async (id: string) => {
      if (id === foreignId) throw new DataAccessError('authorization_denied');
      return {
        nativeSessionId: id,
        rootNativeSessionId: root.nativeSessionId,
        parentNativeSessionId:
          id === root.nativeSessionId ? null : root.nativeSessionId,
        bindingRef: 'current-root',
      };
    });
  const modelSelection = (sessionId: string) => ({
    args: {
      request: { sessionId, provider: 'openai-codex', model: 'gpt-6.2-sol' },
    },
  });

  it('admits only rc.2 zero-argument reads of the model catalog', () => {
    const lookup = authorize();
    expect(
      authorizeAccountNativeRpc(
        lookup,
        'session/modelCatalog',
        { args: {} },
        signal,
      ),
    ).toBeUndefined();
    expect(() =>
      authorizeAccountNativeRpc(
        lookup,
        'session/modelCatalog',
        modelSelection(foreignId),
        signal,
      ),
    ).toThrow();
    expect(() =>
      authorizeAccountNativeRpc(lookup, 'settings/write', { args: {} }, signal),
    ).toThrow();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('requires write authority for the exact root before forwarding model selection', async () => {
    const lookup = authorize();
    const payload = modelSelection(root.nativeSessionId);
    await expect(
      authorizeAccountNativeRpc(lookup, 'session/selectModel', payload, signal),
    ).resolves.toMatchObject({ effect: 'write', payload });
    for (const id of [foreignId, 'child']) {
      await expect(
        authorizeAccountNativeRpc(
          lookup,
          'session/selectModel',
          modelSelection(id),
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    }
    expect(lookup.mock.calls).toEqual(
      [root.nativeSessionId, foreignId, 'child'].map((id) => [
        id,
        'write',
        signal,
      ]),
    );
  });
});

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
