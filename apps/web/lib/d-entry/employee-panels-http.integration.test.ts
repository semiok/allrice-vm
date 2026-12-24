import { createFileArchive } from '@allrice/file-archives';
import type {
  ModelCallBinding,
  GatewayModelInput,
} from '../../../../packages/model-gateway/src/contract.ts';
import { createProductionFileMentionContext } from '../../../worker/src/person-vm/production-file-mentions.ts';
import { createProductionOpenAiRuntime } from '../../../worker/src/person-vm/production-openai-runtime.ts';
import {
  createDshGatewayProvider,
  maxModelInputBytes,
} from '@allrice/model-gateway';
import {
  closeServer,
  freshCall,
  gatewayFixture,
  listen,
  modelBinding,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFile, rm, truncate, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Browser,
  Page,
  Response as BrowserResponse,
} from 'playwright-core';
import { randomUUID, createHash } from 'node:crypto';
import { on, once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  dEntryEmployeeAgentPresetId,
  employeeSkillAuthorRef,
  EmployeeAuthoredSkillConfirmResultSchema,
  OfficialSkillViewSchema,
  vocationalManagedTools,
  decodeEmployeeFileMention,
  encodeEmployeeFileMention,
  encodeReferenceShortId,
  makeObjectKey,
  REFERENCE_UPLOAD_MAX_BYTES,
  type EmployeeFileMentionPin,
} from '@allrice/contracts';
import {
  DataAccessError,
  authorizeAccountBrandMediaHistory,
  claimDEntryEmployeeSessionRoot,
  createChatSession,
  createDEntryAuthorityFeed,
  createEmployeeInstance,
  ensureDEntryNativeRoot,
  getVocationalSkillPanelCatalog,
  getDraftInvocableSkillCatalog,
  pinDEntryEmployeeSession,
  readDEntryAccountDirectory,
  readDEntryEmployeeDirectory,
  requireDEntryNativeIdentity,
  requireEmployeePanelsAccess,
  runtimePolicyDigest,
  stageEmployeeAuthoredSkill,
  updateDEntryReleasePolicy,
  type BuiltinModuleId,
} from '@allrice/database';
import {
  GET as readCapabilityModules,
  POST as addCapabilityModule,
} from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/modules/route';
import { GET as readCapabilityBrandMedia } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/route';
import { GET as readCapabilityScenes } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/scene-skills/route';
import { GET as readEmployeeSkills } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills/route';
import {
  GET as readVocationalSkills,
  POST as changeVocationalSkill,
} from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/vocational-skills/route';
import { GET as readEmployeeModules } from '../../app/api/v1/employee-instances/[id]/modules/route';
import { resolvePortal } from '../portal/config';
import {
  createPortalSession,
  portalSessionCookieName,
} from '../portal/session';
import {
  GET as readSubagentPlugin,
  POST as changeSubagentPlugin,
} from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/subagent-plugin/route';
import {
  GET as readAuthoredSkill,
  POST as confirmAuthoredSkill,
} from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/skills/authored/[draftId]/route';
import { prepareEmployeeAuthoredSkill } from '@allrice/skill-import';
import { routeManagedAccountEntry } from '../../../../packages/dsh-web-composition/tests/managed-account-boot.fixture';
import { authorizeFixturePlatformAdministrator } from '../../../../packages/database/src/platform-authority.fixture.ts';
import * as database from '../../../../packages/database/src/core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  ensureBootstrapPortalPrincipal,
  createSession,
  authenticateSession,
  revokeSession,
} from '../../../../packages/database/src/identity.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from '../../../../packages/database/src/employees/employee-config.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  claimReferenceProcessing,
  finishReferenceProcessing,
} from '../../../../packages/database/src/reference-processing.ts';
import {
  completeReferenceUpload,
  changeReferencePublication,
  referenceLibraryOptions,
} from '../../../../packages/database/src/reference-library.ts';
import { nativeDocumentUrl } from '../chatflow/native-document-location';
import { createEmployeePanelsHandlers } from './employee-panels-http';
import {
  employeePanelsDependencies,
  requireEmployeePanelsContext,
} from './employee-panels-context';
import {
  createEmployeePanelsHttpClient,
  readEmployeePanelsWriteReceipt,
  EmployeePanelsWriteUnknownError,
  EmployeePanelsWriteRejectedError,
} from '../chatflow/employee-panel-data-http';
import { ReferenceSelectionUnavailableError } from '../chatflow/reference-selection';
import { GET as listSessions } from '../../app/api/v1/sessions/route';
import { GET as manageMemory } from '../../app/api/v1/memories/manage/route';
import { GET as readDetails } from '../../app/api/v1/employee-instances/[id]/content/route';
import { POST as checkMemory } from '../../app/api/v1/memories/check/route';
import { POST as clearMemories } from '../../app/api/v1/memories/clear/route';
import { POST as addMemory } from '../../app/api/v1/memories/route';
import {
  GET as readMemory,
  PATCH as editMemory,
  DELETE as deleteMemory,
} from '../../app/api/v1/memories/[id]/route';
import { GET as readMemorySource } from '../../app/api/v1/memories/[id]/source/route';
import { seedPersonalMemoryPair } from '../../../../packages/database/src/workspace/employee-memory-pair.fixture.ts';
import {
  addEmployeeInstanceModule,
  exportBrandMediaArticle,
} from '../../../../packages/database/src/brand-media/server-wiring.ts';
import { brandMediaAiDeliveryPrefix } from '../../../../packages/database/src/brand-media/account-root.ts';

