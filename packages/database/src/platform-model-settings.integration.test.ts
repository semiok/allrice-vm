import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { withFixturePlatformAdministrator } from '../../../scripts/acceptance/runtime/fixture-platform-authority.ts';
import {
  readPlatformModelSettings,
  updatePlatformModelSettings,
  PlatformModelSettingsConflict,
} from './providers/platform-model-settings.ts';
import {
  freezeSessionModelSnapshot,
  listModelPool,
} from './providers/model-pool.ts';
import { getEmployeeWorkspace } from './workspace/service.ts';
import { authenticateSession, createSession } from './identity.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
integration('platform-wide model inheritance', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('refreshes tenant employee details after platform changes without rewriting published versions or Run snapshots', async () => {
    vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
    const f = await createP27CodexWorkerFixture({ allowCiDatabase: true });
    try {
      const task = await f.prepareOrdinaryTask(
        'Synthetic model display regression; no model call.',
      );
      const original = task.binding.executionSnapshot.modelSnapshot!;
      // Workbench reads use a real login, not the Worker's correlation ID.
      const login = await createSession(f.ownerId);
      const context = await authenticateSession(login.token, {
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
      });
      assert.ok(context);
      const before = await getEmployeeWorkspace(context, f.workspaceId);
      expect(before.employeeProfiles.length).toBeGreaterThan(0);
      expect(
        before.employeeProfiles.every(
          (profile) => profile.model.model === original.model,
        ),
      ).toBe(true);
      const settings = await readPlatformModelSettings();
      const nextModel = 'gpt-6.2-sol';
      await withFixturePlatformAdministrator(f.ownerId, async () => {
        const selected = await updatePlatformModelSettings(context, {
          expectedRevision: settings.revision,
          configuration: {
            ...settings.configuration,
            workModel: nextModel,
            reasoningEffort: 'low',
          },
        });
        await updatePlatformModelSettings(context, {
          expectedRevision: selected.revision,
          configuration: { ...selected.configuration, reasoningEffort: 'high' },
        });
      });
      const updated = await readPlatformModelSettings();
      expect(updated).toMatchObject({
        revision: settings.revision + 2,
        configuration: { workModel: nextModel, reasoningEffort: 'high' },
      });
      const [entry] = await f.db`
        select m.display_name,m.default_reasoning_effort from allrice_model_catalog_entries m
        join allrice_model_connections c on c.provider_id=m.provider_id
        where c.id=${updated.configuration.connectionId} and m.model=${nextModel}
      `;
      expect(entry).toEqual({
        display_name: 'GPT-6.2 Sol',
        default_reasoning_effort: 'high',
      });
      const pool = await withFixturePlatformAdministrator(f.ownerId, () =>
        listModelPool(context),
      );
      expect(
        pool.providers.some(
          ({ key }) => key === ACCOUNT_OPENAI_SOL_HIGH.providerKey,
        ),
      ).toBe(false);
      expect(
        pool.connections.some(
          ({ id }) => id === ACCOUNT_OPENAI_SOL_HIGH.connectionId,
        ),
      ).toBe(false);
      expect(pool.models.filter(({ model }) => model === nextModel)).toEqual([
        expect.objectContaining({ displayName: 'GPT-6.2 Sol' }),
      ]);
      const [audit] = await f.db`
        select decision,metadata from allrice_audit_events
        where action='platform_models.update' and actor_id=${f.ownerId}
          and metadata->>'revision'=${String(settings.revision + 2)}
      `;
      expect(audit).toMatchObject({
        decision: 'recorded',
        metadata: {
          revision: settings.revision + 2,
          configuration: { workModel: nextModel, reasoningEffort: 'high' },
        },
      });
      const after = await getEmployeeWorkspace(context, f.workspaceId);
      expect(after.employeeProfiles.map((profile) => profile.model)).toEqual(
        before.employeeProfiles.map(() => ({
          harness: 'dsh',
          provider: 'openai-codex',
          model: nextModel,
          reasoningEffort: 'high',
        })),
      );
      expect(
        after.employees.map((employee) => employee.currentVersion),
      ).toEqual(before.employees.map((employee) => employee.currentVersion));
      const [run] =
        await f.db`select execution_snapshot from allrice_employee_runs where run_id=${task.runId}`;
      expect(run?.execution_snapshot.modelSnapshot).toEqual(original);
    } finally {
      await f.close();
    }
  }, 40_000);
  it('sets GPT-6.1 Sol once while retaining reasoning, images, connection and timeout', async () => {
    const f = await createRuntimeFixtureDatabase();
    try {
      const migration = await readFile(
        new URL('../migrations/0122_gpt61_sol_default.sql', import.meta.url),
        'utf8',
      );
      const [initial] =
        await f.db`select configuration from allrice_platform_model_settings where singleton`;
      assert.ok(initial);
      const original = {
        ...initial.configuration,
        workModel: 'gpt-6-sol',
        reasoningEffort: 'low',
        imageModel: 'auto',
        imagesEnabled: true,
        timeoutMs: 600_000,
      };
      await f.db`update allrice_platform_model_settings set configuration=${f.db.json(original)},revision=10 where singleton`;
      await f.db.unsafe(migration);
      await f.db.unsafe(migration);
      const [next] =
        await f.db`select revision,configuration from allrice_platform_model_settings where singleton`;
      expect(next).toMatchObject({
        revision: 11,
        configuration: { ...original, workModel: 'gpt-6.1-sol' },
      });
      const catalog = await f.db`
        select m.model,m.display_name,m.context_window_tokens,m.input_modalities,m.reasoning_efforts
        from allrice_model_catalog_entries m join allrice_model_providers p on p.id=m.provider_id
        where m.model='gpt-6.1-sol' and p.provider_key='codex'`;
      expect(catalog).toEqual([
        {
          model: 'gpt-6.1-sol',
          display_name: 'GPT-6.1 Sol',
          context_window_tokens: 272000,
          input_modalities: ['text', 'image'],
          reasoning_efforts: ['low', 'medium', 'high', 'xhigh'],
        },
      ]);
    } finally {
      await f.close();
    }
  }, 40_000);
  it('migrates only retired defaults to Luna/xhigh and preserves other configuration', async () => {
    const f = await createRuntimeFixtureDatabase();
    try {
      const migration = await readFile(
        new URL('../migrations/0119_gpt6_platform_models.sql', import.meta.url),
        'utf8',
      );
      const [initial] =
        await f.db`select revision,configuration from allrice_platform_model_settings where singleton`;
      assert.ok(initial);
      expect(initial.configuration).toMatchObject({
        workModel: 'gpt-6.1-sol',
        reasoningEffort: 'xhigh',
      });
      for (const workModel of [
        'gpt-5.6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
        'gpt-5.3-codex-spark',
      ]) {
        const original = {
          ...initial.configuration,
          workModel,
          reasoningEffort: 'low',
          imageModel: 'auto',
          imagesEnabled: true,
          timeoutMs: 600_000,
        };
        await f.db`update allrice_platform_model_settings set configuration=${f.db.json(original)},revision=10 where singleton`;
        await f.db.unsafe(migration);
        const [next] =
          await f.db`select revision,configuration from allrice_platform_model_settings where singleton`;
        assert.ok(next);
        const preserved = workModel === 'gpt-5.3-codex-spark';
        expect(next.configuration).toEqual(
          preserved
            ? original
            : {
                ...original,
                workModel: 'gpt-6-luna',
                reasoningEffort: 'xhigh',
              },
        );
        expect(next.revision).toBe(preserved ? 10 : 11);
        await f.db.unsafe(migration);
        expect(
          (
            await f.db`select revision from allrice_platform_model_settings where singleton`
          )[0]?.revision,
        ).toBe(next.revision);
      }
    } finally {
      await f.close();
    }
  }, 40_000);
  it('freezes each Run, updates old sessions for the next Run, rejects stale/non-admin writes', async () => {
    vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
    const f = await createP27CodexWorkerFixture({ allowCiDatabase: true });
    try {
      const task = await f.prepareOrdinaryTask(
        'Synthetic configuration test; no model call.',
      );
      const original = task.binding.executionSnapshot.modelSnapshot!;
      const settings = await readPlatformModelSettings();
      expect(original.platformSettings?.revision).toBe(settings.revision);
      const nextModel =
        settings.configuration.workModel === 'gpt-6.1-sol'
          ? 'gpt-6-luna'
          : 'gpt-6.1-sol';
      const update = {
        expectedRevision: settings.revision,
        configuration: {
          ...settings.configuration,
          workModel: nextModel,
          imagesEnabled: true,
        },
      };
      await expect(
        updatePlatformModelSettings(f.context, update),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await withFixturePlatformAdministrator(f.ownerId, async () => {
        const next = await updatePlatformModelSettings(f.context, update);
        expect(next.revision).toBe(settings.revision + 1);
        await expect(
          updatePlatformModelSettings(f.context, update),
        ).rejects.toBeInstanceOf(PlatformModelSettingsConflict);
        await expect(
          updatePlatformModelSettings(f.context, {
            expectedRevision: next.revision,
            configuration: {
              ...next.configuration,
              workModel: 'unsupported-model',
            },
          }),
        ).rejects.toThrow();
      });
      const next = await freezeSessionModelSnapshot({
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        sessionId: task.sessionId,
      });
      expect(next).toMatchObject({
        model: nextModel,
        provider: 'openai-codex',
        fallbackPolicy: 'disabled',
        resolvedFallbacks: [],
      });
      expect(next.platformSettings?.configuration.imagesEnabled).toBe(true);
      expect(original.model).toBe(settings.configuration.workModel);
      expect(next.model).not.toBe(original.model);
      expect(original.platformSettings?.configuration.imagesEnabled).toBe(
        false,
      );
      const [bound] = await f.db<
        { execution_snapshot: { modelSnapshot: unknown } }[]
      >`select execution_snapshot from allrice_employee_runs where run_id=${task.runId}`;
      expect(bound?.execution_snapshot.modelSnapshot).toEqual(original);
    } finally {
      await f.close();
    }
  }, 40_000);
});
