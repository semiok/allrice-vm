import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  type RequestContext,
} from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import * as database from './core/client.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
integration('platform-wide model inheritance', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('projects only the original 0031 placeholder connections from deployment credential evidence', async () => {
    const fixture = await createRuntimeFixtureDatabase();
    const connection = vi
      .spyOn(database, 'getDatabase')
      .mockReturnValue(fixture.db);
    const directory = await mkdtemp(join(tmpdir(), 'allrice-model-pool-'));
    const credentialFile = join(directory, 'credentials.json');
    const user = randomUUID();
    const organization = randomUUID();
    const otherOrganization = randomUUID();
    const context: RequestContext = {
      actor: { type: 'user', id: user },
      organizationId: organization,
      workspaceId: null,
      sessionId: randomUUID(),
      requestId: randomUUID(),
      authenticatedAt: new Date().toISOString(),
      memberships: [],
    };
    const minimaxProvider = '51000000-0000-4000-8000-000000000002';
    const deepseekProvider = '51000000-0000-4000-8000-000000000003';
    const minimaxSeed = '52000000-0000-4000-8000-000000000002';
    const deepseekSeed = '52000000-0000-4000-8000-000000000003';
    const codexSeed = '52000000-0000-4000-8000-000000000001';
    const custom = randomUUID();
    const foreign = randomUUID();
    const readPool = () =>
      withFixturePlatformAdministrator(user, () => listModelPool(context));
    try {
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', 'admin@example.test');
      vi.stubEnv('ALLRICE_DSH_CREDENTIALS_JSON', undefined);
      vi.stubEnv('ALLRICE_DSH_CREDENTIALS_FILE', undefined);
      await fixture.db`
        insert into allrice_users (id,email,display_name,password_hash)
        values (${user}, ${user + '@example.test'}, 'Model pool fixture', 'not-login')
      `;
      await expect(listModelPool(context)).rejects.toMatchObject({
        code: 'authorization_denied',
      });

      const unobserved = await readPool();
      expect(unobserved.connections).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: minimaxSeed, status: 'degraded' }),
          expect.objectContaining({ id: deepseekSeed, status: 'degraded' }),
        ]),
      );
      const codex = unobserved.connections.find(({ id }) => id === codexSeed);
      expect(codex).toBeDefined();

      vi.stubEnv('ALLRICE_DSH_CREDENTIALS_FILE', credentialFile);
      expect(await readPool()).toEqual(unobserved);
      await writeFile(credentialFile, '{', { mode: 0o600 });
      expect(await readPool()).toEqual(unobserved);
      await writeFile(credentialFile, '{}');
      await chmod(credentialFile, 0o644);
      expect(await readPool()).toEqual(unobserved);
      await chmod(credentialFile, 0o600);
      for (const apiKey of ['  ', 'synthetic\nkey']) {
        vi.stubEnv(
          'ALLRICE_DSH_CREDENTIALS_JSON',
          JSON.stringify({
            'deployment:minimax-default': { scope: 'deployment', apiKey },
            'deployment:deepseek-default': { scope: 'deployment', apiKey },
          }),
        );
        expect(await readPool()).toEqual(unobserved);
      }
      vi.stubEnv('ALLRICE_DSH_CREDENTIALS_JSON', undefined);
      const empty = await readPool();
      expect(
        empty.connections.some(
          ({ id }) => id === minimaxSeed || id === deepseekSeed,
        ),
      ).toBe(false);
      expect(
        empty.providers.some(
          ({ id }) => id === minimaxProvider || id === deepseekProvider,
        ),
      ).toBe(false);
      expect(
        empty.models.some(
          ({ providerId }) =>
            providerId === minimaxProvider || providerId === deepseekProvider,
        ),
      ).toBe(false);
      expect(empty.connections.find(({ id }) => id === codexSeed)).toEqual(
        codex,
      );
      expect(empty.defaultSelection).toEqual(unobserved.defaultSelection);

      await fixture.db`
        insert into allrice_organizations (id,slug,name)
        values (${organization}, ${organization}, 'Model pool fixture'),
          (${otherOrganization}, ${otherOrganization}, 'Other organization')
      `;
      await fixture.db`
        insert into allrice_model_connections
          (id,provider_id,scope,organization_id,name,credential_reference,status,stability,priority)
        values (${custom},${minimaxProvider},'platform',null,'Custom','deployment:minimax-default','ready','production',20),
          (${foreign},${deepseekProvider},'organization',${otherOrganization},'Other tenant','deployment:deepseek-default','ready','production',30)
      `;
      const partial = await readPool();
      expect(partial.connections).toContainEqual(
        expect.objectContaining({ id: custom, status: 'ready' }),
      );
      expect(
        partial.connections.some(
          ({ id }) =>
            id === foreign || id === minimaxSeed || id === deepseekSeed,
        ),
      ).toBe(false);
      expect(partial.providers).toContainEqual(
        expect.objectContaining({ id: minimaxProvider }),
      );
      expect(partial.models).toContainEqual(
        expect.objectContaining({ providerId: minimaxProvider }),
      );
      expect(partial.providers.some(({ id }) => id === deepseekProvider)).toBe(
        false,
      );

      vi.stubEnv(
        'ALLRICE_DSH_CREDENTIALS_JSON',
        JSON.stringify({
          'deployment:minimax-default': {
            scope: 'deployment',
            apiKey: 'synthetic-minimax-key',
          },
          'deployment:deepseek-default': {
            scope: 'deployment',
            apiKey: 'synthetic-deepseek-key',
          },
        }),
      );
      const configured = await readPool();
      expect(configured.connections).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: minimaxSeed, status: 'ready' }),
          expect.objectContaining({ id: deepseekSeed, status: 'degraded' }),
        ]),
      );
      expect(JSON.stringify(configured)).not.toContain('synthetic-minimax-key');
      expect(JSON.stringify(configured)).not.toContain(
        'synthetic-deepseek-key',
      );
      const [seed] = await fixture.db`
        select status,credential_reference from allrice_model_connections where id=${minimaxSeed}
      `;
      expect(seed).toEqual({
        status: 'ready',
        credential_reference: 'deployment:minimax-default',
      });
    } finally {
      connection.mockRestore();
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  }, 40_000);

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
