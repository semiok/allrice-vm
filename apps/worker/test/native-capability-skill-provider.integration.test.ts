import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
  MATERIALS_SCIENCE_PACK_VERSION,
  PersonalSkillConfirmResponseSchema,
  PersonalSkillRemoveResponseSchema,
  type PersonalSkillDefinition,
  type RequestContext,
} from '@allrice/contracts';
import {
  createBuiltinSkillSourcesPort,
  createDedicatedDatabase,
  createPostgresPersonalSkillPackageSource,
  requireEmployeePanelsAccess,
  requireDEntryNativeIdentity,
  closeDEntryAuthorityFeeds,
  runtimePolicyDigest,
} from '@allrice/database';
import { createFileArchive } from '@allrice/file-archives';
import { Context } from '@deepseek-ai/cordis';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { nativeWebSkillSource } from '../src/native-web/skill-source.js';
import { matchesSkillDispatchFence } from '../src/native-web/skill-dispatch-fence.js';
import {
  closeServer,
  deferred,
  FixtureStore,
  listen,
  modelBinding,
} from '../../../packages/model-gateway/src/gateway.fixture.ts';
import { createOwnedModelTransport } from '../../../packages/model-gateway/src/owned-transport.ts';
import {
  createMeteredTransport,
  installScopedFetch,
} from '../../../packages/model-gateway/src/transport.ts';
import { setupNativeWebFixture } from '../src/native-web/owner.native.fixture.js';
import { EventEmitter, once } from 'node:events';
import { rm } from 'node:fs/promises';
import type * as DatabaseClient from '../../../packages/database/src/core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../packages/database/src/runtime.fixture.ts';
import { createEmployeeAdministrationFixture } from '../../../packages/database/src/employee-administration.fixture.ts';
import {
  authenticateSession,
  createSession,
} from '../../../packages/database/src/identity.ts';
import {
  createChatSession,
  getEmployeeWorkspace,
} from '../../../packages/database/src/workspace/service.ts';
import { createEmployeeInstance } from '../../../packages/database/src/employees/employee-instances.ts';
import { withLegacy3xRolloutPolicy } from '../../../packages/database/src/d-entry-release-policy.fixture.ts';
import {
  registerNativeCapabilitySkillProvider,
  type NativeCapabilitySkillConfiguration,
} from '../src/native-capability-skill-provider.js';

const client: {
  db?: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'];
  context?: RequestContext;
} = vi.hoisted(() => ({}));
vi.mock('../../../packages/database/src/core/client.ts', async (original) => ({
  ...(await original<typeof DatabaseClient>()),
  getDatabase: () => {
    if (!client.db) throw Error('isolated native Skill database required');
    return client.db;
  },
}));
vi.mock('../../web/lib/storage/runtime', () => ({
  getStorageAdapter: () => {
    if (!client.db) throw Error('isolated native Skill database required');
    return runtimeFixtureStorage(client.db);
  },
}));
vi.mock('../../web/lib/identity/session', () => ({
  getRequestContext: async () => client.context ?? null,
}));
const nativeSkillCli =
  process.env.ALLRICE_NATIVE_WEB_TEST_CLI ??
  (process.env.ALLRICE_RUN_NATIVE_SKILL_CLI === '1'
    ? 'packages/dsh-web-composition/node_modules/@deepseek-ai/dsh/lib/bin.js'
    : undefined);
