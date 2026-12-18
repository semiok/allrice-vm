import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  TeamTaskPluginChangeSchema,
  TeamTaskPluginViewSchema,
} from '@allrice/contracts/team-task-plugin';
import * as database from './core/client.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';
import { createEmployeeInstance } from './employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  revokeSession,
} from './identity.ts';
import {
  dEntryAuthorityChannel,
  dEntryTeamTaskPluginChange,
} from './d-entry-authority-channel.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import {
  readTeamTaskPluginGrant,
  TeamTaskPluginConflict,
} from './team-task-plugin.ts';
import {
  changeTeamTaskPlugin,
  readTeamTaskPlugin,
} from './team-task-plugin.fixture.ts';

it('decodes the complete Team Task roster after more than one grant batch', () => {
  const enabledEmployeeIds = Array.from({ length: 101 }, () => randomUUID());
  const view = { revision: 3, installed: true, enabledEmployeeIds };
  expect(TeamTaskPluginViewSchema.parse(view)).toEqual(view);
  expect(
    TeamTaskPluginChangeSchema.safeParse({
      revision: 0,
      operation: 'install',
      employeeIds: enabledEmployeeIds,
    }).success,
  ).toBe(false);
});

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'installs Team Task once, isolates employee grants, and revokes them on disable or uninstall',
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const client = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    try {
      const owner = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: 'team-task-plugin',
          organizationName: 'Team Task fixture',
          workspaceSlug: 'workspace',
          workspaceName: 'Workspace',
          email: 'team-plugin@example.invalid',
          displayName: 'Team Task owner',
          role: 'member',
        },
        db,
      );
      const { organizationId, workspaceId, user } = owner;
      const account = { personId: user.id, organizationId };
      await db`insert into allrice_settings(scope_type,key,value)
        values('system','d_entry_rollout_policy',${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [account],
        })})`;
      const { token } = await createSession(user.id);
      const context = await authenticateSession(token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('Fixture login is unavailable');
      const signal = new AbortController().signal;
      async function employee(name: string) {
        const instance = await createEmployeeInstance(context!, {
          workspaceId,
          expectedOwnerId: user.id,
          requestId: randomUUID(),
          profile: { name },
        });
        return requireEmployeePanelsAccess(context!, {
          workspaceId,
          employeeInstanceId: instance.id,
        });
      }
      const a = await employee('产品策划');
      const b = await employee('品牌编辑');
      const grant = (employee: typeof a) =>
        db.begin((tx) => readTeamTaskPluginGrant(tx, employee));

      expect(await readTeamTaskPlugin(context, a)).toEqual({
        installed: false,
        revision: 0,
        enabledEmployeeIds: [],
      });
      const attempts = await Promise.allSettled([
        changeTeamTaskPlugin(
          context,
          a,
          {
            operation: 'install',
            revision: 0,
            employeeIds: [],
          },
          signal,
        ),
        changeTeamTaskPlugin(
          context,
          b,
          {
            operation: 'install',
            revision: 0,
            employeeIds: [],
          },
          signal,
        ),
      ]);
      expect(
        attempts.filter(({ status }) => status === 'fulfilled'),
      ).toHaveLength(1);
      expect(
        attempts.find((attempt) => attempt.status === 'rejected'),
      ).toMatchObject({
        reason: expect.any(TeamTaskPluginConflict),
      });
      expect(await readTeamTaskPlugin(context, b)).toEqual({
        installed: true,
        revision: 1,
        enabledEmployeeIds: [],
      });
      expect(await grant(a)).toBeNull();
      expect(await grant(b)).toBeNull();

      await expect(
        changeTeamTaskPlugin(
          context,
          a,
          {
            operation: 'configure',
            revision: 1,
            employeeChanges: [{ employeeId: randomUUID(), enabled: true }],
          },
          signal,
        ),
      ).rejects.toThrow();
      await changeTeamTaskPlugin(
        context,
        a,
        {
          operation: 'configure',
          revision: 1,
          employeeChanges: [
            { employeeId: a.employeeInstanceId.toUpperCase(), enabled: true },
          ],
        },
        signal,
      );
      const original = await grant(a);
      expect(original).toBeTruthy();
      expect(await grant(b)).toBeNull();
      expect(await grant({ ...a, organizationId: randomUUID() })).toBeNull();
      expect(await grant({ ...a, personId: randomUUID() })).toBeNull();
      expect(await grant({ ...a, workspaceId: randomUUID() })).toBeNull();

      await changeTeamTaskPlugin(
        context,
        b,
        {
          operation: 'configure',
          revision: 2,
          employeeChanges: [
            { employeeId: b.employeeInstanceId, enabled: true },
          ],
        },
        signal,
      );
      expect(await grant(a)).toBe(original);
      const bEpoch = await grant(b);
      expect(bEpoch).toBeTruthy();
      const changes: unknown[] = [];
      const watch = await db.listen(dEntryAuthorityChannel, (payload) => {
        const change = JSON.parse(payload);
        if (
          change.table === dEntryTeamTaskPluginChange &&
          change.personId === user.id
        )
          changes.push(change);
      });
      await changeTeamTaskPlugin(
        context,
        a,
        {
          operation: 'configure',
          revision: 3,
          employeeChanges: [
            { employeeId: a.employeeInstanceId, enabled: false },
          ],
        },
        signal,
      );
      await expect(
        changeTeamTaskPlugin(
          context,
          a,
          {
            operation: 'configure',
            revision: 3,
            employeeChanges: [
              { employeeId: a.employeeInstanceId, enabled: true },
            ],
          },
          signal,
        ),
      ).rejects.toBeInstanceOf(TeamTaskPluginConflict);
      await vi.waitFor(() =>
        expect(changes).toContainEqual(
          expect.objectContaining({
            personId: user.id,
            organizationId,
            table: dEntryTeamTaskPluginChange,
          }),
        ),
      );
      await watch.unlisten();
      expect(await grant(a)).toBeNull();
      expect(await grant(b)).toBe(bEpoch);
      await changeTeamTaskPlugin(
        context,
        b,
        {
          operation: 'uninstall',
          revision: 4,
        },
        signal,
      );
      expect(await grant(b)).toBeNull();
      await changeTeamTaskPlugin(
        context,
        a,
        {
          operation: 'install',
          revision: 5,
          employeeIds: [a.employeeInstanceId],
        },
        signal,
      );
      const reinstalled = await grant(a);
      expect(reinstalled).toBeTruthy();
      expect(reinstalled).not.toEqual(original);
      await revokeSession(token);
      await expect(
        changeTeamTaskPlugin(
          context,
          a,
          {
            operation: 'uninstall',
            revision: 6,
          },
          signal,
        ),
      ).rejects.toThrow('authorization_denied');
    } finally {
      client.mockRestore();
      await fixture.close();
    }
  },
  120_000,
);
