import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserProfileSchema,
  encodeEmployeeFileMention,
  BrowserObservationSchema,
  staticBrowserImageV1,
  type BrowserObservation,
  type SidebarBrowserControl,
  type SidebarBrowserInput,
  cloudPlatform,
  cloudToolchainImageV1,
} from '@allrice/contracts';
import {
  authenticateSession,
  assertDEntryAccountHostWriter,
  closeDEntryAuthorityFeeds,
  cloudStableId,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryBrowserRun,
  createDEntryCloudOperation,
  createDEntryCutoverGateStore,
  createDEntryReconciliationExport,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  createStorageMetadata,
  dEntryOperationResourceObserver,
  dEntryReleasePolicyKey,
  executeDEntryProjectWorkspace,
  finishDEntryBrowserRun,
  hasUnfinishedDEntryHostToolOperations,
  manageOfficialVocationalSkill,
  markStorageReady,
  publishDEntryReconciliationExport,
  publishDEntryVocationalInputs,
  projectServicePreviewTarget,
  readActiveOfficialSkills,
  recordDEntryBusinessRunOrigin,
  readArtifactBrowserVerification,
  readDEntrySidebarBrowser,
  reserveDEntryBrowserRun,
  readDEntryRunInputFile,
  revokeSession,
  runtimePolicyDigest,
  setRuntimePolicyControls,
  updateWorkAutomation,
  withDEntryBusinessAuthority,
  withRetryableTransaction,
  type DEntryTaskClaim,
  type DEntryDataAction,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { LocalStorageAdapter } from '@allrice/storage';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { transactionRetryCounts } from '../../../../packages/database/src/core/transaction-retries.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import { createSidebarBrowserWorkerSocket } from '../browser-control/sidebar-socket.js';
import {
  executeVocationalCall,
  prepareVocationalAdmission,
  vocationalTools,
} from '../person-vm/production-vocational-tools.js';
import {
  attachControlledContext,
  type BrowserDriverFactory,
} from '../browser-control/driver.js';
import * as browserDrivers from '../browser-control/driver.js';
import { stopDEntryBrowserWorkspaces } from '../browser-control/d-entry-workspace.js';
import { CloudRunnerBackend } from '../cloud-runner/backend.js';
import {
  recoverCloudCommandOperations,
  runCloudCommandOperation,
  stopCloudProjectServices,
} from '../cloud-runner/executor.js';
import type { runManagedBrowserTask } from '../managed-browser.js';
import { reconciliationWorkbook } from '../reconciliation-workbook.js';
import { prepareDEntryVocationalBackend } from '../tool-broker/d-entry-vocational-backends.js';
import { exportDEntryWorkspaceData } from '../tool-broker/handlers/delivery.js';
import { readAccountGuestSession } from './account-host/sessions.js';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const signal = new AbortController().signal;
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function witness(task: DEntryTaskClaim) {
  return {
    executionId: task.id,
    attemptId: task.attempt!.attemptId,
    receiptId: randomUUID(),
  };
}

function acceptance(task: DEntryTaskClaim) {
  return {
    ...witness(task),
    kind: 'accepted' as const,
    messageId: task.attempt!.attemptId,
    cursor: 7,
  };
}

suite('Vocational Skills A5 backends against PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const selections: { organizationId: string; personId: string }[] = [];

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
  }, 120_000);

  afterAll(async () => {
    try {
      await isolated?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup() {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    selections.push({ organizationId: f.org, personId: f.user });
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections,
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    const initial = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    const host = initial;
    const paths = new Map<string, string>();
    const sessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const sessionNative: DEntryEmployeeSessionNativePort = {
      async ensurePreset() {},
      async create({ workspaceId, agentPreset }) {
        const id = randomUUID();
        sessions.set(id, {
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: paths.get(workspaceId),
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId: id, agentPreset };
      },
      async inspect(id) {
        const found = sessions.get(id);
        if (!found) throw Error('fixture_missing_native_session');
        return found;
      },
      async selectBlankPreset(id, agentPreset) {
        const found = sessions.get(id)!;
        sessions.set(id, {
          ...found,
          agentPreset,
          liveAgentPreset: agentPreset,
        });
      },
    };
    const sessionAuthority = createEmployeeSessionAuthority(sessionNative);
    async function makeEmployee(name: string) {
      const employee = await createEmployeeInstance(context!, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const workspace = randomUUID();
      const cwd = '/work/employees/' + employee.id;
      paths.set(workspace, cwd);
      return async () => {
        const thread = await createChatSession(
          context!,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title: 'queue fixture',
          },
          { executionGeneration: '4.0' },
        );
        return sessionAuthority.open(
          context!,
          host,
          {
            vmId: host.vmId,
            personId: host.personId,
            organizationId: host.organizationId,
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            nativeWorkspaceId: workspace,
            cwd,
            threadId: thread.id,
          },
          signal,
        );
      };
    }
    const employeeA = await makeEmployee('Queue A');
    const employeeB = await makeEmployee('Queue B');
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = await employeeA();
    const b = await employeeB();
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${randomUUID()},clock_timestamp())`;
    const hostStore = createDEntryAccountHostStore(db);
    return { a, b, login, context, initial, hostStore };
  }
  async function openModelGate() {
    const gate = createDEntryCutoverGateStore(isolated.db);
    if (!(await gate.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await gate.freeze(plan);
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
    }
  }

  it.each([
    ['cloud', 'completed'],
    ['cloud', 'revoked'],
    ['cloud', 'skill_revoked'],
    ['cloud', 'recover'],
    ['browser', 'completed'],
    ['browser', 'prelaunch_failure'],
    ['workspace', 'completed'],
    ['workspace', 'heartbeat_retry'],
    ['workspace', 'capacity_admission_retry'],
    ['workspace', 'revoked'],
    ...(process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
      ? [['workspace', 'sidebar_login'] as const]
      : []),
    ['static', 'completed'],
    ['static', 'render_failed'],
    ['static', 'prelaunch_failure'],
    ['browser', 'revoked'],
    ['browser', 'revoked_before_dispatch'],
    ['browser', 'host_before_run'],
    ['browser', 'late_grant_revoked'],
    ['browser', 'native_input_rejection'],
    ['reconciliation', 'completed'],
    ['reconciliation', 'native_upload'],
    ['reconciliation', 'render_failed'],
    ['project', 'completed'],
    ['project', 'preview'],
    ['export', 'completed'],
    ['export', 'native_ingress'],
  ] as const)(
    'dispatches a witnessed A5 %s call without a legacy Job (%s)',
    async (kind, outcome) => {
      const live =
        outcome === 'sidebar_login' || outcome === 'capacity_admission_retry';
      const vars = {
        DATABASE_URL: process.env.ALLRICE_TEST_DATABASE_URL,
        ALLRICE_BROWSER_CONTROL_ENABLED: '1',
        ALLRICE_CLOUD_RUNNER_ENABLED: '1',
        ALLRICE_RUNTIME_POLICY_ENABLED: '1',
        ALLRICE_SIDEBAR_BROWSER_ENABLED: live ? '1' : undefined,
        ...(live
          ? {
              ALLRICE_BROWSER_CONTROL_KEY: '73'.repeat(32),
              ALLRICE_EXECUTION_ROOT: isolated.storageRoot,
              ALLRICE_BROWSER_QUOTA_SCOPE: 'per_user',
              ALLRICE_BROWSER_QUOTA_LIMIT: '1',
            }
          : {}),
        ALLRICE_PLATFORM_ADMIN_EMAILS: undefined,
      };
      const previous = Object.keys(vars).map(
        (key) => [key, process.env[key]] as const,
      );
      for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
      try {
        const f = await setup();
        await openModelGate();
        const db = isolated.db;
        const nativeQueue = createDEntryTaskQueue(db, f.hostStore);
        const reconciliationInputs =
          kind === 'reconciliation'
            ? [
                [
                  'invoices.csv',
                  'invoice_id,amount,currency\nINV-01,25.50,CNY\n',
                ],
                [
                  'payments.csv',
                  'payment_id,invoice_id,amount,currency\nPAY-01,INV-01,20.25,CNY\n',
                ],
              ].map(([path, content]) => {
                const bytes = Buffer.from(content!);
                return {
                  path: path!,
                  bytes,
                  objectId: randomUUID(),
                  checksum:
                    'sha256:' +
                    createHash('sha256').update(bytes).digest('hex'),
                };
              })
            : [];
        const requestId = 'cloud-source-prompt';
        const queued = await nativeQueue.enqueuePrompt(
          f.context,
          f.a,
          {
            requestId,
            input: {
              request: {
                sessionId: f.a.nativeSessionId,
                requestId,
                mode: 'queue',
                content: [
                  {
                    type: 'text',
                    text: [
                      '请在已授权的云端沙箱执行。',
                      ...(outcome !== 'native_upload'
                        ? reconciliationInputs
                        : []
                      ).map(({ path, objectId, checksum }) =>
                        encodeEmployeeFileMention({
                          threadId: f.a.threadId,
                          label: path,
                          pin: { kind: 'deliverable', objectId, checksum },
                        }),
                      ),
                    ].join('\n'),
                  },
                  ...(outcome === 'native_upload'
                    ? reconciliationInputs.map(() => ({
                        type: 'file',
                        receiptId: randomUUID(),
                      }))
                    : []),
                ],
              },
            },
          },
          signal,
        );
        const reserved = (await nativeQueue.reserve(f.initial))!;
        const armed = (await nativeQueue.arm(f.initial, reserved, 'dispatch'))!;
        const accepted = acceptance(armed);
        await nativeQueue.accepted(f.initial, armed, accepted);
        const runId = queued.id;
        const {
          organizationId,
          personId,
          workspaceId,
          threadId,
          nativeSessionId,
        } = f.a;
        const source = { kind: 'human' as const, context: f.context };
        const employeeRelease = f.a.preset.employeeVersionId;
        const targetId = randomUUID();
        const grantId = randomUUID();
        const workerId = randomUUID();
        const profile = {
          backend: 'cloud-gvisor-v1',
          imageDigest: cloudToolchainImageV1,
          runtime: 'runsc',
          runtimeVersion: 'release-20260831.0',
          runtimeChecksum: cloudPlatform.runtimeChecksum,
          architecture: cloudPlatform.architecture,
          network: 'none',
          maximumConcurrency: 1,
        };
        const isBrowser = ['browser', 'workspace', 'static'].includes(kind);
        const action = isBrowser
          ? 'cloud.browser.act'
          : 'cloud.process.execute';
        const capability = isBrowser ? 'browser.navigate' : 'process.execute';
        await db`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities)
        values(${targetId},${organizationId},${workspaceId},'test.a5-cloud','cloud_sandbox','A5 fixture','online',${db.json([capability])})`;
        if (isBrowser) {
          await db`insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,
              ${db.json(BrowserProfileSchema.parse({ version: 1, origins: ['https://example.com'], allowHumanCredentials: outcome === 'sidebar_login', ...(kind === 'static' ? { network: 'public_https' } : {}) }))},true)`;
        } else {
          await db`insert into allrice_cloud_execution_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,${db.json(profile)},true)`;
        }
        const [previousControls] = await db<{ version: number }[]>`
        select version from allrice_runtime_policy_controls
        where organization_id=${organizationId} and workspace_id=${workspaceId}`;
        const [administrator] = await db<{ email: string }[]>`
        select email from allrice_users where id=${personId}`;
        vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', administrator!.email);
        const previousVersion = previousControls?.version ?? null;
        await setRuntimePolicyControls(
          f.context,
          {
            version: (previousVersion ?? 0) + 1,
            enabled: true,
            mode: 'execute',
            rules: [
              { action, effect: 'allow' },
              ...(isBrowser
                ? [
                    {
                      action: 'cloud.browser.observe' as const,
                      effect: 'allow' as const,
                    },
                  ]
                : []),
            ],
          },
          previousVersion,
          db,
        );
        await updateWorkAutomation(
          f.context,
          workspaceId,
          { expectedRevision: 0, capability: 'cloud', enabled: true },
          db,
        );
        const spec = {
          generation: '4.0',
          source: 'dsh-native-prompt',
          threadId,
          vmId: f.initial.vmId,
          personId,
          employeeInstanceId: f.a.employeeInstanceId,
          employeeRelease,
          rootSessionId: nativeSessionId,
        };
        const executionId = randomUUID();
        const attemptId = randomUUID();
        const callId = randomUUID();
        const witnessId = randomUUID();
        const digest = runtimePolicyDigest('sealed fixture native declaration');
        const storage = runtimeFixtureStorage(db);
        const cloudArgs = {
          script:
            "from pathlib import Path\nPath('answer.txt').write_text('42')",
          outputs: [
            { path: 'answer.txt', fileName: 'answer.txt', format: 'txt' },
            ...(outcome === 'recover'
              ? [{ path: 'notes.txt', fileName: 'notes.txt', format: 'txt' }]
              : []),
          ],
          location: 'cloud',
        };
        const browserArgs = {
          url: 'https://example.com/docs',
          captureScreenshot: false,
          steps: [{ type: 'scroll', direction: 'down', pixels: 500 }],
        };
        const resourceHintRace =
          kind === 'export' && outcome === 'native_ingress';
        if (
          kind === 'reconciliation' ||
          kind === 'project' ||
          resourceHintRace
        ) {
          const id =
            kind === 'reconciliation'
              ? 'b04a0000-0019-4000-8000-000000000001'
              : 'cd2f1428-dba3-57ea-bb4d-d7296c678d1b';
          const installed = {
            [id]: {
              revision: 2,
              installed: true,
              defaultEnabled: false,
              installationRevision: 1,
              employees: {
                [f.a.employeeInstanceId]: { enabled: true, revision: 2 },
              },
            },
            ...(resourceHintRace && {
              '023f6252-1ecc-54af-adcf-d0ea5e54e89d': {
                revision: 1,
                installed: true,
                defaultEnabled: false,
                installationRevision: 1,
                employees: {},
              },
            }),
          };
          await db`insert into allrice_settings(scope_type,scope_id,key,value)
            values('user',${personId},${'vocational-skill-v1:' + organizationId},${db.json(installed)})`;
        }
        let reconciliationArgs;
        if (kind === 'reconciliation') {
          const inputs: { path: string; objectId: string; checksum: string }[] =
            [];
          for (const {
            path,
            bytes,
            checksum,
            objectId,
          } of reconciliationInputs) {
            if (outcome === 'native_upload') {
              inputs.push({
                path,
                checksum,
                objectId: cloudStableId(
                  JSON.stringify([
                    'dsh-native-vocational-attachment-v1',
                    runId,
                    queued.id,
                    accepted.messageId,
                    checksum,
                  ]),
                ),
              });
              continue;
            }
            const pending = await createStorageMetadata(f.context, {
              id: objectId,
              workspaceId,
              category: 'uploads',
              mediaType: 'text/csv',
              sizeBytes: bytes.length,
              checksum,
              visibility: 'private',
              immutable: true,
              retentionUntil: null,
            });
            await storage.put(pending.object, new Blob([bytes]).stream());
            await markStorageReady(f.context, pending.object.id);
            await db`insert into allrice_file_references(organization_id,workspace_id,session_id,owner_id,object_id,file_name)
              values(${organizationId},${workspaceId},${threadId},${personId},${pending.object.id},${path})`;
            inputs.push({ path, objectId: pending.object.id, checksum });
          }
          const historical = await createStorageMetadata(f.context, {
            id: randomUUID(),
            workspaceId,
            category: 'uploads',
            mediaType: 'text/csv',
            sizeBytes: 4,
            checksum:
              'sha256:' + createHash('sha256').update('old\n').digest('hex'),
            visibility: 'private',
            immutable: true,
            retentionUntil: null,
          });
          await storage.put(historical.object, new Blob(['old\n']).stream());
          await markStorageReady(f.context, historical.object.id);
          await db`insert into allrice_file_references(organization_id,workspace_id,session_id,owner_id,object_id,file_name)
            values(${organizationId},${workspaceId},${threadId},${personId},${historical.object.id},'historical.csv')`;
          const sourceScope = {
            session: f.a,
            taskId: queued.id,
            taskClaimId: reserved.claimId,
          };
          await expect(
            db.begin((tx) =>
              readDEntryRunInputFile(tx, runId, sourceScope, {
                objectId: historical.object.id,
              }),
            ),
          ).rejects.toThrow('cloud_input_not_authorized');
          if (outcome !== 'native_upload')
            await expect(
              db.begin((tx) =>
                readDEntryRunInputFile(tx, runId, sourceScope, inputs[0]!),
              ),
            ).resolves.toMatchObject({ id: inputs[0]!.objectId });
          reconciliationArgs = {
            frozenScript: {
              skill: 'business-reconciliation',
              path: 'scripts/reconcile.mjs',
            },
            inputs,
            outputs: [
              {
                path: 'reconciliation.json',
                fileName: 'reconciliation.json',
                format: 'json',
              },
              {
                path: 'reconciliation.csv',
                fileName: 'reconciliation.csv',
                format: 'csv',
              },
            ],
          };
        }
        const projectLock = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";
        const html = Buffer.from('<title>A5 saved HTML</title><p>42</p>');
        const checksum =
          'sha256:' + createHash('sha256').update(html).digest('hex');
        const versionId = randomUUID();
        let hideHtml: (() => Promise<void>) | undefined;
        if (kind === 'static') {
          const pending = await createStorageMetadata(f.context, {
            id: randomUUID(),
            workspaceId,
            category: 'exports',
            mediaType: 'text/html',
            sizeBytes: html.length,
            checksum,
            visibility: 'private',
            immutable: true,
            retentionUntil: null,
          });
          await storage.put(pending.object, new Blob([html]).stream());
          hideHtml = async () => {
            const path = join(isolated.storageRoot, pending.object.key);
            await rename(path, path + '.unavailable');
            expect(await storage.exists(pending.object)).toBe(false);
          };
          await markStorageReady(f.context, pending.object.id);
          await db`insert into allrice_deliverable_versions(id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
            values(${versionId},${organizationId},${workspaceId},${personId},${pending.object.id},${randomUUID()},1,${threadId},'test.html','html')`;
        }
        const variants = {
          workspace: {
            arguments: { command: 'open', url: browserArgs.url },
            tool: 'browser.workspace',
            skill: 'browser-research',
            names: ['browser.workspace', 'browser.run'],
          },
          static: {
            arguments: {
              command: 'verify',
              artifact: { versionId, checksum },
              plan: {
                version: 1,
                steps: [{ type: 'title_equals', expected: 'A5 saved HTML' }],
              },
            },
            tool: 'browser.workspace',
            skill: 'browser-research',
            names: ['browser.workspace', 'browser.run'],
          },
          browser: {
            arguments: browserArgs,
            tool: 'browser.run',
            skill: 'browser-research',
            names: ['browser.run', 'browser.workspace'],
          },
          reconciliation: {
            arguments: reconciliationArgs,
            tool: 'cloud.process.execute',
            skill: 'business-reconciliation',
            names: [
              'cloud.process.execute',
              'workspace.reconciliation.export',
              'workspace.document.read',
              'workspace.skill.read',
            ],
          },
          project: {
            arguments: {
              action: 'open',
              files: [
                { path: 'src/main.mjs', text: 'export const ready = true;\n' },
                { path: 'pnpm-lock.yaml', text: projectLock },
              ],
            },
            tool: 'workspace.project',
            skill: 'project-development',
            names: ['workspace.project', 'workspace.skill.read'],
          },
          cloud: {
            arguments: cloudArgs,
            tool: 'python.execute',
            skill: 'scientific-analysis',
            names: [
              'python.execute',
              'workspace.export.create',
              'workspace.document.read',
              'workspace.skill.read',
            ],
          },
          export: {
            arguments: {
              format: outcome === 'native_ingress' ? 'docx' : 'text',
              fileName:
                outcome === 'native_ingress' ? 'summary.docx' : 'summary.txt',
              content: '42',
            },
            tool: 'workspace.export.create',
            skill: 'scientific-analysis',
            names: [
              'python.execute',
              'workspace.export.create',
              'workspace.document.read',
              'workspace.skill.read',
              ...(resourceHintRace ? ['workspace.project'] : []),
            ],
          },
        };
        const { arguments: args, names, skill, tool } = variants[kind];
        const tools = new Set(names);
        const { skills } = await readActiveOfficialSkills(
          f.context,
          f.a.employeeInstanceId,
          signal,
          undefined,
          tools,
        );
        const pinned = skills.find(({ source }) => source.name === skill);
        if (!pinned) throw Error('Missing scoped official fixture Skill');
        const nativeTool = vocationalTools.find(({ ref }) => ref === tool)!;
        const human = {
          kind: 'ordinary-human-message' as const,
          sequence: accepted.cursor,
          digest,
          occurrence: {
            requestId,
            messageId: accepted.messageId,
            sessionId: nativeSessionId,
            turn: 1,
            scopeId: randomUUID(),
          },
        };
        const execution = { runId, executionId };
        const nativeIngress =
          outcome === 'native_ingress' ||
          outcome === 'native_input_rejection' ||
          outcome === 'heartbeat_retry' ||
          outcome === 'capacity_admission_retry';
        const admission = nativeIngress
          ? await prepareVocationalAdmission(
              {
                context: f.context,
                session: f.a,
                memoryPrompt: { revoked: signal, register() {} },
                vocationalSource: {
                  instanceId: f.initial.instanceId,
                  leaseEpoch: f.initial.leaseEpoch,
                  generation: f.initial.generation,
                  taskId: runId,
                  taskClaimId: armed.claimId,
                  loginSessionId: f.context.sessionId!,
                },
                goal: undefined,
                messages: undefined,
                attempt: { delegated: false },
                execution,
                async lockVocationalAdmission(active, tx) {
                  await assertDEntryAccountHostWriter(tx, f.initial, true);
                  active.throwIfAborted();
                },
                async assertAdmission(active) {
                  active.throwIfAborted();
                },
              },
              {
                request: null,
                human,
                proofState: 'adopted',
                vocationalToolVersions: vocationalTools
                  .filter(({ ref }) => tools.has(ref))
                  .map(({ name, version }) => ({ name, version })),
              },
              signal,
            )
          : undefined;
        const observed = {
          executionId,
          nativeSessionId,
          attemptId,
          turn: 1,
          cursor: accepted.cursor,
          assistantSequence: accepted.cursor + 2,
          callSequence: accepted.cursor + 3,
          callId,
          tool,
          toolVersion: admission?.declarations[tool]?.version ?? digest,
          toolSchemaDigest:
            admission?.declarations[tool]?.schemaDigest ?? digest,
          argumentsDigest: runtimePolicyDigest(args),
        };
        await withDEntryBusinessAuthority(
          { address: f.a, host: f.initial, source },
          signal,
          async (scope, tx) => {
            await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
            await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
            const step = {
              source: 'dsh-native-attempt',
              sessionId: nativeSessionId,
              attemptId,
              kind: 'assistant',
              turn: 1,
              cursor: accepted.cursor,
              vmInstanceId: f.initial.instanceId,
              leaseEpoch: f.initial.leaseEpoch,
              contributingRequestIds: [requestId],
            };
            const declaration = {
              source: 'dsh-native-execution-evidence-v1',
              kind: 'request',
              b: runId,
              executionId,
              nativeAttemptId: attemptId,
              nativeCursor: accepted.cursor,
              turn: 1,
              managedTools:
                admission?.declarations ??
                Object.fromEntries(
                  [...tools].map((name) => [
                    name,
                    { version: digest, schemaDigest: digest },
                  ]),
                ),
            };
            await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(step)}),
              (${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${tx.json(declaration)}),
              (${witnessId},${organizationId},${workspaceId},${runId},2,'harness.native',
                ${tx.json({ ...observed, source: 'dsh-native-tool-operation-v1', kind: 'witness' })})`;
          },
        );
        const nativeCall = () => {
          if (!admission) throw Error('Missing vocational admission');
          return {
            admission,
            receipt: {
              run: { runId, organizationId, workspaceId, ownerId: personId },
              request: {
                source: 'dsh-native-execution-evidence-v1' as const,
                kind: 'request' as const,
                b: runId,
                executionId,
                gatewayCallId: randomUUID(),
                nativeAttemptId: attemptId,
                nativeCursor: accepted.cursor,
                turn: 1,
                adoptedModelConfiguration: null,
                contributingRequestIds: [requestId],
                human,
              },
            },
            fact: {
              attemptId,
              human,
              assistantSequence: observed.assistantSequence,
              callId: randomUUID(),
              name: nativeTool.name,
              sequence: observed.callSequence,
              executionSessionRef: nativeSessionId,
              executionParentRef: null,
              dispatch: {
                kind: 'sealed-handler' as const,
                version: nativeTool.version,
              },
            },
            args,
            workerId,
            storageRoot: isolated.storageRoot,
            signal,
          };
        };
        if (nativeIngress && kind !== 'workspace') {
          const call = nativeCall();
          if (outcome === 'native_input_rejection') {
            await expect(
              executeVocationalCall({
                ...call,
                args: {
                  ...browserArgs,
                  steps: [{ type: 'waitFor', selector: ' ' }],
                },
              }),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              code: 'TOOL_INPUT_INVALID',
              text: expect.stringContaining('steps'),
            });
            expect(
              await db`select id from allrice_runtime_operations where run_id=${runId}`,
            ).toHaveLength(0);
            return;
          }
          const flushed = await executeVocationalCall(call);
          expect(flushed.outcome).toBe('result');
          const word = JSON.parse(flushed.text);
          expect(word).toMatchObject({
            fileName: 'summary.docx',
            objectId: expect.any(String),
          });
          const callTool = (
            reference: string,
            args: Record<string, unknown>,
          ) => {
            const tool = vocationalTools.find(({ ref }) => ref === reference)!;
            return {
              ...call,
              args,
              fact: {
                ...call.fact,
                callId: randomUUID(),
                name: tool.name,
                dispatch: {
                  kind: 'sealed-handler' as const,
                  version: tool.version,
                },
              },
            };
          };
          const documentCall = (args: Record<string, unknown>) =>
            callTool('workspace.document.read', args);
          await expect(
            executeVocationalCall(
              callTool('workspace.skill.read', {
                skill: 'scientific-analysis',
                path: '',
              }),
            ),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            code: 'TOOL_INPUT_INVALID',
            text: expect.stringContaining('path'),
          });
          await expect(
            executeVocationalCall(
              callTool('workspace.skill.read', {
                skill: 'docx',
                path: 'references/docx.md',
              }),
            ),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            code: 'TOOL_SKILL_NOT_AVAILABLE',
            text: expect.stringContaining(
              'office，正文附有 references/docx.md',
            ),
            skillSource: {
              name: 'office',
              revision: expect.stringMatching(/^sha256:/u),
            },
          });
          await expect(
            executeVocationalCall(
              callTool('workspace.skill.read', {
                skill: 'scientific-analysis',
                path: 'missing.txt',
              }),
            ),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            code: 'TOOL_SKILL_RESOURCE_NOT_FOUND',
            text: expect.stringContaining('references/workflow.md'),
            skillSource: {
              name: 'scientific-analysis',
              revision: expect.stringMatching(/^sha256:/u),
            },
          });
          const readStorage = vi.spyOn(LocalStorageAdapter.prototype, 'get');
          try {
            await expect(
              executeVocationalCall(
                documentCall({ objectId: word.objectId, pages: [1] }),
              ),
            ).resolves.toEqual({
              outcome: 'rejected',
              code: 'TOOL_INPUT_INVALID',
              text: 'pages 仅适用于 PDF 文档',
            });
            await expect(
              executeVocationalCall(
                documentCall({ objectId: randomUUID(), pages: [1] }),
              ),
            ).rejects.toThrow();
            expect(readStorage).not.toHaveBeenCalled();
            const correctedCall = documentCall({ objectId: word.objectId });
            const corrected = await executeVocationalCall(correctedCall);
            expect(corrected.outcome).toBe('result');
            expect(JSON.parse(corrected.text)).toMatchObject({
              source: { objectId: word.objectId },
              kind: 'docx',
              text: expect.stringContaining('42'),
            });
            await expect(executeVocationalCall(correctedCall)).rejects.toThrow(
              'D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE',
            );
            expect(readStorage).toHaveBeenCalledOnce();
          } finally {
            readStorage.mockRestore();
          }
          const savedProject = await executeVocationalCall(
            callTool('workspace.project', {
              action: 'open',
              files: [
                { path: 'src/main.mjs', text: 'export const ready = true;\n' },
                { path: 'pnpm-lock.yaml', text: projectLock },
              ],
            }),
          );
          expect(savedProject.outcome).toBe('result');
          const { project } = JSON.parse(savedProject.text);
          expect(project).toMatchObject({ projectId: expect.any(String) });
          // The witness writes precede each storage read. A third actor can
          // hold Run SHARE as both documents and the project reauthorize.
          const reading = deferred();
          const continueReads = deferred();
          const storageGet = LocalStorageAdapter.prototype.get;
          let landed = 0;
          const gatedStorage = vi
            .spyOn(LocalStorageAdapter.prototype, 'get')
            .mockImplementation(async function (
              this: LocalStorageAdapter,
              ...args
            ) {
              if (++landed === 3) reading.resolve();
              await continueReads.promise;
              return storageGet.apply(this, args);
            });
          const parallel = Promise.all([
            executeVocationalCall(documentCall({ objectId: word.objectId })),
            executeVocationalCall(documentCall({ objectId: word.objectId })),
            executeVocationalCall(
              callTool('workspace.project', {
                action: 'read',
                project,
                path: 'src/main.mjs',
              }),
            ),
          ]);
          void parallel.catch(() => {});
          try {
            await Promise.race([reading.promise, parallel]);
            await db.begin(async (tx) => {
              await tx`select id from allrice_runs where id=${runId} for share`;
              continueReads.resolve();
              const results = await parallel;
              expect(results.map(({ outcome }) => outcome)).toEqual([
                'result',
                'result',
                'result',
              ]);
              expect(JSON.parse(results[2]!.text)).toMatchObject({
                path: 'src/main.mjs',
                text: 'export const ready = true;\n',
              });
            });
          } finally {
            continueReads.resolve();
            await Promise.allSettled([parallel]);
            gatedStorage.mockRestore();
          }
          await expect(executeVocationalCall(call)).rejects.toThrow(
            'D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE',
          );
          await expect(
            executeVocationalCall({
              ...call,
              fact: { ...call.fact, executionSessionRef: f.b.nativeSessionId },
            }),
          ).rejects.toThrow('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');
          expect(call.admission.pins.get('workspace.skill.read')).toHaveLength(
            2,
          );
          const wrongSkill = () =>
            executeVocationalCall(
              callTool('workspace.skill.read', {
                skill: 'mistyped-skill',
                path: 'guide.md',
              }),
            );
          await expect(wrongSkill()).resolves.toMatchObject({
            outcome: 'rejected',
            skillSource: { name: 'scientific-analysis' },
          });
          const revokeAtDelivery = vi
            .spyOn(call.admission.account, 'assertAdmission')
            .mockImplementationOnce(async (active) => {
              active.throwIfAborted();
              await manageOfficialVocationalSkill(
                f.context,
                {
                  source: 'official',
                  workspaceId,
                  instanceId: f.a.employeeInstanceId,
                  installationId: pinned.source.id,
                  expectedRevision: 0,
                  requestId: randomUUID(),
                  operation: 'disable',
                },
                async () => {},
                tools,
              );
            });
          try {
            const correction = await wrongSkill();
            expect(revokeAtDelivery).toHaveBeenCalledOnce();
            expect(correction).toMatchObject({
              outcome: 'rejected',
              code: 'TOOL_SKILL_NOT_AVAILABLE',
              skillSource: { name: 'project-development' },
            });
            expect(correction.text).toContain('project-development');
            expect(correction.text).not.toContain('scientific-analysis');
          } finally {
            revokeAtDelivery.mockRestore();
          }
          await revokeSession(f.login.token);
          await expect(
            executeVocationalCall(
              documentCall({ objectId: word.objectId, pages: [1] }),
            ),
          ).rejects.toThrow();
          await expect(
            executeVocationalCall({
              ...call,
              fact: { ...call.fact, callId: randomUUID() },
            }),
          ).rejects.toThrow();
          return;
        }
        if (outcome === 'native_upload') {
          const exact = {
            session: f.a,
            taskId: queued.id,
            taskClaimId: reserved.claimId,
            runId,
            messageId: accepted.messageId,
            requestId,
            signal,
            files: reconciliationInputs.map(({ path, checksum, bytes }) => ({
              name: path,
              checksum,
              data: bytes.toString('base64'),
            })),
          };
          const publish = (intent: typeof exact) =>
            publishDEntryVocationalInputs(
              intent,
              storage,
              (tx, active, work) =>
                withDEntryBusinessAuthority(
                  { address: f.a, host: f.initial, source },
                  active,
                  () => work(),
                  (use) => use(tx),
                ),
              db,
            );
          await expect(
            publish({ ...exact, messageId: randomUUID() }),
          ).rejects.toThrow('d_entry_vocational_input_unavailable');
          const ready = deferred<number>();
          const release = deferred();
          const writer = db.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${'employee-content:' + organizationId}, 0))`;
            const [owner] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            ready.resolve(owner!.pid);
            await release.promise;
          });
          const publisher = Promise.race([ready.promise, writer]).then(() =>
            publish(exact),
          );
          let locators;
          try {
            const pid = await Promise.race([ready.promise, writer]);
            if (typeof pid !== 'number')
              throw Error('Missing skill lock owner');
            await vi.waitFor(async () => {
              const [waiting] = await db`select pid from pg_stat_activity
                where ${pid}=any(pg_blocking_pids(pid)) and wait_event='advisory'`;
              expect(waiting).toBeDefined();
            });
          } finally {
            release.resolve();
            [, locators] = await Promise.all([writer, publisher]);
          }
          expect(locators).toEqual(
            reconciliationArgs!.inputs.map(({ path, ...pin }) => ({
              name: path,
              ...pin,
            })),
          );
          expect(await publish(exact)).toEqual(locators);
        }
        const {
          executionId: eventId,
          attemptId: modelAttemptId,
          turn,
          cursor,
          assistantSequence,
          callSequence,
          toolVersion,
          toolSchemaDigest,
          argumentsDigest,
        } = observed;
        const claim = {
          executionId: eventId,
          attemptId: modelAttemptId,
          turn,
          cursor,
          assistantSequence,
          callSequence,
          tool,
          callId,
          toolVersion,
          toolSchemaDigest,
          argumentsDigest,
          source: 'dsh-native-tool-operation-v1' as const,
          kind: 'claim' as const,
          callKey: runtimePolicyDigest([nativeSessionId, 1, callId]),
          session: f.a,
          instanceId: f.initial.instanceId,
          leaseEpoch: f.initial.leaseEpoch,
          generation: f.initial.generation,
          taskId: runId,
          taskClaimId: armed.claimId,
          loginSessionId: f.context.sessionId!,
          witnessId,
          skillPins: [{ id: pinned.source.id, revision: pinned.revision }],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        const authority = {
          runId,
          claim,
          requestId: randomUUID(),
          arguments: args,
          signal,
        };
        let nextSequence = observed.callSequence;
        const witness = async (parameters: unknown) => {
          const callId = randomUUID();
          const witnessId = randomUUID();
          const nextObserved = {
            ...observed,
            callId,
            callSequence: ++nextSequence,
            argumentsDigest: runtimePolicyDigest(parameters),
          };
          await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            select ${witnessId},${organizationId},${workspaceId},${runId},max(sequence)+1,'harness.native',
              ${db.json({ ...nextObserved, source: 'dsh-native-tool-operation-v1', kind: 'witness' })}
            from allrice_run_events where run_id=${runId}`;
          return {
            ...authority,
            arguments: parameters,
            claim: {
              ...claim,
              callId,
              callSequence: nextObserved.callSequence,
              argumentsDigest: nextObserved.argumentsDigest,
              witnessId,
              callKey: runtimePolicyDigest([nativeSessionId, 1, callId]),
            },
          };
        };
        const prepare = (
          attempt: DEntryDataAction,
          options: {
            cloud?: CloudRunnerBackend;
            browser?: BrowserDriverFactory;
          } = {},
        ) =>
          db.begin((transaction) =>
            prepareDEntryVocationalBackend(
              {
                ...attempt,
                transaction,
                workerId,
                storageRoot: isolated.storageRoot,
              },
              { db, ...options },
            ),
          );
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lAEAAAAASUVORK5CYII=',
          'base64',
        );
        if (kind === 'static') {
          const held = deferred<number>();
          const release = deferred();
          let writer: Promise<void> | undefined;
          class VerificationBackend extends CloudRunnerBackend {
            override async executeStaticBrowser(
              ...[document, plan, controls]: Parameters<
                CloudRunnerBackend['executeStaticBrowser']
              >
            ) {
              expect(Buffer.from(document.contentBase64, 'base64')).toEqual(
                html,
              );
              expect(await controls.maintainLease()).toBe(true);
              const containerId = 'a'.repeat(64);
              await controls.onCreated?.(containerId);
              const at = new Date().toISOString();
              const observationId = randomUUID();
              return {
                stopped: true,
                reason: (outcome === 'render_failed'
                  ? 'failed'
                  : 'completed') as 'failed' | 'completed',
                containerId,
                exitCode: outcome === 'render_failed' ? 1 : 0,
                imageDigest: staticBrowserImageV1,
                output: '',
                artifacts: [],
                elapsedMs: 1,
                staticVerification: {
                  browserVersion: 'locked Chromium fixture',
                  screenshotBase64: png.toString('base64'),
                  screenshotObservationId: observationId,
                  report: {
                    version: 1 as const,
                    target: document.target,
                    planDigest: runtimePolicyDigest(plan),
                    startedAt: at,
                    completedAt: at,
                    verdict: 'passed' as const,
                    errorCode: null,
                    steps: [
                      {
                        index: 0,
                        type: 'title_equals' as const,
                        status: 'passed' as const,
                        observationId,
                        pageDigest: digest,
                        expected: 'A5 saved HTML',
                        actual: 'A5 saved HTML',
                        errorCode: null,
                      },
                    ],
                  },
                },
              };
            }
            override async cleanup() {
              if (outcome !== 'completed') return;
              writer = db.begin(async (tx) => {
                await tx`select id from allrice_runs where id=${runId} for no key update`;
                const [owner] = await tx<
                  { pid: number }[]
                >`select pg_backend_pid() as pid`;
                held.resolve(owner!.pid);
                await release.promise;
              });
              await Promise.race([writer, held.promise]);
            }
          }
          const backend = new VerificationBackend();
          const invalid = await witness({
            ...args,
            artifact: { versionId, checksum: digest },
          });
          await expect(prepare(invalid, { cloud: backend })).rejects.toThrow();
          const dispatch = await prepare(authority, { cloud: backend });
          if (outcome === 'render_failed' || outcome === 'prelaunch_failure') {
            const launched = outcome === 'render_failed';
            const start = vi.spyOn(backend, 'executeStaticBrowser');
            if (!launched) await hideHtml!();
            await expect(dispatch()).rejects.toThrow(
              'STATIC_BROWSER_VERIFICATION_UNCONFIRMED',
            );
            expect(start).toHaveBeenCalledTimes(launched ? 1 : 0);
            expect(
              await db`select state,execution_failure,outcome,report_version_id,completed_at
              from allrice_static_browser_verifications where run_id=${runId}`,
            ).toMatchObject([
              {
                state: 'failed',
                outcome: null,
                report_version_id: null,
                completed_at: expect.any(Date),
                execution_failure: {
                  source: 'd-entry-a5',
                  reason: 'failed',
                  physicalState: launched ? 'stopped' : 'not_started',
                  physicalStopConfirmed: launched,
                  containerId: launched ? 'a'.repeat(64) : null,
                },
              },
            ]);
            expect(
              await db`select snapshot->>'status' status from allrice_runtime_operations where run_id=${runId}`,
            ).toEqual([{ status: 'failed' }]);
            return;
          }
          const running = dispatch();
          void running.catch(() => {});
          try {
            const pid = await Promise.race([
              held.promise,
              running.then(() => {
                throw Error('Missing Run lock holder');
              }),
            ]);
            // A heartbeat can queue ahead of staging on the same Run row.
            // Follow staging's blockers back to the fixture's lock holder.
            await expect
              .poll(
                () => db`with recursive blockers(waiter, blocker) as (
                  select pid, unnest(pg_blocking_pids(pid))
                  from pg_stat_activity
                  where datname=current_database() and wait_event_type='Lock'
                    and query like '%select execution_spec from allrice_runs%'
                  union
                  select waiter, unnest(pg_blocking_pids(blocker)) from blockers
                )
                select distinct waiter as pid from blockers where blocker=${pid}`,
                { timeout: 5_000, interval: 50 },
              )
              .toHaveLength(1);
          } finally {
            release.resolve();
            await Promise.allSettled([writer, running]);
          }
          await writer;
          const result = (await running) as {
            reportId: string;
            screenshotId: string;
          };
          expect(
            await readArtifactBrowserVerification(
              {
                actor: { type: 'user', id: personId },
                organizationId,
                workspaceId,
              },
              threadId,
              result.reportId,
              db,
            ),
          ).toMatchObject({
            outcome: {
              physicalStopConfirmed: true,
              report: { verdict: 'passed' },
            },
            screenshotArtifactId: result.screenshotId,
          });
          expect(
            await db`select job_id,state,container_id from allrice_static_browser_verifications where run_id=${runId}`,
          ).toEqual([
            { job_id: null, state: 'completed', container_id: 'a'.repeat(64) },
          ]);
          return;
        }
        if (kind === 'workspace' && outcome === 'sidebar_login') {
          await db`update allrice_execution_targets set concurrency_limit=2 where id=${targetId}`;
          const browser = await chromium.launch({ chromiumSandbox: true });
          const context = await browser.newContext({
            viewport: { width: 960, height: 540 },
            serviceWorkers: 'block',
          });
          const password = 'synthetic-private-319';
          let authorizedPosts = 0;
          const gateway = createSidebarBrowserWorkerSocket();
          const server = createServer();
          server.on(
            'upgrade',
            (request, socket, head) =>
              void gateway.upgrade(request, socket, head),
          );
          const html =
            '<title>Research archive</title><form method="post" action="/sign-in">' +
            '<input name="user"><input name="password" type="password"><button>Sign in</button></form>';
          await context.route('**/*', async (route) => {
            const request = route.request();
            if (
              new URL(request.url()).pathname === '/sign-in' &&
              request.method() === 'POST'
            ) {
              const body = new URLSearchParams(request.postData() ?? '');
              expect(body.get('user')).toBe('你好');
              expect(body.get('password')).toBe(password);
              authorizedPosts++;
              await route.fulfill({
                contentType: 'text/html; charset=utf-8',
                headers: {
                  'set-cookie':
                    'archive_session=authenticated; Path=/; HttpOnly; Secure',
                },
                body: `<title>Protected research</title>
                  <article>Protected results 42 · ${password}</article>
                  <button id="details">Read station totals</button><output></output>
                  <script>
                    let reads = 0;
                    details.onclick = () => document.querySelector('output').textContent =
                      'Station totals read ' + ++reads;
                  </script>`,
              });
            } else
              await route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: html,
              });
          });
          let opened: Promise<unknown> | undefined;
          let queuedResult: Promise<unknown> | undefined;
          let queuedBrowser:
            Awaited<ReturnType<typeof chromium.launch>> | undefined;
          async function queueOtherEmployee() {
            const session = f.b;
            const requestId = 'sidebar-other-employee';
            const input = {
              command: 'open',
              url: 'https://example.com/second',
            };
            const { skills: employeeSkills } = await readActiveOfficialSkills(
              f.context,
              session.employeeInstanceId,
              signal,
              undefined,
              tools,
            );
            const browserSkill = employeeSkills.find(
              ({ source }) => source.name === skill,
            );
            if (!browserSkill)
              throw Error('Missing second employee browser skill');
            const task = await nativeQueue.enqueuePrompt(
              f.context,
              session,
              {
                requestId,
                input: {
                  request: {
                    sessionId: session.nativeSessionId,
                    requestId,
                    mode: 'queue',
                    content: [{ type: 'text', text: '打开第二个调研页面。' }],
                  },
                },
              },
              signal,
            );
            const reserved = (await nativeQueue.reserve(f.initial))!;
            expect(reserved.id).toBe(task.id);
            const armed = (await nativeQueue.arm(
              f.initial,
              reserved,
              'dispatch',
            ))!;
            const accepted = acceptance(armed);
            await nativeQueue.accepted(f.initial, armed, accepted);
            const runId = task.id;
            const executionId = randomUUID();
            const attemptId = randomUUID();
            const witnessId = randomUUID();
            const callId = randomUUID();
            const argumentsDigest = runtimePolicyDigest(input);
            await withDEntryBusinessAuthority(
              { address: session, host: f.initial, source },
              signal,
              async (scope, tx) => {
                const execution = {
                  ...spec,
                  threadId: session.threadId,
                  rootSessionId: session.nativeSessionId,
                  employeeInstanceId: session.employeeInstanceId,
                  employeeRelease: session.preset.employeeVersionId,
                };
                await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
                  values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(execution)})`;
                await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
                await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
                  values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(
                    {
                      source: 'dsh-native-attempt',
                      sessionId: session.nativeSessionId,
                      attemptId,
                      kind: 'assistant',
                      turn: 1,
                      cursor: accepted.cursor,
                      vmInstanceId: f.initial.instanceId,
                      leaseEpoch: f.initial.leaseEpoch,
                      contributingRequestIds: [requestId],
                    },
                  )}),
                  (${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${tx.json(
                    {
                      source: 'dsh-native-execution-evidence-v1',
                      kind: 'request',
                      b: runId,
                      executionId,
                      nativeAttemptId: attemptId,
                      nativeCursor: accepted.cursor,
                      turn: 1,
                      managedTools: Object.fromEntries(
                        [...tools].map((name) => [
                          name,
                          { version: digest, schemaDigest: digest },
                        ]),
                      ),
                    },
                  )}),
                  (${witnessId},${organizationId},${workspaceId},${runId},2,'harness.native',${tx.json(
                    {
                      ...observed,
                      source: 'dsh-native-tool-operation-v1',
                      kind: 'witness',
                      executionId,
                      nativeSessionId: session.nativeSessionId,
                      attemptId,
                      callId,
                      argumentsDigest,
                    },
                  )})`;
              },
            );
            const start = await prepare(
              {
                ...authority,
                runId,
                requestId: randomUUID(),
                arguments: input,
                claim: {
                  ...claim,
                  session,
                  executionId,
                  attemptId,
                  taskId: runId,
                  taskClaimId: armed.claimId,
                  callId,
                  witnessId,
                  argumentsDigest,
                  skillPins: [
                    {
                      id: browserSkill.source.id,
                      revision: browserSkill.revision,
                    },
                  ],
                  callKey: runtimePolicyDigest([
                    session.nativeSessionId,
                    1,
                    callId,
                  ]),
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
              },
              {
                async browser(options) {
                  expect(browser.isConnected()).toBe(false);
                  options.onStarting?.();
                  queuedBrowser = await chromium.launch({
                    chromiumSandbox: true,
                  });
                  const secondContext = await queuedBrowser.newContext({
                    serviceWorkers: 'block',
                  });
                  await secondContext.route('**/*', (route) =>
                    route.fulfill({
                      contentType: 'text/html; charset=utf-8',
                      body: '<title>Second employee</title><article>Queue B started after Queue A</article>',
                    }),
                  );
                  return attachControlledContext(
                    secondContext,
                    queuedBrowser,
                    options,
                    async () => {},
                  );
                },
              },
            );
            queuedResult = start();
            void queuedResult.catch(() => {});
            return runId;
          }
          try {
            const start = await prepare(authority, {
              browser: async (options) => {
                options.onStarting?.();
                return attachControlledContext(
                  context,
                  browser,
                  options,
                  async () => {},
                );
              },
            });
            opened = start();
            void opened.catch(() => {});
            const workspace = async () => {
              const [row] = await db<
                {
                  id: string;
                  profile_id: string;
                  state: string;
                  control_fence: number;
                  stopped_at: Date | null;
                  observation: unknown;
                }[]
              >`
                select id,profile_id,state,control_fence,stopped_at,observation
                from allrice_browser_workspaces where run_id=${runId}`;
              return row;
            };
            await expect
              .poll(async () => (await workspace())?.state, { timeout: 8000 })
              .toBe('paused');
            const paused = (await workspace())!;
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const socketAddress = server.address();
            if (!socketAddress || typeof socketAddress === 'string')
              throw Error('Missing fixture WebSocket port');
            const connect = (token: string, fence: number) => {
              const target = new URLSearchParams({
                organizationId,
                workspaceId,
                employeeInstanceId: f.a.employeeInstanceId,
                threadId,
                id: paused.id,
                fence: String(fence),
              });
              return new WebSocket(
                `ws://127.0.0.1:${socketAddress.port}/internal/d-entry/sidebar-browser?${target}`,
                {
                  headers: { authorization: `Bearer ${token}` },
                  handshakeTimeout: 5000,
                },
              );
            };
            const otherLogin = await createSession(personId);
            const foreign = connect(otherLogin.token, paused.control_fence);
            await new Promise<void>((resolve, reject) => {
              foreign.once('error', () => resolve());
              foreign.once('open', () =>
                reject(Error('A different login obtained a private view')),
              );
            });
            async function attach(fence: number, mode: string) {
              const socket = connect(f.login.token, fence);
              let frame: Buffer | undefined;
              let currentMode: string | undefined;
              let seq = 0;
              let acknowledged: { seq: number; failed?: boolean } | undefined;
              socket.on('message', (data, binary) => {
                if (binary) {
                  if (Buffer.isBuffer(data)) frame ??= data;
                  return;
                }
                const message = JSON.parse(data.toString());
                if (message.kind === 'state') currentMode = message.view.mode;
                if (message.kind === 'ack') acknowledged = message;
              });
              await once(socket, 'open');
              socket.on('error', () => {});
              socket.send(JSON.stringify({ kind: 'ready' }));
              await expect
                .poll(() => currentMode, { timeout: 8000 })
                .toBe(mode);
              return {
                socket,
                frame: () => frame,
                async input(input: SidebarBrowserInput) {
                  socket.send(
                    JSON.stringify({ kind: 'input', seq: ++seq, input }),
                  );
                  await expect.poll(() => acknowledged?.seq).toBe(seq);
                  expect(acknowledged?.failed).toBeUndefined();
                },
                control(
                  action: SidebarBrowserControl['action'],
                  saveLoginOrigin: string | null = null,
                ) {
                  socket.send(
                    JSON.stringify({
                      kind: 'control',
                      control: {
                        action,
                        fence,
                        requestId: randomUUID(),
                        saveLoginOrigin,
                      },
                    }),
                  );
                },
              };
            }
            const viewer = await attach(paused.control_fence, 'login');
            await expect.poll(viewer.frame, { timeout: 5000 }).toBeDefined();
            const frame = viewer.frame()!;
            expect(frame.readUInt32BE()).toBe(paused.control_fence);
            expect([...frame.subarray(4, 6)]).toEqual([0xff, 0xd8]);
            viewer.control('takeover');
            await expect
              .poll(() => viewer.socket.readyState)
              .toBe(WebSocket.CLOSED);
            await expect
              .poll(async () => (await workspace())?.state)
              .toBe('human');
            const human = (await workspace())!;
            expect(human).toMatchObject({ state: 'human', observation: null });
            const deniedAction = await witness({
              command: 'act',
              workspaceId: human.id,
              profileId: human.profile_id,
              fence: human.control_fence,
              observationId: null,
              action: { type: 'observe' },
            });
            await expect(prepare(deniedAction)).rejects.toThrow(
              'browser_authority_unavailable',
            );
            const humanViewer = await attach(human.control_fence, 'human');
            await db`update allrice_execution_targets set
              state=state,capabilities=capabilities,last_heartbeat_at=clock_timestamp()
              where id=${targetId}`;
            const page = context.pages()[0]!;
            const click = async (selector: string) => {
              const box = (await page.locator(selector).boundingBox())!;
              await humanViewer.input({
                type: 'click',
                x: (box.x + box.width / 2) / 959,
                y: (box.y + box.height / 2) / 539,
              });
            };
            await click('[name=user]');
            await humanViewer.input({
              type: 'composition',
              text: 'nihao',
            });
            await humanViewer.input({
              type: 'commit',
              text: '你好',
            });
            await click('[name=password]');
            await humanViewer.input({
              type: 'text',
              text: password,
            });
            await click('button');
            await page.waitForURL('https://example.com/sign-in');
            await expect.poll(() => authorizedPosts).toBe(1);
            humanViewer.control('return', 'https://example.com');
            const result = await opened;
            expect(result).toMatchObject({
              workspaceId: human.id,
              fence: human.control_fence + 1,
              observation: {
                screenshotObjectId: null,
                text: expect.stringContaining('Protected results 42'),
              },
            });
            expect(JSON.stringify(result)).not.toContain(password);
            const safe = (await workspace())!;
            expect(JSON.stringify(safe.observation)).not.toContain(password);
            expect(
              await db`select origin from allrice_sidebar_browser_logins where owner_id=${personId}`,
            ).toEqual([{ origin: 'https://example.com' }]);
            expect(humanViewer.socket.readyState).toBe(WebSocket.CLOSED);
            const secondRunId = await queueOtherEmployee();
            const secondIdentity = {
              organizationId,
              workspaceId,
              personId,
              threadId: f.b.threadId,
              employeeInstanceId: f.b.employeeInstanceId,
              employeeRevision: f.b.preset.employeeRevision,
              employeeVersionId: f.b.preset.employeeVersionId,
            };
            await expect
              .poll(
                async () =>
                  (
                    await readDEntrySidebarBrowser(
                      secondIdentity,
                      f.context.sessionId!,
                      undefined,
                      db,
                    )
                  )?.view,
              )
              .toMatchObject({ mode: 'queued', occupyingEmployee: 'Queue A' });
            expect(queuedBrowser).toBeUndefined();

            const clickDetails = (
              observation: BrowserObservation,
              fence = observation.fence,
            ) => ({
              command: 'act',
              workspaceId: safe.id,
              profileId: safe.profile_id,
              fence,
              observationId: observation.id,
              action: { type: 'click', elementId: observation.elements[0]!.id },
            });
            const firstObservation = BrowserObservationSchema.parse(
              safe.observation,
            );
            await expect(
              prepare(
                await witness(
                  clickDetails(firstObservation, human.control_fence),
                ),
              ),
            ).rejects.toThrow('browser_authority_unavailable');
            expect(await page.locator('output').textContent()).toBe('');
            const continueAfterLogin = await prepare(
              await witness(clickDetails(firstObservation)),
            );
            expect(await continueAfterLogin()).toMatchObject({
              fence: safe.control_fence,
              observation: {
                text: expect.stringContaining('Station totals read 1'),
                screenshotObjectId: null,
              },
            });
            expect(context.pages()[0]).toBe(page);

            const agentViewer = await attach(safe.control_fence, 'agent');
            agentViewer.control('takeover');
            await expect
              .poll(async () => (await workspace())?.state)
              .toBe('human');
            const secondHuman = await attach(safe.control_fence + 1, 'human');
            secondHuman.control('return');
            await expect
              .poll(async () => (await workspace())?.state)
              .toBe('agent');
            const returned = (await workspace())!;
            const nextObservation = BrowserObservationSchema.parse(
              returned.observation,
            );
            expect(nextObservation.id).not.toBe(firstObservation.id);
            await expect(
              prepare(
                await witness(
                  clickDetails(firstObservation, returned.control_fence),
                ),
              ),
            ).rejects.toThrow('browser_authority_unavailable');
            expect(await page.locator('output').textContent()).toBe(
              'Station totals read 1',
            );
            const continueAfterTakeover = await prepare(
              await witness(clickDetails(nextObservation)),
            );
            expect(await continueAfterTakeover()).toMatchObject({
              fence: returned.control_fence,
              observation: {
                text: expect.stringContaining('Station totals read 2'),
                screenshotObjectId: null,
              },
            });
            expect(context.pages()[0]).toBe(page);

            const finalViewer = await attach(returned.control_fence, 'agent');
            finalViewer.control('close');
            await expect
              .poll(async () => (await workspace())?.state)
              .toBe('closed');
            expect((await workspace())?.stopped_at).toBeInstanceOf(Date);
            expect(browser.isConnected()).toBe(false);
            await expect(queuedResult).resolves.toMatchObject({
              observation: {
                text: expect.stringContaining('Queue B started after Queue A'),
              },
            });
            expect(queuedBrowser?.isConnected()).toBe(true);
            await stopDEntryBrowserWorkspaces();
            expect(queuedBrowser?.isConnected()).toBe(false);
            await expect
              .poll(async () => {
                const [stopped] =
                  await db`select stopped_at from allrice_browser_workspaces where run_id=${secondRunId}`;
                return stopped?.stopped_at;
              })
              .toBeInstanceOf(Date);
          } finally {
            gateway.close();
            if (server.listening)
              await new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
              );
            await stopDEntryBrowserWorkspaces();
            await opened?.catch(() => {});
            await queuedResult?.catch(() => {});
            await queuedBrowser?.close();
            await browser.close();
          }
          return;
        }
        if (kind === 'workspace' && outcome === 'capacity_admission_retry') {
          const call = nativeCall();
          const key = 'd_entry_browser_registration:55P03:retrying';
          const before = transactionRetryCounts()[key] ?? 0;
          const locked = deferred();
          const release = deferred();
          const blocker = db.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(
              hashtextextended('allrice:browser-capacity:' || ${personId}, 0)
            )`;
            locked.resolve();
            await release.promise;
          });
          const launch = vi
            .spyOn(browserDrivers, 'startBrowserControlDriver')
            .mockRejectedValueOnce(Error('SYNTHETIC_PRELAUNCH_FAILURE'));
          try {
            await Promise.race([locked.promise, blocker]);
            const account = call.admission.account;
            const lock = account.lockVocationalAdmission;
            let attempts = 0;
            account.lockVocationalAdmission = async (active, tx) => {
              if (++attempts === 2) {
                release.resolve();
                await blocker;
                expect(transactionRetryCounts()[key]).toBe(before + 1);
                expect(launch).not.toHaveBeenCalled();
              }
              await lock(active, tx);
            };
            expect((await executeVocationalCall(call)).outcome).toBe('result');
            expect(attempts).toBe(2);
            expect(launch).toHaveBeenCalledOnce();
            expect(
              await db`select payload->>'kind' as kind from allrice_run_events
                where run_id=${runId} and event_type='harness.native'
                  and payload->>'callId'=${call.fact.callId} order by sequence`,
            ).toEqual([{ kind: 'witness' }, { kind: 'claim' }]);
            expect(
              await db`select id from allrice_browser_workspaces where run_id=${runId}`,
            ).toHaveLength(1);
          } finally {
            launch.mockRestore();
            release.resolve();
            await blocker;
          }
          return;
        }
        if (kind === 'workspace') {
          let revision = 0;
          const closing = deferred();
          const closeRelease = deferred();
          const perform = vi.fn(async () => ({}));
          const browser: BrowserDriverFactory = vi.fn(
            async ({ profileId, profile, requestApproval }) => {
              expect(
                profile.allowUploads ||
                  profile.allowDownloads ||
                  profile.allowHumanCredentials,
              ).toBe(false);
              await expect(
                requestApproval({
                  url: browserArgs.url,
                  method: 'POST',
                  urlDigest: digest,
                  bodyDigest: digest,
                  bodyBytes: 1,
                }),
              ).rejects.toThrow('BROWSER_READ_ONLY');
              return {
                perform,
                observe: async (fence: number) => {
                  const capturedAt = Date.now();
                  return {
                    screenshot: png,
                    observation: BrowserObservationSchema.parse({
                      version: 1,
                      id: randomUUID(),
                      profileId,
                      fence,
                      revision: ++revision,
                      capturedAt: new Date(capturedAt).toISOString(),
                      expiresAt: new Date(capturedAt + 60_000).toISOString(),
                      url: browserArgs.url,
                      title: 'A5 workspace',
                      text: 'read only',
                      pageDigest: digest,
                      screenshotObjectId: null,
                      elements: [
                        {
                          id: 'e1',
                          tag: 'button',
                          label: 'Details',
                          inputType: '',
                          sensitive: false,
                        },
                      ],
                    }),
                  };
                },
                close: async () => {
                  closing.resolve();
                  await closeRelease.promise;
                },
              };
            },
          );
          const start = await prepare(authority, { browser });
          const opened = (await start()) as {
            workspaceId: string;
            profileId: string;
            fence: number;
            observation: BrowserObservation;
          };
          try {
            const action = {
              command: 'act',
              workspaceId: opened.workspaceId,
              profileId: opened.profileId,
              fence: opened.fence,
              observationId: opened.observation.id,
              action: { type: 'click', elementId: 'e1' },
            };
            if (outcome === 'heartbeat_retry') {
              const call = nativeCall();
              const key = 'd_entry_browser_action:55P03:retrying';
              const before = transactionRetryCounts()[key] ?? 0;
              const locked = deferred();
              const release = deferred();
              const heartbeat = db.begin(async (tx) => {
                expect(
                  await tx`select root_run_id from allrice_runtime_roots
                    where root_run_id=${runId} for update`,
                ).toHaveLength(1);
                locked.resolve();
                await release.promise;
              });
              try {
                await Promise.race([locked.promise, heartbeat]);
                // Hold Root until the Worker has rolled back its first witness.
                // Join the blocker before the next attempt takes Host.
                const account = call.admission.account;
                const lock = account.lockVocationalAdmission;
                let attempts = 0;
                account.lockVocationalAdmission = async (active, tx) => {
                  if (++attempts === 2) {
                    release.resolve();
                    await heartbeat;
                    expect(transactionRetryCounts()[key]).toBe(before + 1);
                    expect(perform).toHaveBeenCalledOnce();
                  }
                  await lock(active, tx);
                };
                const result = await executeVocationalCall({
                  ...call,
                  fact: { ...call.fact, sequence: ++nextSequence },
                  args: action,
                });
                expect(attempts).toBeGreaterThanOrEqual(2);
                expect(result.outcome).toBe('result');
                expect(JSON.parse(result.text).observation.revision).toBe(
                  opened.observation.revision + 1,
                );
                expect(perform).toHaveBeenCalledTimes(2);
                expect(
                  await db`select payload->>'kind' as kind from allrice_run_events
                    where run_id=${runId} and event_type='harness.native'
                      and payload->>'callId'=${call.fact.callId} order by sequence`,
                ).toEqual([{ kind: 'witness' }, { kind: 'claim' }]);
                return;
              } finally {
                release.resolve();
                await heartbeat;
              }
            }
            const act = await witness(action);
            // Reproduce executeVocationalCall's Host -> Run locks both on
            // the conflict and on the successful submission of the same claim.
            type Tx = Parameters<typeof assertDEntryAccountHostWriter>[0];
            const prepareAction =
              (attempt: DEntryDataAction) => async (transaction: Tx) => {
                await transaction`set local lock_timeout = '500ms'`;
                await assertDEntryAccountHostWriter(
                  transaction,
                  f.initial,
                  true,
                );
                expect(
                  await transaction`select id from allrice_runs where id=${runId} for no key update`,
                ).toHaveLength(1);
                // A blocking FOR UPDATE would fail with 57014 before 55P03.
                await transaction`set local statement_timeout = '350ms'`;
                return prepareDEntryVocationalBackend(
                  {
                    ...attempt,
                    transaction,
                    workerId,
                    storageRoot: isolated.storageRoot,
                  },
                  { db },
                );
              };
            const prepareWithRetry = (attempt: DEntryDataAction) =>
              withRetryableTransaction(db, prepareAction(attempt), {
                site: 'test_d_entry_browser_action',
                signal,
                retryLockTimeout: true,
              });
            if (outcome === 'completed') {
              await db.begin(async (heartbeat) => {
                expect(
                  await heartbeat`select root_run_id from allrice_runtime_roots
                  where root_run_id=${runId} for update`,
                ).toHaveLength(1);
                await expect(
                  db.begin(prepareAction(act)),
                ).rejects.toMatchObject({
                  code: '55P03',
                });
                expect(perform).toHaveBeenCalledOnce();
              });
            }
            const dispatch = await prepareWithRetry(act);
            const next = (await dispatch()) as typeof opened;
            expect(next.observation.revision).toBe(
              opened.observation.revision + 1,
            );
            expect(next.observation.screenshotObjectId).toBeTruthy();
            expect(browser).toHaveBeenCalledOnce();
            expect(perform).toHaveBeenCalledTimes(2);
            const stale = await witness(act.arguments);
            await expect(prepareWithRetry(stale)).rejects.toThrow(
              'browser_authority_unavailable',
            );
            if (outcome === 'revoked') {
              await revokeSession(f.login.token);
              await closing.promise;
              expect(
                await db`select stopped_at from allrice_browser_workspaces where id=${opened.workspaceId}`,
              ).toEqual([{ stopped_at: null }]);
              closeRelease.resolve();
              await stopDEntryBrowserWorkspaces();
              expect(
                await db`select state,stopped_at is not null as stopped from allrice_browser_workspaces where id=${opened.workspaceId}`,
              ).toEqual([{ state: 'closed', stopped: true }]);
              return;
            }
            const close = await witness({
              command: 'close',
              workspaceId: opened.workspaceId,
              fence: opened.fence,
            });
            const stopped = (await prepare(close))();
            await Promise.race([
              closing.promise,
              stopped.then(() => {
                throw Error('Closed without joining driver');
              }),
            ]);
            expect(
              await db`select stopped_at from allrice_browser_workspaces where id=${opened.workspaceId}`,
            ).toEqual([{ stopped_at: null }]);
            closeRelease.resolve();
            expect(await stopped).toMatchObject({ confirmedStopped: true });
          } finally {
            closeRelease.resolve();
            await stopDEntryBrowserWorkspaces();
          }
          return;
        }
        if (kind === 'project' || kind === 'export') {
          if (kind === 'project') {
            const stored = await executeDEntryProjectWorkspace(
              authority,
              storage,
              db,
            );
            expect(stored).toMatchObject({
              saved: true,
              executed: false,
              fileCount: 2,
              version: 1,
            });
            expect(
              await executeDEntryProjectWorkspace(authority, storage, db),
            ).toEqual(stored);
            expect(
              await db`select revision from allrice_project_workspace_heads where root_run_id=${runId}`,
            ).toEqual([{ revision: 0 }]);
            await expect(
              executeDEntryProjectWorkspace(
                {
                  ...authority,
                  claim: { ...claim, session: f.b },
                },
                storage,
                db,
              ),
            ).rejects.toThrow('d_entry_tool_authority_unavailable');
            if (!('saved' in stored) || !stored.saved)
              throw Error('Missing project source');
            if (outcome === 'completed') {
              const project = stored.project;
              const list = await witness({ action: 'list', project });
              const read = await witness({
                action: 'read',
                project,
                path: 'src/main.mjs',
              });
              const search = await witness({
                action: 'search',
                project,
                query: 'ready',
              });
              await db.begin(async (tx) => {
                await tx`select id from allrice_runs where id=${runId} for share`;
                const reads = await Promise.all(
                  [list, read, search].map((current) =>
                    executeDEntryProjectWorkspace(current, storage, db),
                  ),
                );
                expect(reads).toMatchObject([
                  {
                    files: expect.arrayContaining([
                      expect.objectContaining({ path: 'src/main.mjs' }),
                    ]),
                  },
                  { text: 'export const ready = true;\n' },
                  {
                    matches: [
                      {
                        path: 'src/main.mjs',
                        line: 1,
                        text: 'export const ready = true;',
                      },
                    ],
                  },
                ]);
              });
            }
            const executeArgs = {
              ...(outcome === 'preview'
                ? {
                    action: 'service_start',
                    service: { port: 5173, leaseMs: 120_000 },
                  }
                : { action: 'execute' }),
              project: stored.project,
              executable: '/usr/local/bin/node',
              args: ['src/main.mjs'],
              path: '.',
              location: 'cloud',
              projectPreparation: {
                version: 1,
                projectId: stored.project.projectId,
                sourceDigest: stored.sourceDigest,
                lockChecksum:
                  'sha256:' +
                  createHash('sha256').update(projectLock).digest('hex'),
                offline: true,
                manager: 'pnpm',
                managerVersion: '10.33.3',
                lockPath: 'pnpm-lock.yaml',
                scripts: 'disabled',
                packages: [],
              },
              limits: {
                timeoutMs: 2000,
                outputBytes: 4096,
                memoryMiB: 256,
                cpuMillis: 500,
                pids: 64,
              },
            };
            const executeAuthority = await witness(executeArgs);
            if (outcome === 'preview')
              executeAuthority.claim.expiresAt = new Date(
                Date.now() + 6_000,
              ).toISOString();
            const serviceExit = deferred();
            let maintainPreview: (() => Promise<boolean>) | undefined;
            const operation = await db.begin((transaction) =>
              createDEntryCloudOperation(
                {
                  ...executeAuthority,
                  transaction,
                  workerId,
                  storage,
                },
                db,
              ),
            );
            expect(operation.payload).toMatchObject({
              kind: 'project',
              arguments: {
                projectSource: {
                  project: stored.project,
                  origin: {
                    source: 'd-entry-a5',
                    runId,
                    callId: operation.snapshot.binding.policy.snapshotId,
                  },
                },
              },
            });
            const retryArgs = { ...executeArgs, location: undefined };
            delete retryArgs.location;
            const duplicate = await witness(retryArgs);
            await expect(
              db.begin((transaction) =>
                createDEntryCloudOperation(
                  { ...duplicate, transaction, workerId, storage },
                  db,
                ),
              ),
            ).rejects.toMatchObject({
              operationId: operation.snapshot.binding.attempt.operationId,
              status: operation.snapshot.status,
            });
            class ProjectBackend extends CloudRunnerBackend {
              override async execute(
                ...[payload, files, controls]: Parameters<
                  CloudRunnerBackend['execute']
                >
              ) {
                expect(files).toHaveLength(0);
                expect(await controls.maintainLease()).toBe(true);
                if (!('kind' in payload))
                  throw Error('A5 project did not bind the restored source');
                const { projectPreparation, projectSource } = payload.arguments;
                const containerId = createHash('sha256')
                  .update(controls.attemptId)
                  .digest('hex');
                await controls.onCreated?.(containerId);
                const service = controls.projectService;
                if (outcome === 'preview') {
                  if (!service) throw Error('Missing A5 service runner');
                  await service.onEvent({
                    type: 'starting',
                    sequence: 0,
                    processId: service.id,
                    attemptId: controls.attemptId,
                    containerId,
                    hardDeadlineAt: service.hardDeadlineAt,
                  });
                  maintainPreview = controls.maintainLease;
                  await service.onEvent({
                    type: 'ready',
                    sequence: 1,
                    processId: service.id,
                    attemptId: controls.attemptId,
                    port: 5173,
                    visibility: 'container_only',
                  });
                  await serviceExit.promise;
                  expect((await service.exchange()).stopRequested).toBe(true);
                }
                return {
                  reason:
                    outcome === 'preview'
                      ? ('canceled' as const)
                      : ('completed' as const),
                  stopped: true,
                  output: 'verified project',
                  exitCode: outcome === 'preview' ? 137 : 0,
                  containerId,
                  imageDigest: payload.imageDigest,
                  elapsedMs: 1,
                  artifacts: [],
                  projectPreparation: {
                    version: 1 as const,
                    projectId: projectPreparation.projectId,
                    sourceDigest: projectPreparation.sourceDigest,
                    lockChecksum: projectPreparation.lockChecksum,
                    cacheKey: projectSource.cacheKey,
                    manager: projectPreparation.manager,
                    managerVersion: projectPreparation.managerVersion,
                    platform: cloudPlatform.linuxPlatform,
                    runtimeImage: payload.imageDigest,
                    packageCount: projectPreparation.packages.length,
                    archiveHits: 0,
                    downloadedArchives: 0,
                    downloadedBytes: 0,
                    installation: 'succeeded' as const,
                    cacheVolume:
                      'allrice-project-cache-' +
                      projectSource.cacheKey.slice(7),
                    sourceDirectoryModified: false as const,
                    hostEnvironmentModified: false as const,
                    savedSource: {
                      project: projectSource.project,
                      restoredDigest: projectPreparation.sourceDigest,
                    },
                  },
                };
              }
              override async cleanup() {}
            }
            if (outcome === 'preview') {
              const backend = new ProjectBackend();
              const dispatch = await prepare(executeAuthority, {
                cloud: backend,
              });
              const id = operation.snapshot.binding.attempt.operationId;
              const principal = {
                actor: { type: 'user' as const, id: personId },
                organizationId,
                workspaceId,
              };
              try {
                expect(await dispatch()).toMatchObject({
                  id,
                  state: 'ready',
                  stopped: false,
                });
                await db`update allrice_runs set state='succeeded',completed_at=clock_timestamp() where id=${runId}`;
                expect(
                  await nativeQueue.terminal(
                    f.initial,
                    armed,
                    'succeeded',
                    randomUUID(),
                  ),
                ).toBe(true);
                expect(
                  await db`select state,claim_id from allrice_d_entry_task_queue where id=${runId}`,
                ).toEqual([{ state: 'succeeded', claim_id: null }]);
                await db`select pg_sleep(greatest(0,extract(epoch from
                  ${executeAuthority.claim.expiresAt}::timestamptz-clock_timestamp())+0.01))`;
                expect(await maintainPreview?.()).toBe(true);
                expect(
                  await projectServicePreviewTarget(principal, id, db),
                ).toMatchObject({
                  serviceId: id,
                  port: 5173,
                  backend: 'cloud',
                });
                expect(
                  await hasUnfinishedDEntryHostToolOperations(f.initial, db),
                ).toBe(true);
                await revokeSession(f.login.token);
                await expect(
                  projectServicePreviewTarget(principal, id, db),
                ).rejects.toMatchObject({
                  code: expect.stringMatching(
                    /^(d_entry_tool_authority_unavailable|project_service_unavailable)$/,
                  ),
                });
              } finally {
                serviceExit.resolve();
                await stopCloudProjectServices();
              }
              expect(
                await db`select cleanup_confirmed_at is not null as cleaned
                from allrice_cloud_execution_attempts where operation_id=${id}`,
              ).toEqual([{ cleaned: true }]);
              return;
            }
            expect(
              await runCloudCommandOperation(operation, {
                storage,
                backend: new ProjectBackend(),
                database: db,
                signal,
              }),
            ).toMatchObject({
              status: 'succeeded',
              output: 'verified project',
              cleanupConfirmed: true,
            });
            const deliverArgs = { action: 'deliver', project: stored.project };
            const deliver = await witness(deliverArgs);
            const delivery = await executeDEntryProjectWorkspace(
              deliver,
              storage,
              db,
            );
            if (!('artifacts' in delivery))
              throw Error('Missing project delivery');
            expect(delivery.report.executions).toMatchObject([
              {
                operationId: operation.snapshot.binding.attempt.operationId,
                status: 'succeeded',
                result: { exitCode: 0, stopped: true, trusted: false },
              },
            ]);
            const [archive, report] = delivery.artifacts;
            expect(delivery.artifacts.map(({ fileName }) => fileName)).toEqual([
              'project-source.zip',
              'project-test-report.json',
            ]);
            const [object] = await db<
              { object_key: string }[]
            >`select object_key from allrice_storage_objects where id=${archive!.objectId}`;
            const sourceZip = unzipSync(
              await readFile(join(isolated.storageRoot, object!.object_key)),
            );
            expect(Buffer.from(sourceZip['src/main.mjs']!).toString()).toBe(
              'export const ready = true;\n',
            );
            expect(
              await executeDEntryProjectWorkspace(deliver, storage, db),
            ).toEqual(delivery);
            const badParent = await witness({
              ...deliverArgs,
              parentObjectId: report!.objectId,
            });
            await expect(
              executeDEntryProjectWorkspace(badParent, storage, db),
            ).rejects.toThrow('output_parent_unavailable');
            const revise = await witness({
              ...deliverArgs,
              parentObjectId: archive!.objectId,
            });
            const revision = await executeDEntryProjectWorkspace(
              revise,
              storage,
              db,
            );
            if (!('artifacts' in revision))
              throw Error('Missing project revision');
            const versions =
              await db`select version,series_id from allrice_deliverable_versions
              where id in (${archive!.versionId},${revision.artifacts[0]!.versionId}) order by version`;
            expect(versions).toEqual([
              { version: 1, series_id: versions[0]!.series_id },
              { version: 2, series_id: versions[0]!.series_id },
            ]);
          } else {
            const dispatch = await db.begin((transaction) =>
              prepareDEntryVocationalBackend(
                {
                  ...authority,
                  transaction,
                  workerId,
                  storageRoot: isolated.storageRoot,
                },
                { db },
              ),
            );
            expect(
              await db`select version_id from allrice_workbench_artifacts where run_id=${runId}`,
            ).toHaveLength(0);
            const delivered = await dispatch();
            expect(delivered).toMatchObject({ fileName: 'summary.txt' });
            const stored = await exportDEntryWorkspaceData(
              authority,
              isolated.storageRoot,
              db,
            );
            expect(
              await new Response(await storage.get(stored.object)).text(),
            ).toBe('42');
            expect(delivered).toMatchObject({
              versionId: stored.version.id,
              objectId: stored.object.id,
            });
            await revokeSession(f.login.token);
            await expect(
              exportDEntryWorkspaceData(authority, isolated.storageRoot, db),
            ).rejects.toThrow('d_entry_tool_authority_unavailable');
          }
          expect(
            await db`select id from allrice_jobs where run_id=${runId}`,
          ).toHaveLength(0);
          return;
        }
        if (kind === 'browser') {
          const create = (argumentsInput: unknown) =>
            db.begin((transaction) =>
              createDEntryBrowserRun(
                {
                  transaction,
                  runId,
                  workerId,
                  claim,
                  requestId: randomUUID(),
                  arguments: argumentsInput,
                  signal,
                },
                db,
              ),
            );
          await expect(
            create({ ...args, url: 'https://other.example.com/docs' }),
          ).rejects.toThrow('browser_authority_unavailable');
          const created = await create(args);
          expect(created.snapshot.status).toBe('ready');
          expect(
            await db`select id from allrice_jobs where run_id=${runId}`,
          ).toHaveLength(0);
          const [registered] = await db`
            select job_id,a5_call_id from allrice_managed_browser_tasks where id=${created.taskId}`;
          expect(registered).toMatchObject({
            job_id: null,
            a5_call_id: created.snapshot.binding.policy.snapshotId,
          });
          const expectMeter = async (spent: number) => {
            const meter = await created.ledger.readBudget(
              created.snapshot.binding.task.scope,
              runId,
            );
            expect(meter.budgets).toEqual([
              expect.objectContaining({
                metric: 'tool_calls',
                reserved: 0,
                spent,
                usageComplete: true,
              }),
            ]);
          };
          if (outcome === 'revoked_before_dispatch') {
            const { binding } = created.snapshot;
            const scope = binding.task.scope;
            const operationId = binding.attempt.operationId;
            expect(
              await created.ledger.cancelDEntryOperation(
                scope,
                operationId,
                randomUUID(),
              ),
            ).toMatchObject({ status: 'canceled' });
            expect(
              await db`
              select w.state, t.status, w.stopped_at is not null as stopped, i.lease_token
              from allrice_browser_workspaces w
              join allrice_managed_browser_tasks t on t.id=w.task_id
              join allrice_browser_operation_inputs i on i.browser_workspace_id=w.id
              where w.id=${created.workspaceId}`,
            ).toEqual([
              {
                state: 'closed',
                status: 'canceled',
                stopped: true,
                lease_token: null,
              },
            ]);
            await expect(
              created.ledger.dispatch({
                scope,
                operationId,
                leaseOwner: created.workerId,
                leaseMs: 15_000,
              }),
            ).rejects.toThrow();
            await expectMeter(0);
            return;
          }
          if (outcome === 'host_before_run') {
            // Exactly two backends. Observe the wait from the model writer
            // itself, then take the same Run lock used by persistExecution.
            // The old order leaves a SHARE holder here and times out at 500ms.
            async function interleave<T>(tool: () => Promise<T>) {
              let pending: Promise<T> | undefined;
              try {
                await f.hostStore.withWriter(f.initial, async ({ tx }) => {
                  await tx`set local lock_timeout='500ms'`;
                  pending = tool();
                  void pending.catch(() => {});
                  await expect
                    .poll(
                      async () => {
                        const [waiting] = await tx`
                      select pid from pg_locks where not granted
                        and pg_backend_pid()=any(pg_blocking_pids(pid))`;
                        return waiting?.pid;
                      },
                      { interval: 5, timeout: 3000 },
                    )
                    .toBeDefined();
                  expect(
                    await tx`select id from allrice_runs where id=${runId}
                    for no key update`,
                  ).toHaveLength(1);
                });
              } finally {
                if (pending) await Promise.allSettled([pending]);
              }
              return pending!;
            }
            const { binding } = created.snapshot;
            const operation = {
              scope: binding.task.scope,
              operationId: binding.attempt.operationId,
            };
            const { leaseToken } = await interleave(() =>
              created.ledger.dispatch({
                ...operation,
                leaseOwner: created.workerId,
                leaseMs: 15000,
              }),
            );
            const start = {
              ...operation,
              leaseToken,
              attempt: binding.attempt,
              receiptId: cloudStableId(operation.operationId + ':start'),
            };
            expect(
              await interleave(() => created.ledger.startOperation(start)),
            ).toMatchObject({ mayExecute: true });
            expect(await created.ledger.startOperation(start)).toMatchObject({
              mayExecute: false,
            });
            expect(
              await interleave(() =>
                created.ledger.heartbeat({
                  ...operation,
                  leaseToken,
                  leaseMs: 15000,
                }),
              ),
            ).toMatchObject({ snapshot: { status: 'running' } });
            return;
          }
          if (outcome === 'late_grant_revoked') {
            const { binding } = created.snapshot;
            const scope = binding.task.scope;
            const operationId = binding.attempt.operationId;
            const { leaseToken } = await created.ledger.dispatch({
              scope,
              operationId,
              leaseOwner: created.workerId,
              leaseMs: 15_000,
            });
            const attempt = {
              scope,
              operationId,
              leaseToken,
              attempt: binding.attempt,
            };
            expect(
              await created.ledger.startOperation({
                ...attempt,
                receiptId: cloudStableId(operationId + ':start'),
              }),
            ).toMatchObject({ mayExecute: true });
            expect(
              await reserveDEntryBrowserRun(created, leaseToken, db),
            ).not.toBeNull();
            await created.ledger.heartbeat({ ...attempt, leaseMs: 15_000 });
            await db`update allrice_browser_control_grants set enabled=false,revoked_at=clock_timestamp()
              where id=${binding.execution.grantId!}`;
            const close = await finishDEntryBrowserRun(
              created,
              leaseToken,
              'succeeded',
              {
                ...attempt,
                receiptId: cloudStableId(operationId + ':browser-outcome'),
                signal: {
                  type: 'operation.outcome',
                  result: {
                    status: 'succeeded',
                    effects: 'none',
                    evidence: {
                      id: cloudStableId(operationId + ':browser-evidence'),
                      recordedAt: new Date().toISOString(),
                      digest: runtimePolicyDigest({ physicallyStopped: true }),
                    },
                  },
                },
                evidence: { physicallyStopped: true, outcome: 'succeeded' },
              },
              db,
            );
            expect(close).toMatchObject({
              disposition: 'applied',
              snapshot: { status: 'canceled' },
            });
            expect(
              await db`
              select w.state, t.status, w.stopped_at is not null as stopped
              from allrice_browser_workspaces w join allrice_managed_browser_tasks t on t.id=w.task_id
              where w.id=${created.workspaceId}`,
            ).toEqual([{ state: 'closed', status: 'canceled', stopped: true }]);
            await expectMeter(1);
            return;
          }
          const entered = deferred();
          const release = deferred();
          const capture = vi.fn<typeof runManagedBrowserTask>(
            async (input, _, guard) => {
              expect(input).toMatchObject({
                startUrl: browserArgs.url,
                steps: browserArgs.steps,
              });
              expect(() =>
                guard!.assertRequest('https://other.example.com/docs'),
              ).toThrow('BROWSER_ORIGIN_DENIED');
              guard!.assertRequest(browserArgs.url);
              if (outcome === 'prelaunch_failure')
                throw Error('BROWSER_EXECUTABLE_MISSING');
              guard!.onStarting();
              if (outcome === 'revoked') {
                const browserSignal = input.signal!;
                const aborted = browserSignal.aborted
                  ? Promise.resolve()
                  : new Promise<void>((resolve) =>
                      browserSignal.addEventListener('abort', () => resolve(), {
                        once: true,
                      }),
                    );
                entered.resolve();
                await aborted;
                await release.promise;
                guard!.onClosed();
                throw browserSignal.reason;
              }
              guard!.onClosed();
              return {
                finalUrl: browserArgs.url,
                title: 'Fixture page',
                text: 'Isolated evidence',
                capturedAt: new Date().toISOString(),
                actions: [],
                contentSnapshot: {
                  mediaType: 'application/json',
                  bytes: Buffer.from('{}'),
                  checksum: createHash('sha256').update('{}').digest('hex'),
                },
              };
            },
          );
          const dispatched = runDEntryBrowserOperation(
            created,
            signal,
            db,
            capture,
          );
          try {
            if (outcome === 'revoked') {
              await Promise.race([
                entered.promise,
                dispatched.then(() => {
                  throw Error('Browser run finished before Chromium started');
                }),
              ]);
              await revokeSession(f.login.token);
              expect(
                await db`select stopped_at from allrice_browser_workspaces where id=${created.workspaceId}`,
              ).toEqual([{ stopped_at: null }]);
            }
          } finally {
            release.resolve();
            await dispatched;
          }
          const status =
            outcome === 'revoked'
              ? 'canceled'
              : outcome === 'prelaunch_failure'
                ? 'failed'
                : 'succeeded';
          expect(await dispatched).toMatchObject({
            status,
            physicallyStopped: true,
            ...(outcome === 'completed' && {
              result: { text: 'Isolated evidence' },
            }),
          });
          expect(
            await db`select status from allrice_managed_browser_tasks where id=${created.taskId}`,
          ).toEqual([{ status }]);
          expect(capture).toHaveBeenCalledOnce();
          await expectMeter(1);
          return;
        }
        const create = (argumentsInput: unknown) =>
          db.begin((transaction) =>
            createDEntryCloudOperation(
              {
                transaction,
                runId,
                workerId,
                claim,
                requestId: randomUUID(),
                arguments: argumentsInput,
                signal,
              },
              db,
            ),
          );
        await expect(create({ ...args, script: '42' })).rejects.toThrow(
          'cloud_input_changed',
        );
        const created = await create(args);
        expect(created.snapshot.status).toBe('ready');
        const { operationId } = created.snapshot.binding.attempt;
        if (kind === 'reconciliation' && reconciliationArgs) {
          const duplicate = await witness({
            ...reconciliationArgs,
            inputs: [...reconciliationArgs.inputs].reverse(),
            outputs: [...reconciliationArgs.outputs].reverse(),
          });
          await expect(
            db.begin((transaction) =>
              createDEntryCloudOperation(
                { ...duplicate, transaction, workerId },
                db,
              ),
            ),
          ).rejects.toMatchObject({ operationId, status: 'ready' });
        }
        expect(
          await db`select id from allrice_jobs where run_id=${runId}`,
        ).toHaveLength(0);
        const [registered] =
          await db`select job_id,a5_call_id from allrice_cloud_execution_inputs where operation_id=${operationId}`;
        expect(registered).toMatchObject({
          job_id: null,
          a5_call_id: created.snapshot.binding.policy.snapshotId,
        });
        if (outcome === 'recover') {
          const duplicate = await witness({
            ...cloudArgs,
            outputs: [...cloudArgs.outputs].reverse(),
            location: 'cloud',
          });
          await expect(
            db.begin((transaction) =>
              createDEntryCloudOperation(
                { ...duplicate, transaction, workerId },
                db,
              ),
            ),
          ).rejects.toMatchObject({ operationId, status: 'ready' });
          const { binding } = created.snapshot;
          const { scope } = binding.task;
          const { leaseToken } = await created.ledger.dispatch({
            scope,
            operationId,
            leaseOwner: workerId,
            leaseMs: 15_000,
          });
          const began = await created.ledger.startOperation({
            scope,
            operationId,
            leaseToken,
            attempt: binding.attempt,
            receiptId: randomUUID(),
          });
          expect(began.mayExecute).toBe(true);
          const wait = dEntryOperationResourceObserver(
            { binding, leaseToken, workerId, callId },
            db,
          );
          await wait.observe({ stage: 'queued', reason: 'sandbox_capacity' });
          await wait.observe({ stage: 'executing' });
          const backend = new CloudRunnerBackend();
          const inspect = vi.spyOn(backend, 'inspect').mockResolvedValue(null);
          const cleanup = vi.spyOn(backend, 'cleanup').mockResolvedValue();
          expect(
            await recoverCloudCommandOperations({ database: db, backend }),
          ).toMatchObject({ recovered: 0 });
          expect(inspect).not.toHaveBeenCalled();
          const containerId = createHash('sha256')
            .update(binding.attempt.attemptId)
            .digest('hex');
          await db`update allrice_cloud_execution_attempts set container_id=${containerId},outcome=${db.json(
            {
              containerId,
              stopped: true,
              reason: 'canceled',
              exitCode: 137,
              output: '',
              imageDigest: created.payload.imageDigest,
              elapsedMs: 1,
              artifacts: [],
            },
          )} where operation_id=${operationId} and lease_token=${leaseToken}`;
          await created.ledger.cancelDEntryOperation(
            scope,
            operationId,
            randomUUID(),
          );
          expect(
            await recoverCloudCommandOperations({ database: db, backend }),
          ).toMatchObject({ recovered: 1, failed: 0 });
          expect(cleanup).toHaveBeenCalledOnce();
          expect(
            (await created.ledger.readOperation(scope, operationId)).status,
          ).toBe('canceled');
          expect(
            await db`select state from allrice_task_resource_waits where operation_id=${operationId}`,
          ).toEqual([{ state: 'canceled' }]);
          return;
        }
        const started = deferred();
        const closed = deferred();
        class IsolatedBackend extends CloudRunnerBackend {
          override async execute(
            ...[payload, inputs, options]: Parameters<
              CloudRunnerBackend['execute']
            >
          ) {
            expect(inputs).toHaveLength(kind === 'reconciliation' ? 2 : 0);
            await options.observe?.({
              stage: 'queued',
              reason: 'sandbox_capacity',
            });
            expect(await options.isTurn?.()).toBe(true);
            expect(await options.maintainLease()).toBe(true);
            await options.observe?.({ stage: 'executing' });
            const containerId = createHash('sha256')
              .update(options.attemptId)
              .digest('hex');
            await options.onCreated?.(containerId);
            if (outcome === 'revoked' || outcome === 'skill_revoked') {
              const lifetime = options.signal!;
              const stopped = lifetime.aborted
                ? Promise.resolve()
                : new Promise<void>((resolve) => {
                    lifetime.addEventListener('abort', () => resolve(), {
                      once: true,
                    });
                  });
              started.resolve();
              await stopped;
              await closed.promise;
              await options.observe?.({ stage: 'canceled' });
              return {
                stopped: true,
                reason: 'canceled' as const,
                containerId,
                exitCode: 137,
                output: '',
                elapsedMs: 1,
                imageDigest: payload.imageDigest,
                artifacts: [],
              };
            }
            let artifacts = [
              {
                path: 'answer.txt',
                contentBase64: Buffer.from('42').toString('base64'),
              },
            ];
            if (kind === 'reconciliation') {
              if ('kind' in payload) throw Error('Unexpected project command');
              const directory = await mkdtemp(
                join(tmpdir(), 'allrice-a5-reconciliation-'),
              );
              try {
                await mkdir(join(directory, 'input'));
                await mkdir(join(directory, 'output'));
                for (const file of inputs) {
                  if (
                    !('open' in file) ||
                    !['invoices.csv', 'payments.csv'].includes(file.path)
                  )
                    throw Error('Unexpected unbound reconciliation input');
                  const bytes = await new Response(
                    await file.open(signal),
                  ).arrayBuffer();
                  await writeFile(
                    join(directory, 'input', file.path),
                    Buffer.from(bytes),
                  );
                }
                const script = join(directory, 'reconcile.mjs');
                await writeFile(script, payload.arguments.script);
                execFileSync(process.execPath, [script], {
                  cwd: directory,
                  timeout: 5_000,
                  maxBuffer: 65_536,
                });
                artifacts = await Promise.all(
                  ['reconciliation.json', 'reconciliation.csv'].map(
                    async (path) => ({
                      path,
                      contentBase64: (
                        await readFile(join(directory, 'output', path))
                      ).toString('base64'),
                    }),
                  ),
                );
              } finally {
                await rm(directory, { recursive: true, force: true });
              }
            }
            await options.observe?.({ stage: 'completed' });
            return {
              stopped: true,
              reason: 'completed' as const,
              containerId,
              exitCode: 0,
              output: '',
              elapsedMs: 1,
              imageDigest: payload.imageDigest,
              artifacts,
            };
          }
          override async cleanup() {}
        }
        const backend = new IsolatedBackend();
        const execute = vi.spyOn(backend, 'execute');
        const cleanup = vi.spyOn(backend, 'cleanup');
        const options = {
          storage,
          backend,
          database: db,
          signal,
        };
        if (outcome === 'revoked' || outcome === 'skill_revoked') {
          const dispatched = runCloudCommandOperation(created, options);
          try {
            await Promise.race([
              started.promise,
              dispatched.then(() => {
                throw Error(
                  'Cloud runner finished before recording the attempt',
                );
              }),
            ]);
            if (outcome === 'skill_revoked') {
              await manageOfficialVocationalSkill(
                f.context,
                {
                  source: 'official',
                  installationId: pinned.source.id,
                  workspaceId,
                  instanceId: f.a.employeeInstanceId,
                  expectedRevision: 0,
                  requestId: randomUUID(),
                  operation: 'disable',
                },
                async () => {},
                tools,
              );
              const sibling = await readActiveOfficialSkills(
                f.context,
                f.b.employeeInstanceId,
                signal,
                undefined,
                tools,
              );
              expect(
                sibling.skills.some(
                  ({ source }) => source.id === pinned.source.id,
                ),
              ).toBe(true);
            } else {
              await revokeSession(f.login.token);
            }
            expect(cleanup).not.toHaveBeenCalled();
          } finally {
            closed.resolve();
            await dispatched;
          }
          expect(await dispatched).toMatchObject({
            status: 'canceled',
            stopped: true,
            cleanupConfirmed: true,
            artifacts: [],
          });
          expect(execute).toHaveBeenCalledOnce();
          expect(cleanup).toHaveBeenCalledOnce();
          expect(
            await db`select version_id from allrice_workbench_artifacts where run_id=${runId}`,
          ).toHaveLength(0);
          expect(
            await db`select state from allrice_task_resource_waits where operation_id=${operationId}`,
          ).toEqual([{ state: 'canceled' }]);
          return;
        }
        const result = await runCloudCommandOperation(created, options);
        expect(result.status).toBe('succeeded');
        if (kind === 'reconciliation') {
          expect(result.artifacts).toHaveLength(2);
          const original = result.artifacts.find(
            ({ fileName }) => fileName === 'reconciliation.json',
          )!;
          const exportArguments = {
            artifactId: original.versionId,
            fileName: '核对.xlsx',
          };
          const exportCall = randomUUID();
          const exportWitness = randomUUID();
          const exportObserved = {
            ...observed,
            callId: exportCall,
            callSequence: observed.callSequence + 1,
            tool: 'workspace.reconciliation.export',
            argumentsDigest: runtimePolicyDigest(exportArguments),
          };
          await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            select ${exportWitness},${organizationId},${workspaceId},${runId},max(sequence)+1,'harness.native',
              ${db.json({ ...exportObserved, source: 'dsh-native-tool-operation-v1', kind: 'witness' })}
            from allrice_run_events where run_id=${runId}`;
          const exportClaim = {
            ...claim,
            tool: exportObserved.tool,
            callId: exportCall,
            callSequence: exportObserved.callSequence,
            argumentsDigest: exportObserved.argumentsDigest,
            witnessId: exportWitness,
            callKey: runtimePolicyDigest([nativeSessionId, 1, exportCall]),
          };
          const plan = (argumentsInput: unknown) =>
            db.begin((transaction) =>
              createDEntryReconciliationExport(
                {
                  arguments: argumentsInput,
                  claim: exportClaim,
                  runId,
                  workerId,
                  transaction,
                  signal,
                  requestId: randomUUID(),
                },
                db,
              ),
            );
          await expect(
            plan({ ...exportArguments, artifactId: randomUUID() }),
          ).rejects.toThrow('reconciliation_source_unavailable');
          const planned = await plan(exportArguments);
          if (outcome === 'render_failed') {
            await expect(
              publishDEntryReconciliationExport(
                planned,
                storage,
                async () => {
                  throw Error('fixture renderer failed before write');
                },
                db,
              ),
            ).rejects.toThrow('fixture renderer failed before write');
            const { attempt, task } = planned.snapshot.binding;
            expect(
              await planned.ledger.readOperation(
                task.scope,
                attempt.operationId,
              ),
            ).toMatchObject({
              status: 'failed',
              result: { effects: 'none' },
            });
            expect(
              await db`select settled_amount::int from allrice_runtime_reservations
              where operation_id=${attempt.operationId} and metric='tool_calls'`,
            ).toEqual([{ settled_amount: 0 }]);
            return;
          }
          const workbook = await publishDEntryReconciliationExport(
            planned,
            storage,
            async (bytes, source) => {
              const rendered = await reconciliationWorkbook(
                JSON.parse(bytes.toString()),
                source,
              );
              expect(rendered.report.totals.difference_cents).toBe(525);
              return rendered.bytes;
            },
            db,
          );
          expect(workbook.sourceChecksum).toBe(original.checksum);
          expect(workbook.version.fileName).toBe('核对.xlsx');
          expect(
            await db`select settled_amount::int from allrice_runtime_reservations
            where operation_id=${planned.snapshot.binding.attempt.operationId} and metric='tool_calls'`,
          ).toEqual([{ settled_amount: 1 }]);
          const duplicateRenderer = vi.fn(async () => {
            throw Error('A settled XLSX was rendered again');
          });
          const replayed = await publishDEntryReconciliationExport(
            planned,
            storage,
            duplicateRenderer,
            db,
          );
          expect(replayed.version.id).toBe(workbook.version.id);
          expect(duplicateRenderer).not.toHaveBeenCalled();
          expect(
            (
              await planned.ledger.readOperation(
                planned.snapshot.binding.task.scope,
                planned.snapshot.binding.attempt.operationId,
              )
            ).status,
          ).toBe('succeeded');
          return;
        }
        expect(result.artifacts).toHaveLength(1);
        const [artifact] =
          await db`select run_id,provenance from allrice_workbench_artifacts where version_id=${result.artifacts[0]!.versionId}`;
        expect(artifact).toMatchObject({
          run_id: runId,
          provenance: { operationId, runId },
        });
        const [wait] =
          await db`select job_id,a5_call_id,state from allrice_task_resource_waits where operation_id=${operationId}`;
        expect(wait).toEqual({
          job_id: null,
          a5_call_id: created.snapshot.binding.policy.snapshotId,
          state: 'completed',
        });
        const replay = await runCloudCommandOperation(created, options);
        expect(replay).toEqual(result);
        expect(execute).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledOnce();
        await revokeSession(f.login.token);
        await expect(
          runCloudCommandOperation(created, options),
        ).rejects.toThrow('d_entry_tool_authority_unavailable');
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        await closeDEntryAuthorityFeeds();
        for (const [key, value] of previous) vi.stubEnv(key, value);
      }
    },
    15_000, // The preview deliberately crosses the original six-second A5 claim.
  );

  it('hides disabled cloud/browser tools from Guest advertisement without breaking sibling local tools', async () => {
    const { db } = isolated;
    const savedEnv = new Map(
      [
        'ALLRICE_ENV',
        'ALLRICE_CLOUD_RUNNER_ENABLED',
        'ALLRICE_BROWSER_CONTROL_ENABLED',
        'ALLRICE_RUNTIME_POLICY_ENABLED',
      ].map((key) => [key, process.env[key]]),
    );
    try {
      vi.stubEnv('ALLRICE_ENV', 'development');
      vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '0');
      vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '1');
      vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');
      const f = await setup();
      await openModelGate();

      const advertised = await readAccountGuestSession({
        session: f.a,
        request: { id: f.a.nativeSessionId, vocational: true },
        adapter: { vocationalTools },
        requestId: randomUUID(),
        signal,
      });
      expect(advertised.vocational).not.toContain('python.execute');
      expect(advertised.vocational).not.toContain('cloud.process.execute');
      expect(advertised.vocational).not.toContain(
        'workspace.reconciliation.export',
      );
      expect(advertised.vocational).toEqual(
        expect.arrayContaining([
          'workspace.document.read',
          'workspace.skill.read',
          'workspace.export.create',
          'browser.workspace',
          'browser.run',
        ]),
      );

      // Prepare an active 4.0 Run and verify sibling tools (export + read) work
      // end-to-end when python.execute is omitted from declared tools.
      const { organizationId, workspaceId, personId, nativeSessionId } = f.a;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const requestId = randomUUID();
      const queued = await queue.enqueuePrompt(
        f.context,
        f.a,
        {
          requestId,
          input: {
            request: {
              sessionId: nativeSessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text: '做一个发票审核原型' }],
            },
          },
        },
        signal,
      );
      const claim = await queue.reserve(f.initial);
      const armed = await queue.arm(f.initial, claim!, 'dispatch');
      const accepted = acceptance(armed!);
      await queue.accepted(f.initial, armed!, accepted);
      const runId = queued.id;
      const executionId = randomUUID();
      const attemptId = armed!.attempt!.attemptId;
      const digest = runtimePolicyDigest({ test: 'cloud-disabled-siblings' });
      const human = {
        kind: 'ordinary-human-message' as const,
        sequence: accepted.cursor,
        digest,
        occurrence: {
          requestId,
          messageId: accepted.messageId,
          sessionId: nativeSessionId,
          turn: 1,
          scopeId: randomUUID(),
        },
      };
      const account = {
        context: f.context,
        session: f.a,
        memoryPrompt: { revoked: signal, register() {} },
        vocationalSource: {
          ...f.initial,
          taskId: runId,
          taskClaimId: armed!.claimId,
          loginSessionId: f.context.sessionId!,
        },
        goal: undefined,
        messages: undefined,
        attempt: { delegated: false },
        execution: { runId, executionId },
        async lockVocationalAdmission(
          active: AbortSignal,
          tx: Parameters<typeof assertDEntryAccountHostWriter>[0],
        ) {
          await assertDEntryAccountHostWriter(tx, f.initial, true);
          active.throwIfAborted();
        },
        async assertAdmission(active: AbortSignal) {
          active.throwIfAborted();
        },
      };
      const advertisedSet = new Set(advertised.vocational);
      const advertisedVersions = vocationalTools
        .filter(({ ref }) => advertisedSet.has(ref))
        .map(({ name, version }) => ({ name, version }));
      const pythonNative = vocationalTools.find(
        ({ ref }) => ref === 'python.execute',
      )!;

      // Smuggling python.execute when cloud execution is disabled must be rejected.
      await expect(
        prepareVocationalAdmission(
          account,
          {
            request: null,
            human,
            proofState: 'adopted',
            vocationalToolVersions: [
              ...advertisedVersions,
              { name: pythonNative.name, version: pythonNative.version },
            ],
          },
          signal,
        ),
      ).rejects.toThrow('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');

      const admission = await prepareVocationalAdmission(
        account,
        {
          request: null,
          human,
          proofState: 'adopted',
          vocationalToolVersions: advertisedVersions,
        },
        signal,
      );
      expect(admission).toBeDefined();
      expect(Object.keys(admission!.declarations)).not.toContain(
        'python.execute',
      );
      expect(admission!.declarations).toHaveProperty('workspace.export.create');
      expect(admission!.declarations).toHaveProperty('workspace.document.read');

      const spec = {
        generation: '4.0',
        source: 'dsh-native-prompt',
        threadId: f.a.threadId,
        vmId: f.initial.vmId,
        personId,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: f.a.preset.employeeVersionId,
        rootSessionId: nativeSessionId,
      };
      const source = { kind: 'human' as const, context: f.context };
      await withDEntryBusinessAuthority(
        { address: f.a, host: f.initial, source },
        signal,
        async (scope, tx) => {
          await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
          await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
          await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(
              {
                source: 'dsh-native-attempt',
                sessionId: nativeSessionId,
                attemptId,
                kind: 'assistant',
                turn: 1,
                cursor: accepted.cursor,
                vmInstanceId: f.initial.instanceId,
                leaseEpoch: f.initial.leaseEpoch,
                contributingRequestIds: [requestId],
              },
            )}),
            (${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${tx.json(
              {
                source: 'dsh-native-execution-evidence-v1',
                kind: 'request',
                b: runId,
                executionId,
                nativeAttemptId: attemptId,
                nativeCursor: accepted.cursor,
                turn: 1,
                managedTools: admission!.declarations,
              },
            )})`;
        },
      );

      const exportTool = vocationalTools.find(
        ({ ref }) => ref === 'workspace.export.create',
      )!;
      const readTool = vocationalTools.find(
        ({ ref }) => ref === 'workspace.document.read',
      )!;
      const receipt = {
        run: { runId, organizationId, workspaceId, ownerId: personId },
        request: {
          source: 'dsh-native-execution-evidence-v1' as const,
          kind: 'request' as const,
          b: runId,
          executionId,
          gatewayCallId: randomUUID(),
          nativeAttemptId: attemptId,
          nativeCursor: accepted.cursor,
          turn: 1,
          adoptedModelConfiguration: null,
          contributingRequestIds: [requestId],
          human,
        },
      };
      const exported = await executeVocationalCall({
        admission: admission!,
        receipt,
        fact: {
          attemptId,
          human,
          assistantSequence: accepted.cursor + 2,
          callId: randomUUID(),
          name: exportTool.name,
          sequence: accepted.cursor + 3,
          executionSessionRef: nativeSessionId,
          executionParentRef: null,
          dispatch: { kind: 'sealed-handler', version: exportTool.version },
        },
        args: {
          format: 'html',
          fileName: '发票审核原型.html',
          content: '<html><body>空态原型</body></html>',
        },
        workerId: randomUUID(),
        storageRoot: isolated.storageRoot,
        signal,
      });
      expect(exported.outcome).toBe('result');
      const saved = JSON.parse(exported.text) as { objectId: string };
      expect(saved.objectId).toBeTruthy();

      const readBack = await executeVocationalCall({
        admission: admission!,
        receipt,
        fact: {
          attemptId,
          human,
          assistantSequence: accepted.cursor + 4,
          callId: randomUUID(),
          name: readTool.name,
          sequence: accepted.cursor + 5,
          executionSessionRef: nativeSessionId,
          executionParentRef: null,
          dispatch: { kind: 'sealed-handler', version: readTool.version },
        },
        args: { objectId: saved.objectId },
        workerId: randomUUID(),
        storageRoot: isolated.storageRoot,
        signal,
      });
      expect(readBack.outcome).toBe('result');
      expect(readBack.text).toContain('空态原型');

      // When browser control is disabled, browser tools are hidden too.
      vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '0');
      const noBrowser = await readAccountGuestSession({
        session: f.a,
        request: { id: f.a.nativeSessionId, vocational: true },
        adapter: { vocationalTools },
        requestId: randomUUID(),
        signal,
      });
      expect(noBrowser.vocational).not.toContain('browser.workspace');
      expect(noBrowser.vocational).not.toContain('browser.run');
      expect(noBrowser.vocational).toContain('workspace.export.create');
    } finally {
      await closeDEntryAuthorityFeeds();
      for (const [key, value] of savedEnv) vi.stubEnv(key, value);
    }
  });

  it('emits vetted admission error codes and sanitized model rejections with zero side effects and zero cross-tenant oracle', async () => {
    const { db } = isolated;
    const savedEnv = new Map(
      [
        'ALLRICE_ENV',
        'ALLRICE_CLOUD_RUNNER_ENABLED',
        'ALLRICE_BROWSER_CONTROL_ENABLED',
        'ALLRICE_RUNTIME_POLICY_ENABLED',
      ].map((key) => [key, process.env[key]]),
    );
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.stubEnv('ALLRICE_ENV', 'development');
      vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '1');
      vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '1');
      vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');
      const f = await setup();
      const foreign = await setup();
      await openModelGate();

      const { organizationId, workspaceId, personId, nativeSessionId } = f.a;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const requestId = randomUUID();
      const queued = await queue.enqueuePrompt(
        f.context,
        f.a,
        {
          requestId,
          input: {
            request: {
              sessionId: nativeSessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text: '验证浏览器与脚本工具诊断' }],
            },
          },
        },
        signal,
      );
      const claim = await queue.reserve(f.initial);
      const armed = await queue.arm(f.initial, claim!, 'dispatch');
      const accepted = acceptance(armed!);
      await queue.accepted(f.initial, armed!, accepted);
      const runId = queued.id;
      const executionId = randomUUID();
      const attemptId = armed!.attempt!.attemptId;
      const digest = runtimePolicyDigest({ test: 'admission-diagnostics' });
      const human = {
        kind: 'ordinary-human-message' as const,
        sequence: accepted.cursor,
        digest,
        occurrence: {
          requestId,
          messageId: accepted.messageId,
          sessionId: nativeSessionId,
          turn: 1,
          scopeId: randomUUID(),
        },
      };
      const account = {
        context: f.context,
        session: f.a,
        memoryPrompt: { revoked: signal, register() {} },
        vocationalSource: {
          ...f.initial,
          taskId: runId,
          taskClaimId: armed!.claimId,
          loginSessionId: f.context.sessionId!,
        },
        goal: undefined,
        messages: undefined,
        attempt: { delegated: false },
        execution: { runId, executionId },
        async lockVocationalAdmission(
          active: AbortSignal,
          tx: Parameters<typeof assertDEntryAccountHostWriter>[0],
        ) {
          await assertDEntryAccountHostWriter(tx, f.initial, true);
          active.throwIfAborted();
        },
        async assertAdmission(active: AbortSignal) {
          active.throwIfAborted();
        },
      };
      const enabledRefs = new Set([
        'workspace.document.read',
        'workspace.skill.read',
        'python.execute',
        'workspace.export.create',
        'browser.workspace',
        'browser.run',
      ]);
      const admission = await prepareVocationalAdmission(
        account,
        {
          request: null,
          human,
          proofState: 'adopted',
          vocationalToolVersions: vocationalTools
            .filter(({ ref }) => enabledRefs.has(ref))
            .map(({ name, version }) => ({ name, version })),
        },
        signal,
      );
      expect(admission).toBeDefined();
      const spec = {
        generation: '4.0',
        source: 'dsh-native-prompt',
        threadId: f.a.threadId,
        vmId: f.initial.vmId,
        personId,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: f.a.preset.employeeVersionId,
        rootSessionId: nativeSessionId,
      };
      const source = { kind: 'human' as const, context: f.context };
      await withDEntryBusinessAuthority(
        { address: f.a, host: f.initial, source },
        signal,
        async (scope, tx) => {
          await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
          await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
          await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(
              {
                source: 'dsh-native-attempt',
                sessionId: nativeSessionId,
                attemptId,
                kind: 'assistant',
                turn: 1,
                cursor: accepted.cursor,
                vmInstanceId: f.initial.instanceId,
                leaseEpoch: f.initial.leaseEpoch,
                contributingRequestIds: [requestId],
              },
            )}),
            (${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${tx.json(
              {
                source: 'dsh-native-execution-evidence-v1',
                kind: 'request',
                b: runId,
                executionId,
                nativeAttemptId: attemptId,
                nativeCursor: accepted.cursor,
                turn: 1,
                managedTools: admission!.declarations,
              },
            )})`;
        },
      );

      // Create an artifact belonging to a foreign tenant to prove zero existence oracle.
      const foreignObjectId = randomUUID();
      const foreignVersionId = randomUUID();
      const foreignChecksum = 'sha256:' + 'f'.repeat(64);
      await db`
        insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,media_type,size_bytes,checksum,category,state,immutable)
        values(
          ${foreignObjectId},${foreign.a.organizationId},${foreign.a.workspaceId},${foreign.a.personId},
          ${`foreign/${foreignObjectId}.html`},'text/html',16,${foreignChecksum},'exports','ready',true
        )`;
      await db`
        insert into allrice_deliverable_versions
          (id,organization_id,workspace_id,owner_id,session_id,object_id,series_id,version,file_name,format)
        values(
          ${foreignVersionId},${foreign.a.organizationId},${foreign.a.workspaceId},${foreign.a.personId},
          ${foreign.a.threadId},${foreignObjectId},${randomUUID()},1,'secret.html','html'
        )`;

      const receipt = {
        run: { runId, organizationId, workspaceId, ownerId: personId },
        request: {
          source: 'dsh-native-execution-evidence-v1' as const,
          kind: 'request' as const,
          b: runId,
          executionId,
          gatewayCallId: randomUUID(),
          nativeAttemptId: attemptId,
          nativeCursor: accepted.cursor,
          turn: 1,
          adoptedModelConfiguration: null,
          contributingRequestIds: [requestId],
          human,
        },
      };
      let seq = accepted.cursor + 2;
      const invoke = (ref: string, args: unknown) => {
        const tool = vocationalTools.find((t) => t.ref === ref)!;
        const assistantSequence = seq++;
        const callSequence = seq++;
        return executeVocationalCall({
          admission: admission!,
          receipt,
          fact: {
            attemptId,
            human,
            assistantSequence,
            callId: randomUUID(),
            name: tool.name,
            sequence: callSequence,
            executionSessionRef: nativeSessionId,
            executionParentRef: null,
            dispatch: { kind: 'sealed-handler', version: tool.version },
          },
          args,
          workerId: randomUUID(),
          storageRoot: isolated.storageRoot,
          signal,
        });
      };

      // 1) python.execute without any cloud grant -> cloud_grant_unavailable (NOT UNKNOWN).
      warnings.mockClear();
      const missingCloudGrant = await invoke('python.execute', {
        script: 'print(1)',
        inputs: [],
        outputs: [],
      });
      expect(missingCloudGrant).toMatchObject({
        outcome: 'rejected',
        code: 'CLOUD_GRANT_UNAVAILABLE',
      });
      expect(missingCloudGrant.text).toContain('云端执行授权');
      expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
        tool: 'python.execute',
        stage: 'admission',
        errorCode: 'cloud_grant_unavailable',
        aborted: false,
      });

      // 2) python.execute after feature flag turned off -> runtime_policy_disabled (NOT UNKNOWN).
      vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '0');
      warnings.mockClear();
      const disabledCloud = await invoke('python.execute', {
        script: 'print(1)',
        inputs: [],
        outputs: [],
      });
      expect(disabledCloud).toMatchObject({
        outcome: 'rejected',
        code: 'CLOUD_EXECUTION_DISABLED',
      });
      expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
        tool: 'python.execute',
        stage: 'admission',
        errorCode: 'runtime_policy_disabled',
        aborted: false,
      });

      // 3) browser.workspace without managed target -> browser_authority_unavailable (NOT UNKNOWN).
      warnings.mockClear();
      const missingBrowser = await invoke('browser.workspace', {
        command: 'open',
        url: 'https://example.com/',
      });
      expect(missingBrowser).toMatchObject({
        outcome: 'rejected',
        code: 'BROWSER_AUTHORITY_UNAVAILABLE',
      });
      expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
        tool: 'browser.workspace',
        stage: 'admission',
        errorCode: 'browser_authority_unavailable',
        aborted: false,
      });

      // 4) browser.workspace verify on nonexistent vs foreign-tenant artifact -> identical opaque rejection.
      const verifyPlan = {
        version: 1,
        steps: [{ type: 'text_contains', expected: 'ok' }],
      };
      warnings.mockClear();
      const missingArtifact = await invoke('browser.workspace', {
        command: 'verify',
        artifact: { versionId: randomUUID(), checksum: foreignChecksum },
        plan: verifyPlan,
      });
      const foreignArtifact = await invoke('browser.workspace', {
        command: 'verify',
        artifact: { versionId: foreignVersionId, checksum: foreignChecksum },
        plan: verifyPlan,
      });
      expect(missingArtifact).toEqual(foreignArtifact);
      expect(missingArtifact).toMatchObject({
        outcome: 'rejected',
        code: 'TOOL_RESOURCE_UNAVAILABLE',
      });
      expect(warnings).toHaveBeenCalledWith('[person-vm.vocational] failed', {
        tool: 'browser.workspace',
        stage: 'admission',
        errorCode: 'artifact_not_found',
        aborted: false,
      });

      // Verify zero side effects were left in PG by all rejected admission calls.
      expect(
        await db`select id from allrice_runtime_operations where run_id=${runId}`,
      ).toHaveLength(0);
      expect(
        await db`select id from allrice_run_events where run_id=${runId} and payload->>'kind'='witness'`,
      ).toHaveLength(0);

      // 5) Bring a managed online browser target online -> 4.2 custom employee auto-receives grant on profiles!
      const managedBrowserProfile = BrowserProfileSchema.parse({
        version: 1,
        network: 'public_https',
        origins: [],
        allowUploads: true,
        allowDownloads: true,
        allowHumanCredentials: true,
      });
      await db`
        insert into allrice_execution_targets
          (id,organization_id,workspace_id,target_key,kind,label,state,capabilities,concurrency_limit,timeout_seconds,last_heartbeat_at,metadata)
        values (
          ${randomUUID()},${organizationId},${workspaceId},'allrice.cloud.browser','cloud_sandbox','云端浏览器','online',
          ${db.json(['browser.navigate', 'artifacts.write'])},2,300,clock_timestamp(),
          ${db.json({ managedBy: 'allrice', browserProfile: managedBrowserProfile })}
        )`;
      const profilesResult = await invoke('browser.workspace', {
        command: 'profiles',
      });
      expect(profilesResult.outcome).toBe('result');
      const parsedProfiles = JSON.parse(profilesResult.text) as {
        profiles: { grantId: string; network: string }[];
      };
      expect(parsedProfiles.profiles).toHaveLength(1);
      expect(parsedProfiles.profiles[0]!.network).toBe('public_https');

      // Revoke the auto-issued grant -> subsequent open fails with BROWSER_AUTHORITY_UNAVAILABLE and never restores grant.
      await db`
        update allrice_browser_control_grants
        set enabled=false,revoked_at=clock_timestamp()
        where id=${parsedProfiles.profiles[0]!.grantId}`;
      warnings.mockClear();
      const afterRevoke = await invoke('browser.workspace', {
        command: 'open',
        url: 'https://example.com/',
      });
      expect(afterRevoke).toMatchObject({
        outcome: 'rejected',
        code: 'BROWSER_AUTHORITY_UNAVAILABLE',
      });
      expect(
        await db`select id,enabled,revoked_at from allrice_browser_control_grants where owner_id=${personId}`,
      ).toEqual([
        expect.objectContaining({
          id: parsedProfiles.profiles[0]!.grantId,
          enabled: false,
        }),
      ]);

      // 6a) Member downgraded to viewer MUST fail closed in the real delivery
      // gate (zero structured rejection bytes returned).
      await db`
        update allrice_memberships set role='viewer'
        where organization_id=${organizationId} and user_id=${personId}`;
      await expect(
        invoke('browser.workspace', {
          command: 'open',
          url: 'https://example.com/',
        }),
      ).rejects.toThrow('authorization_denied');

      // 6b) Restore member role, then revoke login session -> real delivery
      // gate MUST fail closed without any test-stub session check.
      await db`
        update allrice_memberships set role='member'
        where organization_id=${organizationId} and user_id=${personId}`;
      await revokeSession(f.login.token);
      await expect(
        invoke('browser.workspace', {
          command: 'open',
          url: 'https://example.com/',
        }),
      ).rejects.toThrow('authorization_denied');
    } finally {
      warnings.mockRestore();
      await closeDEntryAuthorityFeeds();
      for (const [key, value] of savedEnv) vi.stubEnv(key, value);
    }
  });
});