const hash = (text: string) =>
  'sha256:' + createHash('sha256').update(text).digest('hex');
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'real PG sources and real DSH registry; no production Guest configuration is mounted',
  () => {
    let f: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let host: Awaited<ReturnType<typeof setup>>;
    const contexts: Context[] = [];
    async function setup(
      prepare?: (
        publication: Awaited<
          ReturnType<typeof createEmployeeAdministrationFixture>
        >,
      ) => Promise<void>,
    ) {
      const publication = await createEmployeeAdministrationFixture(f.db);
      await prepare?.(publication);
      // Existing synthetic publication fixture; no provider/model/VM invocation.
      await publication.preview();
      expect((await publication.publish()).valid).toBe(true);
      const context = (await authenticateSession(
        (await createSession(publication.ownerId)).token,
        {
          organizationId: publication.organizationId,
          workspaceId: publication.workspaceId,
        },
      ))!;
      const assignment = (
        await getEmployeeWorkspace(context, publication.workspaceId)
      ).employees.find(
        (item) => item.employeeKey === publication.definition.key,
      )!;
      const instance = await withLegacy3xRolloutPolicy(f.db, () =>
        createEmployeeInstance(context, {
          workspaceId: publication.workspaceId,
          assignmentId: assignment.id,
          requestId: randomUUID(),
          profile: { name: 'Native Skill fixture' },
        }),
      );
      return {
        context,
        scope: {
          workspaceId: publication.workspaceId,
          instanceId: instance.id,
        },
        requireCurrent: vi.fn(async (signal: AbortSignal) =>
          signal.throwIfAborted(),
        ),
      };
    }
    beforeAll(async () => {
      f = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      client.db = f.db;
      host = await setup();
    }, 120000);
    beforeEach(async () => {
      host.requireCurrent
        .mockReset()
        .mockImplementation(async (signal) => signal.throwIfAborted());
      await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1
      where organization_id=${host.context.organizationId} and owner_id=${host.context.actor.id}`;
    });
    afterEach(async () => {
      client.context = undefined;
      for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
    });
    afterAll(async () => {
      try {
        if (f)
          expect(await f.close()).toMatchObject({
            databaseClosed: true,
            adminClosed: true,
            schemaRemoved: true,
            storageRemoved: true,
          });
      } finally {
        client.db = undefined;
      }
    });
    async function install(userInvocable = false) {
      const installationId = randomUUID(),
        versionId = randomUUID();
      const definition: PersonalSkillDefinition = {
        name: 'weekly-' + installationId,
        description: 'Use my installed weekly Skill.',
        content: '# 周报\n精确保留本人正文。\n',
        checksum: hash('# 周报\n精确保留本人正文。\n'),
        invocation: { modelInvocable: true, userInvocable },
        whenToUse: 'When summarizing a week.',
        metadata: { displayName: '周报' },
      };
      const source = {
        kind: 'attachment',
        objectId: randomUUID(),
        fileName: 'SKILL.md',
        originalChecksum: definition.checksum,
        byteLength: Buffer.byteLength(definition.content),
      };
      await f.db.begin(async (tx) => {
        await tx`insert into allrice_personal_skill_installations(id,organization_id,owner_id,name,state,current_version_id)
        values(${installationId},${host.context.organizationId},${host.context.actor.id},${definition.name},'installed',${versionId})`;
        await tx`insert into allrice_personal_skill_versions(id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum)
        values(${versionId},${host.context.organizationId},${host.context.actor.id},${installationId},1,${tx.json(source)},${definition.content},${tx.json(definition)},${runtimePolicyDigest(definition)})`;
        await tx`insert into allrice_personal_skill_bindings(organization_id,workspace_id,owner_id,instance_id,installation_id,enabled)
        values(${host.context.organizationId},${host.scope.workspaceId},${host.context.actor.id},${host.scope.instanceId},${installationId},true)`;
      });
      return { installationId, versionId, definition, source };
    }
    async function mount() {
      const ctx = new Context();
      contexts.push(ctx);
      await ctx.plugin(SkillRegistry);
      const builtin = createBuiltinSkillSourcesPort();
      const catalog = await builtin.listSources(new AbortController().signal);
      const web = catalog.sources.find((item) => item.name === 'web-research')!;
      let configuration: NativeCapabilitySkillConfiguration = {
        builtinSkills: [web.selector],
        personalSkills: true,
      };
      const personal = createPostgresPersonalSkillPackageSource(f.db, host);
      const readConfiguration = vi.fn(async (signal: AbortSignal) => {
        signal.throwIfAborted();
        return configuration;
      });
      let mounted!: ReturnType<typeof registerNativeCapabilitySkillProvider>;
      await ctx.inject(['skills'], (target) => {
        mounted = registerNativeCapabilitySkillProvider(target, {
          builtin,
          personal,
          requireCurrent: host.requireCurrent,
          readConfiguration,
        });
      });
      return {
        ctx,
        mounted,
        personal,
        web,
        builtin,
        readConfiguration,
        configure(value: NativeCapabilitySkillConfiguration) {
          configuration = value;
        },
      };
    }

    async function enableNative(context: RequestContext) {
      await f.db`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_rollout_policy',${f.db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [
            {
              organizationId: context.organizationId,
              personId: context.actor.id,
            },
          ],
        })})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
    }

    async function prepareProduction() {
      const { context } = host;
      await enableNative(context);
      const instance = await createEmployeeInstance(context, {
        workspaceId: host.scope.workspaceId,
        expectedOwnerId: context.actor.id,
        requestId: randomUUID(),
        profile: { name: 'Other Skill fixture' },
      });
      const identity = await requireDEntryNativeIdentity(context, {
        workspaceId: host.scope.workspaceId,
        employeeInstanceId: host.scope.instanceId,
      });
      const otherIdentity = await requireDEntryNativeIdentity(context, {
        workspaceId: host.scope.workspaceId,
        employeeInstanceId: instance.id,
      });
      const installed = await install(true);
      return { context, identity, otherIdentity, installed };
    }

    it('requires the reviewed file pin as well as a real published employee binding', async () => {
      const signal = AbortSignal.timeout(20_000);
      const builtin = createBuiltinSkillSourcesPort();
      const { sources } = await builtin.listSources(signal);
      const descriptor = sources.find(
        ({ name }) => name === 'employee-customization',
      )!;
      const { content } = await builtin.readPackage(
        descriptor.selector,
        signal,
      );
      async function publish(id: string, name: string) {
        const { context, scope } = await setup(
          async ({ definition, revisionId }) => {
            const source = descriptor;
            await f.db`insert into allrice_platform_dsh_skills
            (id,name,description,content,checksum,source_ref,version,license,review_status,
             reviewed_by_label,reviewed_at,model_invocable,user_invocable)
            values(${id},${name},${source.description},${content},${source.selector.contentChecksum},
             ${source.sourceRef},${source.selector.version},${source.license},'reviewed',
             ${source.reviewedByLabel},clock_timestamp(),${source.modelInvocable},${source.userInvocable})`;
            definition.capabilities.nativeSkillIds = [id];
            await f.db`update allrice_platform_employee_revisions
            set definition=${f.db.json(definition)},checksum=${hash(JSON.stringify(definition))}
            where id=${revisionId}`;
          },
        );
        await enableNative(context);
        const identity = await requireDEntryNativeIdentity(context, {
          workspaceId: scope.workspaceId,
          employeeInstanceId: scope.instanceId,
        });
        return nativeWebSkillSource(
          context,
          { scopeId: randomUUID(), identity, access: 'page' },
          {
            organizationId: identity.organizationId,
            personId: identity.personId,
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
          },
          { assertCurrentBinding: async () => {} },
        )!;
      }
      const current = await publish(descriptor.selector.id, descriptor.name);
      const result = await current.read({ kind: 'list' }, signal);
      expect(result).toMatchObject({
        kind: 'catalog',
        entries: [{ name: descriptor.name }],
      });
      if (result.kind !== 'catalog') throw Error('Missing reviewed Skill');
      const { name, revision } = result.entries[0]!;
      expect(
        await current.read({ kind: 'body', name, revision }, signal),
      ).toEqual({ kind: 'body', content });
      // Sync does not delete unmanaged rows. An enabled row with the same
      // source bytes and a real grant remains invisible without its file pin.
      const unlisted = await publish(randomUUID(), 'retired-fixture-skill');
      expect(await unlisted.read({ kind: 'list' }, signal)).toEqual({
        kind: 'catalog',
        entries: [],
      });
    }, 30_000);

    it('rechecks production Skill reads against the exact login, employee, organization and VM lease', async () => {
      const { context, identity, otherIdentity, installed } =
        await prepareProduction();
      const signal = AbortSignal.timeout(20_000);
      const binding = {
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        organizationId: identity.organizationId,
        personId: identity.personId,
      };
      function scope(expected: typeof identity) {
        return {
          scopeId: randomUUID(),
          identity: expected,
          access: 'page' as const,
        };
      }
      const vm = { assertCurrentBinding: vi.fn(async () => {}) };
      const first = nativeWebSkillSource(
        context,
        scope(identity),
        binding,
        vm,
      )!;
      const second = nativeWebSkillSource(
        context,
        scope(otherIdentity),
        binding,
        vm,
      )!;
      const catalog = await first.read({ kind: 'list' }, signal);
      expect(catalog).toEqual({
        kind: 'catalog',
        entries: [expect.objectContaining({ name: installed.definition.name })],
      });
      if (catalog.kind !== 'catalog') throw Error('Missing Skill catalog');
      const body = {
        kind: 'body' as const,
        name: catalog.entries[0]!.name,
        revision: catalog.entries[0]!.revision,
      };
      expect(await first.read(body, signal)).toEqual({
        kind: 'body',
        content: installed.definition.content,
      });
      expect(await second.read({ kind: 'list' }, signal)).toEqual({
        kind: 'catalog',
        entries: [],
      });
      expect(await second.read(body, signal)).toEqual({ kind: 'unavailable' });
      expect(
        nativeWebSkillSource(
          { ...context, organizationId: randomUUID() },
          scope(identity),
          binding,
          vm,
        ),
      ).toBeUndefined();
      const otherLogin = nativeWebSkillSource(
        { ...context, sessionId: randomUUID() },
        scope(identity),
        binding,
        vm,
      )!;
      await expect(otherLogin.read(body, signal)).rejects.toBeDefined();
      vm.assertCurrentBinding.mockRejectedValueOnce(Error('old epoch'));
      await expect(first.read(body, signal)).rejects.toThrow('old epoch');

      vm.assertCurrentBinding
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error('VM lease changed before delivery'));
      await expect(first.read(body, signal)).rejects.toThrow(
        'VM lease changed before delivery',
      );

      let memberships: { id: string }[] = [];
      vm.assertCurrentBinding
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          memberships = await f.db<{ id: string }[]>`update allrice_memberships
            set active=false
            where organization_id=${identity.organizationId} and user_id=${identity.personId}
              and (workspace_id is null or workspace_id=${identity.workspaceId})
              and active and role in ('admin','member')
            returning id`;
        });
      try {
        await expect(first.read(body, signal)).rejects.toMatchObject({
          reason: 'scope_lost',
        });
        expect(memberships.length).toBeGreaterThan(0);
      } finally {
        await f.db`update allrice_memberships set active=true
          where id=any(${memberships.map(({ id }) => id)}::uuid[])`;
      }

      // Commit withdrawal while the last VM proof is held after the snapshot.
      // The exact immutable body must stay behind the final SQL comparison.
      const verifying = deferred();
      const continueVerification = deferred();
      vm.assertCurrentBinding
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          verifying.resolve();
          await continueVerification.promise;
        });
      const pending = first.read(body, signal);
      try {
        await Promise.race([
          verifying.promise,
          pending.then(() => {
            throw Error('Missing final VM proof');
          }),
        ]);
        await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1
          where installation_id=${installed.installationId}`;
      } finally {
        continueVerification.resolve();
      }
      await expect(pending).rejects.toMatchObject({
        reason: 'revision_changed',
      });
      expect(await first.read(body, signal)).toEqual({ kind: 'unavailable' });
    }, 28_000);

    it.each([
      'current',
      'withdrawn',
      'version changed',
      'first pack withdrawal',
    ] as const)(
      'guards actual provider writes after catalog verification (%s)',
      async (state) => {
        const { context, identity, installed } = await prepareProduction();
        const signal = AbortSignal.timeout(15_000);
        const materialPack = state === 'first pack withdrawal';
        if (materialPack) {
          await f.db`insert into allrice_organization_industry_packs
            (organization_id,pack_id,pack_version,release_digest,enabled,memory_tier_mib,revision,updated_by,reason)
            values (${identity.organizationId}, ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION}, ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},
              true,4096,1,${identity.personId},'first opt-out fixture')`;
          onTestFinished(async () => {
            await f.db.begin(async (tx) => {
              await tx`delete from allrice_employee_module_bindings
                where instance_id=${identity.employeeInstanceId} and module_id=${MATERIALS_SCIENCE_PACK_ID}`;
              await tx`delete from allrice_organization_industry_packs
                where organization_id=${identity.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
            });
          });
        }
        const source = nativeWebSkillSource(
          context,
          { scopeId: randomUUID(), identity, access: 'page' },
          {
            organizationId: identity.organizationId,
            personId: identity.personId,
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
          },
          { assertCurrentBinding: async () => {} },
          materialPack ? true : undefined,
        )!;
        const catalog = await source.read(
          { kind: 'list', history: true },
          signal,
        );
        if (catalog.kind !== 'catalog' || !catalog.fence)
          throw Error('Missing Skill authorization snapshot');
        const expected = catalog.fence + (materialPack ? ':pack' : '');
        const packSkill = catalog.entries.find(
          ({ materialPack }) => materialPack,
        );
        if (materialPack) expect(packSkill).toBeDefined();
        const bodyForProvider = packSkill
          ? await source.read(
              {
                kind: 'body',
                name: packSkill.name,
                revision: packSkill.revision,
              },
              signal,
            )
          : { kind: 'body' as const, content: installed.definition.content };
        if (bodyForProvider.kind !== 'body')
          throw Error('Missing confirmed body');

        const requests: string[] = [];
        const upstream = createServer(async (request, response) => {
          let body = '';
          for await (const bytes of request) body += String(bytes);
          requests.push(body);
          response.end('ok');
        });
        const endpoint = await listen(upstream);
        const normalized = createOwnedModelTransport(
          'skill-fence-provider-test',
          1,
        );
        const release = installScopedFetch();
        const staged = deferred(),
          resume = deferred();
        const store = new FixtureStore();
        const transport = createMeteredTransport({
          binding: modelBinding(),
          callId: randomUUID(),
          ownerId: 'skill-fence-fixture',
          store,
          signal,
          provider: {
            classify: () => ({
              kind: 'model',
              protocol: 'openai-chat-completions',
            }),
            async *stream() {},
            requireTransportProof: true,
            fetchOwned: (...args) => normalized.fetchOwned(...args),
          },
          async assertCurrent() {},
          async activate() {},
          async withFirstWritePreparation(active, send) {
            staged.resolve();
            await resume.promise;
            active.throwIfAborted();
            return send();
          },
          async withContextCurrent(active, _proof, dispatch) {
            await f.db.begin(async (tx) => {
              if (
                !(await matchesSkillDispatchFence(
                  identity,
                  expected,
                  active,
                  tx,
                ))
              )
                throw Error('Skill grant changed before provider write');
              await dispatch();
            });
          },
        });
        try {
          const body = JSON.stringify({
            messages: [{ role: 'user', content: bodyForProvider.content }],
          });
          const pending = transport.run(() =>
            fetch(endpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body,
              signal,
            }),
          );
          void pending.catch(() => {});
          await Promise.race([staged.promise, pending]);
          if (state === 'withdrawn')
            await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1 where installation_id=${installed.installationId}`;
          if (state === 'version changed')
            await f.db.begin(async (tx) => {
              const next = randomUUID();
              await tx`insert into allrice_personal_skill_versions (id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum,resource_manifest,package_checksum,card)
            select ${next},v.organization_id,v.owner_id,v.installation_id,v.version+1,v.source,v.original_text,v.definition,v.definition_checksum,v.resource_manifest,v.package_checksum,v.card
            from allrice_personal_skill_versions v join allrice_personal_skill_installations i on i.current_version_id=v.id where i.id=${installed.installationId}`;
              await tx`update allrice_personal_skill_installations set current_version_id=${next},revision=revision+1 where id=${installed.installationId}`;
            });
          if (materialPack)
            await f.db.begin(async (writer) => {
              await writer`select pack_id from allrice_organization_industry_packs
              where organization_id=${identity.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}
              for share`;
              await writer`insert into allrice_employee_module_bindings
              (organization_id,workspace_id,owner_id,instance_id,module_id,contract_version,content_version,digest,revision,revoked_at)
              values (${identity.organizationId},${identity.workspaceId},${identity.personId},${identity.employeeInstanceId},${MATERIALS_SCIENCE_PACK_ID},
                1,${MATERIALS_SCIENCE_PACK_VERSION},${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},1,clock_timestamp())`;
            });
          resume.resolve();
          if (state === 'current') {
            await expect((await pending).text()).resolves.toBe('ok');
            expect(requests).toEqual([body]);
          } else {
            await expect(pending).rejects.toThrow(
              'Skill grant changed before provider write',
            );
            expect(requests).toEqual([]);
            expect([...store.rows.values()]).toMatchObject([
              { dispatchObserved: false },
            ]);
          }
        } finally {
          resume.resolve();
          try {
            await normalized.close();
            await transport.drain();
          } finally {
            release();
            await closeServer(upstream);
          }
        }
      },
      28_000,
    );

    it.skipIf(!nativeSkillCli)(
      'lists a real PG binding over the locked CLI owner duplex and observes a committed withdrawal',
      { timeout: 120_000, tags: ['manual:NATIVE_SKILL_POSTGRES'] },
      async () => {
        const { context, identity, installed } = await prepareProduction();
        const workflowName = 'native-cli-weekly-review';
        const sceneSource = '../../web/lib/skills/personal-scene-confirm.ts';
        const { previewPersonalSceneSource, confirmPersonalSceneSource } =
          await import(sceneSource);
        const archive = await createFileArchive([
          {
            path: 'SKILL.md',
            bytes: Buffer.from(
              [
                '---',
                `name: ${workflowName}`,
                'description: Prepare a weekly review.',
                'whenToUse: The user requests a weekly review.',
                'metadata: { displayName: Weekly review, version: v1 }',
                '---',
                '## 工作步骤',
                'Summarize the week.',
                '## 交付内容',
                'A weekly report.',
                '## 执行细节',
                'Use the information in the current conversation.',
              ].join('\n'),
            ),
          },
        ]);
        const scene = await previewPersonalSceneSource(
          context,
          identity.employeeInstanceId,
          {
            workspaceId: identity.workspaceId,
            target: { operation: 'install' },
            source: { kind: 'zip', fileName: 'weekly.zip' },
          },
          archive,
          undefined,
          true,
        );
        await confirmPersonalSceneSource(
          context,
          identity.employeeInstanceId,
          {
            workspaceId: identity.workspaceId,
            requestId: randomUUID(),
            previewId: scene.previewId,
            digest: scene.digest,
          },
          undefined,
          undefined,
          true,
        );
        const roots: string[] = [],
          close: (() => Promise<void>)[] = [];
        vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
        const signal = AbortSignal.timeout(45_000);
        try {
          const guest = await setupNativeWebFixture(
            nativeSkillCli,
            roots,
            close,
            undefined,
            { identity, loginSessionId: context.sessionId! },
          );
          const session = await guest.owner.createRootFor(context, {}, signal);
          const scopeId = randomUUID();
          const activity = guest.owner.acquirePrincipal(
            { scopeId, identity, access: 'page' },
            signal,
            context,
          );
          close.push(() => activity.close());
          const page = await activity.run(signal);
          const list = () =>
            page.invokePage(
              {
                kind: 'page',
                scopeId,
                endpoint: 'skills/list',
                args: { request: { sessionId: session.value.sessionId } },
              },
              signal,
            );
          const visible = installed.definition;
          expect(await list()).toMatchObject({
            value: {
              skills: expect.arrayContaining([
                expect.objectContaining({ name: visible.name }),
              ]),
            },
          });
          expect(await list()).toMatchObject({
            value: {
              skills: expect.not.arrayContaining([
                expect.objectContaining({ name: workflowName }),
              ]),
            },
          });
          const changes = new EventEmitter();
          const off = page.subscribeSkillChanges?.(() =>
            changes.emit('changed'),
          );
          close.push(async () => off?.());
          const changed = once(changes, 'changed', { signal });
          await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1
            where installation_id=${installed.installationId}`;
          await changed;
          expect(await list()).toMatchObject({ value: { skills: [] } });
        } finally {
          try {
            for (const release of close.reverse()) await release();
          } finally {
            await closeDEntryAuthorityFeeds();
            vi.unstubAllEnvs();
            await Promise.all(
              roots.map((root) => rm(root, { recursive: true, force: true })),
            );
          }
        }
      },
    );

    it('loads the published browser package in DSH and refuses its exact pin after an employee disable', async () => {
      const abort = new AbortController();
      const { context } = host;
      const selection = {
        workspaceId: host.scope.workspaceId,
        employeeInstanceId: host.scope.instanceId,
      };
      const thread = await createChatSession(context, selection, {
        executionGeneration: '4.0',
      });
      const target = { ...selection, threadId: thread.id };
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          {
            organizationId: context.organizationId,
            personId: context.actor.id,
          },
        ],
      };
      await f.db`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_rollout_policy',${f.db.json(policy)})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      host.requireCurrent.mockImplementation(async (signal) => {
        signal.throwIfAborted();
        await requireEmployeePanelsAccess(context, target);
        signal.throwIfAborted();
      });
      // Load the Web entrypoints at runtime, like the browser Skill DB suite.
      // The Web package typechecks its relative imports with Bundler resolution.
      const previewPath = '../../web/lib/skills/personal-skill-preview.ts';
      const routes =
        '../../web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills';
      const { previewPersonalSkillSource } = await import(previewPath);
      const { POST } = await import(routes + '/confirm/route.ts');
      const { DELETE } = await import(routes + '/[installationId]/route.ts');
      const name = 'r3-weekly-summary';
      const content = 'Keep the source report scoped to this employee.';
      const originalText = [
        '---',
        'name: ' + name,
        'description: Prepare a weekly summary.',
        '---',
        content,
        '',
      ].join('\n');
      const archive = await createFileArchive([
        { path: 'SKILL.md', bytes: Buffer.from(originalText) },
      ]);
      const preview = await previewPersonalSkillSource(
        context,
        selection.employeeInstanceId,
        {
          workspaceId: selection.workspaceId,
          target: { operation: 'install' },
          source: { kind: 'zip', fileName: 'weekly.zip' },
        },
        archive,
        abort.signal,
      );
      const owned = await mount();
      expect(await owned.ctx.skills.get(name)).toBeUndefined();
      client.context = context;
      const routeBase = 'https://allrice.test';
      const params = { panelEmployeeInstanceId: selection.employeeInstanceId };
      const query = new URLSearchParams({
        workspaceId: target.workspaceId,
        threadId: target.threadId,
      });
      const request = (path: string, method: string, body: object) =>
        new Request(
          `${routeBase}/api/v1/d-entry/panels/${params.panelEmployeeInstanceId}/skills${path}?${query}`,
          {
            method,
            headers: {
              origin: routeBase,
              'content-type': 'application/json',
              'x-allrice-expected-viewer-id': context.actor.id,
            },
            body: JSON.stringify(body),
            signal: abort.signal,
          },
        );
      const applied = await POST(
        request('/confirm', 'POST', {
          workspaceId: target.workspaceId,
          requestId: randomUUID(),
          previewId: preview.previewId,
          digest: preview.digest,
        }),
        { params: Promise.resolve(params) },
      );
      const appliedBody: unknown = await applied.json();
      expect(applied.status, JSON.stringify(appliedBody)).toBe(200);
      const publication = PersonalSkillConfirmResponseSchema.parse(appliedBody);
      // This is the public rc.2 receiver exercised distinct from any live VM
      // notification route. The test explicitly delivers both invalidations.
      owned.mounted.invalidate();
      expect(
        (await owned.ctx.skills.list()).map((skill) => skill.name),
      ).toContain(name);
      expect(await owned.ctx.skills.get(name)).toMatchObject({
        name,
        content: expect.stringContaining(content),
      });
      const [pin] = await owned.personal.listPackagePins(abort.signal);
      expect(pin).toMatchObject({
        installationId: publication.skill.id,
        versionId: publication.skill.versionId,
      });
      const revoked = await DELETE(
        request('/' + publication.skill.id, 'DELETE', {
          workspaceId: target.workspaceId,
          expectedRevision: publication.skill.revision,
          requestId: randomUUID(),
        }),
        {
          params: Promise.resolve({
            ...params,
            installationId: publication.skill.id,
          }),
        },
      );
      const revokedBody: unknown = await revoked.json();
      expect(revoked.status, JSON.stringify(revokedBody)).toBe(200);
      expect(
        PersonalSkillRemoveResponseSchema.parse(revokedBody).receipt.binding,
      ).toMatchObject({
        enabled: false,
        epoch: pin!.bindingEpoch + 1,
      });
      // Even if a previous catalog is cached, the exact body source denies.
      await expect(owned.ctx.skills.get(name)).rejects.toThrow(
        'personal_skill_unavailable',
      );
      owned.mounted.invalidate();
      expect(
        (await owned.ctx.skills.list()).map((skill) => skill.name),
      ).not.toContain(name);
      expect(await owned.ctx.skills.get(name)).toBeUndefined();
    }, 20000);

    it('用户要用本人安装的周报Skill：actual list→exact body, update pin, epoch revocation', async () => {
      const installed = await install();
      const m = await mount();
      expect(
        (await m.ctx.skills.list()).map((item) => item.name).sort(),
      ).toEqual(['web-research', installed.definition.name].sort());
      expect(await m.ctx.skills.get(installed.definition.name)).toMatchObject({
        name: installed.definition.name,
        content: installed.definition.content,
        invocation: installed.definition.invocation,
        metadata: installed.definition.metadata,
        resourceBase: { kind: 'opaque' },
      });
      expect((await m.ctx.skills.get(m.web.name))?.content).toBe(
        (
          await m.builtin.readPackage(
            m.web.selector,
            new AbortController().signal,
          )
        ).content,
      );
      const [originalPin] = await m.personal.listPackagePins(
        new AbortController().signal,
      );
      const nextId = randomUUID();
      const next = {
        ...installed.definition,
        content: '# 周报第二版\n',
        checksum: hash('# 周报第二版\n'),
      };
      await f.db.begin(async (tx) => {
        await tx`insert into allrice_personal_skill_versions(id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum)
        values(${nextId},${host.context.organizationId},${host.context.actor.id},${installed.installationId},2,${tx.json(installed.source)},${next.content},${tx.json(next)},${runtimePolicyDigest(next)})`;
        await tx`update allrice_personal_skill_installations set current_version_id=${nextId} where id=${installed.installationId}`;
      });
      // An ordinary pointer update does not revoke the exact cached candidate.
      expect((await m.ctx.skills.get(next.name))?.content).toBe(
        installed.definition.content,
      );
      m.mounted.invalidate();
      expect((await m.ctx.skills.get(next.name))?.content).toBe(next.content);
      expect(
        (
          await m.personal.readPackage(
            originalPin,
            new AbortController().signal,
          )
        ).definition.content,
      ).toBe(installed.definition.content);
      await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1
      where instance_id=${host.scope.instanceId} and installation_id=${installed.installationId}`;
      await expect(m.ctx.skills.get(next.name)).rejects.toThrow(
        'personal_skill_unavailable',
      );
      m.mounted.invalidate();
      expect((await m.ctx.skills.list()).map((item) => item.name)).toEqual([
        m.web.name,
      ]);
      await m.mounted.dispose();
      expect(await m.ctx.skills.list()).toEqual([]);
    });

    it('does not disclose an in-flight body after its PG binding is revoked and the host invalidates', async () => {
      const selected = await install(),
        unaffected = await install();
      const m = await mount();
      expect((await m.ctx.skills.list()).map((skill) => skill.name)).toContain(
        selected.definition.name,
      );
      let entered!: () => void, release!: () => void;
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const configuration = m.readConfiguration.getMockImplementation()!;
      m.readConfiguration
        .mockImplementationOnce(configuration)
        .mockImplementationOnce(async (signal) => {
          // The source already finished both body and binding/epoch reads.
          entered();
          await gate;
          return configuration(signal);
        });
      const pending = m.ctx.skills.get(selected.definition.name);
      const settled = pending.catch((error: unknown) => error);
      try {
        await checking;
        await f.db`update allrice_personal_skill_bindings set enabled=false,epoch=epoch+1
          where instance_id=${host.scope.instanceId} and installation_id=${selected.installationId}`;
        m.mounted.invalidate();
        release();
        await expect(pending).rejects.toThrow(
          'native_capability_skill_unavailable',
        );
        expect(
          (await m.ctx.skills.get(unaffected.definition.name))?.content,
        ).toBe(unaffected.definition.content);
        expect(
          await m.ctx.skills.get(selected.definition.name),
        ).toBeUndefined();
      } finally {
        release();
        await settled;
      }
    });

    it('rechecks actual PG body current/config and keeps an unavailable producer fail closed', async () => {
      const installed = await install();
      const m = await mount();
      await m.ctx.skills.list();
      const denied = Error('current contract substitute revoked');
      host.requireCurrent.mockRejectedValue(denied);
      await expect(m.ctx.skills.get(installed.definition.name)).rejects.toBe(
        denied,
      );
      m.mounted.invalidate();
      expect(await m.ctx.skills.snapshot()).toEqual({
        skills: [],
        complete: false,
      });
      host.requireCurrent.mockImplementation(async (signal) =>
        signal.throwIfAborted(),
      );
      m.configure({ builtinSkills: [], personalSkills: false });
      m.mounted.invalidate();
      expect(await m.ctx.skills.list()).toEqual([]);
      expect(await m.ctx.skills.get(installed.definition.name)).toBeUndefined();
    });

    it('gates the 10 materials-science industry skills in nativeWebSkillSource by org enablement, employee opt-out, account flag, and notifies watch() on change', async () => {
      const signal = AbortSignal.timeout(20_000);
      const { context, identity, otherIdentity } = await prepareProduction();
      const binding = {
        organizationId: identity.organizationId,
        personId: identity.personId,
        vmId: 'vm-materials-skill-gate',
        instanceId: 'instance-materials-skill-gate',
        leaseEpoch: 1,
      };
      const vm = { assertCurrentBinding: vi.fn(async () => {}) };
      const makeScope = (id: typeof identity) => ({
        scopeId: randomUUID(),
        identity: id,
        access: 'page' as const,
      });

      const accountSource = nativeWebSkillSource(
        context,
        makeScope(identity),
        binding,
        vm,
        true,
      )!;
      const otherEmployeeSource = nativeWebSkillSource(
        context,
        makeScope(otherIdentity),
        binding,
        vm,
        true,
      )!;
      const nonAccountSource = nativeWebSkillSource(
        context,
        makeScope(identity),
        binding,
        vm,
      )!;

      // 1. Pack not enabled for org -> ZERO mat-* skills exposed.
      const before = await accountSource.read({ kind: 'list' }, signal);
      expect(before.kind).toBe('catalog');
      if (before.kind !== 'catalog') throw Error('Expected catalog');
      expect(before.entries.filter((e) => e.name.startsWith('mat-'))).toEqual(
        [],
      );

      // 2. Enable allrice.materials-science for the organization -> watch() notifies and all 10 mat-* skills appear.
      vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
      let watchNotified = 0;
      let watch: Awaited<ReturnType<typeof accountSource.watch>> | undefined;
      try {
        watch = await accountSource.watch(
          signal,
          () => {
            watchNotified += 1;
          },
          () => {},
        );
        await f.db`insert into allrice_organization_industry_packs
          (organization_id, pack_id, pack_version, release_digest, enabled, memory_tier_mib, revision, updated_by, reason)
          values (${identity.organizationId}, ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION}, ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST}, true, 4096, 1, ${identity.personId}, 'integration test enable')`;
        await watch.throughCommit(signal);
        expect(watchNotified).toBeGreaterThanOrEqual(1);

        const enabledCatalog = await accountSource.read(
          { kind: 'list' },
          signal,
        );
        expect(enabledCatalog.kind).toBe('catalog');
        if (enabledCatalog.kind !== 'catalog') throw Error('Expected catalog');
        const matEntries = enabledCatalog.entries.filter((e) =>
          e.name.startsWith('mat-'),
        );
        expect(matEntries).toHaveLength(10);
        const pymatgen = matEntries.find(
          (e) => e.name === 'mat-pymatgen-analysis',
        )!;
        expect(pymatgen).toBeDefined();

        // Reading body returns verified SKILL.md + embedded scripts/benchmark.py.
        const body = await accountSource.read(
          {
            kind: 'body',
            name: pymatgen.name,
            revision: pymatgen.revision,
          },
          signal,
        );
        expect(body.kind).toBe('body');
        if (body.kind !== 'body') throw Error('Expected body');
        expect(body.content).toContain(
          '/opt/science/materials-crystal/crystal/bin/python',
        );
        expect(body.content).toContain(
          '<skill-resource path="scripts/benchmark.py">',
        );

        const guides = matEntries.filter(({ name }) =>
          [
            'mat-qe-dft-convergence',
            'mat-lammps-elastic-md',
            'mat-mlip-mace-chgnet',
          ].includes(name),
        );
        expect(guides).toHaveLength(3);
        for (const { name, revision } of guides) {
          const request = { kind: 'body', name, revision } as const;
          const guide = await accountSource.read(request, signal);
          expect(guide).toMatchObject({
            kind: 'body',
            content: expect.stringContaining('可读指引、准备输入'),
          });
          expect(await nonAccountSource.read(request, signal)).toEqual({
            kind: 'unavailable',
          });
        }

        // Non-account source never exposes account industry skills.
        const nonAccountCatalog = await nonAccountSource.read(
          { kind: 'list' },
          signal,
        );
        expect(nonAccountCatalog.kind).toBe('catalog');
        if (nonAccountCatalog.kind === 'catalog') {
          expect(
            nonAccountCatalog.entries.filter((e) => e.name.startsWith('mat-')),
          ).toEqual([]);
        }

        // 3. Opt out ONLY the primary employee -> 0 mat-* skills for primary, still 10 for colleague!
        const beforeOptOutNotifies = watchNotified;
        const pinned = await accountSource.read(
          { kind: 'list', history: true },
          signal,
        );
        if (pinned.kind !== 'catalog' || !pinned.fence)
          throw Error('Missing pack snapshot');
        const oldFence = pinned.fence + ':pack';
        const inserted = deferred();
        const commit = deferred();
        const optOut = f.db.begin(async (writer) => {
          // This is the pack writer's parent lock before its first employee row.
          await writer`select pack_id from allrice_organization_industry_packs
            where organization_id=${identity.organizationId}
            and pack_id=${MATERIALS_SCIENCE_PACK_ID} for share`;
          // The production opt-out also locks the parent employee before its
          // first binding insert. FK key-share alone would admit an old read.
          await writer`select id from allrice_employee_instances
            where id=${identity.employeeInstanceId} and organization_id=${identity.organizationId}
              and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
            for no key update`;
          await writer`insert into allrice_employee_module_bindings
          (organization_id, workspace_id, owner_id, instance_id, module_id, contract_version, content_version, digest, revision, revoked_at)
          values (${identity.organizationId}, ${identity.workspaceId}, ${identity.personId}, ${identity.employeeInstanceId}, ${MATERIALS_SCIENCE_PACK_ID}, 1, ${MATERIALS_SCIENCE_PACK_VERSION}, ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST}, 1, clock_timestamp())`;

          inserted.resolve();
          await commit.promise;
        });
        try {
          await Promise.race([inserted.promise, optOut]);
          await expect(
            f.db.begin((tx) =>
              matchesSkillDispatchFence(identity, oldFence, signal, tx),
            ),
          ).rejects.toMatchObject({ code: '55P03' });
        } finally {
          commit.resolve();
          await optOut;
        }
        await expect(
          f.db.begin((tx) =>
            matchesSkillDispatchFence(identity, oldFence, signal, tx),
          ),
        ).resolves.toBe(false);
        await watch.throughCommit(signal);
        expect(watchNotified).toBeGreaterThan(beforeOptOutNotifies);

        const optedOutCatalog = await accountSource.read(
          { kind: 'list' },
          signal,
        );
        expect(optedOutCatalog.kind).toBe('catalog');
        if (optedOutCatalog.kind === 'catalog') {
          expect(
            optedOutCatalog.entries.filter((e) => e.name.startsWith('mat-')),
          ).toEqual([]);
        }
        expect(
          await accountSource.read(
            {
              kind: 'body',
              name: pymatgen.name,
              revision: pymatgen.revision,
            },
            signal,
          ),
        ).toEqual({ kind: 'unavailable' });

        for (const { name, revision } of guides) {
          expect(
            await accountSource.read({ kind: 'body', name, revision }, signal),
          ).toEqual({ kind: 'unavailable' });
        }

        // Colleague still has all 10 mat-* skills.
        const colleagueCatalog = await otherEmployeeSource.read(
          { kind: 'list' },
          signal,
        );
        expect(colleagueCatalog.kind).toBe('catalog');
        if (colleagueCatalog.kind === 'catalog') {
          expect(
            colleagueCatalog.entries.filter((e) => e.name.startsWith('mat-')),
          ).toHaveLength(10);
        }

        // 4. Disable org pack -> 0 mat-* skills for colleague too!
        await f.db`update allrice_organization_industry_packs
          set enabled = false, revision = revision + 1
          where organization_id = ${identity.organizationId} and pack_id = ${MATERIALS_SCIENCE_PACK_ID}`;
        const afterOrgDisable = await otherEmployeeSource.read(
          { kind: 'list' },
          signal,
        );
        expect(afterOrgDisable.kind).toBe('catalog');
        if (afterOrgDisable.kind === 'catalog') {
          expect(
            afterOrgDisable.entries.filter((e) => e.name.startsWith('mat-')),
          ).toEqual([]);
        }
      } finally {
        watch?.close();
        await closeDEntryAuthorityFeeds();
        vi.unstubAllEnvs();
        await f.db`delete from allrice_employee_module_bindings where organization_id = ${identity.organizationId} and module_id = ${MATERIALS_SCIENCE_PACK_ID}`;
        await f.db`delete from allrice_organization_industry_packs where organization_id = ${identity.organizationId} and pack_id = ${MATERIALS_SCIENCE_PACK_ID}`;
      }
    }, 30_000);

    it('keeps nativeWebSkillSource.read() SQL statement counts O(1) across 0 / 1 / 8 / 50 bindings and cancels queued pack-state reads via AbortSignal (D1 / P3-2)', async () => {
      const signal = AbortSignal.timeout(20_000);
      const { context, identity, otherIdentity } = await prepareProduction();
      const binding = {
        organizationId: identity.organizationId,
        personId: identity.personId,
        vmId: 'vm-materials-skill-scale',
        instanceId: 'instance-materials-skill-scale',
        leaseEpoch: 1,
      };
      const makeScope = (id: typeof identity) => ({
        scopeId: randomUUID(),
        identity: id,
        access: 'page' as const,
      });

      const originalDb = client.db;
      const readerDb = createDedicatedDatabase(f.db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 5_000,
      });

      try {
        await f.db`insert into allrice_organization_industry_packs
          (organization_id, pack_id, pack_version, release_digest, enabled, memory_tier_mib, revision, updated_by, reason)
          values (${identity.organizationId}, ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION}, ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST}, true, 4096, 1, ${identity.personId}, 'scale invariance integration test')`;

        // 1. O(1) SQL count invariance across 0 / 1 / 8 / 50 module bindings.
        let totalSql = 0;
        let packStateSql = 0;
        const wrapSql = <T extends object>(target: T): T =>
          new Proxy(target, {
            apply(fn, thisArg, argArray) {
              if (Array.isArray(argArray[0]) && 'raw' in argArray[0]) {
                totalSql += 1;
                const text = (argArray[0] as readonly string[]).join(' ');
                if (text.includes('allrice_organization_industry_packs')) {
                  packStateSql += 1;
                }
              }
              return Reflect.apply(
                fn as (...args: unknown[]) => unknown,
                thisArg,
                argArray,
              );
            },
            get(obj, prop, receiver) {
              if (prop === 'begin') {
                return (...args: unknown[]) => {
                  const cbIndex = typeof args[0] === 'function' ? 0 : 1;
                  const cb = args[cbIndex] as (tx: object) => Promise<unknown>;
                  const wrappedArgs = [...args];
                  wrappedArgs[cbIndex] = (tx: object) => cb(wrapSql(tx));
                  return (
                    obj as unknown as {
                      begin: (...a: unknown[]) => Promise<unknown>;
                    }
                  ).begin(...wrappedArgs);
                };
              }
              const value = Reflect.get(obj, prop, receiver);
              return typeof value === 'function' ? value.bind(obj) : value;
            },
          });

        const countingDb = wrapSql(f.db);
        client.db = countingDb;
        const vm = { assertCurrentBinding: vi.fn(async () => {}) };
        const accountSource = nativeWebSkillSource(
          context,
          makeScope(identity),
          binding,
          vm,
          true,
        )!;

        const scales = [0, 1, 8, 50] as const;
        let seeded = 0;
        const counts: Record<
          number,
          { totalSql: number; packStateSql: number }
        > = {};

        for (const target of scales) {
          while (seeded < target) {
            seeded += 1;
            const targetIdentity = seeded % 2 === 0 ? identity : otherIdentity;
            await f.db`insert into allrice_employee_module_bindings
              (organization_id, workspace_id, owner_id, instance_id, module_id, contract_version, content_version, digest, revision, revoked_at)
              values (${targetIdentity.organizationId}, ${targetIdentity.workspaceId}, ${targetIdentity.personId}, ${targetIdentity.employeeInstanceId}, ${`scale.probe.module.${seeded}`}, 1, ${MATERIALS_SCIENCE_PACK_VERSION}, ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST}, 1, null)`;
          }
          totalSql = 0;
          packStateSql = 0;
          const catalog = await accountSource.read({ kind: 'list' }, signal);
          expect(catalog.kind).toBe('catalog');
          if (catalog.kind !== 'catalog') throw Error('Expected catalog');
          expect(
            catalog.entries.filter((e) => e.name.startsWith('mat-')),
          ).toHaveLength(10);
          counts[target] = { totalSql, packStateSql };
        }

        // Exact O(1) SQL invariance across 0 / 1 / 8 / 50 module bindings;
        // The shared catalog snapshot and final revision read each query the pack once.
        expect(counts[0]!.totalSql).toBe(counts[1]!.totalSql);
        expect(counts[1]!.totalSql).toBe(counts[8]!.totalSql);
        expect(counts[8]!.totalSql).toBe(counts[50]!.totalSql);
        expect(counts[0]!.packStateSql).toBe(2);
        expect(counts[1]!.packStateSql).toBe(2);
        expect(counts[8]!.packStateSql).toBe(2);
        expect(counts[50]!.packStateSql).toBe(2);

        // 2. AbortSignal mid-read cancellation triggers PendingQuery.cancel() on the queued
        //    pack-state lookup, throws signal.reason before the connection blocker releases,
        //    and leaves the 1-connection pool healthy for subsequent reads.
        let cancelCalls = 0;
        let leaseChecks = 0;
        let releaseBlocker!: () => void;
        const blockerGate = new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
        let blockerDone: Promise<void> | undefined;
        const abortController = new AbortController();
        const abortReason = new Error('NATIVE_SKILL_SOURCE_MID_READ_ABORT');

        const cancelSpyReaderDb = new Proxy(readerDb, {
          apply(fn, thisArg, argArray) {
            const query = Reflect.apply(
              fn as (...args: unknown[]) => unknown,
              thisArg,
              argArray,
            ) as Promise<unknown> & { cancel?: () => unknown };
            if (
              Array.isArray(argArray[0]) &&
              'raw' in argArray[0] &&
              (argArray[0] as readonly string[])
                .join(' ')
                .includes('allrice_organization_industry_packs') &&
              query &&
              typeof query.cancel === 'function'
            ) {
              const origCancel = query.cancel.bind(query);
              query.cancel = () => {
                cancelCalls += 1;
                return origCancel();
              };
              if (!abortController.signal.aborted) {
                setImmediate(() => abortController.abort(abortReason));
              }
            }
            return query;
          },
        });

        const cancelVm = {
          assertCurrentBinding: vi.fn(async () => {
            if (++leaseChecks !== 2) return;
            let notifyLocked!: () => void;
            const locked = new Promise<void>((resolve) => {
              notifyLocked = resolve;
            });
            blockerDone = readerDb.begin(async (tx) => {
              await tx`select 1`;
              notifyLocked();
              await blockerGate;
            });
            await locked;
          }),
        };

        client.db = cancelSpyReaderDb;
        const cancellableSource = nativeWebSkillSource(
          context,
          makeScope(identity),
          binding,
          cancelVm,
          true,
        )!;

        let settledBeforeUnblock = false;
        const abortedResult = await cancellableSource
          .read({ kind: 'list' }, abortController.signal)
          .then(
            () => ({ ok: true as const }),
            (error: unknown) => {
              settledBeforeUnblock = true;
              return { ok: false as const, error };
            },
          );

        expect(settledBeforeUnblock).toBe(true);
        expect(abortedResult.ok).toBe(false);
        if (!abortedResult.ok) {
          expect(abortedResult.error).toBe(abortReason);
        }
        expect(cancelCalls).toBe(1);

        releaseBlocker();
        await blockerDone;

        // Same 1-connection pool immediately serves a follow-up read cleanly.
        const recovered = await cancellableSource.read(
          { kind: 'list' },
          signal,
        );
        expect(recovered.kind).toBe('catalog');
        if (recovered.kind === 'catalog') {
          expect(
            recovered.entries.filter((e) => e.name.startsWith('mat-')),
          ).toHaveLength(10);
        }
      } finally {
        client.db = originalDb;
        await readerDb.end({ timeout: 5 });
        await f.db`delete from allrice_employee_module_bindings where organization_id = ${identity.organizationId} and module_id like 'scale.probe.module.%'`;
        await f.db`delete from allrice_organization_industry_packs where organization_id = ${identity.organizationId} and pack_id = ${MATERIALS_SCIENCE_PACK_ID}`;
      }
    }, 30_000);
  },
);