// Next's request-local Cookie carrier is replaced, not authentication. The
// real production session adapter, opaque token and current DB readers run.
const cookieBridge = vi.hoisted(() => ({
  read: (): string | Promise<string> => '',
}));
vi.mock('next/headers', () => ({
  async cookies() {
    const cookie = await cookieBridge.read();
    return {
      get(name: string) {
        const part = cookie
          .split(';')
          .map((value) => value.trim())
          .find((value) => value.startsWith(name + '='));
        return part ? { value: part.slice(name.length + 1) } : undefined;
      },
    };
  },
}));
const cookieScope = new AsyncLocalStorage<string>();
cookieBridge.read = () => cookieScope.getStore() ?? '';
const skillAssetReads = new AsyncLocalStorage<string[]>();
const panelSpoolHandles = new AsyncLocalStorage<FsPromises.FileHandle[]>();
vi.mock('node:fs/promises', async (importOriginal) => {
  const filesystem = await importOriginal<typeof FsPromises>();
  return {
    ...filesystem,
    async open(...args: Parameters<typeof filesystem.open>) {
      const handle = await filesystem.open(...args);
      const asset = /\/skills\/(.+)$/.exec(String(args[0]))?.[1];
      if (asset) skillAssetReads.getStore()?.push(asset);
      if (/\/allrice-panel-[^/]+\/bytes$/.test(String(args[0])))
        panelSpoolHandles.getStore()?.push(handle);
      return handle;
    },
  };
});
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'Cookie authenticated n4 panel HTTP with real PostgreSQL and immutable storage',
  () => {
    let f: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let server: ReturnType<typeof createServer>, base: string;
    let handlers: ReturnType<typeof createEmployeePanelsHandlers>;
    const running = new Set<Promise<void>>();
    const fixtureAssets = new Map<string, Uint8Array>();
    let fixtureDocument: string | undefined;
    let observeAuthoredBrowserReceipt:
      ((request: Request, draftId: string, status: number) => void) | undefined;
    let receiptGate:
      | {
          requestId: string;
          beforeRead?(): Promise<void>;
          beforeReply?(): Promise<void>;
        }
      | undefined;
    let unavailableOriginalReceipt: string | undefined;
    let dropPublishReply = false;
    let incompleteReply: ServerResponse | undefined;
    const publishWrites: string[] = [];
    const publicationActions: string[] = [];
    const receiptReads: string[] = [];
    let referenceWrites = 0;
    const publicationStatuses: number[] = [];

    const routeNames: Record<
      string,
      keyof ReturnType<typeof createEmployeePanelsHandlers>
    > = {
      'GET materials': 'queryMaterials',
      'GET materials/options': 'publicationOptions',
      'GET materials/revisions/:revisionId/selection': 'selectMaterial',
      'GET materials/revisions/:revisionId/preview': 'previewMaterial',
      'GET materials/revisions/:revisionId/download': 'downloadMaterial',
      'POST materials/publications': 'publish',
      'POST materials/publications/:sourceId': 'changePublication',
      'POST materials/sources/:sourceId': 'changeSource',
      'GET deliverables': 'listDeliverables',
      'POST deliverables': 'uploadDeliverable',
      'POST deliverables/:objectId/reference': 'captureReference',
      'GET materials/revisions/:revisionId': 'readPreparedReference',
      'PUT deliverables/:objectId/favorite': 'favorite',
      'GET deliverables/:objectId/preview': 'previewDeliverable',
      'GET deliverables/:objectId/download': 'downloadDeliverable',
      'GET write-receipts/:requestId': 'readWriteReceipt',
    };
    const readShelf: Record<string, typeof readCapabilityScenes> = {
      'GET skills': readEmployeeSkills,
      'GET vocational-skills': readVocationalSkills,
      'HEAD vocational-skills': readVocationalSkills,
      'POST vocational-skills': changeVocationalSkill,
      'GET scene-skills': readCapabilityScenes,
      'GET subagent-plugin': readSubagentPlugin,
      'POST subagent-plugin': changeSubagentPlugin,
    };
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
      vi.stubEnv('ALLRICE_LOCAL_PORTAL', 'unified');
      // The real processor retains its legacy vector column write. Match the
      // reference PG fixtures: owned relations first, existing public types last.
      f = await createRuntimeFixtureDatabase();
      const [fixtureScope] = await f.db`select current_schema() as schema,
        exists(select 1 from pg_catalog.pg_extension e
          join pg_catalog.pg_namespace n on n.oid=e.extnamespace
          where e.extname='vector'
            and to_regtype(format('%I.vector',n.nspname))=to_regtype('vector')) as vector_visible,
        (select count(*)>0 and bool_and(to_regclass(quote_ident(c.relname))::oid=c.oid)
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid=c.relnamespace
          where n.nspname=current_schema() and starts_with(c.relname,'allrice_')
            and c.relkind in ('r','p','v','m','S','f')) as relations_owned`;
      expect(fixtureScope).toMatchObject({
        vector_visible: true,
        relations_owned: true,
      });
      expect(fixtureScope!.schema).toMatch(/^p25_[a-f0-9]{32}$/);
      vi.spyOn(database, 'getDatabase').mockReturnValue(f.db);
      handlers = createEmployeePanelsHandlers({
        ...employeePanelsDependencies,
        storage: () => runtimeFixtureStorage(f.db),
      });
      server = createServer((incoming, outgoing) => {
        const work = cookieScope.run(
          incoming.headers.cookie ?? '',
          async () => {
            const stop = new AbortController();
            incoming.once('aborted', () =>
              stop.abort(Error('client disconnected')),
            );
            outgoing.once('close', () => {
              if (!outgoing.writableFinished)
                stop.abort(Error('client disconnected'));
            });
            const chunks: Buffer[] = [];
            for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
            const headers = new Headers();
            for (const [key, value] of Object.entries(incoming.headers))
              if (value !== undefined)
                headers.set(
                  key,
                  Array.isArray(value) ? value.join(',') : value,
                );
            const request = new Request(base + incoming.url, {
              method: incoming.method,
              headers,
              ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
              signal: stop.signal,
            });
            const url = new URL(request.url);
            const asset = fixtureAssets.get(url.pathname);
            if (asset) {
              outgoing.writeHead(200, {
                'content-type': url.pathname.endsWith('.css')
                  ? 'text/css'
                  : 'application/javascript',
              });
              outgoing.end(asset);
              return;
            }
            if (url.pathname === '/fixture/panels' && fixtureDocument) {
              outgoing.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
              });
              outgoing.end(fixtureDocument);
              return;
            }
            const content =
              /^\/api\/v1\/employee-instances\/([^/]+)\/content$/.exec(
                url.pathname,
              );
            if (
              content ||
              url.pathname === '/api/v1/memories' ||
              url.pathname.startsWith('/api/v1/memories/')
            ) {
              const [, , , , id, operation] = url.pathname.split('/');
              const target = { params: Promise.resolve({ id: id! }) };
              const response = content
                ? await readDetails(request, {
                    params: Promise.resolve({ id: content[1]! }),
                  })
                : request.method === 'POST' && !id
                  ? await addMemory(request)
                  : request.method === 'POST' && id === 'clear'
                    ? await clearMemories(request)
                    : request.method === 'POST' && id === 'check'
                      ? await checkMemory(request)
                      : request.method === 'PATCH'
                        ? await editMemory(request, target)
                        : request.method === 'DELETE'
                          ? await deleteMemory(request, target)
                          : request.method === 'GET' && id === 'manage'
                            ? await manageMemory(request)
                            : request.method === 'GET' && operation === 'source'
                              ? await readMemorySource(request, target)
                              : request.method === 'GET' && !operation
                                ? await readMemory(request, target)
                                : new Response(null, { status: 405 });
              outgoing.writeHead(
                response.status,
                Object.fromEntries(response.headers),
              );
              outgoing.end(Buffer.from(await response.arrayBuffer()));
              return;
            }
            const employeeModule =
              /^\/api\/v1\/employee-instances\/([^/]+)\/modules$/.exec(
                url.pathname,
              );
            if (request.method === 'GET' && employeeModule) {
              const response = await readEmployeeModules(request, {
                params: Promise.resolve({ id: employeeModule[1]! }),
              });
              outgoing
                .writeHead(
                  response.status,
                  Object.fromEntries(response.headers),
                )
                .end(Buffer.from(await response.arrayBuffer()));
              return;
            }
            const pieces = url.pathname.split('/').slice(5);
            const panelEmployeeInstanceId = pieces.shift()!;
            if (
              pieces.length === 3 &&
              pieces[0] === 'skills' &&
              pieces[1] === 'authored'
            ) {
              const route = {
                params: Promise.resolve({
                  panelEmployeeInstanceId,
                  draftId: pieces[2]!,
                }),
              };
              const response =
                request.method === 'GET'
                  ? await readAuthoredSkill(request, route)
                  : request.method === 'POST'
                    ? await confirmAuthoredSkill(request, route)
                    : new Response(null, { status: 405 });
              if (
                incoming.headers['x-fixture-authored-browser-request'] === '1'
              )
                observeAuthoredBrowserReceipt?.(
                  request,
                  pieces[2]!,
                  response.status,
                );
              outgoing
                .writeHead(
                  response.status,
                  Object.fromEntries(response.headers),
                )
                .end(Buffer.from(await response.arrayBuffer()));
              return;
            }
            const readCapability =
              readShelf[request.method + ' ' + pieces.join('/')];
            if (readCapability) {
              const response = await readCapability(request, {
                params: Promise.resolve({ panelEmployeeInstanceId }),
              });
              outgoing
                .writeHead(
                  response.status,
                  Object.fromEntries(response.headers),
                )
                .end(Buffer.from(await response.arrayBuffer()));
              return;
            }
            const parts = pieces.map((part, index) =>
              index === 2 &&
              pieces[0] === 'materials' &&
              pieces[1] === 'revisions'
                ? ':revisionId'
                : index === 2 &&
                    pieces[0] === 'materials' &&
                    ['publications', 'sources'].includes(pieces[1]!)
                  ? ':sourceId'
                  : index === 1 && pieces[0] === 'deliverables'
                    ? ':objectId'
                    : index === 1 && pieces[0] === 'write-receipts'
                      ? ':requestId'
                      : part,
            );
            const name = routeNames[`${incoming.method} ${parts.join('/')}`];
            if (!name) {
              outgoing.writeHead(404).end();
              return;
            }
            const params: {
              panelEmployeeInstanceId: string;
              revisionId?: string;
              sourceId?: string;
              objectId?: string;
              requestId?: string;
            } = { panelEmployeeInstanceId };
            parts.forEach((part, index) => {
              if (part === ':revisionId') params.revisionId = pieces[index];
              if (part === ':sourceId') params.sourceId = pieces[index];
              if (part === ':objectId') params.objectId = pieces[index];
              if (part === ':requestId') params.requestId = pieces[index];
            });
            if (
              name === 'readWriteReceipt' &&
              unavailableOriginalReceipt &&
              params.requestId === unavailableOriginalReceipt
            ) {
              unavailableOriginalReceipt = undefined;
              outgoing.writeHead(503, { 'Cache-Control': 'no-store' }).end();
              return;
            }
            const gate =
              name === 'readWriteReceipt' &&
              receiptGate?.requestId === params.requestId
                ? receiptGate
                : undefined;
            await gate?.beforeRead?.();
            const response = await handlers[name](request, {
              params: Promise.resolve(params),
            });
            if (fixtureDocument && name === 'captureReference')
              referenceWrites++;
            if (fixtureDocument && name === 'readWriteReceipt')
              receiptReads.push(params.requestId!);
            await gate?.beforeReply?.();
            if (
              fixtureDocument &&
              (name === 'publish' || name === 'changePublication')
            ) {
              const { requestId } = JSON.parse(
                Buffer.concat(chunks).toString('utf8'),
              );
              if (name === 'publish') {
                publishWrites.push(requestId);
                publicationStatuses.push(response.status);
              } else publicationActions.push(requestId);
              if (dropPublishReply && response.ok) {
                dropPublishReply = false;
                await response.body?.cancel();
                incompleteReply = outgoing;
                outgoing.writeHead(response.status, {
                  'Content-Type': 'application/json',
                  'Content-Length': '100',
                });
                outgoing.write('{"sourceId":');
                await once(outgoing, 'close');
                return;
              }
            }
            outgoing.writeHead(
              response.status,
              Object.fromEntries(response.headers),
            );
            if (response.body)
              await pipeline(
                Readable.fromWeb(
                  response.body as Parameters<typeof Readable.fromWeb>[0],
                ),
                outgoing,
                { signal: stop.signal },
              );
            else outgoing.end();
          },
        );
        running.add(work);
        void work
          .catch((error: unknown) =>
            outgoing.destroy(
              error instanceof Error ? error : Error('response failed'),
            ),
          )
          .finally(() => running.delete(work));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('test listener missing');
      base = `http://127.0.0.1:${address.port}`;
    }, 120000);
    afterAll(async () => {
      await Promise.allSettled([...running]);
      if (server)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (f) await f.close();
    }, 30000);
    async function person(
      role: 'admin' | 'member' | 'viewer' = 'admin',
      organizationSlug = 'panel-' + randomUUID(),
      employeeKey = 'panels',
      workspaceSlug = 'default',
    ) {
      const p = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug,
          organizationName: 'Panel company',
          workspaceSlug,
          workspaceName: 'Panel workspace',
          email: randomUUID() + '@example.test',
          displayName: 'Panel owner',
          role,
        },
        f.db,
      );
      const login = await createSession(p.user.id),
        context = await authenticateSession(login.token, {
          organizationId: p.organizationId,
          workspaceId: p.workspaceId,
        });
      if (!context) throw Error('test login failed');
      const employeeId = randomUUID(),
        versionId = randomUUID(),
        assignmentId = randomUUID();
      const manifest = employeeManifest({
        key: employeeKey,
        name: 'Panels',
        description: 'Ordinary file management; no execution',
        toolNames: [],
      });
      await f.db`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
      values(${employeeId},${p.organizationId},${p.workspaceId},${employeeKey},'Panels')`;
      await f.db`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
      values(${versionId},${p.organizationId},${p.workspaceId},${employeeId},1,'Panels',${manifest.provider.model},${manifest.systemPrompt},${f.db.json(manifest.capabilities)},${employeeManifestChecksum(manifest)},${f.db.json(manifest)},${f.db.json(manifest.provider)})`;
      await f.db`insert into allrice_employee_assignments(id,organization_id,workspace_id,employee_id,employee_version_id,user_id)
      values(${assignmentId},${p.organizationId},${p.workspaceId},${employeeId},${versionId},${p.user.id})`;
      await ensureGeneralEmployeeInstance(f.db, assignmentId);
      const selection = {
        workspaceId: p.workspaceId,
        employeeInstanceId: assignmentId,
      };
      const fetcher: typeof fetch = (path, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set('Cookie', 'allrice_session=' + login.token);
        if (!headers.has('Origin')) headers.set('Origin', base);
        headers.set('Connection', 'close');
        return fetch(new URL(String(path), base), { ...init, headers });
      };
      const options = { fetch: fetcher, expectedViewerId: p.user.id };
      return {
        context,
        login,
        selection,
        options,
        client: createEmployeePanelsHttpClient(selection, options),
        employeeId,
        versionId,
      };
    }
    async function release(...people: Awaited<ReturnType<typeof person>>[]) {
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: people.map((p) => ({
          organizationId: p.context.organizationId,
          personId: p.context.actor.id,
        })),
      };
      await f.db`insert into allrice_settings(scope_type,key,value) values('system','d_entry_rollout_policy',${f.db.json(policy)})
      on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
    }
    async function seedLegacyThread(p: Awaited<ReturnType<typeof person>>) {
      const id = randomUUID();
      // A preexisting thread supplies the durable generation without admitting legacy execution.
      await f.db`insert into allrice_chat_sessions(
        id, organization_id, workspace_id, owner_id, title, employee_assignment_id,
        employee_instance_id, employee_version_id, execution_generation
      ) values(${id},${p.context.organizationId},${p.selection.workspaceId},
        ${p.context.actor.id},'Legacy thread',${p.selection.employeeInstanceId},
        ${p.selection.employeeInstanceId},${p.versionId},'3.x')`;
      return id;
    }

    async function openVocationalCutover() {
      const [cutover] = await f.db<{ id: string }[]>`
        insert into allrice_settings(scope_type,key,value)
        values('system','d_entry_account_cutover',${f.db.json({
          cutoverId: randomUUID(),
          fence: randomUUID(),
          plan: 'a'.repeat(64),
          generation: '1',
          state: 'new-open',
          activation: 'b'.repeat(64),
        })}) returning id`;
      return () => f.db`delete from allrice_settings where id=${cutover!.id}`;
    }

    it('bounds the vocational catalog snapshot with 0, 1, 8 and 50 other employees and bindings', async () => {
      const fixture = await person();
      await release(fixture);
      const { context, selection, versionId } = fixture;
      const {
        organizationId,
        actor: { id: ownerId },
      } = context;
      const { workspaceId, employeeInstanceId: anchor } = selection;
      const signal = new AbortController().signal;
      const siblings = Array.from({ length: 50 }, () => randomUUID());
      const installationId = randomUUID(),
        skillVersion = randomUUID();
      const closeCutover = await openVocationalCutover();
      try {
        let previous = 0;
        let invocableBudget: number | undefined;
        let collisionName = '';
        for (const size of [0, 1, 8, 50]) {
          const added = siblings.slice(previous, size);
          if (added.length) {
            await f.db.begin(async (tx) => {
              await tx`insert into allrice_employee_instances
                (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,creation_request_id,creation_input)
                select id,${organizationId},${workspaceId},${ownerId},${anchor},'custom',${versionId},gen_random_uuid(),'{}'::jsonb
                from unnest(${tx.array(added)}::uuid[]) as ids(id)`;
              await tx`insert into allrice_personal_skill_bindings
                (organization_id,workspace_id,owner_id,instance_id,installation_id,enabled)
                select ${organizationId},${workspaceId},${ownerId},id,${installationId},true
                from unnest(${tx.array(added)}::uuid[]) as ids(id)`;
            });
          }
          const queries: string[] = [];
          const connections = new Set<number>();
          const debug = f.db.options.debug;
          f.db.options.debug = (connection, sql) => {
            connections.add(connection);
            queries.push(sql.replaceAll(/\s+/g, ' ').trim());
          };
          const started = performance.now();
          const catalog = await getVocationalSkillPanelCatalog(
            context,
            anchor,
            vocationalManagedTools,
            signal,
          ).finally(() => {
            f.db.options.debug = debug;
          });
          const principalReads = queries.filter((query) =>
            query.startsWith(
              'select d.id as department_id,coalesce(p.content_maintenance_level',
            ),
          ).length;
          console.info(
            'VOCATIONAL_CATALOG_SNAPSHOT',
            JSON.stringify({
              otherEmployees: size,
              bindings: size,
              queries: queries.length,
              principalReads,
              connections: connections.size,
              elapsedMs: Math.round((performance.now() - started) * 10) / 10,
            }),
          );
          expect(principalReads).toBe(1);
          expect(queries.length).toBeLessThanOrEqual(16);
          expect(connections.size).toBe(1);
          expect(queries.filter((query) => /^begin\b/i.test(query))).toEqual([
            'begin isolation level repeatable read read only',
          ]);
          expect(
            queries.some((query) =>
              /\bfor (share|update|no key update)\b/i.test(query),
            ),
          ).toBe(false);
          expect(catalog.employee).toMatchObject({
            instanceId: anchor,
            canInstall: true,
            personalSkills: [],
          });

          const builtins = catalog.official.filter(
            ({ state }) => state === 'builtin',
          );
          expect(builtins.length).toBeGreaterThan(1);
          if (size === 0) {
            expect(catalog.library).toEqual([]);
            collisionName = builtins[0]!.name;
            const originalText = 'Catalog query budget fixture';
            const checksum =
              'sha256:' +
              createHash('sha256').update(originalText).digest('hex');
            const definition = {
              name: collisionName,
              description: originalText,
              content: originalText,
              checksum,
              invocation: { modelInvocable: true, userInvocable: true },
            };
            await f.db.begin(async (tx) => {
              await tx`insert into allrice_personal_skill_installations
                (id,organization_id,owner_id,name,state,current_version_id)
                values(${installationId},${organizationId},${ownerId},${collisionName},'installed',${skillVersion})`;
              await tx`insert into allrice_personal_skill_versions
                (id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum)
                values(${skillVersion},${organizationId},${ownerId},${installationId},1,${tx.json(
                  {
                    kind: 'attachment',
                    objectId: randomUUID(),
                    fileName: 'SKILL.md',
                    originalChecksum: checksum,
                    byteLength: Buffer.byteLength(originalText),
                  },
                )},${originalText},${tx.json(definition)},${runtimePolicyDigest(definition)})`;
            });
          } else {
            expect(catalog.library).toHaveLength(1);
            expect(catalog.library[0]!.name).toBe(collisionName);
            expect(
              catalog.library[0]!.bindings.map(
                ({ instanceId }) => instanceId,
              ).sort(),
            ).toEqual(siblings.slice(0, size).sort());
          }
          expect(
            builtins.find(({ name }) => name === collisionName)
              ?.enabledEmployeeIds,
          ).toEqual([anchor]);
          expect(
            builtins
              .find(({ name }) => name !== collisionName)!
              .enabledEmployeeIds.slice()
              .sort(),
          ).toEqual([anchor, ...siblings.slice(0, size)].sort());
          const invocableQueries: string[] = [];
          const invocableConnections = new Set<number>();
          f.db.options.debug = (connection, sql) => {
            invocableConnections.add(connection);
            invocableQueries.push(sql);
          };
          const invocable = await getDraftInvocableSkillCatalog(
            context,
            anchor,
            signal,
          ).finally(() => {
            f.db.options.debug = debug;
          });
          invocableBudget ??= invocableQueries.length;
          expect(invocableQueries.length).toBe(invocableBudget);
          expect(invocableConnections.size).toBe(1);
          expect(
            invocable.find(({ name }) => name === collisionName),
          ).toMatchObject({
            name: collisionName,
            revision: expect.stringMatching(/^sha256:/),
            modelInvocable: true,
          });
          expect(invocable.every((entry) => !('content' in entry))).toBe(true);
          console.info('DRAFT_INVOCABLE_BUDGET', {
            bindings: size,
            queries: invocableQueries.length,
            connections: invocableConnections.size,
          });
          previous = size;
        }
      } finally {
        await closeCutover();
      }
    });

    it('measures the real skill and plugin panel reads and writes', async () => {
      const owner = await person();
      await release(owner);
      const instance = await createEmployeeInstance(owner.context, {
        workspaceId: owner.selection.workspaceId,
        expectedOwnerId: owner.context.actor.id,
        requestId: randomUUID(),
        profile: { name: '职业技能验收' },
      });
      const { workspaceId, id: panelEmployeeInstanceId } = instance;
      const thread = await createChatSession(
        owner.context,
        { workspaceId, employeeInstanceId: panelEmployeeInstanceId },
        { executionGeneration: '4.0' },
      );
      const params = Promise.resolve({
        panelEmployeeInstanceId,
        id: panelEmployeeInstanceId,
      });
      const headers = {
        origin: base,
        'content-type': 'application/json',
        'x-allrice-expected-viewer-id': owner.context.actor.id,
        'x-allrice-expected-session-id': owner.context.sessionId,
      };
      async function measure(
        label: string,
        route: string,
        handle: (
          req: Request,
          input: { params: typeof params },
        ) => Promise<Response>,
        init?: RequestInit,
      ) {
        const url = new URL(route, base);
        url.searchParams.set('workspaceId', workspaceId);
        url.searchParams.set('threadId', thread.id);
        const sql: string[] = [];
        const connections = new Set<number>();
        const files: string[] = [];
        const debug = f.db.options.debug;
        f.db.options.debug = (connection, query) => {
          connections.add(connection);
          sql.push(query.replaceAll(/\s+/g, ' ').trim());
        };
        const started = performance.now();
        try {
          const response = await skillAssetReads.run(files, () =>
            cookieScope.run('allrice_session=' + owner.login.token, () =>
              handle(new Request(url, { headers, ...init }), { params }),
            ),
          );
          const elapsedMs = Math.round((performance.now() - started) * 10) / 10;
          const data = await response.json();
          const metrics = {
            label,
            status: response.status,
            elapsedMs,
            selects: sql.filter((query) => /^(select|with) /i.test(query))
              .length,
            queries: sql.length,
            connections: connections.size,
            loginReads: sql.filter((query) =>
              /allrice_sessions\b.*token_hash/i.test(query),
            ).length,
            packageVerify: sql.filter((query) =>
              /select content,digest from allrice_company_asset_revisions/.test(
                query,
              ),
            ).length,
            personalPackageReads: sql.filter((query) =>
              /select definition,resource_manifest from allrice_personal_skill_versions/.test(
                query,
              ),
            ).length,
            assetOpens: files.length,
            rowLocks: sql.filter((query) =>
              /\bfor (share|update|no key update)\b/i.test(query),
            ).length,
          };
          console.info('EMPLOYEE_PANEL_PATH', JSON.stringify(metrics));
          expect(response.status, label).toBe(200);
          if (!init?.method) expect(metrics.rowLocks, label).toBe(0);
          const maxQueries: Record<string, number> = {
            'general-skills': 32,
            'vocational-skills': 40,
            'team-task-read': 28,
            'subagent-read': 31,
            'brand-media-shelf': 8,
          };
          if (maxQueries[label] !== undefined)
            expect(metrics.queries, label).toBeLessThanOrEqual(
              maxQueries[label]!,
            );
          const managedWrite =
            (label.startsWith('team-task-') || label.startsWith('subagent-')) &&
            init?.method === 'POST';
          expect(metrics.loginReads, label).toBeLessThanOrEqual(
            managedWrite ? 3 : 2,
          );
          if (label === 'vocational-skills') {
            expect(metrics.assetOpens).toBe(2);
            expect(metrics.packageVerify).toBe(0);
            expect(metrics.connections).toBe(1);
          }
          return data;
        } finally {
          f.db.options.debug = debug;
        }
      }
      async function expirePortalDuring(
        route: string,
        handle: Parameters<typeof measure>[2],
        shouldExpire: (query: string) => boolean,
        init?: RequestInit,
        expectedStatus = 401,
      ) {
        const host = 'allrice-snow.bplabs.xyz';
        const origin = 'https://' + host;
        const url = new URL(route, origin);
        url.searchParams.set('workspaceId', workspaceId);
        url.searchParams.set('threadId', thread.id);
        const oldSecret = process.env.ALLRICE_PORTAL_SESSION_SECRET;
        const oldEnabled = process.env.ALLRICE_PORTAL_AUTH_ENABLED;
        process.env.ALLRICE_PORTAL_AUTH_ENABLED = '1';
        process.env.ALLRICE_PORTAL_SESSION_SECRET = randomUUID();
        const debug = f.db.options.debug;
        try {
          const portal = resolvePortal(host);
          expect(portal?.kind).toBe('tenant');
          const signed = createPortalSession({
            portal: portal!,
            subject: owner.context.actor.id,
            organizationId: owner.context.organizationId,
            workspaceId,
          });
          const cookie =
            'allrice_session=' +
            owner.login.token +
            '; ' +
            portalSessionCookieName +
            '=' +
            signed.value;
          let expired = false;
          const now = Date.now;
          const clock = vi
            .spyOn(Date, 'now')
            .mockImplementation(() =>
              expired ? signed.expiresAt.getTime() : now(),
            );
          f.db.options.debug = (_connection, query) => {
            if (!expired) expired = shouldExpire(query);
          };
          try {
            const response = await cookieScope.run(cookie, () =>
              handle(
                new Request(url, {
                  ...init,
                  headers: { ...headers, origin, host, cookie },
                }),
                { params },
              ),
            );
            const body = await response.text();
            expect(
              expired,
              `the signed Cookie for ${route} expired at the database boundary, HTTP ${response.status}: ${body}`,
            ).toBe(true);
            expect(response.status).toBe(expectedStatus);
            return body;
          } finally {
            clock.mockRestore();
          }
        } finally {
          f.db.options.debug = debug;
          if (oldSecret === undefined)
            delete process.env.ALLRICE_PORTAL_SESSION_SECRET;
          else process.env.ALLRICE_PORTAL_SESSION_SECRET = oldSecret;
          if (oldEnabled === undefined)
            delete process.env.ALLRICE_PORTAL_AUTH_ENABLED;
          else process.env.ALLRICE_PORTAL_AUTH_ENABLED = oldEnabled;
        }
      }
      async function readDuringConcurrentChange(
        route: string,
        handle: Parameters<typeof measure>[2],
        snapshotNumber: number,
        commitChange: (loginId: string) => PromiseLike<unknown>,
      ) {
        const login = await createSession(owner.context.actor.id);
        const url = new URL(route, base);
        url.searchParams.set('workspaceId', workspaceId);
        url.searchParams.set('threadId', thread.id);
        const begin = f.db.begin;
        let snapshots = 0;
        let changed = false;
        const transaction = vi
          .spyOn(f.db, 'begin')
          .mockImplementation((mode, read) => {
            if (
              typeof mode !== 'string' ||
              !mode.startsWith('isolation level ') ||
              ++snapshots !== snapshotNumber
            )
              return Reflect.apply(begin, f.db, [mode, read]);
            return begin(mode, async (tx) => {
              const [session] = await tx<{ live: boolean }[]>`
                select revoked_at is null as live
                from allrice_sessions where id=${login.id}`;
              expect(session?.live).toBe(true);
              await commitChange(login.id);
              changed = true;
              return read(tx);
            });
          });
        try {
          const response = await cookieScope.run(
            'allrice_session=' + login.token,
            () =>
              handle(
                new Request(url, {
                  headers: {
                    ...headers,
                    'x-allrice-expected-session-id': login.id,
                  },
                }),
                { params },
              ),
          );
          expect(changed, route).toBe(true);
          return response;
        } finally {
          transaction.mockRestore();
        }
      }
      const revokeLogin = (loginId: string) =>
        f.db`update allrice_sessions
          set revoked_at=clock_timestamp() where id=${loginId}`;
      const panel = '/api/v1/d-entry/panels/' + panelEmployeeInstanceId;
      const post = (input: object, method = 'POST') => ({
        method,
        body: JSON.stringify(input),
      });
      expect(
        await measure('general-skills', panel + '/skills', readEmployeeSkills),
      ).toHaveProperty('instanceId', panelEmployeeInstanceId);
      const closeCutover = await openVocationalCutover();
      try {
        const path = panel + '/vocational-skills';
        const catalog = await measure(
          'vocational-skills',
          path,
          readVocationalSkills,
        );
        expect(catalog).toHaveProperty(
          'employee.instanceId',
          panelEmployeeInstanceId,
        );
        const expiredPortal = await expirePortalDuring(
          path,
          readVocationalSkills,
          (sql) => /select i\.\*,v\.version,v\.source,v\.definition/.test(sql),
          undefined,
          403, // The final read gate classifies a lost login as access loss.
        );
        const expiredLogin = await readDuringConcurrentChange(
          path,
          readVocationalSkills,
          1,
          (loginId) => f.db`update allrice_sessions
            set expires_at=clock_timestamp() where id=${loginId}`,
        );
        expect(expiredLogin.status).toBe(403);
        expect(expiredLogin.headers.get('x-allrice-panel-access-loss')).toBe(
          'login',
        );
        for (const deniedCatalog of [
          JSON.parse(expiredPortal),
          await expiredLogin.json(),
        ]) {
          expect(deniedCatalog).not.toHaveProperty('employee');
          expect(deniedCatalog).not.toHaveProperty('library');
          expect(deniedCatalog).not.toHaveProperty('official');
        }
        const setRole = (role: 'admin' | 'viewer') =>
          f.db`update allrice_memberships set role=${role}
            where organization_id=${owner.context.organizationId}
              and user_id=${owner.context.actor.id} and active`;
        try {
          const downgraded = await readDuringConcurrentChange(
            path,
            readVocationalSkills,
            1,
            () => setRole('viewer'),
          );
          expect(downgraded.status).toBe(200);
          expect(await downgraded.json()).toMatchObject({
            employee: {
              instanceId: panelEmployeeInstanceId,
              canInstall: false,
            },
          });
        } finally {
          await setRole('admin');
        }
        const skill = OfficialSkillViewSchema.array()
          .parse(catalog.official)
          .find(({ state }) => state === 'uninstalled');
        expect(skill, 'a real published skill is offered').toBeDefined();
        await expirePortalDuring(
          path,
          changeVocationalSkill,
          (sql) => /insert into allrice_personal_skill_receipts/i.test(sql),
          post({
            source: 'official',
            installationId: skill!.id,
            operation: 'install',
            workspaceId,
            requestId: randomUUID(),
            expectedRevision: skill!.revision,
          }),
        );
        const writeSkill = (
          operation: 'install' | 'enable' | 'disable' | 'uninstall',
          expectedRevision: number,
        ) =>
          measure(
            'official-skill-' + operation,
            path,
            changeVocationalSkill,
            post({
              source: 'official',
              installationId: skill!.id,
              workspaceId,
              requestId: randomUUID(),
              expectedRevision,
              operation,
              ...(operation === 'enable' || operation === 'disable'
                ? { instanceId: panelEmployeeInstanceId }
                : {}),
            }),
          );
        expect(await writeSkill('install', skill!.revision)).toMatchObject({
          official: { state: 'installed', revision: 1 },
        });
        expect(await writeSkill('enable', 1)).toMatchObject({
          official: {
            revision: 2,
            enabledEmployeeIds: [panelEmployeeInstanceId],
          },
        });
        expect(await writeSkill('disable', 2)).toMatchObject({
          official: { revision: 3, enabledEmployeeIds: [] },
        });
        expect(await writeSkill('uninstall', 3)).toMatchObject({
          official: { state: 'uninstalled', revision: 4 },
        });
      } finally {
        await closeCutover();
      }
      for (const [plugin, read, change] of [
        ['subagent', readSubagentPlugin, changeSubagentPlugin],
      ] as const) {
        const path = panel + '/' + plugin + '-plugin';
        expect(await measure(plugin + '-read', path, read)).toMatchObject({
          installed: plugin === 'subagent',
          revision: 0,
        });
        const revision = plugin === 'subagent' ? 1 : 0;
        if (plugin === 'subagent')
          expect(
            await measure(
              'subagent-initial-uninstall',
              path,
              change,
              post({
                operation: 'uninstall',
                revision: 0,
              }),
            ),
          ).toMatchObject({ installed: false, revision });
        const install = post({
          operation: 'install',
          revision,
          employeeIds: [panelEmployeeInstanceId],
        });
        await expirePortalDuring(
          path,
          change,
          (sql) =>
            /insert into allrice_settings\(scope_type,scope_id,key,value,updated_by\)/i.test(
              sql,
            ),
          install,
        );
        // The attempted write rolled back. Reusing its original CAS revision
        // with a current login is sufficient to install exactly once.
        expect(
          await measure(plugin + '-install', path, change, install),
        ).toMatchObject({
          installed: true,
          revision: revision + 1,
          enabledEmployeeIds: [panelEmployeeInstanceId],
        });
        expect(
          await measure(
            plugin + '-disable',
            path,
            change,
            post({
              operation: 'configure',
              revision: revision + 1,
              employeeChanges: [
                { employeeId: panelEmployeeInstanceId, enabled: false },
              ],
            }),
          ),
        ).toMatchObject({
          installed: true,
          revision: revision + 2,
          enabledEmployeeIds: [],
        });
        expect(
          await measure(
            plugin + '-uninstall',
            path,
            change,
            post({
              operation: 'uninstall',
              revision: revision + 2,
            }),
          ),
        ).toMatchObject({ installed: false, revision: revision + 3 });
      }
      const modulesPath =
        '/api/v1/employee-instances/' + panelEmployeeInstanceId + '/modules';
      expect(
        await measure('brand-media-read', modulesPath, readEmployeeModules),
      ).toMatchObject({ modules: [{ enabled: false }] });
      const colleague = owner.selection.employeeInstanceId;
      const query = new URLSearchParams({ view: 'vocational' });
      query.append('employeeId', panelEmployeeInstanceId);
      query.append('employeeId', colleague);
      const groupedPath = modulesPath + '?' + query;
      const expiredBrandShelf = await expirePortalDuring(
        groupedPath,
        readEmployeeModules,
        (sql) => /join allrice_employee_module_bindings/i.test(sql),
      );
      expect(JSON.parse(expiredBrandShelf)).not.toHaveProperty('bindings');
      expect(
        await measure('brand-media-shelf', groupedPath, readEmployeeModules),
      ).toMatchObject({
        bindings: [panelEmployeeInstanceId, colleague]
          .sort()
          .map((instanceId) =>
            expect.objectContaining({
              instanceId,
              entry: expect.objectContaining({ enabled: false }),
            }),
          ),
      });
      const installBrand = post({
        workspaceId,
        instanceId: panelEmployeeInstanceId,
        requestId: randomUUID(),
        release: brandMediaRelease,
      });
      await expirePortalDuring(
        panel + '/modules',
        addCapabilityModule,
        (sql) => /insert into allrice_brand_content_requests/i.test(sql),
        installBrand,
      );
      expect(
        await measure(
          'brand-media-install',
          panel + '/modules',
          addCapabilityModule,
          installBrand,
        ),
      ).toMatchObject({
        binding: { instanceId: panelEmployeeInstanceId },
        replayed: false,
      });
      const loggedOutShelf = await readDuringConcurrentChange(
        groupedPath,
        readEmployeeModules,
        1,
        revokeLogin,
      );
      expect(loggedOutShelf.status).toBe(401);
      expect(await loggedOutShelf.json()).not.toHaveProperty('bindings');
      const withdrawnEmployee = await readDuringConcurrentChange(
        groupedPath,
        readEmployeeModules,
        1,
        () => f.db`update allrice_employee_assignments set active=false
          where id=(select assignment_id from allrice_employee_instances
            where id=${colleague})`,
      );
      expect(withdrawnEmployee.status).toBe(404);
      expect(await withdrawnEmployee.json()).not.toHaveProperty('bindings');
      const withdrawnWorkspace = await readDuringConcurrentChange(
        groupedPath,
        readEmployeeModules,
        1,
        () => f.db`update allrice_memberships set active=false
          where organization_id=${owner.context.organizationId}
            and user_id=${owner.context.actor.id}
            and (workspace_id is null or workspace_id=${workspaceId})`,
      );
      expect(withdrawnWorkspace.status).toBe(403);
      expect(
        withdrawnWorkspace.headers.get('x-allrice-panel-access-loss'),
      ).toBe('workspace');
      expect(await withdrawnWorkspace.json()).not.toHaveProperty('bindings');
    });

    it('serves the retained scene catalog only to its current Cookie, employee and 4.0 thread', async () => {
      const owner = await person();
      const outsider = await person();
      await release(owner, outsider);
      const thread = await createChatSession(owner.context, owner.selection, {
        executionGeneration: '4.0',
      });
      const read = (
        caller: typeof owner,
        threadId = thread.id,
        loginSession = caller.context.sessionId,
      ) =>
        caller.options.fetch(
          '/api/v1/d-entry/panels/' +
            owner.selection.employeeInstanceId +
            '/scene-skills?' +
            new URLSearchParams({
              workspaceId: owner.selection.workspaceId,
              threadId,
            }),
          {
            headers: {
              'x-allrice-expected-viewer-id': caller.context.actor.id,
              'x-allrice-expected-session-id': loginSession,
            },
          },
        );
      const current = await read(owner);
      expect(current.status).toBe(200);
      expect(current.headers.get('cache-control')).toBe('private, no-store');
      expect(await current.json()).toMatchObject({
        source: 'published',
        instanceId: owner.selection.employeeInstanceId,
        skills: [],
      });
      expect(
        (await read(owner, thread.id, outsider.context.sessionId)).status,
      ).toBe(403);
      expect((await read(owner, await seedLegacyThread(owner))).status).toBe(
        403,
      );
      expect([403, 404]).toContain((await read(outsider)).status);
      await revokeSession(owner.login.token);
      const withdrawn = await read(owner);
      expect(withdrawn.status).toBe(401);
      expect(await withdrawn.json()).not.toHaveProperty('catalog');
    });

    const signal = () => new AbortController().signal;
    async function bindDirectoryThread(
      p: Awaited<ReturnType<typeof person>>,
      threadId: string,
    ) {
      const selection = { ...p.selection, threadId };
      const identity = await requireDEntryNativeIdentity(p.context, selection);
      const host = {
        binding: {
          organizationId: identity.organizationId,
          personId: identity.personId,
          vmId: 'fixture-pinned-vm',
          instanceId: 'fixture-born-instance',
          leaseEpoch: 1,
        },
        bindingRef: 'fixture-native-dock-binding',
        rosterDigest: 'fixture-enrolled-roster',
      };
      await ensureDEntryNativeRoot(p.context, selection, identity, {
        operationId: randomUUID(),
        host,
        signal: signal(),
        create: async () => ({ host, nativeSessionId: 'fixture-' + threadId }),
      });
      return selection;
    }
    function uploadInput(
      p: Awaited<ReturnType<typeof person>>,
      name = '同名.txt',
      text = '收款口径。\n中文第二行。',
    ) {
      return {
        workspaceId: p.selection.workspaceId,
        requestId: randomUUID(),
        fileName: name,
        mediaType: 'text/plain',
        contentBase64: Buffer.from(text).toString('base64'),
      };
    }
    async function processed(revisionId: string, text: string) {
      await f.db`update allrice_knowledge_processing set updated_at='2000-01-01' where revision_id=${revisionId}`;
      const claim = await claimReferenceProcessing();
      expect(claim?.revisionId).toBe(revisionId);
      if (!claim) throw Error('claim missing');
      await finishReferenceProcessing(
        claim,
        [{ content: text, start: 0, end: text.length }],
        {
          text,
          kind: 'text',
          warnings: [],
          units: [{ label: '正文', start: 0, end: text.length }],
        },
      );
    }
    async function raw(
      p: Awaited<ReturnType<typeof person>>,
      path: string,
      init: RequestInit = {},
    ) {
      return p.options.fetch(
        `/api/v1/d-entry/panels/${p.selection.employeeInstanceId}${path}?workspaceId=${p.selection.workspaceId}`,
        init,
      );
    }
    it('publishes the account subagent invalidation only for a committed setting change', async () => {
      const owner = await person();
      await release(owner);
      const databaseUrl = process.env.ALLRICE_TEST_DATABASE_URL;
      if (!databaseUrl) throw Error('Missing isolated fixture database URL');
      const [scope] = await f.db`select current_schema() as schema`;
      const feed = createDEntryAuthorityFeed(databaseUrl);
      const changed = vi.fn();
      const active = AbortSignal.timeout(10_000);
      try {
        await feed.subscribe(
          {
            changed(change) {
              if (
                change.schema === scope!.schema &&
                change.personId === owner.context.actor.id
              )
                changed(change);
            },
            lost(error) {
              if (!active.aborted) changed(error);
            },
          },
          active,
        );
        const { employeeInstanceId, workspaceId } = owner.selection;
        const url = `${base}/api/v1/d-entry/panels/${employeeInstanceId}/subagent-plugin?workspaceId=${workspaceId}`;
        const uninstall = () =>
          cookieScope.run('allrice_session=' + owner.login.token, () =>
            changeSubagentPlugin(
              new Request(url, {
                method: 'POST',
                headers: {
                  origin: base,
                  'content-type': 'application/json',
                  'x-allrice-expected-viewer-id': owner.context.actor.id,
                },
                body: JSON.stringify({ operation: 'uninstall', revision: 0 }),
                signal: active,
              }),
              {
                params: Promise.resolve({
                  panelEmployeeInstanceId: employeeInstanceId,
                }),
              },
            ),
          );
        const committed = await uninstall();
        expect(committed.status).toBe(200);
        expect(await committed.json()).toMatchObject({
          installed: false,
          revision: 1,
        });
        expect((await uninstall()).status).toBe(409);
        await feed.observeThroughCommit(active);
        expect(changed).toHaveBeenCalledExactlyOnceWith({
          schema: scope!.schema,
          table: 'allrice_subagent_plugin',
          id: null,
          organizationId: owner.context.organizationId,
          workspaceId: null,
          personId: owner.context.actor.id,
        });
      } finally {
        await feed.close();
      }
    });

    async function measureBrowserShelf(
      page: Page,
      originalToken: string,
      otherToken: string,
    ) {
      const requests: { method: string; route: string }[] = [];
      let catalogGate:
        | { entered(): void; released: Promise<void>; release(): void }
        | undefined;
      const holdCatalog = () => {
        let markEntered!: () => void;
        let resolveRelease!: () => void;
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        const released = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });
        const gate = {
          entered: markEntered,
          released,
          release() {
            if (catalogGate === gate) catalogGate = undefined;
            resolveRelease();
          },
        };
        catalogGate = gate;
        return { entered, release: gate.release };
      };
      let checkingNewLogin = false;
      let newLoginChecked!: () => void;
      let releaseNewLogin!: () => void;
      const checkedNewLogin = new Promise<void>((resolve) => {
        newLoginChecked = resolve;
      });
      const releasedNewLogin = new Promise<void>((resolve) => {
        releaseNewLogin = resolve;
      });
      const shelfRoutes =
        /\/api\/v1\/(?:d-entry\/panels\/[^/]+\/(?:skills|vocational-skills|scene-skills|subagent-plugin)|employee-instances\/[^/]+\/modules)(?:\?|$)/;
      const counts = (method: string, route: string) =>
        requests.filter(
          (item) => item.method === method && item.route === route,
        ).length;
      await page.route(shelfRoutes, async (browserRoute) => {
        const request = browserRoute.request();
        const url = new URL(request.url());
        const route = url.pathname.split('/').at(-1)!;
        const method = request.method();
        requests.push({ method, route });
        const headers = { ...request.headers() };
        delete headers.cookie;
        const reply = await page.request.fetch(
          base + url.pathname + url.search,
          {
            method,
            headers: { ...headers, origin: base },
            data: request.postDataBuffer() ?? undefined,
            maxRedirects: 0,
          },
        );
        if (checkingNewLogin) {
          console.info(
            'EMPLOYEE_PANEL_BROWSER_AUTH',
            JSON.stringify({
              route,
              status: reply.status(),
              scope: reply.headers()['x-allrice-panel-access-loss'],
            }),
          );
          if (method === 'HEAD') {
            newLoginChecked();
            await releasedNewLogin;
          }
        }
        if (catalogGate && method === 'GET' && route === 'vocational-skills') {
          catalogGate.entered();
          await catalogGate.released;
        }
        await browserRoute.fulfill({ response: reply });
      });
      const replyFor = (method: string, suffix: string) =>
        page.waitForResponse(
          (reply) =>
            reply.request().method() === method &&
            new URL(reply.url()).pathname.endsWith(suffix),
        );
      const open = () =>
        page.evaluate(() => {
          Reflect.get(window, '__a6Observed').openVocational();
        });
      const shelf = page.getByRole('region', { name: '职业技能', exact: true });
      const close = shelf.getByRole('button', {
        name: '返回聊天',
        exact: true,
      });
      const skill = shelf
        .getByRole('article')
        .filter({ hasText: '工作记录核对' });
      const sections = shelf.getByRole('tablist', { name: '职业技能类型' });
      const filter = shelf.getByRole('tablist', { name: '通用技能筛选' });
      const mark = Date.now();
      await page.clock.setFixedTime(mark);
      const started = performance.now();
      try {
        const queries: string[] = [];
        const debug = f.db.options.debug;
        f.db.options.debug = (_connection, sql) => queries.push(sql);
        const skeleton = shelf.getByRole('status', {
          name: '正在读取职业技能',
        });
        const cold = holdCatalog();
        try {
          const catalogRead = replyFor('GET', '/vocational-skills');
          await open();
          await Promise.race([
            cold.entered,
            catalogRead.then(() => {
              throw Error('The cold catalog response was not held');
            }),
          ]);
          await skeleton.waitFor();
          expect(await shelf.getByRole('article').count()).toBe(0);
          cold.release();
          expect((await catalogRead).status()).toBe(200);
        } finally {
          cold.release();
          f.db.options.debug = debug;
        }
        const inventoryReads = queries.filter((sql) =>
          /select i\.\*,v\.version,v\.source,v\.definition/.test(sql),
        ).length;
        const exactVersionReads = queries.filter((sql) =>
          /select definition,resource_manifest from allrice_personal_skill_versions/.test(
            sql,
          ),
        ).length;
        await skill.waitFor();
        console.info(
          'EMPLOYEE_PANEL_BROWSER',
          JSON.stringify({
            phase: 'first-open',
            elapsedMs: performance.now() - started,
            catalog: counts('GET', 'vocational-skills'),
            general: counts('GET', 'skills'),
            workflows: counts('GET', 'scene-skills'),
            inventoryReads,
            exactVersionReads,
          }),
        );
        expect(counts('GET', 'vocational-skills')).toBe(1);
        expect(counts('GET', 'scene-skills')).toBe(0);
        expect(counts('GET', 'skills')).toBe(0);
        expect(counts('HEAD', 'vocational-skills')).toBe(0);
        expect(inventoryReads).toBe(1);
        expect(exactVersionReads).toBe(0);

        const beforeTabs = requests.length;
        expect(
          await sections.getByRole('tab', { name: /^工作流程/ }).count(),
        ).toBe(0);
        await sections.getByRole('tab', { name: /^通用技能/ }).click();
        await filter.getByRole('tab', { name: /^已安装/ }).click();
        await filter.getByRole('tab', { name: /^我的添加/ }).click();
        await skill.waitFor();
        console.info(
          'EMPLOYEE_PANEL_BROWSER',
          JSON.stringify({
            phase: 'return-tab-and-filters',
            requests: requests.length - beforeTabs,
          }),
        );
        expect(requests).toHaveLength(beforeTabs);

        await close.click();
        await shelf.waitFor({ state: 'hidden' });
        await page.clock.setFixedTime(mark + 300_500);
        const expired = holdCatalog();
        const revalidated = replyFor('GET', '/vocational-skills');
        await open();
        await Promise.race([
          expired.entered,
          revalidated.then(() => {
            throw Error('The expired catalog response was not held');
          }),
        ]);
        await skeleton.waitFor();
        expect(await shelf.getByRole('article').count()).toBe(0);
        console.info(
          'EMPLOYEE_PANEL_BROWSER',
          JSON.stringify({
            phase: 'reopen-pending',
            cachedContentVisible: await skill.isVisible(),
            catalog: counts('GET', 'vocational-skills'),
            accessChecks: counts('HEAD', 'vocational-skills'),
          }),
        );
        expect(await skill.isVisible()).toBe(false);
        expect(counts('GET', 'vocational-skills')).toBe(2);
        expect(counts('HEAD', 'vocational-skills')).toBe(0);
        expired.release();
        expect((await revalidated).status()).toBe(200);
        await skill.waitFor();
        expect(await skeleton.count()).toBe(0);

        const [subagentRead] = await Promise.all([
          replyFor('GET', '/subagent-plugin'),
          sections.getByRole('tab', { name: /^应用插件/ }).click(),
        ]);
        expect(subagentRead.status()).toBe(200);
        expect(
          await shelf.getByText('品牌自媒体', { exact: true }).count(),
        ).toBe(0);
        expect(await shelf.getByText(/暂时无法读取.*插件/).count()).toBe(0);
        const subagent = shelf.getByRole('article', {
          name: '子智能体',
          exact: true,
        });
        const dialog = page.getByRole('dialog', {
          name: '子智能体',
          exact: true,
        });
        await subagent
          .getByRole('button', { name: '已安装', exact: true })
          .click();
        const prepare = dialog.getByRole('switch', {
          name: '验收同事',
          exact: true,
        });
        expect(await prepare.getAttribute('aria-checked')).toBe('true');
        await prepare.click();
        const beforeToggle = counts('GET', 'subagent-plugin');
        const save = dialog.getByRole('button', { name: '保存', exact: true });
        const [committed, refreshed] = await Promise.all([
          replyFor('POST', '/subagent-plugin'),
          replyFor('GET', '/subagent-plugin'),
          save.evaluate((button: HTMLElement) => {
            button.click();
            button.click();
          }),
        ]);
        expect(committed.status()).toBe(200);
        expect(await committed.json()).toMatchObject({
          installed: true,
          revision: 1,
        });
        expect(refreshed.status()).toBe(200);
        expect(await refreshed.json()).toMatchObject({
          installed: true,
          revision: 1,
        });
        await expect
          .poll(() => prepare.getAttribute('aria-checked'))
          .toBe('false');
        console.info(
          'EMPLOYEE_PANEL_BROWSER',
          JSON.stringify({
            phase: 'plugins-and-toggle',
            brandCatalog: counts('GET', 'modules'),
            subagentBeforeToggle: beforeToggle,
            subagentRead: counts('GET', 'subagent-plugin'),
            subagentWrites: counts('POST', 'subagent-plugin'),
          }),
        );
        expect(counts('POST', 'subagent-plugin')).toBe(1);
        expect(counts('GET', 'modules')).toBe(0);
        expect(counts('GET', 'subagent-plugin') - beforeToggle).toBe(1);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await close.click();
        await shelf.waitFor({ state: 'hidden' });

        // The prior AllRice AppFrame still has its old login identity here.
        // A different valid Cookie must retire every old projection on 403.
        const replaceCookie = (token: string) =>
          page.context().addCookies([
            {
              name: 'allrice_session',
              value: token,
              url: base,
              httpOnly: true,
            },
          ]);
        await replaceCookie(otherToken);
        expect(
          (await page.context().cookies(base)).some(
            (cookie) =>
              cookie.name === 'allrice_session' && cookie.value === otherToken,
          ),
        ).toBe(true);
        try {
          checkingNewLogin = true;
          // The catalog is inside its hot window. Hold the real forbidden
          // authority response and require zero old rendering before it lands.
          await page.clock.setFixedTime(mark + 301_000);
          const before = requests.length;
          const denied = replyFor('HEAD', '/vocational-skills');
          await open();
          await checkedNewLogin;
          await skeleton.waitFor();
          expect(await shelf.getByRole('article').count()).toBe(0);
          releaseNewLogin();
          const reply = await denied;
          expect(reply.status()).toBe(403);
          expect(reply.headers()['x-allrice-panel-access-loss']).toBe('login');
          expect(requests.slice(before)).toEqual([
            { method: 'HEAD', route: 'vocational-skills' },
          ]);
          await shelf
            .getByText('当前账号或员工的面板权限已变化。', { exact: true })
            .waitFor();
          expect(await shelf.getByRole('article').count()).toBe(0);
          expect(
            await shelf
              .getByRole('button', { name: '重试', exact: true })
              .count(),
          ).toBe(0);
          await close.click();
          await shelf.waitFor({ state: 'hidden' });
        } finally {
          releaseNewLogin();
          checkingNewLogin = false;
          await replaceCookie(originalToken);
        }
      } finally {
        catalogGate?.release();
        await page.clock.setFixedTime(Date.now());
        await page.unroute(shelfRoutes);
      }
    }

    it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
      'reopens and confirms the same owner’s authored drafts across logins and installs once under concurrent confirmation',
      { timeout: 90_000 },
      async () => {
        const organizationSlug = 'authored-history-' + randomUUID();
        const owner = await person('admin', organizationSlug);
        const other = await person('member', organizationSlug, 'other-panels');
        const otherWorkspace = await person(
          'admin',
          organizationSlug,
          'workspace-panels',
          'another-workspace',
        );
        const otherOrganization = await person();
        for (const { context, selection } of [
          otherWorkspace,
          otherOrganization,
        ])
          await f.db`insert into allrice_memberships
            (id,organization_id,workspace_id,user_id,role)
            values (${randomUUID()},${context.organizationId},${selection.workspaceId},${owner.context.actor.id},'admin')`;
        await release(owner, other, {
          ...owner,
          context: {
            ...owner.context,
            organizationId: otherOrganization.context.organizationId,
          },
        });
        await createEmployeeInstance(owner.context, {
          workspaceId: owner.selection.workspaceId,
          expectedOwnerId: owner.context.actor.id,
          requestId: randomUUID(),
          profile: { name: '验收同事' },
        });
        type Account = {
          context: typeof owner.context;
          selection: { workspaceId: string; employeeInstanceId: string };
        };
        const openThread = (account: Account) =>
          createChatSession(account.context, account.selection, {
            executionGeneration: '4.0',
          });
        const thread = await openThread(owner);
        const otherThread = await openThread(owner);
        const otherUserThread = await openThread(other);
        const scope = await requireEmployeePanelsAccess(owner.context, {
          ...owner.selection,
          threadId: thread.id,
        });
        const runId = randomUUID();
        await f.db`insert into allrice_runs
          (id,organization_id,workspace_id,owner_id,state,execution_spec,input)
          values (${runId},${scope.organizationId},${scope.workspaceId},${scope.personId},'running','{}','{}')`;
        const { employeeRevision, employeeVersionId, ...address } = scope;
        const session = {
          ...address,
          threadId: thread.id,
          vmId: randomUUID(),
          parentNativeSessionId: null,
          cwd: '/work/employees/' + scope.employeeInstanceId,
          preset: {
            employeeRevision,
            employeeVersionId,
            agentPreset: dEntryEmployeeAgentPresetId(
              address.employeeInstanceId,
              employeeRevision,
              employeeVersionId,
            ),
          },
        };
        type NativeRoot = {
          nativeSessionId: string;
          nativeWorkspaceId: string;
        };
        let sequence = 0;
        async function stage(
          native: NativeRoot,
          operation: 'create' | 'update',
          name: string,
          version: string,
        ) {
          const draft = await prepareEmployeeAuthoredSkill(
            {
              operation,
              changeSummary: operation === 'update' ? '增加异常检查' : null,
              skillMd: `---\nname: ${name}\ntitle: 工作记录核对\ndescription: 核对工作记录。\nversion: ${version}\nexamples:\n  - 检查本周记录\n---\n\n核对所有输入并列出差异。\n`,
            },
            signal(),
          );
          const callId = randomUUID();
          const witnessId = randomUUID();
          const draftId = await f.db.begin(async (tx) => {
            await tx`insert into allrice_run_events
              (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
              values (${witnessId},${scope.organizationId},${scope.workspaceId},${runId},${sequence++},
                'harness.native',${tx.json({
                  kind: 'witness',
                  source: 'dsh-native-tool-operation-v1',
                  tool: employeeSkillAuthorRef,
                  nativeSessionId: native.nativeSessionId,
                  callId,
                })})`;
            return stageEmployeeAuthoredSkill(
              tx,
              owner.context,
              { ...session, ...native },
              { runId, witnessId, callId },
              {
                operation,
                name,
                description: draft.definition.description,
                card: draft.card,
                definitionDigest: runtimePolicyDigest(draft.definition),
                changeSummary: draft.args.changeSummary ?? undefined,
                archive: draft.archive,
                attachmentCount: draft.resources.length,
              },
              signal(),
            );
          });
          return { draftId, callId, name, version };
        }
        const require = createRequire(import.meta.url);
        function headers(account: Account) {
          return {
            Origin: base,
            'x-allrice-organization-id': account.context.organizationId!,
            'x-allrice-workspace-id': account.selection.workspaceId,
            'x-allrice-expected-viewer-id': account.context.actor.id,
          };
        }
        function draftUrl(
          account: Account,
          threadId: string,
          id: string,
          origin = base,
        ) {
          const { employeeInstanceId, workspaceId } = account.selection;
          return `${origin}/api/v1/d-entry/panels/${employeeInstanceId}/skills/authored/${id}?workspaceId=${workspaceId}&threadId=${threadId}`;
        }
        const originalUrl = (draftId: string) =>
          draftUrl(owner, thread.id, draftId);
        async function expectDenied(
          page: Page,
          account: Account,
          threadId: string,
          draftId: string,
          statuses = [404],
        ) {
          const url = draftUrl(account, threadId, draftId);
          const authority = headers(account);
          const read = await page.request.get(url, { headers: authority });
          const write = await page.request.post(url, {
            headers: authority,
            data: { enabledEmployeeIds: [] },
          });
          expect(statuses).toContain(read.status());
          expect(statuses).toContain(write.status());
        }
        const fixture = new URL(
          '../../../../packages/dsh-web-composition/tests/fixtures/',
          import.meta.url,
        );
        // Load the installed launcher at runtime to keep Next's ambient types
        // local to the Web fixture.
        const { startInstalledProfile } = await vi.importActual<{
          startInstalledProfile(
            client: URL,
            options: {
              stockLayout: boolean;
              hostFixture: { source: URL; patch: object[] };
            },
          ): Promise<{
            root: string;
            origin: string;
            authUrl: string;
            close(): Promise<void>;
          }>;
        }>('../../../../packages/dsh-web-composition/tests/installed-profile');
        const host = await startInstalledProfile(
          new URL('account-workbench-client.js', fixture),
          {
            stockLayout: true,
            hostFixture: {
              source: new URL('authored-skill-browser-host.js', fixture),
              patch: [
                {
                  id: 'agent-default-model',
                  config: {
                    provider: 'account-workbench-fixture',
                    model: 'authored-fixture',
                  },
                },
              ],
            },
          },
        );
        const browserUrl = (draftId: string) =>
          draftUrl(owner, thread.id, draftId, host.origin);
        async function apply(
          page: Page,
          draft: Awaited<ReturnType<typeof stage>>,
          action: string,
          label: string,
        ) {
          const card = page.getByRole('region', { name: '技能预览' }).filter({
            has: page.getByText(`@${draft.name} · ${draft.version}`, {
              exact: true,
            }),
          });
          const [response] = await Promise.all([
            page.waitForResponse(
              (item) =>
                item.url() === browserUrl(draft.draftId) &&
                item.request().method() === 'POST',
              { timeout: 10_000 },
            ),
            card.getByRole('button', { name: action, exact: true }).click(),
          ]);
          expect(response.status()).toBe(200);
          await card.getByText(label, { exact: true }).waitFor();
          return EmployeeAuthoredSkillConfirmResultSchema.parse(
            await response.json(),
          ).skill;
        }
        let browser: Browser | undefined;
        const storage = await import('../storage/runtime');
        const fixtureStorage = runtimeFixtureStorage(f.db);
        const storageMock = vi
          .spyOn(storage, 'getStorageAdapter')
          .mockReturnValue(fixtureStorage);
        try {
          const native = await vi.waitFor(
            async () =>
              JSON.parse(
                await readFile(
                  join(host.root, 'fixture-plugin/authored-skill.json'),
                  'utf8',
                ),
              ) as NativeRoot,
            { timeout: 15_000 },
          );
          const selection = { ...owner.selection, threadId: thread.id };
          await writeFile(
            join(host.root, 'fixture-plugin', 'authored-panel-origin.txt'),
            base,
          );
          await f.db.begin(async (tx) => {
            const pinned = { ...session, ...native };
            await tx`insert into person_virtual_machines
              (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,disk_retained,native_created,egress_receipt,verified_web_slot_capacity)
              values (${pinned.personId},${pinned.organizationId},${pinned.vmId},${randomUUID()},1,'running','warm',true,true,'{}'::jsonb,20)
              on conflict (person_id) do nothing`;
            const claimed = await claimDEntryEmployeeSessionRoot(tx, pinned, {
              ...pinned.preset,
              instructions: 'Isolated authored Skill history fixture',
            });
            expect(claimed).not.toBeNull();
            await pinDEntryEmployeeSession(tx, pinned);
            await tx`delete from person_virtual_machines
              where person_id=${pinned.personId} and vm_id=${pinned.vmId}`;
          });
          const editor = (page: Page) =>
            page.locator(
              `[data-conversation-session="${native.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
            );
          browser = await require('playwright-core').chromium.launch({
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
          });
          const authPage = await browser!.newPage();
          await authPage.goto(host.authUrl);
          const proceed = authPage.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const nativeAuth = await authPage.context().storageState();
          await authPage.close();
          async function login(token: string) {
            const context = await browser!.newContext({
              storageState: nativeAuth,
            });
            await context.addCookies([
              {
                name: 'allrice_session',
                value: token,
                url: base,
                httpOnly: true,
              },
              {
                name: 'allrice_session',
                value: token,
                url: host.origin,
                httpOnly: true,
              },
            ]);
            const page = await context.newPage();
            page.setDefaultTimeout(7000);
            return page;
          }
          async function openHistory(page: Page, token: string) {
            const auth = await authenticateSession(token, {
              organizationId: scope.organizationId,
              workspaceId: scope.workspaceId,
            });
            if (!auth?.sessionId)
              throw Error('The browser fixture login is missing');
            const directory = await readDEntryAccountDirectory(
              auth,
              selection,
              session.vmId,
              signal(),
            );
            expect(
              directory.roots.find((root) => root.threadId === thread.id),
            ).toMatchObject(native);
            expect(
              directory.workspace.sessions.some(({ id }) => id === thread.id),
            ).toBe(true);
            const inbound: {
              draftId: string;
              method: string;
              status: number;
            }[] = [];
            observeAuthoredBrowserReceipt = (request, draftId, status) => {
              expect(
                request.headers
                  .get('cookie')
                  ?.split(';')
                  .some(
                    (cookie) => cookie.trim() === 'allrice_session=' + token,
                  ),
              ).toBe(true);
              inbound.push({ draftId, method: request.method, status });
            };
            await page.addInitScript(
              ({ loginSessionId, principal, selection, directory }) => {
                const lifetime = new AbortController();
                // Match the authenticated owner's stable root objects for
                // this document so the native workspace can mount them.
                const snapshot = {
                  workspace: directory.workspace,
                  roots: directory.roots.map((target) => ({
                    target,
                    signal: lifetime.signal,
                  })),
                };
                Object.assign(window, {
                  __a6Sockets: [],
                  __a6Admission: {
                    principal,
                    loginSessionId,
                    signal: lifetime.signal,
                    initial: selection,
                    sidebar: { createEmployee() {}, openEmployeeSettings() {} },
                    getDirectory: () => snapshot,
                    subscribeDirectory: () => () => {},
                    async openThread() {
                      throw Error(
                        'The original Session must already be enrolled',
                      );
                    },
                  },
                });
                window.addEventListener('pagehide', () => lifetime.abort(), {
                  once: true,
                });
              },
              {
                loginSessionId: auth.sessionId,
                principal: {
                  organizationId: scope.organizationId,
                  personId: scope.personId,
                  vmId: session.vmId,
                },
                selection,
                directory,
              },
            );
            await page.route('**/api/v1/me/native-task-queue?*', (route) =>
              route.fulfill({
                json: { tasks: [], activeLimit: 4, nextCursor: null },
              }),
            );
            await routeManagedAccountEntry(page, host.origin);
            await page.goto(host.origin);
            await editor(page).waitFor();
            await page.waitForFunction(
              (id) =>
                Reflect.get(window, '__a6Observed')?.inspect().account === id,
              thread.id,
            );
            return inbound;
          }
          const completedTurns = (page: Page) =>
            page.getByRole('button', { name: /^已完成，用时/ });
          async function expandTurns(page: Page, count: number) {
            const groups = completedTurns(page);
            await groups.nth(count - 1).waitFor();
            for (const group of await groups.all())
              if ((await group.getAttribute('aria-expanded')) === 'false')
                await group.click();
            for (const tool of await page
              .getByRole('button', { name: '已调用工具', exact: true })
              .all())
              if ((await tool.getAttribute('aria-expanded')) === 'false')
                await tool.click();
          }
          const plan = join(
            host.root,
            'fixture-plugin',
            'authored-drafts.json',
          );
          const drafts: Awaited<ReturnType<typeof stage>>[] = [];
          async function sendDraft(
            page: Page,
            args: [
              operation: 'create' | 'update',
              name: string,
              version: string,
            ],
            text: string,
            beforeSend?: (
              draft: Awaited<ReturnType<typeof stage>>,
            ) => Promise<void>,
          ) {
            const draft = await stage(native, ...args);
            await beforeSend?.(draft);
            drafts.push(draft);
            await writeFile(plan, JSON.stringify(drafts));
            await editor(page).fill(text);
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
            await expandTurns(page, drafts.length);
            return draft;
          }
          const original = await login(owner.login.token);
          await openHistory(original, owner.login.token);
          const install = await sendDraft(
            original,
            ['create', 'authored-history', '1.0.0'],
            '请创建一个核对工作记录的技能。',
          );
          const installed = await apply(
            original,
            install,
            '确认安装',
            '已安装',
          );
          await measureBrowserShelf(
            original,
            owner.login.token,
            other.login.token,
          );
          const upgrade = await sendDraft(
            original,
            ['update', 'authored-history', '1.1.0'],
            '请升级技能并增加异常检查。',
          );
          const upgraded = await apply(original, upgrade, '确认升级', '已升级');
          expect(upgraded.id).toBe(installed.id);
          expect(upgraded.version).toBe(2);
          let previewReads = 0;
          const previewWrites: unknown[] = [];
          const pending = await sendDraft(
            original,
            ['create', 'pending-history', '1.0.0'],
            '再准备一份技能，留待确认。',
            async ({ draftId }) => {
              await original.route(browserUrl(draftId), (route) => {
                if (route.request().method() === 'GET') {
                  if (++previewReads === 1)
                    return route.fulfill({ status: 503 });
                  if (previewReads === 4) return route.fulfill({ status: 404 });
                  return route.continue();
                }
                previewWrites.push(route.request().postDataJSON());
                return route.fulfill({ status: 503 });
              });
            },
          );
          const pendingCard = original
            .getByRole('region', { name: '技能预览' })
            .nth(2);
          const previewNotice = pendingCard.locator(
            '[data-slot="workbench-status-notice"]',
          );
          const confirmation = pendingCard.getByRole('button', {
            name: '确认安装',
            exact: true,
          });
          const title = pendingCard.getByRole('heading', {
            name: '工作记录核对',
          });
          await previewNotice
            .getByText('暂时无法读取技能预览。', { exact: true })
            .waitFor();
          expect(await previewNotice.getAttribute('data-tone')).toBe('neutral');
          await previewNotice
            .getByRole('button', { name: '重试', exact: true })
            .press('Enter');
          await confirmation.click();
          await pendingCard
            .getByRole('alert')
            .getByText('确认结果暂未返回。请先核对安装状态。', { exact: true })
            .waitFor();
          expect(await confirmation.isDisabled()).toBe(true);
          const checkOutcome = previewNotice.getByRole('button', {
            name: '核对结果',
            exact: true,
          });
          const [checked] = await Promise.all([
            original.waitForResponse(
              (response) =>
                response.url() === browserUrl(pending.draftId) &&
                response.request().method() === 'GET',
            ),
            checkOutcome.click(),
          ]);
          expect(await checked.json()).toMatchObject({ status: 'pending' });
          expect(await confirmation.isDisabled()).toBe(true);
          expect(previewWrites).toHaveLength(1);
          expect(previewReads).toBe(3);
          const replay = previewNotice.getByRole('button', {
            name: '按原选择重试',
            exact: true,
          });
          await replay.click();
          await checkOutcome.waitFor();
          expect(previewWrites).toEqual([previewWrites[0], previewWrites[0]]);
          expect(await confirmation.isDisabled()).toBe(true);
          await checkOutcome.click();
          await pendingCard
            .getByRole('alert')
            .getByText('当前登录无权查看此技能预览。', { exact: true })
            .waitFor();
          expect(await confirmation.count()).toBe(0);
          expect(await title.count()).toBe(0);
          await original.unroute(browserUrl(pending.draftId));

          const expired = await sendDraft(
            original,
            ['create', 'expired-history', '1.0.0'],
            '再准备一份用于过期验收的技能。',
            async ({ draftId }) => {
              await f.db`update allrice_employee_authored_skill_drafts
                set expires_at=clock_timestamp()-interval '1 second' where id=${draftId}`;
            },
          );
          const expiredCard = original
            .getByRole('region', { name: '技能预览' })
            .nth(3);
          await expiredCard
            .getByRole('status')
            .getByText('技能预览已过期，请让员工重新提交。', { exact: true })
            .waitFor();
          expect(await expiredCard.getByRole('button').count()).toBe(0);
          const persisted =
            () => f.db`select id,login_session_id,archive is not null as pending
            from allrice_employee_authored_skill_drafts
            where id in ${f.db(drafts.map(({ draftId }) => draftId))}
            order by id`;
          const before = await persisted();
          expect(before).toHaveLength(4);
          expect(before.filter((row) => row.pending)).toEqual(
            [pending.draftId, expired.draftId].sort().map((id) => ({
              id,
              login_session_id: owner.login.id,
              pending: true,
            })),
          );
          // Read the genuine pending draft before rotating the Cookie.
          const pendingBefore = await original.request.get(
            originalUrl(pending.draftId),
            { headers: headers(owner) },
          );
          expect(pendingBefore.status()).toBe(200);
          expect(await pendingBefore.json()).toMatchObject({
            status: 'pending',
          });
          const otherScopes: { account: Account; threadId: string }[] = [
            { account: owner, threadId: otherThread.id },
          ];
          for (const destination of [
            owner,
            otherWorkspace,
            otherOrganization,
          ]) {
            const workspaceId = destination.selection.workspaceId;
            const context = await authenticateSession(owner.login.token, {
              organizationId: destination.context.organizationId,
              workspaceId,
            });
            if (context?.sessionId !== owner.login.id)
              throw Error('Missing active scope for the original viewer');
            const employee = await createEmployeeInstance(context, {
              workspaceId,
              expectedOwnerId: scope.personId,
              requestId: randomUUID(),
              profile: { name: '另一位员工' },
            });
            const account = {
              context,
              selection: { workspaceId, employeeInstanceId: employee.id },
            };
            otherScopes.push({
              account,
              threadId: (await openThread(account)).id,
            });
          }
          for (const { account, threadId } of otherScopes)
            await expectDenied(original, account, threadId, pending.draftId);
          const foreign = await login(other.login.token);
          await expectDenied(
            foreign,
            other,
            otherUserThread.id,
            pending.draftId,
          );
          const archive = (archived: boolean) =>
            f.db`update allrice_chat_sessions
              set archived_at=case when ${archived} then clock_timestamp() else null end
              where id=${thread.id}`;
          await archive(true);
          await expectDenied(
            original,
            owner,
            thread.id,
            pending.draftId,
            [403, 404],
          );
          await archive(false);
          await revokeSession(owner.login.token);
          expect(
            (
              await original.request.get(originalUrl(install.draftId), {
                headers: headers(owner),
              })
            ).status(),
          ).toBe(401);
          await original.context().close();
          await rm(plan);
          const nextLogin = await createSession(scope.personId);
          expect(nextLogin.id).not.toBe(owner.login.id);
          const history = await login(nextLogin.token);
          const [reopened, inbound] = await Promise.all([
            Promise.all(
              drafts.map(({ draftId }) =>
                history.waitForResponse(
                  (item) =>
                    item.url() === browserUrl(draftId) &&
                    item.request().method() === 'GET',
                  { timeout: 10_000 },
                ),
              ),
            ),
            (async () => {
              const observations = await openHistory(history, nextLogin.token);
              await expandTurns(history, drafts.length);
              return observations;
            })(),
          ]);
          expect(reopened.map((response) => response.status())).toEqual([
            200, 200, 200, 200,
          ]);
          expect(inbound).toEqual(
            expect.arrayContaining([
              { draftId: install.draftId, method: 'GET', status: 200 },
              { draftId: upgrade.draftId, method: 'GET', status: 200 },
              { draftId: pending.draftId, method: 'GET', status: 200 },
              { draftId: expired.draftId, method: 'GET', status: 200 },
            ]),
          );
          for (const [response, status, skill] of [
            [reopened[0]!, 'installed', installed],
            [reopened[1]!, 'upgraded', upgraded],
          ] as const)
            expect(await response.json()).toMatchObject({
              status,
              receipt: {
                installationId: skill.id,
                versionId: skill.versionId,
                revision: skill.revision,
              },
              employees: [],
            });
          const cards = history.getByRole('region', { name: '技能预览' });
          await cards.nth(0).getByText('已安装', { exact: true }).waitFor();
          await cards.nth(1).getByText('已升级', { exact: true }).waitFor();
          await cards
            .nth(2)
            .getByRole('button', { name: '确认安装', exact: true })
            .waitFor();
          expect(await reopened[2]!.json()).toMatchObject({
            status: 'pending',
          });
          expect(await reopened[3]!.json()).toMatchObject({
            status: 'expired',
          });
          await cards
            .nth(3)
            .getByText('技能预览已过期，请让员工重新提交。', { exact: true })
            .waitFor();
          const siblingLogin = await createSession(scope.personId);
          const sibling = await login(siblingLogin.token);
          const confirm = (page: Page, draftId: string) =>
            page.request.post(originalUrl(draftId), {
              headers: headers(owner),
              data: { enabledEmployeeIds: [] },
            });
          // Stop both browsers after their read and preflight, outside PG
          // locks. Commit the first archive before releasing the second.
          function archiveGate() {
            let resolve!: () => void;
            const promise = new Promise<void>((done) => {
              resolve = done;
            });
            return { promise, resolve };
          }
          const staged = [archiveGate(), archiveGate()];
          const release = [archiveGate(), archiveGate()];
          const put = fixtureStorage.put.bind(fixtureStorage);
          let uploads = 0;
          const pauseArchive = vi
            .spyOn(fixtureStorage, 'put')
            .mockImplementation(async (...args) => {
              const index = uploads++;
              staged[index]!.resolve();
              await release[index]!.promise;
              return put(...args);
            });
          const first = apply(history, pending, '确认安装', '已安装');
          let second: ReturnType<typeof confirm> | undefined;
          try {
            await Promise.race([
              staged[0]!.promise,
              first.then(() => {
                throw Error(
                  'First confirmation did not reach the archive write gate',
                );
              }),
            ]);
            second = confirm(sibling, pending.draftId);
            await Promise.race([
              staged[1]!.promise,
              second.then(() => {
                throw Error(
                  'Second confirmation did not reach the archive write gate',
                );
              }),
            ]);
            release[0]!.resolve();
            const installedPending = await first;
            release[1]!.resolve();
            const replayed = await second;
            expect(replayed.status()).toBe(200);
            expect(
              EmployeeAuthoredSkillConfirmResultSchema.parse(
                await replayed.json(),
              ).skill,
            ).toEqual(installedPending);
            expect(
              await f.db`select version from allrice_personal_skill_versions
              where installation_id=${installedPending.id}`,
            ).toEqual([{ version: 1 }]);
            expect(
              await f.db`select request_id from allrice_personal_skill_receipts
              where request_id=${pending.draftId}`,
            ).toEqual([{ request_id: pending.draftId }]);
          } finally {
            release.forEach((gate) => gate.resolve());
            await Promise.allSettled([first, second]);
            pauseArchive.mockRestore();
          }
          expect((await confirm(history, install.draftId)).status()).toBe(409);
          expect((await confirm(sibling, upgrade.draftId)).status()).toBe(200);
          expect((await confirm(sibling, expired.draftId)).status()).toBe(410);
          for (const { account, threadId } of otherScopes)
            await expectDenied(history, account, threadId, upgrade.draftId);
          await expectDenied(
            foreign,
            other,
            otherUserThread.id,
            upgrade.draftId,
          );
          await archive(true);
          for (const { draftId } of drafts)
            await expectDenied(history, owner, thread.id, draftId, [403, 404]);
          expect(await persisted()).toEqual(
            before.map((row) =>
              row.id === pending.draftId ? { ...row, pending: false } : row,
            ),
          );
          expect(
            await f.db`select version from allrice_personal_skill_versions
            where installation_id=${installed.id} order by version`,
          ).toEqual([{ version: 1 }, { version: 2 }]);
        } finally {
          observeAuthoredBrowserReceipt = undefined;
          storageMock.mockRestore();
          try {
            await browser?.close();
          } finally {
            await host.close();
          }
        }
      },
    );
    it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
      'runs the product panel with the original Cookie through favorite, publication and original receipt',
      { timeout: 45_000 },
      async () => {
        const p = await person();
        await release(p);
        const session = await createChatSession(p.context, p.selection, {
          executionGeneration: '4.0',
        });
        const selectedThread = await bindDirectoryThread(p, session.id);
        const directory = await readDEntryEmployeeDirectory(
          p.context,
          selectedThread,
          signal(),
        );
        const input = uploadInput(p, '浏览器本人交付.txt');
        const original = await p.client.uploadDeliverable(input, signal());
        const require = createRequire(import.meta.url);
        const { build } =
          await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
        const output = await build({
          absWorkingDir: process.cwd(),
          entryPoints: [
            'packages/dsh-web-composition/tests/fixtures/employee-panels/employee-panel-live-page.tsx',
          ],
          outdir: '/unused-live-panel',
          bundle: true,
          splitting: true,
          write: false,
          platform: 'browser',
          format: 'esm',
          jsx: 'automatic',
          loader: {
            '.woff': 'dataurl',
            '.woff2': 'dataurl',
            '.ttf': 'dataurl',
            '.svg': 'dataurl',
          },
          define: { 'process.env.NODE_ENV': '"production"' },
        });
        for (const item of output.outputFiles as {
          path: string;
          contents: Uint8Array;
        }[])
          fixtureAssets.set(
            '/fixture/assets/' + item.path.split('/').at(-1),
            item.contents,
          );
        const colleague = await createEmployeeInstance(p.context, {
          workspaceId: p.selection.workspaceId,
          expectedOwnerId: p.context.actor.id,
          requestId: randomUUID(),
          profile: { name: '周报同事' },
        });
        fixtureDocument = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture/assets/employee-panel-live-page.css"><div id="app" data-detail-id="${colleague.id}" data-login-id="${p.context.sessionId}" data-organization-id="${p.context.organizationId}" data-viewer-id="${p.context.actor.id}" data-workspace-id="${p.selection.workspaceId}" data-employee-instance-id="${p.selection.employeeInstanceId}" data-thread-id="${session.id}" data-scope-id="${randomUUID()}" data-native-session-id="test-dock"></div><script id="allrice-employee-directory" type="application/json">${JSON.stringify(directory).replaceAll('<', '\\u003c')}</script><script type="module" src="/fixture/assets/employee-panel-live-page.js"></script>`;
        let browser: Browser | undefined;
        let restoreStoragePut: (() => void) | undefined;
        try {
          browser = await require('playwright-core').chromium.launch({
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
          });
          const context = await browser!.newContext({
            reducedMotion: 'reduce',
          });
          await context.addCookies([
            { name: 'allrice_session', value: p.login.token, url: base },
          ]);
          const publicationPath = `/api/v1/d-entry/panels/${p.selection.employeeInstanceId}/materials/publications`;
          const browserPublicationAttempts: (string | null)[] = [];
          context.on('request', (request) => {
            const url = new URL(request.url());
            if (
              request.method() !== 'POST' ||
              url.origin !== base ||
              (url.pathname !== publicationPath &&
                !url.pathname.startsWith(publicationPath + '/'))
            )
              return;
            let requestId: string | null = null;
            try {
              requestId =
                (request.postDataJSON() as { requestId: string } | null)
                  ?.requestId ?? null;
            } catch {
              // A malformed attempt still counts before any response.
            }
            browserPublicationAttempts.push(requestId);
          });
          const page = await context.newPage();
          const receiptPath = (requestId: string) =>
            '/write-receipts/' + requestId;
          const receiptResponse =
            (requestId: string) => (response: BrowserResponse) =>
              response.request().method() === 'GET' &&
              new URL(response.url()).pathname.endsWith(receiptPath(requestId));
          function holdReceipt(
            requestId: string,
            phase: 'beforeRead' | 'beforeReply',
          ) {
            let releaseRequest!: () => void;
            let admitted = 0;
            let resumed = 0;
            const held = new Promise<void>((resolve) => {
              releaseRequest = resolve;
            });
            receiptGate = {
              requestId,
              async [phase]() {
                admitted++;
                await held;
                resumed++;
              },
            };
            return {
              arrived: () =>
                expect.poll(() => admitted, { timeout: 5000 }).toBe(1),
              release: releaseRequest,
              async assertFinished(response: BrowserResponse) {
                expect(admitted).toBe(1);
                expect(resumed).toBe(1);
                expect(await response.finished()).toBeNull();
              },
              close() {
                receiptGate = undefined;
                releaseRequest();
              },
            };
          }
          let deliverablesUnavailable = true;
          let gateUnreadPreflight: (() => Promise<void>) | undefined;
          const refusedFilters: (string | null)[] = [];
          const deliverablePath = publicationPath.replace(
            '/materials/publications',
            '/deliverables',
          );
          await page.route('**' + deliverablePath + '?*', async (route) => {
            const request = new URL(route.request().url());
            const isList = route.request().method() === 'GET';
            if (isList && !request.searchParams.has('employeeInstanceId')) {
              const gate = gateUnreadPreflight;
              gateUnreadPreflight = undefined;
              await gate?.();
            }
            if (!deliverablesUnavailable || !isList) {
              await route.continue();
              return;
            }
            const original = await route.fetch({ maxRetries: 0 });
            expect(original.status()).toBe(200); // Original Cookie and PostgreSQL checked.
            refusedFilters.push(request.searchParams.get('employeeInstanceId'));
            await route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({
                error: {
                  code: 'DEPENDENCY_UNAVAILABLE',
                  message: '交付成果暂时不可用',
                  requestId: randomUUID(),
                  retryable: true,
                },
              }),
            });
          });
          const own = await seedPersonalMemoryPair(f.db, p.context, {
            ...p.selection,
            instanceId: p.selection.employeeInstanceId,
            summary: '当前聊天员工保留',
            details: null,
          });
          const seed = (summary: string) =>
            seedPersonalMemoryPair(f.db, p.context, {
              workspaceId: p.selection.workspaceId,
              instanceId: colleague.id,
              summary,
              details: null,
            });
          const memory = await seedPersonalMemoryPair(f.db, p.context, {
            workspaceId: p.selection.workspaceId,
            instanceId: colleague.id,
            summary: '发布前先复核摘要',
            details: '这是仅本人可见的记忆正文',
          });
          let sourceReads = 0;
          page.on('request', (request) => {
            if (
              new URL(request.url()).pathname ===
              `/api/v1/memories/${memory.id}/source`
            )
              sourceReads++;
          });
          await page.goto(base + '/fixture/panels');
          const draft = page.getByRole('textbox', { name: '对话草稿' });
          await draft.fill('未发送的原对话草稿');
          const button = (name: string) =>
            page.getByRole('button', { name, exact: true });
          expect(await page.getByRole('button', { name: /记忆/ }).count()).toBe(
            0,
          );
          await button('查看另一员工详情').click();
          await button('员工记忆').click();
          const memoryDialog = page.getByRole('dialog', { name: '员工记忆' });
          const checkReceipt = () =>
            page.request.post(base + '/api/v1/memories/check', {
              headers: {
                origin: base,
                'x-allrice-expected-viewer-id': p.context.actor.id,
                'x-allrice-expected-session-id': p.context.sessionId!,
              },
              data: {
                workspaceId: p.selection.workspaceId,
                instanceId: colleague.id,
                reference: randomUUID(),
              },
            });
          const missing = await checkReceipt();
          expect(missing.status()).toBe(200);
          expect(await missing.json()).toEqual({ status: 'unknown' });
          await memoryDialog.waitFor();
          expect(await memoryDialog.getByText('核对记忆操作').count()).toBe(0);
          const detailDialog = page.getByRole('dialog', {
            name: '记忆详情',
            exact: true,
          });
          const colleagueRow = memoryDialog.getByRole('button', {
            name: /^发布前先复核摘要/,
          });
          await colleagueRow.waitFor();
          expect(await memoryDialog.getByText(own.summary).count()).toBe(0);
          await colleagueRow.click();
          await detailDialog.waitFor();
          expect(await detailDialog.getByText(own.summary).count()).toBe(0);
          await detailDialog
            .getByText(memory.details!, { exact: true })
            .waitFor();
          expect(sourceReads).toBe(0);
          const actualSource = page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname ===
              `/api/v1/memories/${memory.id}/source`,
          );
          await detailDialog
            .getByRole('button', { name: '来源', exact: true })
            .click();
          const sourceReceipt = await actualSource;
          expect(sourceReceipt.status()).toBe(200);
          expect(await sourceReceipt.json()).toEqual({
            sourceType: 'user',
            sourceLabel: expect.any(String),
            capturedAt: memory.capturedAt,
          });
          await detailDialog
            .getByRole('region', { name: '记忆来源' })
            .locator('time')
            .waitFor();
          expect(sourceReads).toBe(1);
          await button('修改').click();
          await page
            .getByLabel('一句话', { exact: true })
            .fill('仅为周报复核摘要');
          await button('保存').click();
          await page.getByRole('button', { name: /^仅为周报复核摘要/ }).click();
          await button('删除').click();
          await page.getByText('删除这条记忆？删除后无法恢复。').waitFor();
          await button('确认删除').click();
          await page.getByText('还没有员工记忆').waitFor();
          await button('添加').click();
          await page.getByLabel('一句话', { exact: true }).fill('周报先列风险');
          await button('保存').click();
          await page.getByRole('button', { name: /^周报先列风险/ }).waitFor();
          await button('清空员工记忆').click();
          const later = await seed('清空确认后并发新增');
          const conflict = page.waitForResponse(
            (r) => new URL(r.url()).pathname === '/api/v1/memories/clear',
          );
          await button('确认清空').click();
          expect((await conflict).status()).toBe(409);
          await page
            .getByRole('button', { name: /^清空确认后并发新增/ })
            .waitFor();
          await button('清空员工记忆').click();
          await page.getByText(/清空周报同事的全部 2 条员工记忆/).waitFor();
          let committed = 0;
          await page.route(
            '**/api/v1/memories/clear',
            async (route) => {
              const response = await route.fetch();
              committed = response.status();
              await route.abort('failed');
            },
            { times: 1 },
          );
          await button('确认清空').click();
          await button('核对清空结果').waitFor();
          expect(committed).toBe(200);
          const after = await seed('丢回执后新写');
          await button('核对清空结果').click();
          await page.getByRole('button', { name: /^丢回执后新写/ }).waitFor();
          expect(
            await page
              .getByRole('button', { name: /^清空确认后并发新增/ })
              .count(),
          ).toBe(0);
          expect(
            await page.getByRole('button', { name: /^周报先列风险/ }).count(),
          ).toBe(0);
          await button('返回员工详情').click();
          await button('员工记忆').click();
          await page.getByRole('button', { name: /^丢回执后新写/ }).waitFor();
          await f.db`update allrice_employee_instances set archived_at=now() where id=${colleague.id}`;
          expect((await checkReceipt()).status()).toBe(403);
          await page.getByRole('button', { name: /^丢回执后新写/ }).click();
          await memoryDialog.waitFor({ state: 'detached' });
          expect(await button('员工记忆').count()).toBe(0);
          expect(await page.getByText(after.summary).count()).toBe(0);
          await page
            .getByRole('dialog')
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          expect(await draft.inputValue()).toBe('未发送的原对话草稿');
          const remaining =
            await f.db`select id from allrice_memories where id=any(${[own.id, after.id, memory.id, later.id]}::uuid[]) and archived_at is null`;
          expect(remaining.map((r) => r.id).sort()).toEqual(
            [own.id, after.id].sort(),
          );
          await page
            .getByRole('button', { name: '交付成果', exact: true })
            .click();

          const files = page.getByRole('region', { name: '交付成果' });
          await files
            .getByRole('alert')
            .filter({ hasText: '交付成果暂时不可用' })
            .waitFor();
          const launchers = page.getByRole('navigation', { name: '面板' });
          expect(await launchers.getAttribute('data-unread')).toBe('unknown');
          const materialsRead = page.waitForResponse(
            (response) =>
              response.request().method() === 'GET' &&
              new URL(response.url()).pathname ===
                publicationPath.replace('/publications', ''),
          );
          await launchers
            .getByRole('button', { name: '企业资料', exact: true })
            .click();
          const materialsReply = await materialsRead;
          expect(materialsReply.status()).toBe(200);
          expect(await materialsReply.finished()).toBeNull();
          await page
            .getByRole('region', { name: '企业资料' })
            .getByRole('heading', { name: '还没有企业资料' })
            .waitFor();
          expect(refusedFilters).toContain(null); // Page's independent unread preflight.
          expect(refusedFilters).toContain(p.selection.employeeInstanceId);
          await launchers
            .getByRole('button', { name: '交付成果', exact: true })
            .click();
          await files
            .getByRole('alert')
            .filter({ hasText: '交付成果暂时不可用' })
            .waitFor();
          deliverablesUnavailable = false;
          await files
            .getByRole('button', { name: '重新加载', exact: true })
            .click();
          await files
            .getByRole('alert')
            .filter({ hasText: '交付成果暂时不可用' })
            .waitFor({ state: 'detached' });
          await expect
            .poll(() => launchers.getAttribute('data-unread'))
            .toBe('0');
          console.info('employee-panel-independent-directory', {
            initialUnread: 'unknown',
            unreadPreflightRefused: refusedFilters.includes(null),
            filePanelRefused: refusedFilters.includes(
              p.selection.employeeInstanceId,
            ),
            materialsStatus: materialsReply.status(),
            filePanelRecovered: true,
          });
          await files
            .getByRole('combobox', { name: '按员工筛选' })
            .selectOption('');
          await files
            .getByRole('tab', { name: '我的上传', exact: true })
            .click();
          const options = files.getByRole('button', {
            name: '文件选项 ' + input.fileName,
          });
          await options.click();
          await page
            .getByRole('menuitem', { name: '收藏', exact: true })
            .click();
          await files.getByLabel('已收藏').waitFor();
          await expect
            .poll(async () =>
              (
                await p.client.listDeliverables(
                  {
                    workspaceId: p.selection.workspaceId,
                    category: 'favorite',
                  },
                  signal(),
                )
              ).files.map((file) => file.objectId),
            )
            .toEqual([original.objectId]);

          const row = files.getByRole('button', {
            name: input.fileName,
            exact: true,
          });
          const disabledQuote = files.getByRole('button', {
            name: '引用到对话 ' + input.fileName,
          });
          expect(await disabledQuote.isDisabled()).toBe(true);
          const captured = async () => ({
            requests: await f.db`select q.request_id
              from allrice_knowledge_save_requests q
              join allrice_knowledge_revisions r on r.id=q.revision_id
              join allrice_knowledge_sources s on s.id=r.knowledge_source_id
              where q.organization_id=${p.context.organizationId} and q.actor_id=${p.context.actor.id}
                and s.workspace_id=${p.selection.workspaceId} and q.operation='upload'
                and q.input->>'originObjectId'=${original.objectId} order by q.request_id`,
            revisions: await f.db`select r.id
              from allrice_workbench_reference_bindings b
              join allrice_knowledge_revisions r on r.knowledge_source_id=b.source_id
              where b.organization_id=${p.context.organizationId} and r.created_by=${p.context.actor.id}
                and r.workspace_id=${p.selection.workspaceId} and b.origin_object_id=${original.objectId} order by r.id`,
          });
          const noCapture = await captured();
          expect(noCapture).toEqual({ requests: [], revisions: [] });
          await row.click();
          const quote = page.getByRole('button', {
            name: '引用到对话',
            exact: true,
          });
          await expect.poll(() => quote.count()).toBe(2);
          for (const control of await quote.all())
            expect(await control.isDisabled()).toBe(true);
          expect(referenceWrites).toBe(0);
          await page
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          await files
            .getByRole('combobox', { name: '按员工筛选' })
            .selectOption('');
          await files
            .getByRole('tab', { name: '我的上传', exact: true })
            .click();

          expect(await captured()).toEqual(noCapture);

          async function openPublication() {
            await options.click();
            await page
              .getByRole('menuitem', { name: '添加为企业资料', exact: true })
              .click();
          }
          await openPublication();
          const dialog = page.getByRole('dialog', { name: '添加为企业资料' });
          dropPublishReply = true;
          const [interrupted] = await Promise.all([
            page.waitForResponse(
              (response) =>
                response.request().method() === 'POST' &&
                response.url().includes('/materials/publications?'),
              { timeout: 5000 },
            ),
            dialog.getByRole('button', { name: '确认', exact: true }).click(),
          ]);
          expect(interrupted.status()).toBe(200);
          expect(incompleteReply?.writableFinished).toBe(false);
          incompleteReply?.destroy();
          await expect
            .poll(async () => ({
              statuses: publicationStatuses,
              dropped: !dropPublishReply,
              message: await dialog.getByRole('alert').allTextContents(),
            }))
            .toMatchObject({ statuses: [200], dropped: true });
          await dialog
            .getByText('发布未完成，请重试。', { exact: true })
            .waitFor({ timeout: 5000 });
          const publishedId = publishWrites[0]!;
          // Chromium gives the new same-origin tab the opener's exact session
          // storage. Its document has no in-memory knowledge of the receipt.
          const [coldPage] = await Promise.all([
            page.waitForEvent('popup'),
            page.evaluate(() => {
              window.open('about:blank', '_blank');
            }),
          ]);
          try {
            expect(await coldPage.opener()).toBe(page);
            unavailableOriginalReceipt = publishedId;
            const [unavailableReceipt] = await Promise.all([
              coldPage.waitForResponse(receiptResponse(publishedId), {
                timeout: 5000,
              }),
              coldPage.goto(base + '/fixture/panels'),
            ]);
            expect(unavailableReceipt.status()).toBe(503);
            expect(await unavailableReceipt.finished()).toBeNull();
            expect(receiptReads).toEqual([]);
            expect(
              await coldPage.getByRole('button', { name: /核对/ }).count(),
            ).toBe(0);
            expect(
              await coldPage.getByText(publishedId, { exact: false }).count(),
            ).toBe(0);
            const [confirmed] = await Promise.all([
              coldPage.waitForResponse(receiptResponse(publishedId)),
              coldPage.reload(),
            ]);
            expect(confirmed.status()).toBe(200);
            expect(await confirmed.json()).toMatchObject({
              requestId: publishedId,
              operation: 'publish-file',
              status: 'recorded',
              ready: true,
            });
            expect(receiptReads).toEqual([publishedId]);
            expect(publishWrites).toEqual([publishedId]);
          } finally {
            unavailableOriginalReceipt = undefined;
            await coldPage.close();
          }
          const [confirmedInForm] = await Promise.all([
            page.waitForResponse(receiptResponse(publishedId)),
            dialog.getByRole('button', { name: '确认', exact: true }).click(),
          ]);
          expect(confirmedInForm.status()).toBe(200);
          await dialog.waitFor({ state: 'hidden' });
          expect(receiptReads).toEqual([publishedId, publishedId]);
          expect(publishWrites).toEqual([publishedId]);
          expect(browserPublicationAttempts).toEqual([publishedId]);
          const recorded = await p.client.readWriteReceipt(
            {
              workspaceId: p.selection.workspaceId,
              requestId: publishedId,
              operation: 'publish-file',
            },
            signal(),
          );
          expect(recorded).toMatchObject({ status: 'recorded', ready: true });
          const catalog = await p.client.listDeliverables(
            {
              workspaceId: p.selection.workspaceId,
              objectId: original.objectId,
            },
            signal(),
          );
          expect(catalog.files[0]?.publication).toMatchObject({
            audience: { scope: 'personal' },
          });
          const materials = () =>
            page
              .getByRole('navigation', { name: '面板' })
              .getByRole('button', { name: '企业资料' })
              .click();
          const openUpload = () =>
            page.getByRole('button', { name: '上传', exact: true }).click();
          const material = page.getByRole('dialog', { name: '上传企业资料' });
          async function selectFile(name: string, text: string) {
            await material.locator('input[type=file]').setInputFiles({
              name,
              mimeType: 'text/plain',
              buffer: Buffer.from(text),
            });
          }
          async function publishMaterial() {
            await material
              .getByRole('button', { name: '发布', exact: true })
              .click();
          }

          if (!recorded.result || !('sourceId' in recorded.result))
            throw Error('The file publication receipt has no original source');
          const sourceId = recorded.result.sourceId;
          await materials();
          const sourceMenu = page.getByRole('button', {
            name: '资料选项 ' + input.fileName,
          });
          await sourceMenu.click();
          await page
            .getByRole('menuitem', { name: '撤销资料', exact: true })
            .click();
          const revoke = page.getByRole('dialog', {
            name: '撤销这份企业资料？',
          });
          dropPublishReply = true;
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.request().method() === 'POST' &&
                response
                  .url()
                  .includes('/materials/publications/' + sourceId + '?'),
              { timeout: 5000 },
            ),
            revoke
              .getByRole('button', { name: '撤销资料', exact: true })
              .click(),
          ]);
          expect(incompleteReply?.writableFinished).toBe(false);
          incompleteReply?.destroy();
          await revoke
            .getByText('发布未完成，请重试。', { exact: true })
            .waitFor();
          expect(publicationActions).toHaveLength(1);
          const withdrawnId = publicationActions[0]!;
          expect(
            await f.db`select status from allrice_knowledge_sources where id=${sourceId}`,
          ).toEqual([{ status: 'archived' }]);
          const previousReceipts = receiptReads.length;
          const ongoingReceipt = holdReceipt(withdrawnId, 'beforeReply');
          let allowUnread!: () => void;
          let enteredUnread!: () => void;
          const unreadEntered = new Promise<void>((resolve) => {
            enteredUnread = resolve;
          });
          const unreadReleased = new Promise<void>((resolve) => {
            allowUnread = resolve;
          });
          gateUnreadPreflight = () => {
            enteredUnread();
            return unreadReleased;
          };
          const receiptWire = page.waitForResponse(
            receiptResponse(withdrawnId),
          );
          void receiptWire.catch(() => {});
          try {
            await page.reload();
            await materials();
            await ongoingReceipt.arrived();
            await unreadEntered;
            expect(await launchers.getAttribute('data-unread')).toBe('unknown');
            allowUnread();
            await expect
              .poll(() => launchers.getAttribute('data-unread'))
              .not.toBe('unknown');
            ongoingReceipt.release();
            await ongoingReceipt.assertFinished(await receiptWire);
          } finally {
            gateUnreadPreflight = undefined;
            allowUnread();
            ongoingReceipt.close();
          }
          await sourceMenu.waitFor({ state: 'detached' });
          expect(receiptReads.slice(previousReceipts)).toEqual([withdrawnId]);
          expect(publicationActions).toEqual([withdrawnId]);
          expect(await page.getByRole('button', { name: /核对/ }).count()).toBe(
            0,
          );
          expect(
            await page.getByText(withdrawnId, { exact: false }).count(),
          ).toBe(0);

          const storage = runtimeFixtureStorage(f.db);
          const put = storage.put.bind(storage);
          const failUploadA = vi
            .spyOn(storage, 'put')
            .mockImplementationOnce(async (object, bytes) => {
              await put(object, bytes);
              throw Error('Upload A acknowledgement lost');
            });
          restoreStoragePut = () => failUploadA.mockRestore();
          handlers = createEmployeePanelsHandlers({
            ...employeePanelsDependencies,
            storage: () => storage,
          });
          const nameA = '浏览器企业资料A.txt';
          const contentA = '资料 A 的已写字节。';
          const closeUpload = () =>
            material.getByRole('button', { name: '取消', exact: true }).click();
          const assertQuiet = async (...ids: string[]) => {
            expect(
              await page.getByRole('button', { name: /核对/ }).count(),
            ).toBe(0);
            expect(
              await page
                .getByText(/发布结果待核|未确认的资料|无法核对原发布/)
                .count(),
            ).toBe(0);
            for (const id of ids)
              expect(await page.getByText(id, { exact: false }).count()).toBe(
                0,
              );
          };
          await openUpload();
          await selectFile(nameA, contentA);
          await publishMaterial();
          await material
            .getByText('上传中断，请重试。', { exact: true })
            .waitFor();
          const pendingId = publishWrites[1]!;
          expect(publishWrites).toHaveLength(2);
          expect(publicationStatuses[1]).toBe(500);
          await assertQuiet(pendingId);
          await authorizeFixturePlatformAdministrator(f.db, p.context.actor.id);
          const policy = (revision: string, enabled: boolean) =>
            updateDEntryReleasePolicy(p.context, {
              revision,
              defaultGeneration: '3.x',
              selections: enabled
                ? [
                    {
                      organizationId: p.context.organizationId,
                      personId: p.context.actor.id,
                    },
                  ]
                : [],
            });
          await policy('fixture-quiet-receipt-withdrawal', false);
          const [denied] = await Promise.all([
            page.waitForResponse(receiptResponse(pendingId)),
            closeUpload(),
          ]);
          expect(denied.status()).toBe(403);
          await material.waitFor({ state: 'hidden' });
          await assertQuiet(pendingId);
          expect(publishWrites).toHaveLength(2);
          await policy('fixture-quiet-receipt-restored', true);

          // A retained reservation remains internal while another upload can
          // complete through its own request key.
          const [stillPending] = await Promise.all([
            page.waitForResponse(receiptResponse(pendingId)),
            openUpload(),
          ]);
          expect(await stillPending.json()).toMatchObject({
            requestId: pendingId,
            status: 'recorded',
            ready: false,
          });
          expect(await material.getByRole('alert').count()).toBe(0);
          await selectFile('浏览器企业资料B.txt', '与 A 无关的正式资料上传。');
          await publishMaterial();
          await material.waitFor({ state: 'hidden' });
          expect(publishWrites).toHaveLength(3);
          expect(publishWrites[2]).not.toBe(pendingId);
          await page
            .getByRole('button', { name: '‹ 企业资料', exact: true })
            .click();

          const [pendingAgain] = await Promise.all([
            page.waitForResponse(receiptResponse(pendingId)),
            openUpload(),
          ]);
          const storedA = await pendingAgain.json();
          expect(storedA).toMatchObject({
            requestId: pendingId,
            status: 'recorded',
            ready: false,
          });
          await selectFile(nameA, contentA);
          const beforeRetry = browserPublicationAttempts.length;
          const [pendingRetry] = await Promise.all([
            page.waitForResponse(receiptResponse(pendingId)),
            publishMaterial(),
          ]);
          expect(await pendingRetry.json()).toMatchObject({ ready: false });
          await material
            .getByText('上传中断，请重试。', { exact: true })
            .waitFor();
          expect(browserPublicationAttempts).toHaveLength(beforeRetry);

          // Complete the original upload. The quiet panel refresh must not
          // consume its intent, even before an entirely new form opens.
          await completeReferenceUpload(
            p.context,
            p.selection.workspaceId,
            storedA.result.revisionId,
          );
          const [readyInPanel] = await Promise.all([
            page.waitForResponse(receiptResponse(pendingId)),
            closeUpload(),
          ]);
          expect(await readyInPanel.json()).toMatchObject({ ready: true });
          await page
            .getByRole('button', { name: '资料选项 ' + nameA })
            .waitFor();
          await openUpload();
          expect(await material.getByRole('alert').count()).toBe(0);
          await selectFile(nameA, contentA);
          await publishMaterial();
          await material.waitFor({ state: 'hidden' });
          expect(browserPublicationAttempts).toHaveLength(beforeRetry);
          expect(publishWrites).toHaveLength(3);
          await assertQuiet(publishedId, withdrawnId, pendingId);
          await page
            .getByRole('button', { name: '‹ 企业资料', exact: true })
            .click();
          const deletedName = '删除后再上传的资料.txt';
          const deletedContent = '删除前后是同一个文件。';
          await openUpload();
          await selectFile(deletedName, deletedContent);
          dropPublishReply = true;
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.request().method() === 'POST' &&
                new URL(response.url()).pathname === publicationPath,
            ),
            publishMaterial(),
          ]);
          expect(incompleteReply?.writableFinished).toBe(false);
          incompleteReply?.destroy();
          await material
            .getByText('上传中断，请重试。', { exact: true })
            .waitFor();
          const deletedRequest = publishWrites.at(-1)!;
          await closeUpload();
          const catalogBeforeDelete = await p.client.queryMaterials(
            {
              workspaceId: p.selection.workspaceId,
              query: { query: '' },
            },
            signal(),
          );
          const deleted = catalogBeforeDelete.references.find(
            (reference) => reference.fileName === deletedName,
          );
          expect(deleted?.publication?.origin).toBe('upload');
          const preDelete = holdReceipt(deletedRequest, 'beforeReply');
          try {
            await openUpload();
            await preDelete.arrived();
            await p.client.changePublication(
              {
                sourceId: deleted!.sourceId,
                body: {
                  workspaceId: p.selection.workspaceId,
                  expectedRevision: deleted!.publication!.audienceRevision,
                  requestId: randomUUID(),
                  action: 'delete',
                },
              },
              signal(),
            );
            // Keep the pre-delete reply held, but let the new receipt GET
            // reach PostgreSQL after deletion.
            receiptGate = undefined;
            await selectFile(deletedName, deletedContent);
            const [archivedReceipt] = await Promise.all([
              page.waitForResponse(receiptResponse(deletedRequest)),
              publishMaterial(),
            ]);
            expect(await archivedReceipt.json()).toMatchObject({
              status: 'recorded',
              archived: true,
              result: { sourceId: deleted!.sourceId },
            });
            await material.waitFor({ state: 'hidden' });
          } finally {
            preDelete.close();
          }
          expect(publishWrites).toHaveLength(5);
          expect(publishWrites.at(-1)).not.toBe(deletedRequest);
          const replacement = await p.client.readWriteReceipt(
            {
              workspaceId: p.selection.workspaceId,
              requestId: publishWrites.at(-1)!,
              operation: 'publish-upload',
            },
            signal(),
          );
          expect(replacement.ready).toBe(true);
          expect(replacement.archived).toBeUndefined();
          expect(replacement.result).not.toMatchObject({
            sourceId: deleted!.sourceId,
          });
          const beforeRejection = browserPublicationAttempts.length;
          await page
            .getByRole('button', { name: '‹ 企业资料', exact: true })
            .click();
          await openUpload();
          await selectFile('代理拒绝的资料.txt', '这次 POST 未到达处理器。');
          await page.route(
            '**' + publicationPath + '?*',
            (route) =>
              route.fulfill({ status: 413, body: 'Payload Too Large' }),
            { times: 1 },
          );
          await publishMaterial();
          await material
            .getByText('服务器拒绝接收此文件，请换一个更小的文件重试。', {
              exact: true,
            })
            .waitFor();
          const unknownId = browserPublicationAttempts.at(-1)!;
          expect(browserPublicationAttempts).toHaveLength(beforeRejection + 1);
          expect(publishWrites).toHaveLength(5);
          const [unknown] = await Promise.all([
            page.waitForResponse(receiptResponse(unknownId)),
            publishMaterial(),
          ]);
          expect(await unknown.json()).toMatchObject({
            requestId: unknownId,
            status: 'unknown',
            result: null,
          });
          await material
            .getByText('上传中断，请重试。', { exact: true })
            .waitFor();
          expect(browserPublicationAttempts).toHaveLength(beforeRejection + 1);
          await assertQuiet(unknownId);
          // Two independent background reads straddle a real release change.
          // The earlier authorised reply cannot tell the UI what happened to
          // the other request, whose read is denied under the current policy.
          const lateRecorded = holdReceipt(withdrawnId, 'beforeReply');
          let allowUnknown!: () => void;
          const unknownHeld = new Promise<void>((resolve) => {
            allowUnknown = resolve;
          });
          await page.route(
            '**' + receiptPath(unknownId) + '?*',
            async (route) => {
              await unknownHeld;
              await route.continue();
            },
            { times: 1 },
          );
          try {
            const lateResponse = page.waitForResponse(
              receiptResponse(withdrawnId),
            );
            const deniedResponse = page.waitForResponse(
              receiptResponse(unknownId),
            );
            const replies = Promise.all([lateResponse, deniedResponse]);
            void replies.catch(() => {});
            await closeUpload();
            await lateRecorded.arrived();
            await policy('fixture-late-recorded-withdrawal', false);
            allowUnknown();
            expect((await deniedResponse).status()).toBe(403);
            lateRecorded.release();
            const [late] = await replies;
            await lateRecorded.assertFinished(late);
            expect(await late.json()).toMatchObject({
              requestId: withdrawnId,
              status: 'recorded',
            });
            await assertQuiet(withdrawnId, unknownId);
            expect(browserPublicationAttempts).toHaveLength(
              beforeRejection + 1,
            );
          } finally {
            allowUnknown();
            lateRecorded.close();
          }
          await policy('fixture-late-recorded-restored', true);
          await page.reload();
          await materials();
          await openUpload();
          await selectFile('代理拒绝的资料.txt', '这次 POST 未到达处理器。');
          const [stillUnknown] = await Promise.all([
            page.waitForResponse(receiptResponse(unknownId)),
            publishMaterial(),
          ]);
          expect(await stillUnknown.json()).toMatchObject({
            status: 'unknown',
          });
          await material
            .getByText('上传中断，请重试。', { exact: true })
            .waitFor();
          expect(browserPublicationAttempts).toHaveLength(beforeRejection + 1);
          expect(referenceWrites).toBe(0);
          await page.unrouteAll({ behavior: 'wait' });
          await context.close();
        } finally {
          await browser?.close();
          restoreStoragePut?.();
          incompleteReply?.destroy();
          incompleteReply = undefined;
          handlers = createEmployeePanelsHandlers({
            ...employeePanelsDependencies,
            storage: () => runtimeFixtureStorage(f.db),
          });
          fixtureDocument = undefined;
          fixtureAssets.clear();
          dropPublishReply = false;
        }
      },
    );

    function openPanelTransfer(
      p: Awaited<ReturnType<typeof person>>,
      file: { objectId: string } | { revisionId: string },
      options: { preview?: true; threadId?: string; signal?: AbortSignal } = {},
    ) {
      const { workspaceId, employeeInstanceId } = p.selection;
      const query = new URLSearchParams({ workspaceId });
      if (options.threadId) query.set('threadId', options.threadId);
      const kind = 'objectId' in file ? 'deliverable' : 'material';
      const path =
        'objectId' in file
          ? `deliverables/${file.objectId}`
          : `materials/revisions/${file.revisionId}`;
      const method = options.preview ? 'preview' : 'download';
      const name =
        kind === 'deliverable'
          ? options.preview
            ? 'previewDeliverable'
            : 'downloadDeliverable'
          : options.preview
            ? 'previewMaterial'
            : 'downloadMaterial';
      const cookie = 'allrice_session=' + p.login.token;
      const request = new Request(
        `${base}/api/v1/d-entry/panels/${employeeInstanceId}/${path}/${method}?${query}`,
        { headers: { cookie }, signal: options.signal },
      );
      return cookieScope.run(cookie, () =>
        handlers[name](request, {
          params: Promise.resolve({
            panelEmployeeInstanceId: employeeInstanceId,
            ...file,
          }),
        }),
      );
    }

    it.each(['first byte', 'next chunk', 'EOF'] as const)(
      'denies a revoked login at download %s outside the request scope',
      async (boundary) => {
        const p = await person();
        await release(p);
        const body = 'permission boundary\n'.repeat(10_000);
        const file = await p.client.uploadDeliverable(
          uploadInput(p, 'original.txt', body),
          signal(),
        );
        const handles: FsPromises.FileHandle[] = [];
        const readCookie = cookieBridge.read;
        cookieBridge.read = () => {
          throw Error('Download accessed ambient cookies');
        };
        try {
          const response = await panelSpoolHandles.run(handles, () =>
            openPanelTransfer(p, { objectId: file.objectId }),
          );
          expect(response.status).toBe(200);
          expect(handles).toHaveLength(1);
          const reader = response.body!.getReader();
          try {
            expect(cookieScope.getStore()).toBeUndefined();
            const bytes = Buffer.from(body);
            const allowed =
              boundary === 'first byte'
                ? 0
                : boundary === 'next chunk'
                  ? 64 * 1024
                  : bytes.length;
            for (let offset = 0; offset < allowed;) {
              const chunk = await reader.read();
              expect(chunk.done).toBe(false);
              const end = offset + chunk.value!.byteLength;
              expect(
                Buffer.from(chunk.value!).equals(bytes.subarray(offset, end)),
              ).toBe(true);
              offset = end;
            }
            await revokeSession(p.login.token);
            await expect(reader.read()).rejects.toMatchObject({
              code: 'authorization_denied',
            });
            expect(handles[0]!.fd).toBe(-1);
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        } finally {
          cookieBridge.read = readCookie;
        }
      },
    );

    it.each(['revoke', 'edit'] as const)(
      'stops a material download after a committed publication %s',
      async (action) => {
        const company = 'transfer-' + randomUUID();
        const owner = await person('admin', company);
        const reader = await person('viewer', company, 'reader');
        await release(owner, reader);
        const input = uploadInput(
          owner,
          'shared.txt',
          'shared material\n'.repeat(10_000),
        );
        const deliverable = await owner.client.uploadDeliverable(
          input,
          signal(),
        );
        const saved = await owner.client.publishFile(
          {
            origin: 'file',
            workspaceId: owner.selection.workspaceId,
            objectId: deliverable.objectId,
            requestId: randomUUID(),
            purpose: '',
            audience: { scope: 'company', departmentIds: [] },
          },
          signal(),
        );
        const catalog = await owner.client.queryMaterials(
          {
            workspaceId: owner.selection.workspaceId,
            query: { sourceId: saved.sourceId },
          },
          signal(),
        );
        const response = await openPanelTransfer(reader, {
          revisionId: saved.revisionId,
        });
        expect(response.status).toBe(200);
        const body = response.body!.getReader();
        try {
          const first = await body.read();
          expect(first.value?.byteLength).toBe(64 * 1024);
          await owner.client.changePublication(
            {
              sourceId: saved.sourceId,
              body: {
                workspaceId: owner.selection.workspaceId,
                requestId: randomUUID(),
                expectedRevision:
                  catalog.references[0]!.publication!.audienceRevision,
                ...(action === 'revoke'
                  ? { action }
                  : {
                      action,
                      purpose: '',
                      audience: { scope: 'personal', departmentIds: [] },
                    }),
              },
            },
            signal(),
          );
          await expect(body.read()).rejects.toMatchObject({
            code: 'not_found',
          });
        } finally {
          await body.cancel().catch(() => {});
          body.releaseLock();
        }
      },
    );

    it.each(['employee', 'thread'] as const)(
      'denies the next chunk after invalidating the selected %s',
      async (subject) => {
        const p = await person();
        await release(p);
        const thread = await createChatSession(p.context, p.selection, {
          executionGeneration: '4.0',
        });
        const file = await p.client.uploadDeliverable(
          uploadInput(p, 'selection.txt', 'current selection\n'.repeat(10_000)),
          signal(),
        );
        const response = await openPanelTransfer(
          p,
          { objectId: file.objectId },
          {
            threadId: thread.id,
          },
        );
        expect(response.status).toBe(200);
        const body = response.body!.getReader();
        try {
          expect((await body.read()).value?.byteLength).toBe(64 * 1024);
          if (subject === 'employee')
            await f.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${p.selection.employeeInstanceId}`;
          else
            await f.db`delete from allrice_chat_sessions where id=${thread.id}`;
          await expect(body.read()).rejects.toThrow();
        } finally {
          await body.cancel().catch(() => {});
          body.releaseLock();
        }
      },
    );

    it.each(['truncated', 'replaced'] as const)(
      'discloses no bytes from a %s immutable original',
      async (change) => {
        const p = await person();
        await release(p);
        const bytes = 'a'.repeat(2 * 64 * 1024);
        const file = await p.client.uploadDeliverable(
          uploadInput(p, 'integrity.txt', bytes),
          signal(),
        );
        const [object] = await f.db<{ object_key: string }[]>`
          select object_key from allrice_storage_objects where id=${file.objectId}`;
        const path = join(f.storageRoot, object!.object_key);
        if (change === 'truncated') await truncate(path, bytes.length - 1);
        else await writeFile(path, 'z'.repeat(bytes.length));
        for (const preview of [true, undefined] as const) {
          const response = await openPanelTransfer(
            p,
            { objectId: file.objectId },
            { preview },
          );
          expect(response.ok).toBe(false);
          expect(response.headers.get('content-disposition')).toBeNull();
          expect(await response.text()).not.toContain('zzzz');
        }
      },
    );

    it.each(['consumer', 'request'] as const)(
      'joins spool FD cleanup on %s cancellation',
      async (side) => {
        const p = await person();
        await release(p);
        const file = await p.client.uploadDeliverable(
          uploadInput(p, 'cancel.txt', 'cancel\n'.repeat(30_000)),
          signal(),
        );
        const stop = new AbortController();
        const handles: FsPromises.FileHandle[] = [];
        const response = await panelSpoolHandles.run(handles, () =>
          openPanelTransfer(
            p,
            { objectId: file.objectId },
            { signal: stop.signal },
          ),
        );
        expect(response.ok).toBe(true);
        expect(handles).toHaveLength(1);
        const body = response.body!.getReader();
        try {
          expect((await body.read()).value?.byteLength).toBe(64 * 1024);
          expect(handles[0]!.fd).toBeGreaterThanOrEqual(0);
          if (side === 'consumer') await body.cancel();
          else {
            const reason = Error('client disconnected');
            stop.abort(reason);
            await expect(body.read()).rejects.toBe(reason);
          }
          expect(handles[0]!.fd).toBe(-1);
        } finally {
          await body.cancel().catch(() => {});
          body.releaseLock();
        }
      },
    );

    it('keeps the private file-transfer SQL budget independent of source chunks', async () => {
      const p = await person();
      await release(p);
      const thread = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const pooledBackends = () =>
        f.db<{ pid: number }[]>`select pid from pg_stat_activity
          where datname=current_database() and application_name=current_setting('application_name')
          order by pid`;
      const prior: Record<string, { sql: number; token: number }> = {};
      for (const size of [1024, 1024 * 1024]) {
        const text = 'x\n'.repeat(size / 2);
        const input = uploadInput(p, `budget-${size}.txt`, text);
        const file = await p.client.uploadDeliverable(input, signal());
        const material = await p.client.publishUpload(
          {
            ...input,
            origin: 'upload',
            purpose: '',
            audience: { scope: 'personal', departmentIds: [] },
          },
          signal(),
        );
        await Promise.allSettled([...running]);
        for (const [kind, target] of [
          ['deliverable', { objectId: file.objectId }],
          ['material', { revisionId: material.revisionId }],
        ] as const) {
          for (const preview of [true, undefined] as const) {
            const warmBackends = await pooledBackends();
            let sql = 0;
            let token = 0;
            const connections = new Set<number>();
            const debug = f.db.options.debug;
            f.db.options.debug = (connection, query) => {
              connections.add(connection);
              sql++;
              if (
                /\bfrom\s+allrice_sessions\b/i.test(query) &&
                /\btoken_hash\b/i.test(query)
              )
                token++;
            };
            try {
              const response = await openPanelTransfer(p, target, {
                preview,
                threadId: thread.id,
              });
              expect(response.status).toBe(200);
              const staged = { sql, token };
              const operation = kind + (preview ? '-preview' : '-download');
              if (prior[operation]) expect(staged).toEqual(prior[operation]);
              else prior[operation] = staged;
              expect(staged.sql).toBeLessThan(240);
              if (preview) {
                expect(await response.json()).toMatchObject({
                  kind: 'text',
                  offset: 1,
                  lines: Math.min(size / 2, 5000),
                });
                expect(token).toBe(staged.token);
              } else {
                const bytes = Buffer.from(await response.arrayBuffer());
                expect(bytes.equals(Buffer.from(text))).toBe(true);
                // One fresh cookie proof per disclosed chunk and at EOF.
                expect(token - staged.token).toBe(
                  Math.ceil(size / (64 * 1024)) + 1,
                );
              }
              expect(connections.size).toBeGreaterThan(0);
              expect(connections.size).toBeLessThanOrEqual(warmBackends.length);
            } finally {
              f.db.options.debug = debug;
            }
            expect(await pooledBackends()).toEqual(warmBackends);
          }
        }
      }
    });

    async function startProductionWeb() {
      // The fixture validates the host/database before creating its schema.
      const databaseUrl = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
      const searchPath = f.db.options.connection.options;
      if (
        typeof searchPath !== 'string' ||
        !/^-csearch_path=p25_[a-f0-9]{32},public$/.test(searchPath)
      )
        throw Error('Production upload test requires the isolated schema');
      databaseUrl.searchParams.set('options', searchPath);
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { createServer } from 'node:http';
           import { once } from 'node:events';
           import next from 'next';
           let handle;
           const server = createServer((req, res) => handle(req, res));
           const hostname = '127.0.0.1';
           server.listen(0, hostname);
           await once(server, 'listening');
           const { port } = server.address();
           const app = next({ dev: false, hostname, port, httpServer: server });
           await app.prepare();
           handle = app.getRequestHandler();
           console.log('UPLOAD_TEST_PORT=' + port);`,
        ],
        {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            DATABASE_URL: databaseUrl.href,
            ALLRICE_STORAGE_ROOT: f.storageRoot,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let diagnostics = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        diagnostics = (diagnostics + chunk).slice(-8_000);
      });
      const lines = createInterface({ input: child.stdout });
      const exited = once(child, 'exit');
      void exited.catch(() => {});
      async function close() {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        lines.close();
        await exited;
      }
      try {
        for await (const [line] of on(lines, 'line', {
          close: ['close'],
          signal: AbortSignal.timeout(20_000),
        })) {
          const port = /^UPLOAD_TEST_PORT=(\d+)$/.exec(String(line))?.[1];
          if (port)
            return {
              origin: 'http://127.0.0.1:' + port,
              diagnostics: () => diagnostics,
              close,
            };
        }
        throw Error('Production upload server exited before startup');
      } catch (error) {
        await close();
        throw Error('Production upload server failed: ' + diagnostics, {
          cause: error,
        });
      }
    }
    it.skipIf(process.env.ALLRICE_RUN_NEXT_UPLOAD_INTEGRATION !== '1')(
      'streams both downloads and opens authorized material short links in production Next',
      { timeout: 60_000 },
      async () => {
        const organization = 'company-' + randomUUID();
        const p = await person('admin', organization);
        const peer = await person(
          'viewer',
          organization,
          'reader',
          'another-workspace',
        );
        await f.db`update allrice_memberships set workspace_id=${peer.selection.workspaceId}
          where user_id=${peer.context.actor.id} and organization_id=${peer.context.organizationId}`;
        const foreign = await person();
        await release(p);
        const bytes = '文件原件 🌲\n'.repeat(8_192);
        const sha256 = (value: ArrayBuffer | string) =>
          createHash('sha256')
            .update(typeof value === 'string' ? value : Buffer.from(value))
            .digest('hex');
        const deliverable = await p.client.uploadDeliverable(
          uploadInput(p, '交付成果.txt', bytes),
          signal(),
        );
        // Exceed socket buffering so a client that has read only the first
        // chunk can revoke the login while Next is still pulling the body.
        const largeBytes = 'a'.repeat(8 * 1024 * 1024);
        const largeDeliverable = await p.client.uploadDeliverable(
          uploadInput(p, 'long-download.txt', largeBytes),
          signal(),
        );
        const publication = await p.client.publishUpload(
          {
            ...uploadInput(p, '企业资料.txt', bytes),
            origin: 'upload',
            purpose: '',
            audience: { scope: 'company', departmentIds: [] },
          },
          signal(),
        );
        const production = await startProductionWeb();
        try {
          const fetchAs = (pathname: string, login?: typeof p.login) =>
            fetch(production.origin + pathname, {
              redirect: 'manual',
              headers: {
                'Accept-Encoding': 'identity',
                ...(login && { Cookie: 'allrice_session=' + login.token }),
              },
            });
          const panels =
            '/api/v1/d-entry/panels/' + p.selection.employeeInstanceId;
          const workspace = '?workspaceId=' + p.selection.workspaceId;
          const downloads = [
            panels +
              '/deliverables/' +
              deliverable.objectId +
              '/download' +
              workspace,
            panels +
              '/materials/revisions/' +
              publication.revisionId +
              '/download' +
              workspace,
          ];
          for (const download of downloads) {
            const response = await fetchAs(download, p.login);
            expect(response.status, production.diagnostics()).toBe(200);
            expect(response.headers.get('content-disposition')).toMatch(
              /^attachment;/,
            );
            const body = await response.arrayBuffer();
            expect(body.byteLength).toBe(Buffer.byteLength(bytes));
            expect(sha256(body)).toBe(sha256(bytes));
          }
          const short = '/r/' + encodeReferenceShortId(publication.revisionId);
          const anonymous = await fetchAs(short);
          expect(anonymous.status).toBe(307);
          const publicOrigin = 'https://allrice.example';
          const login = new URL(
            anonymous.headers.get('location')!,
            publicOrigin,
          );
          expect(login.origin).toBe(publicOrigin);
          expect(login.pathname).toBe('/login');
          expect(login.searchParams.get('next')).toBe(short);
          const authenticated = await fetchAs(short, p.login);
          expect(authenticated.status, production.diagnostics()).toBe(307);
          const detail = new URL(
            authenticated.headers.get('location')!,
            publicOrigin,
          );
          expect(detail.origin).toBe(publicOrigin);
          expect(detail.pathname).toBe('/chatflow');
          expect(Object.fromEntries(detail.searchParams)).toEqual({
            organizationId: p.context.organizationId,
            workspaceId: p.selection.workspaceId,
            referenceSource: publication.sourceId,
            referenceRevision: publication.revisionId,
          });
          expect(authenticated.headers.get('cache-control')).toContain(
            'no-store',
          );
          const peerResult = await fetchAs(short, peer.login);
          expect(peerResult.status).toBe(307);
          expect(
            new URL(
              peerResult.headers.get('location')!,
              publicOrigin,
            ).searchParams.get('workspaceId'),
          ).toBe(peer.selection.workspaceId);
          const deniedLink = await fetchAs(short, foreign.login);
          expect(deniedLink.status).toBe(404);
          expect(deniedLink.headers.get('cache-control')).toContain('no-store');
          const pdf = await fetch(
            production.origin + nativeDocumentUrl('pdf'),
            {
              headers: {
                Cookie: 'allrice_session=' + p.login.token,
                'Accept-Encoding': 'deflate',
              },
            },
          );
          expect(pdf.status).toBe(200);
          expect(pdf.headers.get('content-encoding')).toBeNull();
          expect(pdf.headers.get('etag')).toBe(
            '"' + sha256(await pdf.arrayBuffer()) + '"',
          );
          expect(
            (
              await fetchAs(
                '/r/' + encodeReferenceShortId(randomUUID()),
                p.login,
              )
            ).status,
          ).toBe(404);
          const streaming = await fetchAs(
            panels +
              '/deliverables/' +
              largeDeliverable.objectId +
              '/download' +
              workspace,
            p.login,
          );
          expect(streaming.status, production.diagnostics()).toBe(200);
          expect(streaming.headers.get('content-encoding')).toBeNull();
          expect(streaming.headers.get('content-length')).toBe(
            String(largeBytes.length),
          );
          const reader = streaming.body!.getReader();
          try {
            const first = await reader.read();
            expect(first.done).toBe(false);
            expect(first.value!.byteLength).toBeGreaterThan(0);
            await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${p.context.sessionId}`;
            let received = first.value!.byteLength;
            await expect(
              (async () => {
                for (;;) {
                  const chunk = await reader.read();
                  if (chunk.done) return;
                  received += chunk.value.byteLength;
                }
              })(),
            ).rejects.toThrow();
            expect(received).toBeLessThan(largeBytes.length);
            expect(production.diagnostics()).not.toContain(
              'outside a request scope',
            );
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
          for (const download of downloads) {
            const denied = await fetchAs(download, p.login);
            expect(denied.status).toBe(401);
          }
          expect(
            new URL(
              (await fetchAs(short, p.login)).headers.get('location')!,
              production.origin,
            ).pathname,
          ).toBe('/login');
        } finally {
          await production.close();
        }
      },
    );
    it.skipIf(
      process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1' ||
        process.env.ALLRICE_RUN_NEXT_UPLOAD_INTEGRATION !== '1',
    )(
      'publishes a 50 MiB browser upload through production Next and rejects one byte more',
      { timeout: 60_000 },
      async () => {
        const p = await person();
        await release(p);
        const require = createRequire(import.meta.url);
        const production = await startProductionWeb();
        const { origin } = production;
        let browser: Browser | undefined;
        try {
          browser = await require('playwright-core').chromium.launch({
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
          });
          const context = await browser!.newContext();
          const path =
            '/api/v1/d-entry/panels/' +
            p.selection.employeeInstanceId +
            '/materials/publications';
          expect(
            (
              await context.request.fetch(origin + path, { method: 'OPTIONS' })
            ).status(),
          ).toBe(401);
          await context.addCookies([
            { name: 'allrice_session', value: p.login.token, url: origin },
          ]);
          const options = await context.request.fetch(origin + path, {
            method: 'OPTIONS',
          });
          expect(options.status()).toBe(204);
          expect(options.headers().allow).toBe('OPTIONS, POST');
          const page = await context.newPage();
          await page.route(origin + '/upload-limit-fixture', (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: '<!doctype html>',
            }),
          );
          await page.goto(origin + '/upload-limit-fixture');
          const publish = (bytes: number) =>
            page.evaluate(
              async ({ bytes, employeeId, upload }) => {
                const query = new URLSearchParams({
                  workspaceId: upload.workspaceId,
                });
                const response = await fetch(
                  '/api/v1/d-entry/panels/' +
                    employeeId +
                    '/materials/publications?' +
                    query,
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      ...upload,
                      requestId: crypto.randomUUID(),
                      contentBase64: btoa('a'.repeat(bytes)),
                    }),
                  },
                );
                return {
                  status: response.status,
                  value: await response.json(),
                };
              },
              {
                bytes,
                employeeId: p.selection.employeeInstanceId,
                upload: {
                  ...uploadInput(p, '上限回归.txt'),
                  origin: 'upload',
                  purpose: '',
                  audience: { scope: 'personal', departmentIds: [] },
                },
              },
            );
          const size = REFERENCE_UPLOAD_MAX_BYTES;
          const saved = await publish(size);
          expect(saved).toMatchObject({
            status: 200,
            value: { sourceId: expect.any(String) },
          });
          const listing = await p.client.queryMaterials(
            {
              workspaceId: p.selection.workspaceId,
              query: { sourceId: saved.value.sourceId },
            },
            signal(),
          );
          expect(listing.references[0]).toMatchObject({
            sizeBytes: size,
            checksum:
              'sha256:' +
              createHash('sha256').update(Buffer.alloc(size, 97)).digest('hex'),
          });
          const refused = await publish(REFERENCE_UPLOAD_MAX_BYTES + 1);
          expect(refused).toMatchObject({
            status: 400,
            value: { error: { code: 'VALIDATION_FAILED' } },
          });
          expect(production.diagnostics()).not.toContain(
            'Request body exceeded',
          );
          console.info('UPLOAD_PRODUCTION_NEXT_OK', size);
        } finally {
          try {
            await browser?.close();
          } finally {
            await production.close();
          }
        }
      },
    );
    it('distinguishes the original upload validation response from an unknown write', async () => {
      const p = await person();
      await release(p);
      const input = {
        ...uploadInput(p),
        contentBase64: '',
        origin: 'upload' as const,
        purpose: '',
        audience: { scope: 'personal' as const, departmentIds: [] },
      };
      const response = p.client.publishUpload(input, signal());
      await expect(response).rejects.toBeInstanceOf(
        EmployeePanelsWriteRejectedError,
      );
      await expect(response).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
      });
      expect(
        await p.client.readWriteReceipt(
          {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            operation: 'publish-upload',
          },
          signal(),
        ),
      ).toMatchObject({ status: 'unknown', result: null });
    });
    function modelCall(
      p: Awaited<ReturnType<typeof person>>,
      threadId: string,
    ) {
      return {
        provider: 'deepseek',
        context: p.context,
        employeeInstanceId: p.selection.employeeInstanceId,
        employeeRelease: p.versionId,
        allriceThreadRef: threadId,
      } as ModelCallBinding;
    }
    function referenceMessage(threadId: string, pin: EmployeeFileMentionPin) {
      const id = randomUUID() as NonNullable<
        GatewayModelInput['messages'][number]['id']
      >;
      return [
        {
          id,
          role: 'user',
          source: { kind: 'user' },
          content: [
            {
              type: 'text',
              text:
                'Read this file.\n' +
                encodeEmployeeFileMention({
                  threadId,
                  label: 'Fixture file',
                  pin,
                }),
            },
          ],
        },
      ] satisfies GatewayModelInput['messages'];
    }
    function fileMentions(
      storage: Parameters<typeof createProductionFileMentionContext>[0],
    ) {
      const read = createProductionFileMentionContext(storage);
      return (
        call: ModelCallBinding,
        messages: GatewayModelInput['messages'],
        active: AbortSignal,
        adopted = new Set(messages.flatMap(({ id }) => (id ? [id] : []))),
      ) => read(call, messages, adopted, active);
    }

    for (const browserMode of [false, true]) {
      it.skipIf(
        browserMode && process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1',
      )(
        browserMode
          ? 'sends four published originals from the real materials + button and native composer codec to the visual provider wire'
          : 'authorizes PNG, JPEG, WebP and scanned PDF through storage, native provider wire, replay and first-write revocation',
        { timeout: 180_000 },
        async () => {
          const organization = 'visual-' + randomUUID();
          const publisher = await person('admin', organization);
          const reader = await person('member', organization, 'visual-reader');
          const outsider = await person();
          await release(publisher, reader, outsider);
          const thread = await createChatSession(
            reader.context,
            reader.selection,
            {
              executionGeneration: '4.0',
            },
          );
          const cases = [
            {
              fileName: '引用原件.png',
              mediaType: 'image/png',
              bytes: Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC',
                'base64',
              ),
            },
            {
              fileName: '引用原件.jpg',
              mediaType: 'image/jpeg',
              bytes: await readFile(
                'packages/database/src/fixtures/reference-image.jpg',
              ),
            },
            {
              fileName: '引用原件.webp',
              mediaType: 'image/webp',
              bytes: Buffer.from(
                'UklGRh4AAABXRUJQVlA4TBEAAAAvDIACAAdQ2sqUrP+BiOh/AAA=',
                'base64',
              ),
            },
            {
              fileName: '引用扫描件.pdf',
              mediaType: 'application/pdf',
              bytes: await readFile(
                'tests/fixtures/pdf/04-scanned-image-only.pdf',
              ),
            },
          ];
          const publications = [];
          for (const file of cases) {
            const result = await publisher.client.publishUpload(
              {
                ...uploadInput(publisher, file.fileName),
                mediaType: file.mediaType,
                contentBase64: file.bytes.toString('base64'),
                origin: 'upload',
                purpose: '',
                audience: { scope: 'company', departmentIds: [] },
              },
              signal(),
            );
            // Keep the real published bytes and policy while exercising the
            // retained metadata of originals without a completed text index.
            await f.db`update allrice_knowledge_processing set state='unsupported'
              where revision_id=${result.revisionId}`;
            publications.push({ ...result, ...file });
          }
          const fixtureStorage = runtimeFixtureStorage(f.db);
          const get = vi.fn(fixtureStorage.get.bind(fixtureStorage));
          const fileContext = createProductionFileMentionContext({ get });
          const binding = {
            ...modelBinding(
              reader.context.actor.id,
              reader.context.organizationId,
            ),
            ...modelCall(reader, thread.id),
            provider: 'openai',
            model: 'gpt-4.1-mini',
            native: {
              ...modelBinding().native,
              attemptKind: 'assistant' as const,
              attemptId: randomUUID(),
            },
          };
          const requests: Record<string, unknown>[] = [];
          let receivedBytes = 0;
          const upstream = createServer((request, response) => {
            void (async () => {
              const chunks: Buffer[] = [];
              for await (const chunk of request) {
                receivedBytes += Buffer.byteLength(chunk);
                chunks.push(Buffer.from(chunk));
              }
              requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
              response.writeHead(200, { 'content-type': 'text/event-stream' });
              const item = {
                id: 'fixture-output',
                type: 'message',
                role: 'assistant',
              };
              for (const [type, payload] of [
                [
                  'response.created',
                  { response: { id: 'fixture', status: 'in_progress' } },
                ],
                [
                  'response.output_item.added',
                  { output_index: 0, item: { ...item, content: [] } },
                ],
                [
                  'response.output_text.delta',
                  { output_index: 0, content_index: 0, delta: '收到图片' },
                ],
                [
                  'response.output_item.done',
                  {
                    output_index: 0,
                    item: {
                      ...item,
                      content: [{ type: 'output_text', text: '收到图片' }],
                    },
                  },
                ],
                [
                  'response.completed',
                  {
                    response: {
                      id: 'fixture',
                      status: 'completed',
                      output: [],
                      usage: {
                        input_tokens: 4,
                        output_tokens: 2,
                        total_tokens: 6,
                      },
                    },
                  },
                ],
              ] as const)
                response.write(
                  'event: ' +
                    type +
                    '\ndata: ' +
                    JSON.stringify({ type, ...payload }) +
                    '\n\n',
                );
              response.end();
            })().catch((error) => response.destroy(error));
          });
          const address = await listen(upstream);
          const nativeFetch = globalThis.fetch;
          const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockImplementation((input, init) => {
              const url = input instanceof Request ? input.url : String(input);
              if (url === 'https://api.openai.com/v1/responses')
                return nativeFetch(address + '/v1/responses', {
                  ...init,
                  method: 'POST',
                  headers:
                    input instanceof Request ? input.headers : init?.headers,
                });
              if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname))
                throw Error('Unexpected non-fixture model endpoint');
              return nativeFetch(input, init);
            });
          const originalKey = process.env.ALLRICE_OPENAI_API_KEY;
          process.env.ALLRICE_OPENAI_API_KEY = 'synthetic-visual-fixture';
          let host:
            | Awaited<ReturnType<typeof createProductionOpenAiRuntime>>
            | undefined;
          let gateway: Awaited<ReturnType<typeof gatewayFixture>> | undefined;
          let browser: Browser | undefined;
          let web: { root: string; close(): Promise<void> } | undefined;
          try {
            host = await createProductionOpenAiRuntime(
              signal(),
              'visual-fixture',
              async () => {
                throw Error(
                  'A publication must not use Guest attachment lookup',
                );
              },
              {
                provider: 'openai',
                protocol: 'responses',
                model: binding.model,
              },
            );
            const runtime = host;
            let beforeWire: (() => Promise<void>) | undefined;
            let textOnly = false;
            let adopted = true;
            gateway = await gatewayFixture({
              binding,
              nextBinding: () => {
                const call = freshCall(binding);
                return {
                  ...call,
                  native: { ...call.native, attemptId: randomUUID() },
                };
              },
              provider: createDshGatewayProvider(
                runtime.llm,
                runtime.route,
                runtime.transport.fetchOwned,
                async (active) => {
                  await beforeWire?.();
                  return runtime.transport.beforeDispatch?.(active);
                },
                runtime.scopeStream,
                undefined,
                async (active) => {
                  const { modelInfo } =
                    await runtime.readCatalogModelMetadata(active);
                  return textOnly
                    ? { ...modelInfo, inputModalities: ['text'] }
                    : modelInfo;
                },
              ),
              prepareReferences: (call, messages, active, assertVisualInput) =>
                fileContext(
                  call,
                  messages,
                  new Set(
                    adopted
                      ? messages.flatMap(({ id }) => (id ? [id] : []))
                      : [],
                  ),
                  active,
                  undefined,
                  [],
                  assertVisualInput,
                ),
            });
            const gate = gateway;
            const collect = (
              messages: GatewayModelInput['messages'],
              system?: string,
            ) => gate.collect({ ...gate.input(), messages, system });
            const visualParts = () =>
              (
                requests.at(-1)?.input as {
                  role: string;
                  content?: { type: string; image_url?: string }[];
                }[]
              )
                .filter(({ role }) => role === 'user')
                .flatMap(({ content }) => content ?? [])
                .filter(({ type }) => type === 'input_image');
            let page: Page | undefined;
            if (browserMode) {
              const selected = await bindDirectoryThread(reader, thread.id);
              const directory = await readDEntryEmployeeDirectory(
                reader.context,
                selected,
                signal(),
              );
              const { startInstalledProfile } = await vi.importActual<{
                startInstalledProfile(client: URL): Promise<{
                  root: string;
                  origin: string;
                  authUrl: string;
                  close(): Promise<void>;
                }>;
              }>(
                '../../../../packages/dsh-web-composition/tests/installed-profile',
              );
              const native = await startInstalledProfile(
                new URL(
                  '../../../../packages/dsh-web-composition/tests/fixtures/settings-workbench-client.js',
                  import.meta.url,
                ),
              );
              web = native;
              browser = (await createRequire(import.meta.url)(
                'playwright-core',
              ).chromium.launch({
                executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
              })) as Browser;
              page = await browser.newPage({
                viewport: { width: 1440, height: 1000 },
              });
              await page.context().addCookies([
                {
                  name: 'allrice_session',
                  value: reader.login.token,
                  url: native.origin,
                },
              ]);
              await page.route('**/api/v1/d-entry/panels/**', async (route) => {
                const request = route.request();
                expect(request.method()).toBe('GET');
                const url = new URL(request.url());
                const headers = await request.allHeaders();
                expect(headers.cookie).toContain(
                  'allrice_session=' + reader.login.token,
                );
                const reply = await nativeFetch(
                  base + url.pathname + url.search,
                  {
                    headers: {
                      ...headers,
                      host: new URL(base).host,
                    },
                  },
                );
                await route.fulfill({
                  status: reply.status,
                  body: await reply.text(),
                  headers: Object.fromEntries(reply.headers),
                });
              });
              await page.goto(native.authUrl);
              const proceed = page.getByRole('button', {
                name: /^(Continue|继续)$/,
              });
              await proceed.waitFor({ timeout: 5000 }).catch(() => {});
              if (await proceed.isVisible()) await proceed.click();
              await page.goto(native.origin);
              await page.waitForFunction(() =>
                Boolean(Reflect.get(window, '__allriceSettingsWorkbench')),
              );
              await page.evaluate(
                (markup) =>
                  Reflect.get(window, '__allriceSettingsWorkbench').mount(
                    markup,
                  ),
                `<div hidden id="app" data-organization-id="${reader.context.organizationId}"
                  data-workspace-id="${selected.workspaceId}" data-viewer-id="${reader.context.actor.id}"
                  data-employee-instance-id="${selected.employeeInstanceId}" data-thread-id="${thread.id}"
                  data-login-session-id="${reader.login.id}" data-scope-id="${randomUUID()}"
                  data-native-session-id="session-00000000-0000-4000-8000-000000000036"></div>
                 <script id="allrice-employee-directory" type="application/json">${JSON.stringify(directory).replaceAll('<', '\\u003c')}</script>`,
              );
              await page
                .getByRole('button', { name: '企业资料', exact: true })
                .click();
            }
            const originalObjects =
              async () => f.db`select id,checksum from allrice_storage_objects
              where organization_id=${publisher.context.organizationId} order by id`;
            const storedBefore = await originalObjects();
            const sharp = createRequire(
              new URL('../../../worker/package.json', import.meta.url),
            )('sharp');
            const catalog = await reader.client.queryMaterials(
              {
                workspaceId: reader.selection.workspaceId,
                query: { query: '' },
              },
              signal(),
            );
            expect(catalog.references).toHaveLength(cases.length);
            for (const row of catalog.references)
              expect(row).toMatchObject({
                processing: 'unsupported',
                fullTextReady: false,
                canReference: true,
              });
            const candidates = await reader.client.materialCandidates(
              {
                workspaceId: reader.selection.workspaceId,
                query: { query: '引用' },
              },
              signal(),
            );
            expect(
              candidates.references.map(({ mediaType }) => mediaType).sort(),
            ).toEqual(cases.map(({ mediaType }) => mediaType).sort());
            let pdfPageOne: string | undefined;
            const savedMentions = [];
            for (const publication of publications) {
              const { selection } = await reader.client.selectMaterial(
                {
                  workspaceId: reader.selection.workspaceId,
                  revisionId: publication.revisionId,
                },
                signal(),
              );
              const { sourceId, revisionId, revision, checksum, digest } =
                selection;
              const pin = {
                kind: 'material' as const,
                sourceId,
                revisionId,
                revision,
                checksum,
                digest,
              };
              const messages = referenceMessage(thread.id, pin);
              if (page) {
                const row = page
                  .getByRole('region', { name: '企业资料' })
                  .locator('article')
                  .filter({ hasText: publication.fileName });
                await row
                  .getByRole('button', { name: '引用到对话', exact: true })
                  .click();
                const editor = page.locator(
                  '[data-composer-input][contenteditable="true"]',
                );
                await editor
                  .getByText(publication.fileName, { exact: true })
                  .waitFor();
                const refs = await page.evaluate(
                  async (): Promise<{ text: string }[]> =>
                    Reflect.get(
                      window,
                      '__allriceSettingsWorkbench',
                    ).references(),
                );
                expect(refs).toHaveLength(1);
                const text = refs[0]!.text.trim();
                expect(decodeEmployeeFileMention(text)).toMatchObject({
                  threadId: thread.id,
                  pin,
                });
                expect(decodeEmployeeFileMention(text)?.pin).not.toHaveProperty(
                  'objectId',
                );
                messages[0]!.content[0]!.text = text;
                await editor.press('ControlOrMeta+a');
                await editor.press('Backspace');
                await editor
                  .getByText(publication.fileName, { exact: true })
                  .waitFor({ state: 'detached' });
              }
              const [user] = messages;
              const marker = user!.content[0]!.text.split('\n').at(-1)!;
              savedMentions.push({ messages, marker, publication });
              const previous = requests.length;
              const result = await collect(messages);
              expect(
                result.at(-1),
                JSON.stringify({
                  file: publication.fileName,
                  terminal: result.at(-1),
                  requests: requests.length - previous,
                  gatewayErrors: gate.errors,
                }),
              ).toMatchObject({ type: 'finish', reason: { kind: 'stop' } });
              expect(requests).toHaveLength(previous + 1);
              expect(visualParts()).toMatchObject([
                {
                  image_url: expect.stringMatching(
                    /^data:image\/(png|jpeg|webp);base64,/,
                  ),
                },
              ]);
              const image = visualParts()[0]!.image_url!;
              const raster = Buffer.from(image.split(',')[1]!, 'base64');
              expect(raster.byteLength).toBeGreaterThan(20);
              const actualSize = await sharp(raster).metadata();
              if (publication.mediaType !== 'application/pdf') {
                const expectedSize = await sharp(publication.bytes).metadata();
                expect(actualSize).toMatchObject({
                  width: expectedSize.width,
                  height: expectedSize.height,
                });
                const pixel = (bytes: Buffer): Promise<Buffer> =>
                  sharp(bytes)
                    .extract({ left: 0, top: 0, width: 1, height: 1 })
                    .toColourspace('srgb')
                    .removeAlpha()
                    .raw()
                    .toBuffer();
                const [actual, expected] = await Promise.all([
                  pixel(raster),
                  pixel(publication.bytes),
                ]);
                expect(actual).toHaveLength(3);
                expect(
                  Math.max(
                    ...Array.from(actual, (channel, index) =>
                      Math.abs(channel - expected[index]!),
                    ),
                  ),
                ).toBeLessThanOrEqual(12);
              } else {
                expect(actualSize.width).toBeGreaterThan(512);
                expect(actualSize.height).toBeGreaterThan(512);
              }
              expect(JSON.stringify(messages)).not.toContain(image);
              expect(
                JSON.stringify([...gate.store.calls.values()]),
              ).not.toContain(image);
              if (publication.mediaType === 'application/pdf') {
                pdfPageOne = image;
                expect(JSON.stringify(requests.at(-1))).toContain('#page=2');
              }
            }
            expect(await originalObjects()).toEqual(storedBefore);
            if (browserMode) return;

            const [first, jpeg, webp, pdf] = savedMentions;
            const link =
              'https://allrice.bplabs.xyz/r/' +
              encodeReferenceShortId(pdf!.publication.revisionId);
            const pageTwo = referenceMessage(
              thread.id,
              decodeEmployeeFileMention(pdf!.marker)!.pin,
            );
            pageTwo[0]!.content[0]!.text = link + '#page=2';
            await collect(pageTwo);
            expect(visualParts()).toHaveLength(1);
            expect(visualParts()[0]!.image_url).not.toBe(pdfPageOne);
            expect(JSON.stringify(requests.at(-1))).toContain('"page\\":2');
            const beforeFailures = requests.length;
            const bytesBeforeFailures = receivedBytes;
            await expect(
              collect(jpeg!.messages, 'x'.repeat(maxModelInputBytes - 1500)),
            ).resolves.toMatchObject([
              {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: { code: 'REFERENCE_VISUAL_LIMIT' },
                },
              },
            ]);
            textOnly = true;
            get.mockClear();
            await expect(collect(first!.messages)).resolves.toMatchObject([
              {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: { code: 'REFERENCE_VISUAL_MODEL_REQUIRED' },
                },
              },
            ]);
            expect(get).not.toHaveBeenCalled();
            textOnly = false;

            const strangerThread = await createChatSession(
              outsider.context,
              outsider.selection,
              { executionGeneration: '4.0' },
            );
            const wrongOwner = modelCall(outsider, strangerThread.id);
            const wrongPin = decodeEmployeeFileMention(first!.marker)!.pin;
            const foreign = referenceMessage(strangerThread.id, wrongPin);
            await expect(
              fileContext(
                wrongOwner,
                foreign,
                new Set([foreign[0]!.id]),
                signal(),
                undefined,
                [],
                async () => {},
              ),
            ).rejects.toThrow();
            expect(get).not.toHaveBeenCalled();
            const scope = {
              organizationId: reader.context.organizationId,
              workspaceId: reader.selection.workspaceId,
              personId: reader.context.actor.id,
              employeeInstanceId: reader.selection.employeeInstanceId,
              threadId: thread.id,
            };
            const history = [{ kind: 'quote' as const, encoded: webp!.marker }];
            const authorizeHistory = () =>
              f.db.begin(
                async (tx) =>
                  (
                    await authorizeAccountBrandMediaHistory(
                      tx,
                      reader.context,
                      scope,
                      history,
                      true,
                    )
                  ).allowed,
              );
            expect(await authorizeHistory()).toEqual(history);

            const change = async (
              item: typeof first,
              action: 'delete' | 'audience',
            ) =>
              changeReferencePublication(
                publisher.context,
                item!.publication.sourceId,
                {
                  workspaceId: publisher.selection.workspaceId,
                  requestId: randomUUID(),
                  expectedRevision: 1,
                  ...(action === 'delete'
                    ? { action }
                    : {
                        action,
                        audience: { scope: 'personal', departmentIds: [] },
                      }),
                },
              );
            let audienceChanged = false;
            beforeWire = async () => {
              beforeWire = undefined;
              await change(webp, 'audience');
              audienceChanged = true;
            };
            expect((await collect(webp!.messages)).at(-1)).toMatchObject({
              type: 'finish',
              reason: { kind: 'error' },
            });
            expect(audienceChanged).toBe(true);
            expect(requests).toHaveLength(beforeFailures);
            expect(receivedBytes).toBe(bytesBeforeFailures);
            expect(await authorizeHistory()).toEqual([]);
            await change(first, 'delete');
            get.mockClear();
            expect((await collect(first!.messages)).at(-1)).toMatchObject({
              type: 'finish',
              reason: { kind: 'error' },
            });
            expect(requests).toHaveLength(beforeFailures);
            expect(receivedBytes).toBe(bytesBeforeFailures);
            expect(get).not.toHaveBeenCalled();
            adopted = false;
            expect((await collect(first!.messages)).at(-1)).toMatchObject({
              type: 'finish',
              reason: { kind: 'stop' },
            });
            expect(visualParts()).toEqual([]);
            expect(JSON.stringify(requests.at(-1))).not.toContain(
              first!.marker,
            );
            expect(get).not.toHaveBeenCalled();
          } finally {
            await gateway?.close();
            await host?.close();
            fetchSpy.mockRestore();
            if (originalKey === undefined)
              delete process.env.ALLRICE_OPENAI_API_KEY;
            else process.env.ALLRICE_OPENAI_API_KEY = originalKey;
            await Promise.all([
              browser?.close(),
              web?.close(),
              closeServer(upstream),
            ]);
          }
        },
      );
    }

    it('reads pasted short and legacy material links only from authorized adopted 4.0 messages', async () => {
      const organization = 'shared-' + randomUUID();
      const p = await person('admin', organization);
      const peer = await person(
        'member',
        organization,
        'reader',
        'another-workspace',
      );
      await f.db`update allrice_memberships set workspace_id=${peer.selection.workspaceId}
        where user_id=${peer.context.actor.id} and organization_id=${peer.context.organizationId}`;
      const foreign = await person();
      await release(p, peer, foreign);
      const text = '企业资料原件测试 ' + randomUUID();
      const published = await p.client.publishUpload(
        {
          ...uploadInput(p, 'share.txt', text),
          origin: 'upload',
          purpose: '',
          audience: { scope: 'company', departmentIds: [] },
        },
        signal(),
      );
      const short =
        'https://allricevm.bplabs.xyz/r/' +
        encodeReferenceShortId(published.revisionId);
      const long = new URL('https://allrice-snow.bplabs.xyz/chatflow');
      long.search = new URLSearchParams({
        workspaceId: p.selection.workspaceId,
        organizationId: p.context.organizationId,
        referenceSource: published.sourceId,
        referenceRevision: published.revisionId,
      }).toString();
      const submit = async (viewer: typeof p) =>
        modelCall(
          viewer,
          (
            await createChatSession(viewer.context, viewer.selection, {
              executionGeneration: '4.0',
            })
          ).id,
        );
      const call = await submit(peer);
      const foreignCall = await submit(foreign);
      const storage = runtimeFixtureStorage(f.db);
      const get = vi.fn(storage.get.bind(storage));
      const read = fileMentions({ get });
      const message = (link: string) =>
        [
          {
            id: randomUUID() as NonNullable<
              GatewayModelInput['messages'][number]['id']
            >,
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '帮我看看（' + link + '）。' }],
          },
        ] satisfies GatewayModelInput['messages'];
      const unrelated = message(
        short.replace('allricevm.bplabs.xyz', 'unrelated.example'),
      );
      expect(await read(call, unrelated, signal())).toBeUndefined();
      const alternateAuthority = message(
        short.replace('allricevm.bplabs.xyz', 'allricevm.bplabs.xyz:8443'),
      );
      expect(await read(call, alternateAuthority, signal())).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
      for (const link of [short, long.href]) {
        const input = message(link);
        expect(await read(call, input, signal(), new Set())).toBeUndefined();
        const prepared = await read(call, input, signal());
        expect(JSON.stringify(prepared?.messages)).toContain(text);
        expect(JSON.stringify(prepared?.messages)).toContain(
          published.revisionId,
        );
        const dispatch = vi.fn(async () => {});
        await prepared!.withCurrent(signal(), undefined, dispatch);
        expect(dispatch).toHaveBeenCalledTimes(1);
        get.mockClear();
        const denied = await read(foreignCall, input, signal());
        expect(JSON.stringify(denied?.messages)).toContain('当前无法读取');
        expect(JSON.stringify(denied?.messages)).not.toContain(text);
        await denied!.withCurrent(signal(), undefined, dispatch);
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(get).not.toHaveBeenCalled();
      }
      const unreadableOriginals = [
        {
          fileName: 'locked.pdf',
          mediaType: 'application/pdf',
          bytes: await readFile('tests/fixtures/pdf/05-password-protected.pdf'),
        },
        {
          fileName: 'damaged.docx',
          mediaType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: Buffer.from('synthetic damaged document'),
        },
      ];
      for (const { fileName, mediaType, bytes } of unreadableOriginals) {
        const unreadable = await p.client.publishUpload(
          {
            ...uploadInput(p, fileName),
            contentBase64: bytes.toString('base64'),
            mediaType,
            origin: 'upload',
            purpose: '',
            audience: { scope: 'company', departmentIds: [] },
          },
          signal(),
        );
        const locked =
          'https://allricevm.bplabs.xyz/r/' +
          encodeReferenceShortId(unreadable.revisionId);
        const unavailable = await read(call, message(locked), signal());
        expect(JSON.stringify(unavailable?.messages)).toContain('当前无法读取');
        expect(unavailable?.materialHistory).toEqual([]);
        const replyDespiteUnreadable = vi.fn(async () => {});
        await unavailable!.withCurrent(
          signal(),
          undefined,
          replyDespiteUnreadable,
        );
        expect(replyDespiteUnreadable).toHaveBeenCalledTimes(1);
      }
      const prepared = await read(call, message(short), signal());
      await p.client.changePublication(
        {
          sourceId: published.sourceId,
          body: {
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            action: 'audience',
            expectedRevision: 1,
            audience: { scope: 'personal', departmentIds: [] },
          },
        },
        signal(),
      );
      const dispatch = vi.fn(async () => {});
      await expect(
        prepared!.withCurrent(signal(), undefined, dispatch),
      ).rejects.toMatchObject({ code: 'REFERENCE_UNAVAILABLE' });
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('rechecks a sealed file quote after queued publication withdrawal and denies other employees and organizations before reading bytes', async () => {
      const p = await person();
      const other = await person();
      const peer = await createEmployeeInstance(p.context, {
        workspaceId: p.selection.workspaceId,
        assignmentId: p.selection.employeeInstanceId,
        requestId: randomUUID(),
        profile: { name: 'Another employee under the same person' },
      });
      await release(p, other);
      const thread = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const foreignThread = await createChatSession(
        other.context,
        other.selection,
        { executionGeneration: '4.0' },
      );
      const text = 'original-model-excerpt-' + randomUUID();
      const source = await p.client.uploadDeliverable(
        uploadInput(p, 'record.txt', text),
        signal(),
      );
      const published = await p.client.publishFile(
        {
          workspaceId: p.selection.workspaceId,
          origin: 'file',
          objectId: source.objectId,
          requestId: randomUUID(),
          purpose: 'Fixed private document',
          audience: { scope: 'personal', departmentIds: [] },
        },
        signal(),
      );
      await processed(published.revisionId, text);
      const { selection } = await p.client.selectMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: published.revisionId,
        },
        signal(),
      );
      const pin = {
        kind: 'material' as const,
        sourceId: selection.sourceId,
        revisionId: selection.revisionId,
        revision: selection.revision,
        digest: selection.digest,
        checksum: selection.checksum,
      };
      const storage = runtimeFixtureStorage(f.db);
      const get = vi.fn(storage.get.bind(storage));
      const read = fileMentions({ get });
      const call = modelCall(p, thread.id);
      const messages = referenceMessage(thread.id, pin);
      await expect(
        read({ ...call, employeeInstanceId: peer.id }, messages, signal()),
      ).rejects.toThrow();
      await expect(
        read(
          modelCall(other, foreignThread.id),
          referenceMessage(foreignThread.id, pin),
          signal(),
        ),
      ).rejects.toThrow();
      expect(get).not.toHaveBeenCalled();
      const [quoted] = messages;
      const later = {
        ...quoted!,
        id: randomUUID() as NonNullable<
          GatewayModelInput['messages'][number]['id']
        >,
        content: [
          {
            type: 'text' as const,
            text: 'A later input in the same native turn.',
          },
        ],
      };
      const coalesced = [quoted!, later];
      const prepared = await read(call, coalesced, signal());
      expect(prepared?.messages[1]).toEqual(later);
      expect(
        await read(call, coalesced, signal(), new Set([later.id])),
      ).toBeUndefined();

      expect(JSON.stringify(messages)).not.toContain(text);
      expect(JSON.stringify(prepared?.messages)).toContain(text);
      const dispatch = vi.fn(async () => {});
      await prepared!.withCurrent(signal(), undefined, dispatch);
      expect(dispatch).toHaveBeenCalledTimes(1);
      dispatch.mockClear();
      const catalog = await p.client.queryMaterials(
        { workspaceId: p.selection.workspaceId, query: {} },
        signal(),
      );
      const row = catalog.references.find(
        ({ revisionId }) => revisionId === published.revisionId,
      )!;
      await p.client.changePublication(
        {
          sourceId: published.sourceId,
          body: {
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            expectedRevision: row.publication!.audienceRevision,
            action: 'revoke',
          },
        },
        signal(),
      );
      await expect(
        prepared!.withCurrent(signal(), undefined, dispatch),
      ).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      await expect(read(call, messages, signal())).rejects.toThrow();
      expect(get).toHaveBeenCalledTimes(1);
    });
    it('reads an unprocessed original PDF delivery on its first call without a reference-library copy', async () => {
      const p = await person();
      await release(p);
      const thread = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const marker = 'FIRST_NATIVE_PDF';
      const stream = 'BT /F1 12 Tf 40 100 Td (' + marker + ') Tj ET';
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream.replace('FIRST', 'LATER')}\nendstream`,
      ];
      let pdf = '%PDF-1.4\n';
      const offsets = objects.map((object, i) => {
        const offset = Buffer.byteLength(pdf);
        pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
      });
      const xref = Buffer.byteLength(pdf);
      pdf +=
        'xref\n0 8\n0000000000 65535 f \n' +
        offsets
          .map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n')
          .join('') +
        `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const bytes = Buffer.from(pdf);
      const { objectId } = await p.client.uploadDeliverable(
        {
          ...uploadInput(p, 'first.pdf'),
          mediaType: 'application/pdf',
          contentBase64: bytes.toString('base64'),
        },
        signal(),
      );
      await f.db`insert into allrice_deliverable_versions
        (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
        values (${randomUUID()},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},
        ${objectId},${randomUUID()},1,${thread.id},'first.pdf','pdf')`;
      const read = fileMentions(runtimeFixtureStorage(f.db));
      const pin = {
        kind: 'deliverable' as const,
        objectId,
        checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      };
      const prepared = await read(
        modelCall(p, thread.id),
        referenceMessage(thread.id, pin),
        signal(),
      );
      expect(JSON.stringify(prepared?.messages)).toContain(marker);
      expect(JSON.stringify(prepared?.messages)).not.toContain(
        'LATER_NATIVE_PDF',
      );
      const added = prepared!.messages[0]!.content.at(-1);
      if (added?.type !== 'text') throw Error('Missing file reference content');
      const next = JSON.parse(added.text.slice(added.text.indexOf('{'))).next;
      expect(typeof next).toBe('string');
      const nextPage = await read(
        modelCall(p, thread.id),
        [
          {
            ...prepared!.messages[0]!,
            content: [{ type: 'text', text: next }],
          },
        ],
        signal(),
      );
      expect(JSON.stringify(nextPage?.messages)).toContain('LATER_NATIVE_PDF');
      expect(JSON.stringify(nextPage?.messages)).not.toContain(marker);

      const dispatch = vi.fn(async () => {});
      await prepared!.withCurrent(signal(), undefined, dispatch);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [copies] =
        await f.db`select count(*)::int as count from allrice_knowledge_revisions where organization_id=${p.context.organizationId}`;
      expect(copies?.count).toBe(0);
      const published = await p.client.publishUpload(
        {
          ...uploadInput(p, 'unprocessed-material.pdf'),
          mediaType: 'application/pdf',
          contentBase64: bytes.toString('base64'),
          origin: 'upload',
          purpose: '',
          audience: { scope: 'personal', departmentIds: [] },
        },
        signal(),
      );
      const materials = await p.client.queryMaterials(
        { workspaceId: p.selection.workspaceId, query: {} },
        signal(),
      );
      const fixed = materials.references.find(
        (row) => row.revisionId === published.revisionId,
      )!;
      expect(fixed.processing).toBe('saved');
      expect(fixed.fullTextReady).toBe(false);
      const quotedMaterial = await read(
        modelCall(p, thread.id),
        referenceMessage(thread.id, {
          kind: 'material',
          sourceId: fixed.sourceId,
          revisionId: fixed.revisionId,
          revision: fixed.revision,
          digest: fixed.manifestDigest,
          checksum: fixed.checksum,
        }),
        signal(),
      );
      expect(JSON.stringify(quotedMaterial?.messages)).toContain(marker);
      await quotedMaterial!.withCurrent(signal(), undefined, dispatch);
      expect(dispatch).toHaveBeenCalledTimes(2);
    });
    it('lists the validated directory of an owned ZIP delivery without exposing member text', async () => {
      const p = await person();
      await release(p);
      const thread = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const bytes = await createFileArchive([
        {
          path: 'quarter/notes.txt',
          bytes: Buffer.from('unexpanded member body'),
        },
      ]);
      const { objectId } = await p.client.uploadDeliverable(
        {
          ...uploadInput(p, 'evidence.zip'),
          mediaType: 'application/zip',
          contentBase64: Buffer.from(bytes).toString('base64'),
        },
        signal(),
      );
      await f.db`insert into allrice_deliverable_versions
        (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
        values (${randomUUID()},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},
        ${objectId},${randomUUID()},1,${thread.id},'evidence.zip','zip')`;
      const catalog = await p.client.listDeliverables(
        {
          workspaceId: p.selection.workspaceId,
          category: 'artifact',
          mention: true,
        },
        signal(),
      );
      expect(catalog.quotableFileIds).toContain(objectId);
      const read = fileMentions(runtimeFixtureStorage(f.db));
      const pin = {
        kind: 'deliverable' as const,
        objectId,
        checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      };
      const prepared = await read(
        modelCall(p, thread.id),
        referenceMessage(thread.id, pin),
        signal(),
      );
      expect(JSON.stringify(prepared?.messages)).toContain('quarter/notes.txt');
      expect(JSON.stringify(prepared?.messages)).not.toContain(
        'unexpanded member body',
      );
      const dispatch = vi.fn(async () => {});
      await prepared!.withCurrent(signal(), undefined, dispatch);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it('uploads independent same-name files, favorites all employees, publishes a fixed copy and rejects its exact selection after revoke without B/MCP/VM', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p),
        first = await p.client.uploadDeliverable(input, signal());
      const replay = await p.client.uploadDeliverable(input, signal());
      expect(replay).toEqual(first);
      const second = await p.client.uploadDeliverable(
        { ...input, requestId: randomUUID() },
        signal(),
      );
      expect(second.objectId).not.toBe(first.objectId);
      const list = await p.client.listDeliverables(
        { workspaceId: p.selection.workspaceId, category: 'upload' },
        signal(),
      );
      expect(list.viewerId).toBe(p.context.actor.id);
      expect(list.files.map((file) => file.fileName).sort()).toEqual([
        '同名.txt',
        '同名（2）.txt',
      ]);
      expect(list.quotableFileIds.sort()).toEqual(
        [first.objectId, second.objectId].sort(),
      );
      expect(
        await p.client.favorite(
          {
            workspaceId: p.selection.workspaceId,
            objectId: first.objectId,
            body: { favorite: true },
          },
          signal(),
        ),
      ).toEqual({
        viewerId: p.context.actor.id,
        objectId: first.objectId,
        favorite: true,
      });
      expect(
        (
          await p.client.listDeliverables(
            { workspaceId: p.selection.workspaceId, category: 'favorite' },
            signal(),
          )
        ).files.map((file) => file.objectId),
      ).toEqual([first.objectId]);
      const requestId = randomUUID(),
        published = await p.client.publishFile(
          {
            origin: 'file',
            workspaceId: p.selection.workspaceId,
            objectId: first.objectId,
            requestId,
            purpose: '固定资料',
            audience: { scope: 'personal', departmentIds: [] },
          },
          signal(),
        );
      const text = Buffer.from(input.contentBase64, 'base64').toString();
      await processed(published.revisionId, text);
      const selected = await p.client.selectMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: published.revisionId,
        },
        signal(),
      );
      expect(selected.selection.revisionId).toBe(published.revisionId);
      const downloaded = await p.client.downloadMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: published.revisionId,
        },
        signal(),
      );
      expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(
        Buffer.from(input.contentBase64, 'base64'),
      );
      const fixed = await p.client.queryMaterials(
        { workspaceId: p.selection.workspaceId, query: { query: '收款' } },
        signal(),
      );
      expect(fixed.references.map((value) => value.revisionId)).toContain(
        published.revisionId,
      );
      expect(fixed.fullTextCoverage.ready).toBeGreaterThan(0);
      const current = fixed.references.find(
        (reference) => reference.revisionId === published.revisionId,
      )!;
      await p.client.changePublication(
        {
          sourceId: published.sourceId,
          body: {
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            expectedRevision: current.publication!.audienceRevision,
            action: 'revoke',
          },
        },
        signal(),
      );
      await expect(
        p.client.selectMaterial(
          {
            workspaceId: p.selection.workspaceId,
            revisionId: published.revisionId,
          },
          signal(),
        ),
      ).rejects.toBeInstanceOf(ReferenceSelectionUnavailableError);
      expect(
        (
          await p.client.listDeliverables(
            { workspaceId: p.selection.workspaceId },
            signal(),
          )
        ).files,
      ).toHaveLength(2);
      expect(
        await f.db`select id from allrice_runs where organization_id=${p.context.organizationId}`,
      ).toHaveLength(0);
      expect(
        await f.db`select id from allrice_jobs where organization_id=${p.context.organizationId}`,
      ).toHaveLength(0);
    });
    it('captures a personal exact reference before processing and returns its exact pending/prepared identity', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p),
        file = await p.client.uploadDeliverable(input, signal());
      const captured = await p.client.captureReference(
        {
          workspaceId: p.selection.workspaceId,
          objectId: file.objectId,
          requestId: randomUUID(),
        },
        signal(),
      );
      expect(captured.reference.processing).toBe('saved');
      expect(captured.reference.checksum).toBe(
        'sha256:' +
          createHash('sha256')
            .update(Buffer.from(input.contentBase64, 'base64'))
            .digest('hex'),
      );
      expect(
        await p.client.readPreparedReference(
          {
            workspaceId: p.selection.workspaceId,
            sourceId: captured.reference.sourceId,
            revisionId: captured.reference.revisionId,
          },
          signal(),
        ),
      ).toEqual(captured.reference);
      await expect(
        p.client.readPreparedReference(
          {
            workspaceId: p.selection.workspaceId,
            sourceId: randomUUID(),
            revisionId: captured.reference.revisionId,
          },
          signal(),
        ),
      ).rejects.toThrow();
    });
    it('exposes real original-key receipts and leaves missing receipts unknown without writing', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p),
        object = await p.client.uploadDeliverable(input, signal());
      const receipt = await readEmployeePanelsWriteReceipt(
        p.selection,
        {
          workspaceId: p.selection.workspaceId,
          requestId: input.requestId,
          operation: 'upload',
        },
        signal(),
        p.options,
      );
      expect(receipt).toMatchObject({
        status: 'recorded',
        ready: true,
        result: object,
      });
      const before =
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id}`;
      const unknown = await readEmployeePanelsWriteReceipt(
        p.selection,
        {
          workspaceId: p.selection.workspaceId,
          requestId: randomUUID(),
          operation: 'upload',
        },
        signal(),
        p.options,
      );
      expect(unknown).toMatchObject({
        status: 'unknown',
        result: null,
        ready: null,
        inputDigest: null,
      });
      expect(
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id}`,
      ).toEqual(before);
    });
    it('reads fixed previews, source pages and complete file downloads from owner names and bytes', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p),
        file = await p.client.uploadDeliverable(input, signal());
      const preview = await p.client.previewDeliverable(
        {
          workspaceId: p.selection.workspaceId,
          objectId: file.objectId,
          fileName: 'forged.pdf',
        },
        signal(),
      );
      expect(preview).toMatchObject({
        kind: 'text',
        text: '收款口径。\n中文第二行。',
        offset: 1,
      });
      const page = await p.client.previewDeliverable(
        {
          workspaceId: p.selection.workspaceId,
          objectId: file.objectId,
          fileName: 'ignored',
          source: true,
          offset: 2,
        },
        signal(),
      );
      expect(page).toMatchObject({
        kind: 'text',
        text: '中文第二行。',
        offset: 2,
        eof: true,
      });
      const bytes = await p.client.downloadDeliverable(
        { workspaceId: p.selection.workspaceId, objectId: file.objectId },
        signal(),
      );
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(
        Buffer.from(input.contentBase64, 'base64'),
      );
    });
    it('offers every active company department for personal and department publishers without widening maintenance options', async () => {
      for (const level of ['personal', 'department'] as const) {
        const p = await person();
        await release(p);
        const a = randomUUID(),
          b = randomUUID(),
          archived = randomUUID();
        for (const [id, name] of [
          [a, 'A'],
          [b, 'B'],
          [archived, 'Old'],
        ])
          await f.db`insert into allrice_departments(id,organization_id,name,create_request_id,create_name,archived_at)
            values(${id!},${p.context.organizationId},${name!},${randomUUID()},${name!},${id === archived ? new Date() : null})`;
        await f.db`insert into allrice_organization_people(organization_id,user_id,display_name,department_id,content_maintenance_level)
          values(${p.context.organizationId},${p.context.actor.id},'Publisher',${a},${level})
          on conflict(organization_id,user_id) do update set department_id=excluded.department_id,content_maintenance_level=excluded.content_maintenance_level`;
        const maintenance = await referenceLibraryOptions(
          p.context,
          p.selection.workspaceId,
        );
        expect(
          maintenance.departments.map((department) => department.id),
        ).toEqual([a]);
        const options = await p.client.publicationOptions(
          { workspaceId: p.selection.workspaceId },
          signal(),
        );
        expect(options.viewerId).toBe(p.context.actor.id);
        expect(options.options).toMatchObject({
          writable: true,
          maintenanceLevel: level,
          departmentId: a,
        });
        expect(
          options.options.departments.map((department) => department.id),
        ).toEqual([a, b]);
        const published = await p.client.publishUpload(
          {
            ...uploadInput(p, '跨部门.txt'),
            origin: 'upload',
            purpose: '发布到B',
            audience: { scope: 'departments', departmentIds: [b] },
          },
          signal(),
        );
        const query = await p.client.queryMaterials(
          {
            workspaceId: p.selection.workspaceId,
            query: { sourceId: published.sourceId },
          },
          signal(),
        );
        expect(query.options.departments).toEqual(options.options.departments);
        expect(query.references[0]?.publication?.audience).toEqual({
          scope: 'departments',
          departmentIds: [b],
        });
        expect(
          await f.db`select id from allrice_runs where organization_id=${p.context.organizationId}`,
        ).toHaveLength(0);
      }
    });
    it('publishes an upload, returns true options/current viewer and preserves metadata CAS and retry', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p, '资料.txt');
      const value = {
        origin: 'upload' as const,
        ...input,
        purpose: '原用途',
        audience: { scope: 'personal' as const, departmentIds: [] },
      };
      const saved = await p.client.publishUpload(value, signal());
      const options = await p.client.publicationOptions(
        { workspaceId: p.selection.workspaceId },
        signal(),
      );
      expect(options.viewerId).toBe(p.context.actor.id);
      expect(options.options.workspaceId).toBe(p.selection.workspaceId);
      const query = await p.client.queryMaterials(
        {
          workspaceId: p.selection.workspaceId,
          query: { sourceId: saved.sourceId },
        },
        signal(),
      );
      const revision = query.references[0]!;
      await p.client.changePublication(
        {
          sourceId: saved.sourceId,
          body: {
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            action: 'edit',
            expectedRevision: revision.publication!.audienceRevision,
            purpose: '新用途',
            audience: value.audience,
          },
        },
        signal(),
      );
      expect(
        (
          await p.client.queryMaterials(
            {
              workspaceId: p.selection.workspaceId,
              query: { sourceId: saved.sourceId },
            },
            signal(),
          )
        ).references[0]!.purpose,
      ).toBe('新用途');
      await expect(
        p.client.changePublication(
          {
            sourceId: saved.sourceId,
            body: {
              workspaceId: p.selection.workspaceId,
              requestId: randomUUID(),
              action: 'edit',
              expectedRevision: revision.publication!.audienceRevision,
              purpose: '过期用途',
              audience: value.audience,
            },
          },
          signal(),
        ),
      ).rejects.toBeInstanceOf(EmployeePanelsWriteUnknownError);
      await f.db`update allrice_knowledge_processing set state='failed',failure='synthetic failure' where revision_id=${saved.revisionId}`;
      await p.client.changeSource(
        {
          sourceId: saved.sourceId,
          body: {
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            expectedRevision: revision.revision,
            action: 'retry',
          },
        },
        signal(),
      );
      expect(
        (
          await p.client.readPreparedReference(
            { workspaceId: p.selection.workspaceId, ...saved },
            signal(),
          )
        ).processing,
      ).toBe('saved');
      const preview = await p.client.previewMaterial(
        { workspaceId: p.selection.workspaceId, revisionId: saved.revisionId },
        signal(),
      );
      expect(preview).toMatchObject({ kind: 'text' });
    });
    it('checks the selected workspace of an unscoped Cookie against current membership without replacing an explicit scope', async () => {
      const p = await person();
      await release(p);
      expect(await authenticateSession(p.login.token)).toMatchObject({
        workspaceId: null,
      });
      const first = await raw(p, '/deliverables');
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        viewerId: p.context.actor.id,
      });
      const otherWorkspaceId = randomUUID();
      await f.db`insert into allrice_workspaces(id,organization_id,slug,name)
        values(${otherWorkspaceId},${p.context.organizationId},${otherWorkspaceId},'Other workspace')`;
      const explicit = await raw(p, '/deliverables', {
        headers: { 'x-allrice-workspace-id': otherWorkspaceId },
      });
      expect(explicit.status).toBe(403);
      await explicit.text();
      await f.db`update allrice_memberships set workspace_id=${p.selection.workspaceId}
        where user_id=${p.context.actor.id} and organization_id=${p.context.organizationId}`;
      const permitted = await raw(p, '/deliverables');
      expect(permitted.status).toBe(200);
      expect(await permitted.json()).toMatchObject({
        viewerId: p.context.actor.id,
      });
      await f.db`update allrice_memberships set workspace_id=${otherWorkspaceId}
        where user_id=${p.context.actor.id} and organization_id=${p.context.organizationId}`;
      const removed = await raw(p, '/deliverables');
      expect(removed.status).toBe(403);
      await removed.text();
    });
    it('uses the application all-enabled policy without B, Run, VM or old module binding and ignores browser release claims', async () => {
      const p = await person();
      await release(p);
      expect(
        await f.db`select module_id from allrice_employee_module_bindings where instance_id=${p.selection.employeeInstanceId}`,
      ).toEqual([]);
      const headers = {
        'x-allrice-release-sha': 'f'.repeat(40),
        'x-allrice-builtin-modules': 'none',
        'x-allrice-module-enabled': 'false',
      };
      const listing = await raw(p, '/deliverables', { headers });
      expect(listing.status).toBe(200);
      expect(await listing.json()).toMatchObject({
        viewerId: p.context.actor.id,
        files: [],
      });
      const object = await p.client.uploadDeliverable(uploadInput(p), signal());
      // Adversarial old carrier rows are not the newly approved builtin policy.
      for (const moduleId of ['deliverables', 'enterprise-materials'])
        await f.db`insert into allrice_employee_module_bindings
          (organization_id,workspace_id,owner_id,instance_id,module_id,contract_version,content_version,digest,enabled_at,revoked_at)
          values(${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${p.selection.employeeInstanceId},${moduleId},1,'0.0.0',${'sha256:' + '0'.repeat(64)},'2000-01-01','2000-01-02')`;
      const published = await p.client.publishFile(
        {
          origin: 'file',
          workspaceId: p.selection.workspaceId,
          objectId: object.objectId,
          requestId: randomUUID(),
          purpose: '',
          audience: { scope: 'personal', departmentIds: [] },
        },
        signal(),
      );
      expect(
        (
          await p.client.queryMaterials(
            {
              workspaceId: p.selection.workspaceId,
              query: { sourceId: published.sourceId },
            },
            signal(),
          )
        ).references[0]?.sourceId,
      ).toBe(published.sourceId);
      const before =
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id} order by id`;
      const forged = await raw(p, '/deliverables', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...uploadInput(p),
          applicationBuild: { sourceSha: 'a'.repeat(40) },
          builtinModules: { deliverables: true },
        }),
      });
      expect(forged.status).toBe(400);
      await forged.text();
      expect(
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id} order by id`,
      ).toEqual(before);
      expect(
        await f.db`select id from allrice_runs where organization_id=${p.context.organizationId}`,
      ).toHaveLength(0);
      expect(
        await f.db`select id from allrice_jobs where organization_id=${p.context.organizationId}`,
      ).toHaveLength(0);
      await f.db`update allrice_memberships set active=false where user_id=${p.context.actor.id} and organization_id=${p.context.organizationId}`;
      const denied = await raw(p, '/deliverables', {
        headers: { ...headers, 'x-allrice-builtin-modules': 'all-enabled' },
      });
      expect([401, 403]).toContain(denied.status);
      await denied.text();
    });
    it('checks each Port named authority independently and both modules for a file-origin publication', async () => {
      const p = await person();
      await release(p);
      const platform = employeePanelsDependencies.builtinModules;
      let blocked: BuiltinModuleId | null = 'enterprise-materials';
      const checked: BuiltinModuleId[] = [];
      handlers = createEmployeePanelsHandlers({
        ...employeePanelsDependencies,
        storage: () => runtimeFixtureStorage(f.db),
        builtinModules: {
          async require(input, currentSignal) {
            checked.push(input.moduleId);
            expect(input.context.actor.id).toBe(p.context.actor.id);
            expect(input.identity).toMatchObject({
              personId: p.context.actor.id,
              organizationId: p.context.organizationId,
              employeeInstanceId: p.selection.employeeInstanceId,
            });
            await platform.require(input, currentSignal);
            if (input.moduleId === blocked)
              throw new DataAccessError('authorization_denied');
          },
        },
      });
      try {
        const file = await p.client.uploadDeliverable(uploadInput(p), signal());
        expect(new Set(checked)).toEqual(new Set(['deliverables']));
        const denied = await raw(p, '/materials/options');
        expect(denied.status).toBe(403);
        await denied.text();
        blocked = null;
        checked.length = 0;
        const publication = {
          origin: 'file' as const,
          workspaceId: p.selection.workspaceId,
          objectId: file.objectId,
          requestId: randomUUID(),
          purpose: '',
          audience: { scope: 'personal' as const, departmentIds: [] },
        };
        await p.client.publishFile(publication, signal());
        expect(new Set(checked)).toEqual(
          new Set(['deliverables', 'enterprise-materials']),
        );
        const before =
          await f.db`select * from allrice_knowledge_save_requests where actor_id=${p.context.actor.id} order by request_id`;
        for (const moduleId of [
          'deliverables',
          'enterprise-materials',
        ] as const) {
          blocked = moduleId;
          await expect(
            p.client.publishFile(
              { ...publication, requestId: randomUUID() },
              signal(),
            ),
          ).rejects.toBeInstanceOf(EmployeePanelsWriteUnknownError);
        }
        expect(
          await f.db`select * from allrice_knowledge_save_requests where actor_id=${p.context.actor.id} order by request_id`,
        ).toEqual(before);
      } finally {
        handlers = createEmployeePanelsHandlers({
          ...employeePanelsDependencies,
          storage: () => runtimeFixtureStorage(f.db),
        });
      }
    });
    it.each(['membership', 'resource'] as const)(
      'rejects %s withdrawal during real byte acquisition despite static builtin availability',
      async (kind) => {
        const p = await person();
        await release(p);
        const saved = await p.client.publishUpload(
          {
            ...uploadInput(p),
            origin: 'upload',
            purpose: '',
            audience: { scope: 'personal', departmentIds: [] },
          },
          signal(),
        );
        const revision = (
          await p.client.queryMaterials(
            {
              workspaceId: p.selection.workspaceId,
              query: { sourceId: saved.sourceId },
            },
            signal(),
          )
        ).references[0]!;
        const storage = runtimeFixtureStorage(f.db),
          get = storage.get.bind(storage);
        const reading = vi
          .spyOn(storage, 'get')
          .mockImplementationOnce(async (object) => {
            const bytes = await get(object);
            if (kind === 'membership')
              await f.db`update allrice_memberships set active=false where user_id=${p.context.actor.id} and organization_id=${p.context.organizationId}`;
            else {
              await p.client.changePublication(
                {
                  sourceId: saved.sourceId,
                  body: {
                    workspaceId: p.selection.workspaceId,
                    requestId: randomUUID(),
                    expectedRevision: revision.publication!.audienceRevision,
                    action: 'delete',
                  },
                },
                signal(),
              );
              expect(
                await f.db`select status from allrice_knowledge_sources where id=${saved.sourceId}`,
              ).toEqual([{ status: 'archived' }]);
            }
            return bytes;
          });
        try {
          const response = await raw(
            p,
            `/materials/revisions/${saved.revisionId}/download`,
          );
          expect([401, 403, 404]).toContain(response.status);
          expect(response.headers.get('content-disposition')).toBeNull();
          await response.text();
          expect(reading).toHaveBeenCalledTimes(1);
        } finally {
          reading.mockRestore();
        }
      },
    );
    it('admits 4.0 panels under default policy and denies explicit 3.x non-selected callers without creating a thread', async () => {
      const p = await person();
      await f.db`delete from allrice_settings where scope_type='system' and key='d_entry_rollout_policy'`;
      const admitted = await raw(p, '/deliverables');
      expect(admitted.status).toBe(200);
      await admitted.text();
      await release();
      const response = await raw(p, '/deliverables');
      expect(response.status).toBe(403);
      await response.text();
      expect(
        await f.db`select id from allrice_chat_sessions where owner_id=${p.context.actor.id}`,
      ).toHaveLength(0);
    });
    it('selects only authenticated current 4.0 threads across the private directory cursor', async () => {
      const p = await person();
      const legacy = await seedLegacyThread(p);
      await release();
      const copies = [];
      for (const name of ['调查', '整理', '已归档']) {
        copies.push(
          await createEmployeeInstance(p.context, {
            assignmentId: p.selection.employeeInstanceId,
            workspaceId: p.selection.workspaceId,
            requestId: randomUUID(),
            profile: { name },
          }),
        );
      }
      await f.db`update allrice_employee_instances set archived_at=now() where id=${copies[2]!.id}`;
      await release(p);
      const create = () =>
        createChatSession(p.context, p.selection, {
          executionGeneration: '4.0',
        });
      const chosen = await create();
      const selection = await bindDirectoryThread(p, chosen.id);
      await f.db`update allrice_chat_sessions set visibility='workspace' where id=${chosen.id}`;
      const expected = [chosen.id];
      for (let index = 0; index < 51; index++) {
        const session = await create();
        await bindDirectoryThread(p, session.id);
        expected.push(session.id);
      }
      const unbound = await create();
      const archived = await create();
      await bindDirectoryThread(p, archived.id);
      await f.db`update allrice_chat_sessions set archived_at=now() where id=${archived.id}`;
      const rows =
        () => f.db`select id,execution_generation,d_entry_native_root,archived_at
        from allrice_chat_sessions where owner_id=${p.context.actor.id} order by id`;
      const before = await rows();
      const queries: string[] = [];
      const originalDebug = f.db.options.debug;
      f.db.options.debug = (_connection, sql) => queries.push(sql);
      const started = performance.now();
      const directory = await readDEntryEmployeeDirectory(
        p.context,
        selection,
        signal(),
      ).finally(() => {
        f.db.options.debug = originalDebug;
      });
      expect(queries.length).toBeGreaterThan(0);
      console.info(
        'D_ENTRY_DIRECTORY_WATERFALL ' +
          JSON.stringify({
            queries: queries.length,
            employees: directory.employees.length,
            sessions: directory.sessions.length,
            elapsedMs: Math.round(performance.now() - started),
          }),
      );
      expect(directory.viewerId).toBe(p.context.actor.id);
      expect(
        directory.employees.map(({ instanceId }) => instanceId).sort(),
      ).toEqual(
        [p.selection.employeeInstanceId, copies[0]!.id, copies[1]!.id].sort(),
      );
      expect(
        directory.employees
          .map(({ currentVersion }) => currentVersion.manifest.name)
          .sort(),
      ).toEqual(['Panels', '调查', '整理'].sort());
      expect(directory.sessions.map(({ id }) => id).sort()).toEqual(
        expected.sort(),
      );
      expect(directory.sessions.map(({ id }) => id)).not.toContain(legacy);
      expect(directory.sessions.map(({ id }) => id)).not.toContain(unbound.id);
      expect(directory.sessions.map(({ id }) => id)).not.toContain(archived.id);
      await expect(
        readDEntryEmployeeDirectory(
          p.context,
          { ...selection, threadId: legacy },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        readDEntryEmployeeDirectory(
          p.context,
          { ...selection, employeeInstanceId: randomUUID() },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await release();
      await expect(
        readDEntryEmployeeDirectory(p.context, selection, signal()),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(await rows()).toEqual(before);
    });
    it('lists only pinned private 4.0 archives and their counts for the current Cookie owner', async () => {
      const organizationSlug = 'panel-' + randomUUID();
      const owner = await person('admin', organizationSlug);
      const colleague = await person('admin', organizationSlug, 'colleague');
      const outsider = await person();
      expect(colleague.selection.workspaceId).toBe(owner.selection.workspaceId);
      await release(owner, colleague, outsider);
      const seed = async (
        p: typeof owner,
        archived: boolean,
        pinned = true,
      ) => {
        const session = await createChatSession(p.context, p.selection, {
          executionGeneration: '4.0',
        });
        if (pinned) await bindDirectoryThread(p, session.id);
        if (archived)
          await f.db`update allrice_chat_sessions set archived_at=now() where id=${session.id}`;
        return session.id;
      };
      const visible: string[] = [];
      // Fill both pages using real pinned threads and bounded fixture concurrency.
      for (let remaining = 52; remaining > 0; remaining -= 4) {
        const threads = await Promise.all(
          Array.from({ length: Math.min(4, remaining) }, () =>
            seed(owner, false),
          ),
        );
        visible.push(...threads);
      }
      await f.db`update allrice_chat_sessions set archived_at=now()
        where id=any(${visible}::uuid[])`;
      const legacy = await seedLegacyThread(owner);
      await f.db`update allrice_chat_sessions set archived_at=now() where id=${legacy}`;
      const retained = await seed(owner, false);
      await seed(owner, true, false);
      const shared = await seed(owner, true);
      const colleagueSession = await seed(colleague, true);
      await seed(outsider, true);
      await f.db`update allrice_chat_sessions set visibility='workspace' where id in (${shared},${colleagueSession})`;
      await f.db`update allrice_employee_instances set archived_at=now() where id=${owner.selection.employeeInstanceId}`;
      const query = new URLSearchParams({
        entry: '4.0',
        workspaceId: owner.selection.workspaceId,
        archived: 'only',
      });
      const request = () => new Request(base + '/api/v1/sessions?' + query);
      const list = (p: typeof owner) =>
        cookieScope.run('allrice_session=' + p.login.token, () =>
          listSessions(request()),
        );
      const result = await list(owner);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      const first = await result.json();
      expect(first).toMatchObject({
        sessions: expect.any(Array),
        employeeGroups: [
          {
            employeeInstanceId: owner.selection.employeeInstanceId,
            count: visible.length,
          },
        ],
        nextCursor: expect.any(String),
      });
      expect(first.sessions).toHaveLength(50);
      query.set('cursor', first.nextCursor);
      const secondResponse = await list(owner);
      expect(secondResponse.status).toBe(200);
      const second = await secondResponse.json();
      expect(second.employeeGroups).toEqual(first.employeeGroups);
      expect(second.nextCursor).toBeNull();
      expect(
        [...first.sessions, ...second.sessions]
          .map(({ id }: { id: string }) => id)
          .sort(),
      ).toEqual(visible.sort());
      query.delete('cursor');
      query.set('includeArchivedEmployeeHistory', 'true');
      const historyResponse = await list(owner);
      expect(historyResponse.status).toBe(200);
      const history = await historyResponse.json();
      expect(history.sessions).toContainEqual(
        expect.objectContaining({ id: retained, archivedAt: null }),
      );
      expect(history.employeeGroups).toEqual([
        {
          employeeAssignmentId: owner.selection.employeeInstanceId,
          employeeInstanceId: owner.selection.employeeInstanceId,
          employeeName: expect.any(String),
          count: visible.length + 1,
        },
      ]);
      query.set('cursor', history.nextCursor);
      const remainder = await list(owner);
      expect(remainder.status).toBe(200);
      expect(
        [...history.sessions, ...(await remainder.json()).sessions]
          .map(({ id }: { id: string }) => id)
          .sort(),
      ).toEqual([...visible, retained].sort());
      query.delete('cursor');
      query.set('employeeInstanceId', colleague.selection.employeeInstanceId);
      expect(await (await list(owner)).json()).toEqual({
        sessions: [],
        nextCursor: null,
      });
      expect([403, 404]).toContain((await list(outsider)).status);
      expect((await listSessions(request())).status).toBe(401);
      query.delete('employeeInstanceId');
      query.set('cursor', first.nextCursor);
      await release(colleague, outsider);
      expect((await list(owner)).status).toBe(403);
      await release(owner, colleague, outsider);
      await f.db`update allrice_sessions set revoked_at=now() where id=${owner.context.sessionId}`;
      expect((await list(owner)).status).toBe(401);
    });
    it('requires real Cookie, same-origin writes and matching viewer without changing stored files', async () => {
      const p = await person();
      await release(p);
      const missing = await fetch(
        `${base}/api/v1/d-entry/panels/${p.selection.employeeInstanceId}/deliverables?workspaceId=${p.selection.workspaceId}`,
        { headers: { Connection: 'close' } },
      );
      expect(missing.status).toBe(401);
      await missing.text();
      const invalidHeaders: Record<string, string>[] = [
        { Origin: 'https://evil.example' },
        { 'x-allrice-expected-viewer-id': randomUUID() },
      ];
      for (const headers of invalidHeaders) {
        const response = await raw(p, '/deliverables', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(uploadInput(p)),
        });
        expect([403, 409]).toContain(response.status);
        await response.text();
      }
      expect(
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id}`,
      ).toHaveLength(0);
    });
    it('cannot exchange tenant, panel employee, viewer or directory filter for authority', async () => {
      const p = await person(),
        foreign = await person();
      await release(p, foreign);
      const secret = await foreign.client.uploadDeliverable(
        uploadInput(foreign),
        signal(),
      );
      for (const path of [
        `/api/v1/d-entry/panels/${foreign.selection.employeeInstanceId}/deliverables?workspaceId=${p.selection.workspaceId}`,
        `/api/v1/d-entry/panels/${p.selection.employeeInstanceId}/deliverables?workspaceId=${foreign.selection.workspaceId}`,
        `/api/v1/d-entry/panels/${p.selection.employeeInstanceId}/deliverables/${secret.objectId}/download?workspaceId=${p.selection.workspaceId}`,
      ]) {
        const response = await p.options.fetch(path);
        expect(response.ok).toBe(false);
        await response.text();
      }
      const list = await p.client.listDeliverables(
        {
          workspaceId: p.selection.workspaceId,
          employeeInstanceId: foreign.selection.employeeInstanceId,
        },
        signal(),
      );
      expect(list.files).toEqual([]);
      expect(list.viewerId).toBe(p.context.actor.id);
    });
    it('reads the exact database module binding only from a current 4.0 thread and withholds saved brand data after revocation', async () => {
      const p = await person();
      const legacy = await seedLegacyThread(p);
      await release(p);
      const native = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const instanceId = p.selection.employeeInstanceId;
      const cookie = `allrice_session=${p.login.token}`;
      const read = (route: 'modules' | 'brand-media', threadId = native.id) => {
        const query = new URLSearchParams({
          workspaceId: p.selection.workspaceId,
          threadId,
        });
        if (route === 'brand-media') query.set('view', 'topics');
        const handler =
          route === 'modules'
            ? readCapabilityModules
            : readCapabilityBrandMedia;
        return cookieScope.run(cookie, () =>
          handler(
            new Request(
              `${base}/api/v1/d-entry/panels/${instanceId}/${route}?${query}`,
              {
                headers: {
                  'x-allrice-expected-viewer-id': p.context.actor.id,
                  'x-allrice-organization-id': p.context.organizationId,
                  'x-allrice-workspace-id': p.selection.workspaceId,
                },
              },
            ),
            {
              params: Promise.resolve({ panelEmployeeInstanceId: instanceId }),
            },
          ),
        );
      };
      const writeModule = (
        threadId?: string,
        input: Record<string, unknown> = {},
        headers?: HeadersInit,
        target = instanceId,
      ) =>
        cookieScope.run(cookie, () =>
          addCapabilityModule(
            new Request(
              `${base}/api/v1/d-entry/panels/${target}/modules?${new URLSearchParams(
                {
                  workspaceId: p.selection.workspaceId,
                  ...(threadId && { threadId }),
                },
              )}`,
              {
                method: 'POST',
                headers: {
                  origin: base,
                  'content-type': 'application/json',
                  'x-allrice-expected-viewer-id': p.context.actor.id,
                  'x-allrice-organization-id': p.context.organizationId,
                  'x-allrice-workspace-id': p.selection.workspaceId,
                  ...headers,
                },
                body: JSON.stringify({
                  instanceId: target,
                  workspaceId: p.selection.workspaceId,
                  release: brandMediaRelease,
                  requestId: randomUUID(),
                  ...input,
                }),
              },
            ),
            {
              params: Promise.resolve({ panelEmployeeInstanceId: target }),
            },
          ),
        );
      expect((await read('brand-media')).status).toBe(403);
      expect((await writeModule(legacy)).status).toBe(403);
      expect(
        (await writeModule(native.id, {}, { origin: 'https://other.example' }))
          .status,
      ).toBe(403);
      expect(await (await read('modules')).json()).toEqual({
        instanceId,
        modules: [],
      });
      const installRequest = { requestId: randomUUID() };
      const result = await writeModule(undefined, installRequest);
      expect(result.status).toBe(200);
      const { binding } = await result.json();
      const repeatedInstall = await writeModule(undefined, installRequest);
      expect(repeatedInstall.status).toBe(200);
      expect(await repeatedInstall.json()).toEqual({ binding, replayed: true });
      const installed = await read('modules');
      expect(installed.status).toBe(200);
      const identity = await requireDEntryNativeIdentity(p.context, {
        ...p.selection,
        threadId: native.id,
      });
      expect(await installed.json()).toEqual({
        instanceId,
        modules: [
          {
            displayName: brandMediaModule.displayName,
            release: binding.release,
            revision: binding.revision,
            employee: {
              revision: identity.employeeRevision,
              versionId: identity.employeeVersionId,
            },
          },
        ],
      });
      expect((await read('modules', legacy)).status).toBe(403);
      const topics = await read('brand-media');
      expect(topics.status).toBe(200);
      expect(await topics.json()).toEqual({
        view: 'topics',
        items: [],
        nextCursor: null,
      });

      const foreign = await person();
      await release(p, foreign);
      const disabled = {
        requestId: randomUUID(),
        expectedRevision: binding.revision,
        enabled: false,
      };
      expect((await writeModule(legacy, disabled)).status).toBe(403);
      expect(
        (
          await writeModule(
            undefined,
            disabled,
            undefined,
            foreign.selection.employeeInstanceId,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await writeModule(undefined, {
            ...disabled,
            release: { ...brandMediaRelease, contentVersion: '0.0.0' },
          })
        ).status,
      ).toBe(409);
      const disabledReply = await writeModule(undefined, disabled);
      expect(disabledReply.status).toBe(200);
      expect(await disabledReply.json()).toMatchObject({
        binding: {
          revision: binding.revision + 1,
          revokedAt: expect.any(String),
        },
        replayed: false,
      });
      expect((await read('brand-media')).status).toBe(403);
      expect((await writeModule(native.id)).status).toBe(403);
      const replay = await writeModule(undefined, disabled);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ replayed: true });
      const enabledRequest = {
        enabled: true,
        expectedRevision: binding.revision + 1,
      };
      expect(
        (
          await writeModule(undefined, {
            ...enabledRequest,
            expectedRevision: binding.revision,
          })
        ).status,
      ).toBe(409);
      const enabledReply = await writeModule(undefined, enabledRequest);
      expect(enabledReply.status).toBe(200);
      expect(await enabledReply.json()).toMatchObject({
        binding: { revision: binding.revision + 2, revokedAt: null },
      });
      expect((await writeModule(undefined, disabled)).status).toBe(409);
      expect((await writeModule(undefined, installRequest)).status).toBe(409);
      expect((await read('brand-media')).status).toBe(200);

      let cookieReads = 0;
      const originalRead = cookieBridge.read;
      cookieBridge.read = async () => {
        const value = await originalRead();
        // The third check is the page authority recheck after the first binding read.
        if (value === cookie && ++cookieReads === 3) {
          const changed =
            await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1
            where organization_id=${p.context.organizationId} and workspace_id=${p.selection.workspaceId}
              and owner_id=${p.context.actor.id} and instance_id=${instanceId} and module_id=${brandMediaRelease.moduleId}
            returning revision`;
          expect(changed).toEqual([{ revision: binding.revision + 3 }]);
        }
        return value;
      };
      try {
        const lateRevocation = await read('modules');
        expect(lateRevocation.status).toBe(403);
        expect(await lateRevocation.json()).not.toHaveProperty('modules');
        expect(cookieReads).toBe(3);
      } finally {
        cookieBridge.read = originalRead;
      }
      expect((await writeModule(native.id)).status).toBe(403);
      const revoked = await read('brand-media');
      expect(revoked.status).toBe(403);
      expect(await revoked.json()).not.toHaveProperty('items');
      expect(await (await read('modules')).json()).toEqual({
        instanceId,
        modules: [],
      });
    });
    it('rejects retained Cookie after actual session or membership revocation', async () => {
      for (const kind of ['session', 'membership'] as const) {
        const p = await person();
        await release(p);
        const input = uploadInput(p),
          file = await p.client.uploadDeliverable(input, signal());
        if (kind === 'session')
          await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${p.context.sessionId}`;
        else
          await f.db`update allrice_memberships set active=false where user_id=${p.context.actor.id} and organization_id=${p.context.organizationId}`;
        await expect(
          p.client.downloadDeliverable(
            { workspaceId: p.selection.workspaceId, objectId: file.objectId },
            signal(),
          ),
        ).rejects.toThrow();
        await expect(
          p.client.favorite(
            {
              workspaceId: p.selection.workspaceId,
              objectId: file.objectId,
              body: { favorite: true },
            },
            signal(),
          ),
        ).rejects.toThrow();
      }
    });
    it('permits a current read-only member to manage views without granting execute or file writes', async () => {
      const p = await person('viewer');
      await release(p);
      expect(
        (
          await p.client.listDeliverables(
            { workspaceId: p.selection.workspaceId },
            signal(),
          )
        ).files,
      ).toEqual([]);
      const options = await p.client.publicationOptions(
        { workspaceId: p.selection.workspaceId },
        signal(),
      );
      expect(options.options.writable).toBe(false);
      await expect(
        p.client.uploadDeliverable(uploadInput(p), signal()),
      ).rejects.toBeInstanceOf(EmployeePanelsWriteUnknownError);
      expect(
        await f.db`select id from allrice_storage_objects where owner_id=${p.context.actor.id}`,
      ).toHaveLength(0);
    });
    it('does not turn a legacy persisted thread into a 4.0 management scope', async () => {
      const p = await person();
      await release(p);
      const threadId = randomUUID();
      await f.db`insert into allrice_chat_sessions(id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_instance_id,employee_version_id)
      values(${threadId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},'Legacy fixed writer',${p.selection.employeeInstanceId},${p.selection.employeeInstanceId},${p.versionId})`;
      const client = createEmployeePanelsHttpClient(
        { ...p.selection, threadId },
        p.options,
      );
      await expect(
        client.listDeliverables(
          { workspaceId: p.selection.workspaceId },
          signal(),
        ),
      ).rejects.toThrow();
      expect(
        await f.db`select execution_generation from allrice_chat_sessions where id=${threadId}`,
      ).toEqual([{ execution_generation: '3.x' }]);
    });
    it('retains pending storage acknowledgement as a reservation and only reads it by its original key', async () => {
      const p = await person();
      await release(p);
      const input = uploadInput(p, 'pending.txt');
      const storage = runtimeFixtureStorage(f.db),
        put = storage.put.bind(storage);
      const failure = vi
        .spyOn(storage, 'put')
        .mockImplementationOnce(async (object, bytes) => {
          await put(object, bytes);
          throw Error('synthetic put ACK lost');
        });
      try {
        await expect(
          p.client.publishUpload(
            {
              ...input,
              origin: 'upload',
              purpose: '',
              audience: { scope: 'personal', departmentIds: [] },
            },
            signal(),
          ),
        ).rejects.toBeInstanceOf(EmployeePanelsWriteUnknownError);
        const receipt = await readEmployeePanelsWriteReceipt(
          p.selection,
          {
            workspaceId: p.selection.workspaceId,
            requestId: input.requestId,
            operation: 'publish-upload',
          },
          signal(),
          p.options,
        );
        expect(receipt).toMatchObject({ status: 'recorded', ready: false });
        if (!receipt.result || !('revisionId' in receipt.result))
          throw Error('original reservation missing');
        const prepared = await p.client.readPreparedReference(
          {
            workspaceId: p.selection.workspaceId,
            sourceId: receipt.result.sourceId,
            revisionId: receipt.result.revisionId,
          },
          signal(),
        );
        expect(prepared.processing).toBe('uploading');
        expect(failure).toHaveBeenCalledTimes(1);
      } finally {
        failure.mockRestore();
      }
    });
    it('rechecks a real release withdrawal after byte acquisition and returns no successful body', async () => {
      const p = await person();
      await release(p);
      const saved = await p.client.uploadDeliverable(uploadInput(p), signal());
      const storage = runtimeFixtureStorage(f.db),
        get = storage.get.bind(storage);
      const read = vi
        .spyOn(storage, 'get')
        .mockImplementationOnce(async (object) => {
          const bytes = await get(object);
          await release();
          return bytes;
        });
      try {
        const response = await raw(
          p,
          `/deliverables/${saved.objectId}/download`,
        );
        expect(response.status).toBe(403);
        expect(response.headers.get('content-disposition')).toBeNull();
        await response.text();
      } finally {
        read.mockRestore();
      }
    });
    it('leaves the exact upload reservation pending when 4.0 eligibility is removed during the storage put', async () => {
      const p = await person();
      await release(p);
      await authorizeFixturePlatformAdministrator(f.db, p.context.actor.id);
      const storage = runtimeFixtureStorage(f.db);
      const put = storage.put.bind(storage);
      const input = uploadInput(p, 'revoked-during-upload.txt');
      const writing = vi
        .spyOn(storage, 'put')
        .mockImplementationOnce(async (object, bytes) => {
          await put(object, bytes);
          await updateDEntryReleasePolicy(p.context, {
            revision: 'fixture-withdraw',
            defaultGeneration: '3.x',
            selections: [],
          });
        });
      try {
        await expect(
          p.client.uploadDeliverable(input, signal()),
        ).rejects.toMatchObject({
          requestId: input.requestId,
          cause: { status: 403 },
        });
        expect(
          await f.db`select o.state
          from allrice_workbench_file_policies p
          join allrice_storage_objects o on o.id=p.object_id
          where p.upload_request_id=${input.requestId}`,
        ).toEqual([{ state: 'pending' }]);
        await release(p);
        const receipt = await p.client.readWriteReceipt(
          {
            workspaceId: p.selection.workspaceId,
            requestId: input.requestId,
            operation: 'upload',
          },
          signal(),
        );
        expect(receipt).toMatchObject({ status: 'recorded', ready: false });
      } finally {
        writing.mockRestore();
      }
    });
    it.each([
      'fresh publish-upload',
      'fresh capture',
      'recovered publish-file',
    ] as const)(
      'sequences %s completion with the real D qualification writer',
      async (scenario) => {
        const p = await person();
        await release(p);
        await authorizeFixturePlatformAdministrator(f.db, p.context.actor.id);
        const original = await p.client.uploadDeliverable(
          uploadInput(p),
          signal(),
        );
        const input = uploadInput(p, '受管资格.txt');
        const audience = { scope: 'personal' as const, departmentIds: [] };
        const operation: Parameters<
          typeof p.client.readWriteReceipt
        >[0]['operation'] =
          scenario === 'fresh capture'
            ? 'capture'
            : scenario === 'fresh publish-upload'
              ? 'publish-upload'
              : 'publish-file';
        const write = () =>
          operation === 'capture'
            ? p.client.captureReference(
                {
                  workspaceId: input.workspaceId,
                  objectId: original.objectId,
                  requestId: input.requestId,
                },
                signal(),
              )
            : operation === 'publish-upload'
              ? p.client.publishUpload(
                  { ...input, origin: 'upload', purpose: '', audience },
                  signal(),
                )
              : p.client.publishFile(
                  {
                    origin: 'file',
                    workspaceId: input.workspaceId,
                    requestId: input.requestId,
                    objectId: original.objectId,
                    purpose: '',
                    audience,
                  },
                  signal(),
                );
        const storage = runtimeFixtureStorage(f.db);
        const put = storage.put.bind(storage),
          get = storage.get.bind(storage);
        let completion = false;
        let withdrawals = 0;
        let pendingObject: string | undefined;
        const writing = vi
          .spyOn(storage, 'put')
          .mockImplementation(async (object, bytes) => {
            await put(object, bytes);
            pendingObject = object.id;
            if (operation === 'publish-file')
              throw Error('independent copy put reply lost');
            completion = true;
          });
        const reading = vi
          .spyOn(storage, 'get')
          .mockImplementation(async (object) => {
            const bytes = await get(object);
            if (operation === 'publish-file' && object.id === pendingObject)
              completion = true;
            return bytes;
          });
        handlers = createEmployeePanelsHandlers({
          ...employeePanelsDependencies,
          storage: () => storage,
          async authorize(context, selection, transaction) {
            if (transaction && completion && withdrawals === 0) {
              withdrawals++;
              await updateDEntryReleasePolicy(p.context, {
                revision: 'fixture-reference-withdraw',
                defaultGeneration: '3.x',
                selections: [],
              });
            }
            return employeePanelsDependencies.authorize(
              context,
              selection,
              transaction,
            );
          },
        });
        try {
          if (operation === 'publish-file')
            await expect(write()).rejects.toBeInstanceOf(
              EmployeePanelsWriteUnknownError,
            );
          await expect(write()).rejects.toMatchObject({
            requestId: input.requestId,
            cause: { status: 403 },
          });
          expect(withdrawals).toBe(1);
          expect(writing).toHaveBeenCalledOnce();
          expect(
            await f.db`select state from allrice_storage_objects where id=${pendingObject!}`,
          ).toEqual([{ state: 'pending' }]);
          await release(p);
          const check = {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            operation,
          };
          expect(
            await p.client.readWriteReceipt(check, signal()),
          ).toMatchObject({ status: 'recorded', ready: false });
        } finally {
          writing.mockRestore();
          reading.mockRestore();
          handlers = createEmployeePanelsHandlers({
            ...employeePanelsDependencies,
            storage: () => runtimeFixtureStorage(f.db),
          });
        }
      },
    );
    it('serializes original reference reservations and publication changes with a real D release withdrawal', async () => {
      const p = await person();
      await release(p);
      await authorizeFixturePlatformAdministrator(f.db, p.context.actor.id);
      const session = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const selection = { ...p.selection, threadId: session.id };
      const client = createEmployeePanelsHttpClient(selection, p.options);
      const file = await client.uploadDeliverable(uploadInput(p), signal());
      const audience = { scope: 'personal' as const, departmentIds: [] };
      const saved = await client.publishUpload(
        { ...uploadInput(p), origin: 'upload', purpose: '', audience },
        signal(),
      );
      const storage = runtimeFixtureStorage(f.db);
      const authorize = async (
        ...args: Parameters<typeof employeePanelsDependencies.authorize>
      ) => {
        if (args[2])
          await updateDEntryReleasePolicy(p.context, {
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [],
          });
        return employeePanelsDependencies.authorize(...args);
      };
      const defaults = {
        ...employeePanelsDependencies,
        storage: () => storage,
      };
      handlers = createEmployeePanelsHandlers({ ...defaults, authorize });
      try {
        const captureId = randomUUID();
        await expect(
          client.captureReference(
            {
              workspaceId: selection.workspaceId,
              objectId: file.objectId,
              requestId: captureId,
            },
            signal(),
          ),
        ).rejects.toMatchObject({ cause: { status: 403 } });
        await release(p);
        const save = uploadInput(p);
        const scoped = await requireEmployeePanelsContext(
          new Request(base + '?' + new URLSearchParams(selection)),
          selection.employeeInstanceId,
          false,
          { ...defaults, context: async () => p.context, authorize },
        );
        await expect(
          scoped.materials.save(
            p.context,
            { ...save, scope: 'personal', purpose: '' },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await release(p);
        await expect(
          client.favorite(
            {
              workspaceId: selection.workspaceId,
              objectId: file.objectId,
              body: { favorite: true },
            },
            signal(),
          ),
        ).rejects.toMatchObject({ status: 403 });
        expect(
          await f.db`select object_id from allrice_workbench_file_favorites where object_id=${file.objectId}`,
        ).toEqual([]);
        for (const action of ['edit', 'delete', 'retry'] as const) {
          await release(p);
          const body = {
            workspaceId: selection.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 1,
          };
          const writing =
            action === 'retry'
              ? client.changeSource(
                  { sourceId: saved.sourceId, body: { ...body, action } },
                  signal(),
                )
              : client.changePublication(
                  {
                    sourceId: saved.sourceId,
                    body:
                      action === 'edit'
                        ? {
                            ...body,
                            action,
                            purpose: 'revoked change',
                            audience,
                          }
                        : { ...body, action },
                  },
                  signal(),
                );
          await expect(writing).rejects.toMatchObject({
            cause: { status: 403 },
          });
          expect(
            await f.db`select request_id from allrice_knowledge_reference_actions where request_id=${body.requestId}`,
          ).toEqual([]);
        }
        expect(
          await f.db`select request_id from allrice_knowledge_save_requests where request_id in (${captureId},${save.requestId})`,
        ).toEqual([]);
        expect(
          await f.db`select description,status from allrice_knowledge_sources where id=${saved.sourceId}`,
        ).toEqual([{ description: '企业资料', status: 'active' }]);
      } finally {
        handlers = createEmployeePanelsHandlers(defaults);
      }
    });
    it('keeps the real release writer waiting on an already authorized panel transaction', async () => {
      const p = await person();
      await release(p);
      await authorizeFixturePlatformAdministrator(f.db, p.context.actor.id);
      const uploaded = await p.client.uploadDeliverable(
        uploadInput(p),
        signal(),
      );
      let noteHeld!: (pid: number) => void;
      let finish!: () => void;
      const held = new Promise<number>((resolve) => {
        noteHeld = resolve;
      });
      const released = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const defaults = {
        ...employeePanelsDependencies,
        storage: () => runtimeFixtureStorage(f.db),
      };
      let used = false;
      let revoking: ReturnType<typeof updateDEntryReleasePolicy> | undefined;
      handlers = createEmployeePanelsHandlers({
        ...defaults,
        async authorize(context, selection, tx) {
          // Let the writer that waited on this transaction commit before the
          // final unlocked reply check, independently of pool scheduling.
          if (!tx && used) await revoking;
          const current = await defaults.authorize(context, selection, tx);
          if (tx && !used) {
            used = true;
            const [row] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() pid`;
            noteHeld(row!.pid);
            await released;
          }
          return current;
        },
      });
      const favorite = (value: boolean) =>
        p.client.favorite(
          {
            workspaceId: p.selection.workspaceId,
            objectId: uploaded.objectId,
            body: { favorite: value },
          },
          signal(),
        );
      const writing = favorite(true);
      void writing.catch(() => {});
      try {
        const writer = await held;
        revoking = updateDEntryReleasePolicy(p.context, {
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [],
        });
        void revoking.catch(() => {});
        await expect
          .poll(
            async () =>
              (
                await f.db`select pid from pg_stat_activity
            where datname=current_database() and ${writer}=any(pg_blocking_pids(pid))`
              ).length,
          )
          .toBe(1);
      } finally {
        finish();
        await Promise.allSettled([writing, revoking]);
        handlers = createEmployeePanelsHandlers(defaults);
      }
      await revoking;
      await expect(writing).rejects.toMatchObject({ status: 403 });
      await expect(favorite(false)).rejects.toMatchObject({ status: 403 });
      expect(
        await f.db`select object_id from allrice_workbench_file_favorites where object_id=${uploaded.objectId}`,
      ).toEqual([{ object_id: uploaded.objectId }]);
    });
    it('replays the same material reservation from verified copy bytes after the original is withdrawn', async () => {
      const p = await person();
      await release(p);
      const original = await p.client.uploadDeliverable(
        uploadInput(p),
        signal(),
      );
      const input = {
        origin: 'file' as const,
        workspaceId: p.selection.workspaceId,
        requestId: randomUUID(),
        objectId: original.objectId,
        purpose: 'fixed copy',
        audience: { scope: 'personal' as const, departmentIds: [] },
      };
      const storage = runtimeFixtureStorage(f.db);
      const put = storage.put.bind(storage);
      const writing = vi
        .spyOn(storage, 'put')
        .mockImplementationOnce(async (object, bytes) => {
          await put(object, bytes);
          throw Error('copy acknowledgement lost');
        });
      try {
        await expect(
          p.client.publishFile(input, signal()),
        ).rejects.toBeInstanceOf(EmployeePanelsWriteUnknownError);
        const check = {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          operation: 'publish-file' as const,
        };
        const pending = await p.client.readWriteReceipt(check, signal());
        expect(pending).toMatchObject({ status: 'recorded', ready: false });
        await f.db`update allrice_storage_objects
          set retention_until=created_at+interval '1 microsecond' where id=${original.objectId}`;
        const unavailable = await raw(
          p,
          `/deliverables/${original.objectId}/download`,
        );
        expect(unavailable.status).toBe(404);
        await unavailable.text();
        const replay = await p.client.publishFile(input, signal());
        expect(replay).toEqual(pending.result);
        expect(await p.client.readWriteReceipt(check, signal())).toMatchObject({
          status: 'recorded',
          ready: true,
        });
        expect(writing).toHaveBeenCalledOnce();
      } finally {
        writing.mockRestore();
      }
    });
    it('lists, publishes and quotes BrandMedia exported .md/.png deliverables and non-text uploads over 4.0 panels HTTP', async () => {
      const p = await person();
      await release(p);
      const storage = runtimeFixtureStorage(f.db);
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
        'base64',
      );
      const sha = (bytes: Buffer) =>
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;

      const thread = await createChatSession(p.context, p.selection, {
        executionGeneration: '4.0',
      });
      const identity = await requireDEntryNativeIdentity(p.context, {
        workspaceId: p.selection.workspaceId,
        employeeInstanceId: p.selection.employeeInstanceId,
        threadId: thread.id,
      });
      const { binding } = await addEmployeeInstanceModule(
        p.context,
        {
          workspaceId: p.selection.workspaceId,
          instanceId: p.selection.employeeInstanceId,
          release: brandMediaRelease,
          requestId: randomUUID(),
        },
        f.db,
        { identity, signal: signal() },
      );

      // Seed a BrandMedia scheduled article with AI body + uploaded PNG image, then export it
      const topicRunId = randomUUID();
      await f.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,visibility,execution_spec)
        values(${topicRunId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},'succeeded','private','{}'::jsonb)`;
      const topicId = randomUUID();
      await f.db`insert into allrice_brand_media_topics
        (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id)
        values(${topicId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${p.selection.employeeInstanceId},
          '{"title":"春季发布会","summary":"品牌传播"}','品牌传播',${topicRunId})`;
      const articleId = randomUUID();
      await f.db`insert into allrice_brand_media_articles
        (id,organization_id,workspace_id,owner_id,instance_id,topic_id,title)
        values(${articleId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${p.selection.employeeInstanceId},${topicId},
          '春季发布会推文')`;

      const aiRunId = randomUUID();
      const aiObjId = randomUUID();
      const aiVerId = randomUUID();
      const aiBodyBytes = Buffer.from('# 春季发布会\n\n新品亮点汇总。', 'utf8');
      const aiChecksum = sha(aiBodyBytes);
      const aiKey = makeObjectKey({
        organizationId: p.context.organizationId,
        workspaceId: p.selection.workspaceId,
        ownerId: p.context.actor.id,
        category: 'exports',
        objectId: aiObjId,
      });
      await storage.put(
        {
          id: aiObjId,
          organizationId: p.context.organizationId,
          workspaceId: p.selection.workspaceId,
          ownerId: p.context.actor.id,
          key: aiKey,
          checksum: aiChecksum,
          mediaType: 'text/plain',
          sizeBytes: aiBodyBytes.byteLength,
          immutable: true,
          deletedAt: null,
          retentionUntil: null,
        },
        new Blob([new Uint8Array(aiBodyBytes)]).stream(),
      );
      await f.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,visibility,execution_spec)
        values(${aiRunId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},'succeeded','private','{}'::jsonb)`;
      await f.db`insert into allrice_d_entry_task_quotas(person_id)
        values(${p.context.actor.id}) on conflict do nothing`;
      await f.db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state)
        values(${aiRunId},9001,9001,${p.context.actor.id},${p.context.organizationId},${p.selection.workspaceId},${p.selection.employeeInstanceId},${thread.id},${randomUUID()},'native-http-bm','prompt',${randomUUID()},${p.context.sessionId!},
          ${f.db.json({
            brandMediaAi: {
              identity,
              bindingRevision: binding.revision,
              input: {
                operation: 'draft',
                topicId,
                expectedRevision: 1,
                instructions: '',
                requestId: randomUUID(),
              },
              sources: { body: null, references: [] },
            },
          })},'succeeded')`;
      await f.db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
        values(${aiObjId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${aiKey},'exports','text/plain',${aiBodyBytes.byteLength},${aiChecksum},'private','ready',true)`;
      await f.db`insert into allrice_deliverable_versions
        (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
        values(${aiVerId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${aiObjId},${aiVerId},1,${thread.id},'AI正文.txt','text')`;
      await f.db`insert into allrice_workbench_artifacts
        (version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,request_id,request_digest)
        values(${aiVerId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${aiRunId},'file',
          ${f.db.json({ kind: 'tool_result', runId: aiRunId, operationId: null, stepId: aiRunId })},
          ${`${brandMediaAiDeliveryPrefix}${aiRunId}:text`},${aiChecksum})`;

      const srcImgId = randomUUID();
      const srcImgChecksum = sha(pngBytes);
      const srcImgKey = makeObjectKey({
        organizationId: p.context.organizationId,
        workspaceId: p.selection.workspaceId,
        ownerId: p.context.actor.id,
        category: 'uploads',
        objectId: srcImgId,
      });
      await storage.put(
        {
          id: srcImgId,
          organizationId: p.context.organizationId,
          workspaceId: p.selection.workspaceId,
          ownerId: p.context.actor.id,
          key: srcImgKey,
          checksum: srcImgChecksum,
          mediaType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          immutable: true,
          deletedAt: null,
          retentionUntil: null,
        },
        new Blob([new Uint8Array(pngBytes)]).stream(),
      );
      await f.db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
        values(${srcImgId},${p.context.organizationId},${p.selection.workspaceId},${p.context.actor.id},${srcImgKey},'uploads','image/png',${pngBytes.byteLength},${srcImgChecksum},'private','ready',true)`;
      await f.db`update allrice_brand_media_articles
        set body_file=${f.db.json({ objectId: aiObjId, versionId: aiVerId, checksum: aiChecksum })},
          images=${f.db.json([{ source: 'uploaded', origin: 'upload', file: { objectId: srcImgId, checksum: srcImgChecksum } }])},
          revision=revision+1
        where id=${articleId}`;
      await f.db`update allrice_brand_media_articles
        set state='scheduled', planned_at='2026-12-28T10:00:00.000Z', timezone='Asia/Shanghai', revision=revision+1
        where id=${articleId}`;

      const exported = await exportBrandMediaArticle(
        p.context,
        {
          workspaceId: p.selection.workspaceId,
          instanceId: p.selection.employeeInstanceId,
          articleId,
          expectedRevision: 3,
          requestId: randomUUID(),
        },
        storage,
        { identity, bindingRevision: binding.revision, signal: signal() },
        f.db,
      );
      const exportedMd = exported.deliverable;
      const exportedPng = exported.images[0]!;

      // Upload additional unreferenced PDF + unsupported WebP / binary files
      const uploadedPdf = await p.client.uploadDeliverable(
        {
          workspaceId: p.selection.workspaceId,
          requestId: randomUUID(),
          fileName: 'brief.pdf',
          mediaType: 'application/pdf',
          contentBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64'),
        },
        signal(),
      );
      const uploadedWebp = await p.client.uploadDeliverable(
        {
          workspaceId: p.selection.workspaceId,
          requestId: randomUUID(),
          fileName: 'skip.webp',
          mediaType: 'image/webp',
          contentBase64: Buffer.from('RIFFxxxxWEBP').toString('base64'),
        },
        signal(),
      );
      const uploadedBin = await p.client.uploadDeliverable(
        {
          workspaceId: p.selection.workspaceId,
          requestId: randomUUID(),
          fileName: 'raw.bin',
          mediaType: 'application/octet-stream',
          contentBase64: Buffer.from([1, 2, 3]).toString('base64'),
        },
        signal(),
      );

      // 1. listDeliverables returns canPublishReference: true for exported .md/.png
      //    and includes .md, .png, .pdf in quotableFileIds while excluding .webp/.bin
      const list = await p.client.listDeliverables(
        { workspaceId: p.selection.workspaceId },
        signal(),
      );
      expect(
        list.files.find((item) => item.objectId === exportedMd.objectId)
          ?.canPublishReference,
      ).toBe(true);
      expect(
        list.files.find((item) => item.objectId === exportedPng.objectId)
          ?.canPublishReference,
      ).toBe(true);
      expect(list.quotableFileIds).toContain(exportedMd.objectId);
      expect(list.quotableFileIds).toContain(exportedPng.objectId);
      expect(list.quotableFileIds).toContain(uploadedPdf.objectId);
      expect(list.quotableFileIds).not.toContain(uploadedWebp.objectId);
      expect(list.quotableFileIds).not.toContain(uploadedBin.objectId);

      // ?mention=1 preserves exact mention-mode filtering (text + zip only)
      const mentionList = await p.client.listDeliverables(
        { workspaceId: p.selection.workspaceId, mention: true },
        signal(),
      );
      expect(mentionList.quotableFileIds).toContain(exportedMd.objectId);
      expect(mentionList.quotableFileIds).not.toContain(exportedPng.objectId);

      // 2. Bug 1 over HTTP: publish both exported .md and exported .png as enterprise materials
      const publishedMd = await p.client.publishFile(
        {
          origin: 'file',
          workspaceId: p.selection.workspaceId,
          objectId: exportedMd.objectId,
          requestId: randomUUID(),
          purpose: '春季发布会文案',
          audience: { scope: 'company', departmentIds: [] },
        },
        signal(),
      );
      await processed(publishedMd.revisionId, '春季发布会 新品亮点汇总。');
      const selectedMd = await p.client.selectMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: publishedMd.revisionId,
        },
        signal(),
      );
      expect(selectedMd.readCapabilities).toEqual({
        text: true,
        image: false,
        archive: false,
      });

      const publishedPng = await p.client.publishFile(
        {
          origin: 'file',
          workspaceId: p.selection.workspaceId,
          objectId: exportedPng.objectId,
          requestId: randomUUID(),
          purpose: '春季发布会配图',
          audience: { scope: 'company', departmentIds: [] },
        },
        signal(),
      );
      const selectedPublishedPng = await p.client.selectMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: publishedPng.revisionId,
        },
        signal(),
      );
      expect(selectedPublishedPng.readCapabilities).toEqual({
        text: false,
        image: true,
        archive: false,
      });

      // 3. Bug 2 over HTTP: captureReference on exported .png is immediately ready & selectable
      const capturedPng = await p.client.captureReference(
        {
          workspaceId: p.selection.workspaceId,
          objectId: exportedPng.objectId,
          requestId: randomUUID(),
        },
        signal(),
      );
      expect(capturedPng.reference).toMatchObject({
        processing: 'ready',
        canReference: true,
        readCapabilities: { text: false, image: true, archive: false },
      });
      const selectedCapturedPng = await p.client.selectMaterial(
        {
          workspaceId: p.selection.workspaceId,
          revisionId: capturedPng.reference.revisionId,
        },
        signal(),
      );
      expect(selectedCapturedPng.readCapabilities).toEqual({
        text: false,
        image: true,
        archive: false,
      });

      // Unreferenced PDF captures to saved and becomes selectable once processed
      const capturedPdf = await p.client.captureReference(
        {
          workspaceId: p.selection.workspaceId,
          objectId: uploadedPdf.objectId,
          requestId: randomUUID(),
        },
        signal(),
      );
      expect(capturedPdf.reference.processing).toBe('saved');
      await processed(capturedPdf.reference.revisionId, '春季发布会PDF简报');
      const readyPdf = await p.client.readPreparedReference(
        {
          workspaceId: p.selection.workspaceId,
          sourceId: capturedPdf.reference.sourceId,
          revisionId: capturedPdf.reference.revisionId,
        },
        signal(),
      );
      expect(readyPdf).toMatchObject({
        processing: 'ready',
        canReference: true,
        readCapabilities: { text: true, image: false, archive: false },
      });
    });
  },
);
