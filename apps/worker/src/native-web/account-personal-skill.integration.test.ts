import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  PersonalSkillConfirmResponseSchema,
  PersonalSkillPreviewResponseSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  authenticateSession,
  createChatSession,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  getEmployeeSkillCatalog,
  manageVocationalSkill,
  requireEmployeePanelsAccess,
} from '@allrice/database';
import type { DEntryPrincipalIssue } from '@allrice/d-entry-principal/types';
import { createFileArchive } from '@allrice/file-archives';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { afterEach, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { closeDEntryAuthorityFeeds } from '../../../../packages/database/src/d-entry-authority.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import {
  closeServer,
  deferred,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import { withAccountPromptScope } from './account-prompt-scope.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import { waitForPromptFact } from './prompt-observation.js';

const cleanup: (() => Promise<void>)[] = [];
const roots: string[] = [];
afterEach(async () => {
  const failures = [];
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'ZIP Skill test cleanup failed');
});

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'reads an enabled ZIP Skill named brand-media with the plugin off and revokes disabled and uninstalled versions',
  { timeout: 120_000 },
  async () => {
    const signal = AbortSignal.timeout(110_000);
    const isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
    });
    const getDb = vi
      .spyOn(database, 'getDatabase')
      .mockReturnValue(isolated.db);
    cleanup.push(async () => {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        getDb.mockRestore();
        vi.unstubAllEnvs();
        await isolated.close();
      }
    });
    cleanup.push(async () => {
      await Promise.all(
        roots
          .splice(0)
          .map((root) => rm(root, { recursive: true, force: true })),
      );
    });
    const { db } = isolated;
    const [namespace] = await db<
      { schema: string }[]
    >`select current_schema() schema`;
    if (!namespace) throw Error('Missing fixture schema');
    const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
    url.searchParams.set('options', `-csearch_path=${namespace.schema}`);
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('ALLRICE_STORAGE_ROOT', isolated.storageRoot);
    vi.stubEnv('ALLRICE_STORAGE_SIGNING_SECRET', randomUUID());

    const { user, org, workspace } = await createRunAuthorityFixture(db, {
      configure: false,
    });
    await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: org, personId: user }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const login = await createSession(user);
    const context = await authenticateSession(login.token, {
      organizationId: org,
      workspaceId: workspace,
    });
    if (!context) throw Error('Missing fixture login');
    const employee = await createEmployeeInstance(context, {
      expectedOwnerId: user,
      workspaceId: workspace,
      requestId: randomUUID(),
      profile: { name: 'ZIP Skill employee' },
    });
    const thread = await createChatSession(
      context,
      {
        workspaceId: workspace,
        employeeInstanceId: employee.id,
        title: 'ZIP Skill chat',
      },
      { executionGeneration: '4.0' },
    );
    const selection = {
      workspaceId: workspace,
      employeeInstanceId: employee.id,
      threadId: thread.id,
    };
    const verify = async (
      candidate: RequestContext,
      tx: Parameters<Parameters<typeof manageVocationalSkill>[2]>[1],
    ) => {
      await requireEmployeePanelsAccess(candidate, selection, tx, {
        activeThread: true,
      });
    };

    const marker = randomUUID();
    const name = 'brand-media';
    const bytes = await createFileArchive([
      {
        path: 'SKILL.md',
        bytes: Buffer.from(
          `---\nname: ${name}\ndescription: Prepare a report.\n---\n\nReport proof ${marker}\n`,
        ),
      },
    ]);
    const previewModule =
      '../../../../apps/web/lib/skills/personal-skill-preview.ts';
    const confirmModule =
      '../../../../apps/web/lib/skills/personal-skill-confirm.ts';
    const { previewPersonalSkillSource } = await import(previewModule);
    const { confirmPersonalSkillSource } = await import(confirmModule);
    const preview = PersonalSkillPreviewResponseSchema.parse(
      await previewPersonalSkillSource(
        context,
        employee.id,
        {
          workspaceId: workspace,
          target: { operation: 'install' },
          source: { kind: 'zip', fileName: 'personal.zip' },
        },
        bytes,
        signal,
      ),
    );
    const installed = PersonalSkillConfirmResponseSchema.parse(
      await confirmPersonalSkillSource(
        context,
        employee.id,
        {
          workspaceId: workspace,
          requestId: randomUUID(),
          previewId: preview.previewId,
          digest: preview.digest,
        },
        signal,
        (
          candidate: RequestContext,
          target: string,
          tx: Parameters<typeof verify>[1],
        ) => {
          expect(target).toBe(employee.id);
          return verify(candidate, tx);
        },
        { vocational: true },
      ),
    );
    let skill = installed.skill;
    async function change(operation: 'enable' | 'disable' | 'uninstall') {
      skill = await manageVocationalSkill(
        context!,
        {
          workspaceId: workspace,
          installationId: skill.id,
          expectedRevision: skill.revision,
          requestId: randomUUID(),
          operation,
          ...(operation !== 'uninstall' && { instanceId: employee.id }),
        },
        verify,
      );
    }
    const readCatalog = async () =>
      (await getEmployeeSkillCatalog(context, employee.id)).personalSkills;
    expect(await readCatalog()).toEqual([]);
    await change('enable');
    expect(await readCatalog()).toEqual([
      expect.objectContaining({
        name,
        version: null,
        binding: expect.objectContaining({
          instanceId: employee.id,
          enabled: true,
        }),
      }),
    ]);

    function newTurn() {
      const result = deferred<{ body: unknown; history: string }>();
      void result.promise.catch(() => {});
      return {
        id: randomUUID(),
        started: deferred(),
        release: deferred(),
        result,
        requests: 0,
      };
    }
    let turn = newTurn();
    const server = createServer((request, response) => {
      const current = turn;
      void (async () => {
        const buffers: Buffer[] = [];
        for await (const chunk of request) buffers.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(buffers).toString('utf8'));
        if (request.url === '/v1/account-control') {
          expect(payload.command).toBe('read-brand-media-grant');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ grant: null }));
          return;
        }
        if (request.url?.startsWith('/v1/reference')) {
          expect(payload.brandMediaGrant).toBeUndefined();
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference: 'r'.repeat(43) }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const assistant = payload.purpose !== 'session-title';
        const first = assistant && ++current.requests === 1;
        if (first) {
          expect(payload.tools).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: 'skill' }),
            ]),
          );
          current.started.resolve();
          await current.release.promise;
        } else if (assistant) {
          current.result.resolve({
            body: payload.messages.find(
              (message: { role: string; toolCallId?: string }) =>
                message.role === 'tool' && message.toolCallId === current.id,
            ),
            history: JSON.stringify(payload.messages),
          });
        }
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const chunks = [
          first
            ? {
                type: 'tool-call-delta',
                index: 0,
                id: current.id,
                name: 'skill',
                argumentsDelta: JSON.stringify({ name }),
              }
            : {
                type: 'text-delta',
                index: 0,
                text: 'Skill result observed.',
              },
          { type: 'finish', reason: { kind: first ? 'tool-calls' : 'stop' } },
        ];
        response.end(
          chunks.map((chunk) => JSON.stringify(chunk) + '\n').join(''),
        );
      })().catch((error: unknown) => {
        current.result.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));

    const installedCli = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    ).resolve('@deepseek-ai/dsh/package.json');
    const identity = await requireEmployeePanelsAccess(context, selection);
    const model = 'zip-skill-fixture';
    const publication: string[] = [];
    const f = await setupNativeWebFixture(
      join(dirname(installedCli), 'lib/bin.js'),
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountBrandMedia: 'synthetic',
        nativeMemoryEnabled: true,
        startupTimeoutMs: 20_000,
        onPublicationDiagnostic: (diagnostic) => publication.push(diagnostic),
        identity,
        loginSessionId: context.sessionId,
      },
      {
        origin,
        model,
        provider: 'openai-codex',
        capability: 'q'.repeat(43),
        modelInfo: { provider: 'openai-codex', id: model, name: model },
      },
    ).catch((error: unknown) => {
      throw new Error(
        `rc.2 Host failed startup (publication: ${publication.join(', ')})`,
        { cause: error },
      );
    });
    cleanup.push(async () => turn.release.resolve());
    const {
      value: { sessionId },
    } = await f.owner.createRootFor(context, {}, signal);

    async function invokeSkill(revoke?: 'disable' | 'uninstall') {
      const issue: DEntryPrincipalIssue = {
        scopeId: randomUUID(),
        access: 'execute',
        identity,
        root: {
          nativeSessionId: sessionId,
          rootOriginDigest: 'fixture-native-create-proof',
          rootBindingRef: 'fixture-owner-root',
        },
      };
      const requestId = randomUUID();
      const dispatch = new AbortController();
      const ack = await withAccountPromptScope(
        f.owner,
        issue,
        context!,
        requestId,
        { memory: false },
        AbortSignal.any([dispatch.signal, signal]),
        async (scope, observer) => {
          await scope.invoke(
            {
              endpoint: 'session/prompt',
              scopeId: issue.scopeId,
              args: TYPERT_REMOTE.methods['session/prompt']
                .input({ strict: true })
                .create()
                .parse({
                  request: {
                    sessionId,
                    requestId,
                    mode: 'queue',
                    content: [
                      { type: 'text', text: 'Read the installed Skill.' },
                    ],
                  },
                }),
            },
            signal,
          );
          expect(await observer.readInsertedMessageId(signal)).toBeTruthy();
          return { kind: 'accepted', settled: observer.settled };
        },
      );
      dispatch.abort();
      try {
        await waitForPromptFact(turn.started.promise, signal);
        if (revoke) {
          await change(revoke);
          expect(await readCatalog()).toEqual([]);
        }
      } finally {
        turn.release.resolve();
      }
      const result = await waitForPromptFact(turn.result.promise, signal);
      await expect(waitForPromptFact(ack.settled, signal)).resolves.toBe(
        'ended',
      );
      if (revoke) {
        expect(await f.toolOutcomes()).toContainEqual(
          expect.objectContaining({
            sessionId,
            callId: turn.id,
            isError: true,
          }),
        );
        expect(result.body).toBeUndefined();
        expect(result.history).not.toContain(turn.id);
        expect(result.history).not.toContain(marker);
      } else {
        expect(result.body).toBeDefined();
        expect(JSON.stringify(result.body)).toContain(marker);
      }
      turn = newTurn();
    }

    await invokeSkill();
    await invokeSkill('disable');
    await change('enable');
    await invokeSkill('uninstall');
  },
);
