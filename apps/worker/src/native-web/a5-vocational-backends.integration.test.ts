import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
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
import { setTimeout as delay } from 'node:timers/promises';
import {
  BrowserProfileSchema,
  brandMediaRelease,
  encodeEmployeeFileMention,
  vocationalManagedTools,
  BrowserObservationSchema,
  RuntimeActionApprovalRequestSchema,
  nilObjectId,
  sidebarBrowserFrameHeaderBytes,
  staticBrowserImageV1,
  type BrowserAction,
  type BrowserObservation,
  type StoragePort,
  type SidebarBrowserControl,
  type SidebarBrowserInput,
  cloudPlatform,
  cloudToolchainImageV1,
} from '@allrice/contracts';
import {
  addEmployeeInstanceModule,
  authenticateSession,
  authorizeDEntryAccountPreviewTransaction,
  assertDEntryAccountHostWriter,
  assertDEntryNativeDeliveryRun,
  closeDEntryAuthorityFeeds,
  cloudStableId,
  createChatSession,
  getStoredFileForDownload,
  linkWorkspaceFileToSession,
  listWorkspaceFiles,
  listDeliverableVersions,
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
  getEmployeeInstance,
  getWorkbenchArtifact,
  hasUnfinishedDEntryHostToolOperations,
  listDEntryNativeRunCandidates,
  listWorkbenchArtifacts,
  lockDEntryModelDisclosure,
  manageOfficialVocationalSkill,
  markStorageReady,
  publishCapturedDEntryDelivery,
  publishDEntryReconciliationExport,
  publishDEntryAccountOutput,
  publishDEntryNativeRunTerminal,
  publishReference,
  publishDEntryVocationalInputs,
  projectServicePreviewTarget,
  readActiveOfficialSkills,
  readDEntryTeamReturns,
  readDEntryMaterialHistory,
  readDEntryBusinessFileMentions,
  readWorkbenchDeliverables,
  readWorkbenchDeliverableIds,
  readWorkbenchFile,
  readWorkbenchFileForPortal,
  readOfficialSkillSources,
  requireEmployeePanelsAccess,
  recordDEntryBusinessRunOrigin,
  readDEntryEmployeeSessionOrigin,
  readArtifactBrowserVerification,
  lockDEntrySidebarFrameScopes,
  lockDEntrySidebarBrowserView,
  lockDEntrySidebarFrameTargets,
  readDEntrySidebarBrowserStatus,
  readDEntrySidebarBrowser,
  recordManagedCloudEnvironment,
  recordRecoveredDEntryBrowserStops,
  readMissingSidebarBrowserStopWorkspaces,
  reserveDEntryBrowserRun,
  requireDEntryNativeIdentity,
  readDEntryRunInputFile,
  readDEntryVocationalDocumentFile,
  readDEntryDelegatedArtifacts,
  readAccountBrandMediaGrant,
  readDEntryReturnFileProofs,
  recordDEntryDerivedFileMentions,
  pinDEntryReturnFileProofValidity,
  readSkillDispatchFence,
  matchesSkillDispatchFence,
  RuntimePolicyError,
  revokeBrowserControlGrant,
  revokeSession,
  runtimePolicyDigest,
  setRuntimePolicyControls,
  decideRuntimeActionApproval,
  revokeRuntimeActionApproval,
  updateWorkAutomation,
  withDEntryBusinessAuthority,
  withDEntryLoginHttpPublication,
  withEmployeeFileMentions,
  withRetryableTransaction,
  type DEntryTaskClaim,
  type DEntryDataAction,
} from '@allrice/database';
import { listPersonalEmployeeMemories } from '../../../../packages/database/src/employee-memory-management.ts';
import { insertEmployeeMemoryPair } from '../../../../packages/database/src/workspace/employee-memory-mutation.ts';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { LocalStorageAdapter } from '@allrice/storage';
import { Document, Packer, Paragraph } from 'docx';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import * as dEntryAuthority from '../../../../packages/database/src/d-entry-authority.ts';
import * as dEntryBrowserRuns from '../../../../packages/database/src/d-entry-browser-run.ts';
import * as employeeInstances from '../../../../packages/database/src/employees/employee-instances.ts';
import { createSidebarBrowserGateway } from '../../../web/server/sidebar-browser.mjs';
import { withDedicatedCallerTransaction } from '../../../../packages/database/src/business-runtime/caller-transaction.ts';
import { transactionRetryCounts } from '../../../../packages/database/src/core/transaction-retries.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runFixture,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import { verifyDEntryStaticBrowser } from '../browser-control/d-entry-static.js';
import { recoverDEntryBrowserStartCancellations } from '../browser-control/sidebar-recovery.js';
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
import {
  currentSidebarBrowserOwner,
  stopDEntryBrowserWorkspaces,
} from '../browser-control/d-entry-workspace.js';
import { CloudRunnerBackend } from '../cloud-runner/backend.js';
import {
  recoverCloudCommandOperations,
  runCloudCommandOperation,
  stopCloudProjectServices,
} from '../cloud-runner/executor.js';
import type { runManagedBrowserTask } from '../managed-browser.js';
import { officeMediaTypes } from '../office/package.js';
import { reconciliationWorkbook } from '../reconciliation-workbook.js';
import { executeRiceTool } from '../tool-broker.js';
import {
  dEntryBrowserAdmissionRetry,
  prepareDEntryVocationalBackend,
} from '../tool-broker/d-entry-vocational-backends.js';
import { exportDEntryWorkspaceData } from '../tool-broker/handlers/delivery.js';
import { readAccountGuestSession } from './account-host/sessions.js';
import {
  accountPreviewRequest,
  accountPreviewResult,
  readAccountDelegatedPreview,
} from './account-workspace-preview.js';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';
import {
  readDEntryTeamEpoch,
  readTeamTaskEmployeeVersion,
  readTeamTaskPluginGrant,
} from '@allrice/database/team-task-plugin';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import {
  AccountTeamReturnRevoked,
  assertAccountTeamReturn,
  prepareAccountTeamReturn,
} from './account-team-return-authority.js';
import {
  readAccountDelegationStatuses,
  resolveAccountTeamReturn,
} from './account-host/delegation.js';

const webLogin = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock('../../../web/node_modules/next/headers.js', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'allrice_session' && webLogin.token
        ? { value: webLogin.token }
        : undefined,
  }),
}));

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

function wordFixture(text: string) {
  return Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph(text)] }] }),
  );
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
    isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      // Release policy advisory locks are shared by all schemas in a database.
      ownDatabase: true,
    });
    if (!isolated.databaseUrl)
      throw Error('A5 needs its own advisory lock namespace');
    vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
  }, 120_000);

  afterAll(async () => {
    try {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        await isolated?.close();
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup(crossWorkspace = false) {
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
    async function makeEmployee(name: string, workspaceId = f.workspace) {
      const current =
        workspaceId === f.workspace
          ? context!
          : await authenticateSession(login.token, {
              organizationId: f.org,
              workspaceId,
            });
      if (!current) throw Error('fixture_colleague_login');
      const employee = await createEmployeeInstance(current, {
        expectedOwnerId: f.user,
        workspaceId,
        requestId: randomUUID(),
        profile: { name },
      });
      const workspace = randomUUID();
      const cwd = '/work/employees/' + employee.id;
      paths.set(workspace, cwd);
      return async () => {
        const thread = await createChatSession(
          current,
          {
            workspaceId,
            employeeInstanceId: employee.id,
            title: 'queue fixture',
          },
          { executionGeneration: '4.0' },
        );
        return sessionAuthority.open(
          current,
          host,
          {
            vmId: host.vmId,
            personId: host.personId,
            organizationId: host.organizationId,
            workspaceId,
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
    let colleagueWorkspace = f.workspace;
    if (crossWorkspace) {
      colleagueWorkspace = randomUUID();
      await db`insert into allrice_workspaces (id,organization_id,slug,name)
        values (${colleagueWorkspace},${f.org},'colleague','Colleague workspace')`;
      await db`insert into allrice_memberships (organization_id,workspace_id,user_id,role)
        values (${f.org},${colleagueWorkspace},${f.user},'member')`;
    }
    const employeeB = await makeEmployee('Queue B', colleagueWorkspace);
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = await employeeA();
    const b = await employeeB();
    const jobId = randomUUID();
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
    const hostStore = createDEntryAccountHostStore(db);
    return { a, b, login, context, initial, hostStore, jobId };
  }

  const renamedEmployee = 'Queue A renamed';
  async function renameSidebarEmployee(f: Awaited<ReturnType<typeof setup>>) {
    const { a, context, login } = f;
    const before = await getEmployeeInstance(context, a.employeeInstanceId);
    expect(before.revision).toBe(1);
    const route = '../../../web/app/api/v1/employee-instances/[id]/route.ts';
    const { PATCH } = (await import(route)) as {
      PATCH(
        request: Request,
        context: { params: Promise<{ id: string }> },
      ): Promise<Response>;
    };
    webLogin.token = login.token;
    try {
      const response = await PATCH(
        new Request(
          `http://127.0.0.1/api/v1/employee-instances/${a.employeeInstanceId}`,
          {
            method: 'PATCH',
            headers: {
              origin: 'http://127.0.0.1',
              'content-type': 'application/json',
              'x-allrice-expected-session-id': context.sessionId!,
            },
            body: JSON.stringify({
              workspaceId: a.workspaceId,
              expectedRevision: before.revision,
              expectedSource: before.source,
              requestId: randomUUID(),
              profile: { ...before.profile, name: renamedEmployee },
            }),
          },
        ),
        { params: Promise.resolve({ id: a.employeeInstanceId }) },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        instance: {
          id: a.employeeInstanceId,
          revision: 2,
          source: before.source,
          profile: { name: renamedEmployee },
        },
      });
    } finally {
      webLogin.token = undefined;
    }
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

  it('lets the credential writer lock both logins before authorizing Steer files', async ({
    signal: active,
  }) => {
    const { db, storageRoot } = isolated;
    const f = await setup();
    await openModelGate();
    const { organizationId, workspaceId, personId, threadId, nativeSessionId } =
      f.a;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    const enqueue = (requestId: string) =>
      queue.enqueuePrompt(
        f.context,
        f.a,
        {
          requestId,
          input: {
            request: {
              sessionId: nativeSessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text: 'Review this input.' }],
            },
          },
        },
        active,
      );
    const root = await enqueue(randomUUID());
    const claim = (await queue.reserve(f.initial))!;
    const armed = (await queue.arm(f.initial, claim, 'dispatch'))!;
    expect(await queue.accepted(f.initial, armed, acceptance(armed))).toBe(
      true,
    );
    const login = await createSession(personId);
    const issuer = (await authenticateSession(login.token, {
      organizationId,
      workspaceId,
    }))!;
    const requestId = randomUUID();
    const queued = await enqueue(requestId);
    const steer = await queue.beginSteerQueued(
      f.initial,
      issuer,
      queued.id,
      threadId,
    );
    if (steer.kind !== 'armed') throw Error('Missing Steer admission');
    const scopeId = steer.attempt.attemptId;
    const messageId = randomUUID();
    expect(
      await queue.commitSteerQueued(f.initial, queued.id, scopeId, {
        messageId,
        receiptId: messageId,
        cursor: 12,
      }),
    ).toBe(true);
    await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,visibility,execution_spec)
      values (${root.id},${organizationId},${workspaceId},${personId},'running','private','{"generation":"4.0"}')`;

    const beforeAuthorize = deferred();
    let enteredAuthorization = false;
    const writer = db.begin(async (tx) => {
      await beforeAuthorize.promise;
      await tx`set local lock_timeout = '500ms'`;
      await tx`select id from allrice_users where id=${personId} for update`;
      const locked =
        await tx`select id from allrice_sessions where user_id=${personId}
        and id in ${tx([f.context.sessionId!, issuer.sessionId!])}
        order by id for no key update nowait`;
      expect(locked).toHaveLength(2);
      await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${issuer.sessionId!}`;
    });
    void writer.catch(() => {});
    const data = Buffer.from('item,quantity\nsteered,1\n');
    const checksum =
      'sha256:' + createHash('sha256').update(data).digest('hex');
    try {
      await expect(
        publishDEntryVocationalInputs(
          {
            ...f.initial,
            session: f.a,
            taskId: root.id,
            taskClaimId: claim.claimId,
            runId: root.id,
            humanKind: 'adopted-steering',
            scopeId,
            messageId,
            requestId,
            files: [
              { name: 'steered.csv', checksum, data: data.toString('base64') },
            ],
            signal: active,
          },
          new LocalStorageAdapter(storageRoot),
          async (tx, checking, work) => {
            // Give the credential writer the user row before the publisher
            // asks for it. Its NOWAIT login locks expose a reversed order.
            enteredAuthorization = true;
            beforeAuthorize.resolve();
            await writer;
            return withDEntryBusinessAuthority(
              {
                address: f.a,
                host: f.initial,
                source: { kind: 'human', context: f.context },
              },
              checking,
              work,
              (use) => use(tx),
            );
          },
          db,
        ),
      ).rejects.toMatchObject({ code: 'd_entry_vocational_input_unavailable' });
      expect(enteredAuthorization).toBe(true);
      expect(
        await db`select id from allrice_storage_objects where organization_id=${organizationId}
        and workspace_id=${workspaceId} and checksum=${checksum}`,
      ).toEqual([]);
    } finally {
      beforeAuthorize.resolve();
      await writer.catch(() => {});
    }
  });

  it.each([
    ['cloud', 'completed'],
    ['cloud', 'revoked'],
    ['cloud', 'skill_revoked'],
    ['cloud', 'recover'],
    ['browser', 'completed'],
    ['browser', 'prelaunch_failure'],
    ['workspace', 'completed'],
    ['workspace', 'screenshot_stage_quota_failed'],
    ['workspace', 'screenshot_stage_write_failed'],
    ['workspace', 'heartbeat_retry'],
    ['workspace', 'capacity_admission_retry'],
    ['workspace', 'revoked'],
    ...(process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
      ? [
          ['workspace', 'sidebar_login'] as const,
          ['workspace', 'sidebar_login_rename_first'] as const,
          ['workspace', 'sidebar_login_revoked_handoff'] as const,
          ['workspace', 'sidebar_continuation'] as const,
          ['workspace', 'sidebar_continuation_revoked_approval'] as const,
          ['workspace', 'sidebar_live_revoked_approval'] as const,
          ['workspace', 'screenshot_stage_recovery'] as const,
        ]
      : []),
    ['static', 'completed'],
    ['static', 'render_failed'],
    ['static', 'prelaunch_failure'],
    ['static', 'canceled_before_dispatch'],
    ['static', 'revoked_before_dispatch'],
    ['static', 'employee_revoked_before_dispatch'],
    ['static', 'revoked_before_start'],
    ['static', 'revoked_before_start_contended'],
    ['static', 'revoked_before_start_aborted_with_root_locked'],
    ['static', 'start_ack_lost'],
    ['static', 'aborted_replay_with_lease'],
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
    ['export', 'cross_run'],
    ['export', 'legacy_cross_run'],
    ['export', 'native_ingress'],
  ] as const)(
    'dispatches a witnessed A5 %s call without a legacy Job (%s)',
    async (kind, outcome) => {
      const revokeHandoff = outcome === 'sidebar_login_revoked_handoff';
      const renameFirst = outcome === 'sidebar_login_rename_first';
      const revokeOpeningApproval =
        outcome === 'sidebar_continuation_revoked_approval';
      const revokeLiveApproval = outcome === 'sidebar_live_revoked_approval';
      const continuing =
        outcome === 'sidebar_continuation' ||
        revokeOpeningApproval ||
        revokeLiveApproval;
      const sidebarLogin =
        outcome === 'sidebar_login' ||
        renameFirst ||
        revokeHandoff ||
        continuing;
      const live = sidebarLogin || outcome === 'capacity_admission_retry';
      const vars = {
        ALLRICE_BROWSER_CONTROL_ENABLED: '1',
        ALLRICE_CLOUD_RUNNER_ENABLED: '1',
        ALLRICE_RUNTIME_POLICY_ENABLED: '1',
        ALLRICE_EXECUTION_ROOT: isolated.storageRoot,
        ALLRICE_SIDEBAR_BROWSER_ENABLED: live ? '1' : undefined,
        ...(live
          ? {
              ALLRICE_BROWSER_CONTROL_KEY: '73'.repeat(32),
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
        // This root is already bound before first send, as in draft prebuild.
        if (revokeHandoff) await renameSidebarEmployee(f);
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
        if (!sidebarLogin) {
          const targetId = randomUUID();
          const grantId = randomUUID();
          await db`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities)
          values(${targetId},${organizationId},${workspaceId},'test.a5-cloud','cloud_sandbox','A5 fixture','online',${db.json([capability])})`;
          if (isBrowser) {
            await db`insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
              values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,
                ${db.json(BrowserProfileSchema.parse({ version: 1, origins: ['https://example.com'], ...(kind === 'static' ? { network: 'public_https' } : {}) }))},true)`;
          } else {
            await db`insert into allrice_cloud_execution_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
              values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,${db.json(profile)},true)`;
          }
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
          { expectedRevision: 0, capability: 'cloud', enabled: !continuing },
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
          ...(continuing && {
            adapterId: 'native-web',
            loginSessionId: f.context.sessionId!,
            nativeRequestId: requestId,
          }),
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
              ...(outcome === 'native_ingress' && {
                parentObjectId: nilObjectId,
                changeSummary: '首次交付 Word',
              }),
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
          outcome === 'cross_run' ||
          outcome === 'legacy_cross_run' ||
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
              ...(continuing && {
                profile: 'native-web',
                parentSessionId: null,
                nativeInstanceId: f.initial.instanceId,
              }),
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
          if (outcome === 'cross_run' || outcome === 'legacy_cross_run') {
            const controller = new AbortController();
            const begin = db.begin;
            const interrupted = vi
              .spyOn(db, 'begin')
              .mockImplementationOnce((async (...args: unknown[]) => {
                const committed = await Reflect.apply(begin, db, args);
                controller.abort();
                return committed;
              }) as typeof db.begin);
            try {
              await expect(
                executeVocationalCall({ ...call, signal: controller.signal }),
              ).rejects.toMatchObject({ name: 'AbortError' });
            } finally {
              interrupted.mockRestore();
            }
            expect(
              await db`select id from allrice_run_events where run_id=${runId}
              and payload->>'callId'=${call.fact.callId}`,
            ).toHaveLength(1);
            expect(
              await db`select version_id from allrice_workbench_artifacts where run_id=${runId}`,
            ).toEqual([]);

            const publishedCall = {
              ...call,
              fact: { ...call.fact, callId: randomUUID() },
            };
            const publication = await executeVocationalCall(publishedCall);
            expect(publication.outcome).toBe('result');
            const original = JSON.parse(publication.text);
            if (outcome === 'legacy_cross_run')
              await db`delete from allrice_run_events where run_id=${runId}
                and payload @> ${db.json({ source: 'dsh-native-workspace-export-v1', state: 'pending' })}`;
            await db`update allrice_runs set state='succeeded' where id=${runId}`;
            expect(
              await nativeQueue.terminal(
                f.initial,
                armed,
                'succeeded',
                randomUUID(),
              ),
            ).toBe(true);

            const nextRequestId = randomUUID();
            const next = await nativeQueue.enqueuePrompt(
              f.context,
              f.a,
              {
                requestId: nextRequestId,
                input: {
                  request: {
                    sessionId: nativeSessionId,
                    requestId: nextRequestId,
                    mode: 'queue',
                    content: [{ type: 'text', text: '核对原导出。' }],
                  },
                },
              },
              signal,
            );
            const nextArmed = (await nativeQueue.arm(
              f.initial,
              (await nativeQueue.reserve(f.initial))!,
              'dispatch',
            ))!;
            expect(nextArmed.id).toBe(next.id);
            const nextAcceptance = acceptance(nextArmed);
            expect(
              await nativeQueue.accepted(f.initial, nextArmed, nextAcceptance),
            ).toBe(true);
            const nextExecutionId = randomUUID();
            const nextAttemptId = randomUUID();
            const nextHuman = {
              ...human,
              sequence: nextAcceptance.cursor,
              occurrence: {
                ...human.occurrence,
                requestId: nextRequestId,
                messageId: nextAcceptance.messageId,
                turn: 2,
                scopeId: randomUUID(),
              },
            };
            const request = {
              ...call.receipt.request,
              b: next.id,
              executionId: nextExecutionId,
              nativeAttemptId: nextAttemptId,
              nativeCursor: nextAcceptance.cursor,
              turn: 2,
              human: nextHuman,
              contributingRequestIds: [nextRequestId],
            };
            await withDEntryBusinessAuthority(
              { address: f.a, host: f.initial, source },
              signal,
              async (scope, tx) => {
                await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
                values(${next.id},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
                await recordDEntryBusinessRunOrigin(tx, scope, next.id, source);
                const step = {
                  source: 'dsh-native-attempt',
                  sessionId: nativeSessionId,
                  attemptId: nextAttemptId,
                  kind: 'assistant',
                  turn: 2,
                  cursor: nextAcceptance.cursor,
                  vmInstanceId: f.initial.instanceId,
                  leaseEpoch: f.initial.leaseEpoch,
                  contributingRequestIds: [nextRequestId],
                };
                await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
                values(${nextExecutionId},${organizationId},${workspaceId},${next.id},0,'step.started',${tx.json(step)}),
                (${randomUUID()},${organizationId},${workspaceId},${next.id},1,'harness.native',${tx.json({ ...request, managedTools: call.admission.declarations })})`;
              },
            );
            const readbackCall = {
              ...call,
              args:
                outcome === 'legacy_cross_run'
                  ? { ...call.args, fileName: 'retry-renamed.txt' }
                  : call.args,
              admission: {
                ...call.admission,
                account: {
                  ...call.admission.account,
                  execution: { runId: next.id, executionId: nextExecutionId },
                },
                source: {
                  ...call.admission.source,
                  taskId: next.id,
                  taskClaimId: nextArmed.claimId,
                },
              },
              receipt: {
                run: { ...call.receipt.run, runId: next.id },
                request,
              },
              fact: {
                ...call.fact,
                attemptId: nextAttemptId,
                callId: publishedCall.fact.callId,
                human: nextHuman,
                assistantSequence: nextAcceptance.cursor + 2,
                sequence: nextAcceptance.cursor + 3,
                priorUnconfirmedWorkspaceExportCalls: [
                  { turn: 1, callId: publishedCall.fact.callId },
                ],
              },
            };
            const readback = await executeVocationalCall(readbackCall);
            expect(readback.outcome).toBe('result');
            expect(JSON.parse(readback.text)).toMatchObject({
              kind: 'workspace-export-reconciled',
              original,
            });
            expect(
              await db`select id from allrice_deliverable_versions where session_id=${threadId}`,
            ).toEqual([{ id: original.versionId }]);
            const repeat = await executeVocationalCall({
              ...readbackCall,
              fact: {
                ...readbackCall.fact,
                callId: randomUUID(),
                confirmedWorkspaceExportCalls: [
                  { turn: 2, callId: readbackCall.fact.callId },
                ],
              },
            });
            expect(repeat.outcome).toBe('result');
            expect(JSON.parse(repeat.text).versionId).not.toBe(
              original.versionId,
            );
            expect(
              await db`select id from allrice_deliverable_versions where session_id=${threadId}`,
            ).toHaveLength(2);
            return;
          }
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
            version: 1,
          });
          let confirmedExport = call.fact.callId;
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
                confirmedWorkspaceExportCalls: [
                  { turn: call.receipt.request.turn, callId: confirmedExport },
                ],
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
          const slideArgs = {
            format: 'pptx',
            fileName: '季度总结 (完成).pptx',
            content: '# 季度交付\n实际数据 42',
          };
          const warnings = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => {});
          try {
            const unsupported = await executeVocationalCall(
              callTool('workspace.export.create', {
                ...slideArgs,
                parentObjectId: word.objectId,
              }),
            );
            expect(unsupported).toMatchObject({
              outcome: 'rejected',
              code: 'EXPORT_PARENT_UNAVAILABLE',
            });
            expect(warnings).toHaveBeenCalledWith(
              '[person-vm.vocational] failed',
              {
                tool: 'workspace.export.create',
                stage: 'dispatch',
                errorCode: 'EXPORT_PARENT_UNAVAILABLE',
                aborted: false,
              },
            );
            expect(
              await db`select id from allrice_storage_objects where owner_id=${personId} and category='exports'`,
            ).toEqual([{ id: word.objectId }]);
            const writing = deferred();
            const finishWrite = deferred();
            const put = LocalStorageAdapter.prototype.put;
            const write = vi
              .spyOn(LocalStorageAdapter.prototype, 'put')
              .mockImplementationOnce(async function (
                this: LocalStorageAdapter,
                ...args
              ) {
                writing.resolve();
                await finishWrite.promise;
                return put.apply(this, args);
              });
            const slideCall = callTool('workspace.export.create', {
              ...slideArgs,
              parentObjectId: nilObjectId,
              changeSummary: '首次交付汇报',
            });
            const publishing = executeVocationalCall(slideCall);
            try {
              expect(await Promise.race([writing.promise, publishing])).toBe(
                undefined,
              );
              await db.begin(async (tx) => {
                const [blocker] = await tx<{ pid: number }[]>`
                  select pg_backend_pid() pid from allrice_runs
                  where id=${runId} for share`;
                expect(blocker).toBeDefined();
                finishWrite.resolve();
                await vi.waitFor(
                  async () => {
                    await tx`select pg_stat_clear_snapshot()`;
                    const [row] = await tx<{ blocked: boolean }[]>`
                      select exists (select 1 from pg_stat_activity
                        where ${blocker!.pid} = any(pg_blocking_pids(pid))) blocked`;
                    expect(row!.blocked).toBe(true);
                  },
                  { timeout: 1_500 },
                );
              });
              await publishing;
              expect(write).toHaveBeenCalledOnce();
            } finally {
              finishWrite.resolve();
              await publishing.catch(() => {});
              write.mockRestore();
            }
            const slide = await publishing;
            expect(slide.outcome).toBe('result');
            confirmedExport = slideCall.fact.callId;
            const presentation = JSON.parse(slide.text);
            expect(presentation).toMatchObject({
              fileName: slideArgs.fileName,
              downloadUrl: expect.stringContaining('%28'),
              version: 1,
            });

            const sheet = await executeVocationalCall(
              callTool('workspace.export.create', {
                format: 'xlsx',
                fileName: '季度数据.xlsx',
                content: JSON.stringify([{ period: '季度数据', count: 42 }]),
                parentObjectId: nilObjectId,
                changeSummary: '首次交付表格',
              }),
            );
            expect(sheet.outcome).toBe('result');
            const workbook = JSON.parse(sheet.text);
            expect(workbook).toMatchObject({
              version: 1,
              fileName: '季度数据.xlsx',
            });

            const revise = (parentObjectId: string) =>
              callTool('workspace.export.create', {
                ...args,
                parentObjectId,
                content: '43',
                changeSummary: '修订数据',
              });
            const revisionCall = revise(word.objectId);
            const revised = await executeVocationalCall(revisionCall);
            expect(revised.outcome).toBe('result');
            expect(JSON.parse(revised.text)).toMatchObject({ version: 2 });
            confirmedExport = revisionCall.fact.callId;
            await expect(
              executeVocationalCall(revise(word.objectId)),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              code: 'EXPORT_PARENT_STALE',
            });
            await expect(
              executeVocationalCall(revise(randomUUID())),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              code: 'EXPORT_PARENT_UNAVAILABLE',
            });
            expect(
              await db`
              select version,parent_version_id,change_summary from allrice_deliverable_versions
              where session_id=${threadId} and series_id=(
                select series_id from allrice_deliverable_versions where id=${word.versionId}
              ) order by version
            `,
            ).toEqual([
              {
                version: 1,
                parent_version_id: null,
                change_summary: '首次交付 Word',
              },
              {
                version: 2,
                parent_version_id: word.versionId,
                change_summary: '修订数据',
              },
            ]);
            const originalBegin = db.begin;
            const afterStaging = (
              replace: (args: unknown[]) => Promise<unknown>,
            ) => {
              let staged = false;
              const put = LocalStorageAdapter.prototype.put;
              const storageWrite = vi
                .spyOn(LocalStorageAdapter.prototype, 'put')
                .mockImplementationOnce(async function (
                  this: LocalStorageAdapter,
                  ...args
                ) {
                  await put.apply(this, args);
                  staged = true;
                });
              const transaction = vi.spyOn(db, 'begin').mockImplementation(((
                ...args: unknown[]
              ) => {
                if (!staged) return Reflect.apply(originalBegin, db, args);
                staged = false;
                return replace(args);
              }) as typeof db.begin);
              return { storageWrite, transaction };
            };

            const finalCheck = deferred();
            const releaseCheck = deferred();
            const cancelled = new AbortController();
            const cancellation = afterStaging((args) => {
              const callback = args.pop() as (
                tx: Parameters<Parameters<typeof db.begin>[1]>[0],
              ) => Promise<unknown>;
              return Reflect.apply(originalBegin, db, [
                ...args,
                (tx: Parameters<typeof callback>[0]) =>
                  callback(
                    new Proxy(tx, {
                      apply(target, receiver, values) {
                        const query = Reflect.apply(target, receiver, values);
                        const fragments = values[0];
                        if (
                          !Array.isArray(fragments) ||
                          !fragments
                            .join('?')
                            .includes('::timestamptz>clock_timestamp()') ||
                          !fragments[0].startsWith('select 1')
                        )
                          return query;
                        return (async () => {
                          const rows = await query;
                          finalCheck.resolve();
                          await releaseCheck.promise;
                          return rows;
                        })();
                      },
                    }),
                  ),
              ]);
            });
            const interrupted = executeVocationalCall({
              ...callTool('workspace.export.create', {
                ...slideArgs,
                fileName: 'cancel-at-authority.pptx',
              }),
              signal: cancelled.signal,
            });
            // Capture early rejection as well if the final SQL is never reached.
            try {
              expect(
                await Promise.race([finalCheck.promise, interrupted]),
              ).toBeUndefined();
              cancelled.abort();
              releaseCheck.resolve();
              await expect(interrupted).rejects.toMatchObject({
                name: 'AbortError',
              });
              expect(
                await db`select id from allrice_deliverable_versions
                where session_id=${f.a.threadId} and file_name='cancel-at-authority.pptx'`,
              ).toHaveLength(0);
            } finally {
              cancelled.abort();
              releaseCheck.resolve();
              await interrupted.catch(() => {});
              cancellation.transaction.mockRestore();
              cancellation.storageWrite.mockRestore();
            }

            let previousVersionId: string | undefined;
            for (const lostReceipt of [false, true]) {
              const originalArgs = {
                ...slideArgs,
                fileName: lostReceipt
                  ? 'receipt-later.pptx'
                  : 'receipt-now.pptx',
                parentObjectId: nilObjectId,
                changeSummary: '首次发布待核对成果',
              };
              const original = callTool(
                'workspace.export.create',
                originalArgs,
              );
              const lost = afterStaging(async (args) => {
                await Reflect.apply(originalBegin, db, args);
                if (lostReceipt) {
                  // The publication committed. Make the automatic read miss
                  // its deadline too, then recover the private witness from a new call.
                  lost.transaction.mockRejectedValueOnce(
                    Object.assign(Error('receipt read offline'), {
                      code: 'CONNECTION_CLOSED',
                    }),
                  );
                }
                throw Object.assign(Error('COMMIT response lost'), {
                  code: 'CONNECTION_CLOSED',
                });
              });
              try {
                const outcome = await executeVocationalCall(original);
                const readbackCall = callTool(
                  'workspace.export.create',
                  originalArgs,
                );
                if (lostReceipt) {
                  expect(outcome).toMatchObject({
                    outcome: 'unknown',
                    text: expect.stringContaining('成果和任务记录'),
                  });
                  const recovered = await executeVocationalCall(readbackCall);
                  expect(recovered.outcome).toBe('result');
                  await expect(
                    executeVocationalCall(original),
                  ).resolves.toEqual(recovered);
                } else {
                  expect(outcome.outcome).toBe('result');
                  // The Host returned a result, but the native journal has no
                  // successful receipt yet. A new call must recover it.
                  await expect(
                    executeVocationalCall(readbackCall),
                  ).resolves.toEqual(outcome);
                  await expect(
                    executeVocationalCall(original),
                  ).resolves.toEqual(outcome);
                }
                const recovered = await executeVocationalCall(original);
                await expect(
                  executeVocationalCall(
                    callTool('workspace.export.create', {
                      ...originalArgs,
                      receipt: `sha256:${'0'.repeat(64)}`,
                    }),
                  ),
                ).resolves.toMatchObject({
                  outcome: 'rejected',
                  code: 'EXPORT_RECEIPT_NOT_ACCEPTED',
                });
                expect(lost.storageWrite).toHaveBeenCalledOnce();
                expect(
                  await db`select id from allrice_deliverable_versions
                  where session_id=${f.a.threadId} and file_name=${originalArgs.fileName}`,
                ).toEqual([{ id: JSON.parse(recovered.text).versionId }]);
                confirmedExport = readbackCall.fact.callId;
                previousVersionId = JSON.parse(recovered.text).versionId;
              } finally {
                lost.transaction.mockRestore();
                lost.storageWrite.mockRestore();
              }
            }
            const sameContent = await executeVocationalCall(
              callTool('workspace.export.create', {
                ...slideArgs,
                fileName: 'receipt-later.pptx',
                parentObjectId: nilObjectId,
                changeSummary: '首次发布待核对成果',
              }),
            );
            expect(sameContent.outcome).toBe('result');
            const sameContentId = JSON.parse(sameContent.text).versionId;
            expect(sameContentId).not.toBe(previousVersionId);
            expect(
              await db`select id from allrice_deliverable_versions
              where session_id=${f.a.threadId}
                and id in ${db([previousVersionId!, sameContentId])}`,
            ).toHaveLength(2);
            for (const [objectId, file, text] of [
              [word.objectId, 'word/document.xml', '42'],
              [presentation.objectId, 'ppt/slides/slide1.xml', '季度交付'],
              [workbook.objectId, 'xl/sharedStrings.xml', '季度数据'],
            ]) {
              const [stored] = await db<
                { object_key: string; state: string }[]
              >`
                select object_key,state from allrice_storage_objects where id=${objectId}
              `;
              expect(stored?.state).toBe('ready');
              const files = unzipSync(
                await readFile(join(isolated.storageRoot, stored!.object_key)),
              );
              expect(Buffer.from(files[file]!).toString()).toContain(text);
            }
            // All six reads use the same witnessed turn and new tool-call IDs.
            for (const includeStructure of [undefined, true]) {
              for (const [kind, objectId, marker, label] of [
                ['docx', word.objectId, '42', /^正文段落 /],
                ['xlsx', workbook.objectId, '季度数据', /!A/],
                ['pptx', presentation.objectId, '季度交付', /^幻灯片 /],
              ] as const) {
                const read = await executeVocationalCall(
                  documentCall({
                    objectId,
                    pages: [1],
                    ...(includeStructure && { includeStructure }),
                  }),
                );
                expect(read.outcome).toBe('result');
                const parsed = JSON.parse(read.text);
                expect(parsed).toMatchObject({
                  source: { objectId },
                  kind,
                  text: expect.stringContaining(marker),
                  warnings: expect.arrayContaining([
                    expect.stringContaining('已忽略仅适用于 PDF 的 pages 参数'),
                    expect.stringContaining('includeStructure=true'),
                    expect.stringContaining('本次未执行分页渲染检查'),
                  ]),
                });
                if (includeStructure)
                  expect(parsed.units[0].label).toMatch(label);
              }
            }
            expect(warnings).not.toHaveBeenCalledWith(
              '[person-vm.vocational] failed',
              expect.objectContaining({
                tool: 'workspace.export.create',
                errorCode: 'UNKNOWN',
              }),
            );
          } finally {
            warnings.mockRestore();
          }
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
          for (const format of ['docx', 'xlsx', 'pptx']) {
            await expect(
              executeVocationalCall(
                callTool('workspace.skill.read', {
                  skill: format,
                  path: `references/${format}.md`,
                }),
              ),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              code: 'TOOL_SKILL_NOT_AVAILABLE',
              text: expect.stringContaining(
                '原生 skill 加载 office，正文包含 Word、Excel 和 PowerPoint 对应的 docx、xlsx、pptx 指南',
              ),
              skillSource: {
                name: 'office',
                revision: expect.stringMatching(/^sha256:/u),
              },
            });
          }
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
          const plain = await executeVocationalCall(
            callTool('workspace.export.create', {
              format: 'text',
              fileName: 'non-paginated.txt',
              content: '普通文本',
            }),
          );
          expect(plain.outcome).toBe('result');
          const longWord = await wordFixture(
            '中文开头' + '文'.repeat(22_000) + '末尾标记',
          );
          const pdfBytes = await readFile(
            new URL(
              '../../../../tests/fixtures/pdf/02-ruled-invoice-table.pdf',
              import.meta.url,
            ),
          );
          const [longInput, pdfInput] = await publishDEntryVocationalInputs(
            {
              ...f.initial,
              session: f.a,
              taskId: queued.id,
              taskClaimId: reserved.claimId,
              runId,
              humanKind: 'ordinary-human-message',
              scopeId: armed.attempt!.attemptId,
              messageId: accepted.messageId,
              requestId,
              signal,
              files: (
                [
                  ['long-review.docx', longWord],
                  ['review.pdf', pdfBytes],
                ] as const
              ).map(([name, bytes]) => ({
                name,
                checksum:
                  'sha256:' + createHash('sha256').update(bytes).digest('hex'),
                data: bytes.toString('base64'),
              })),
            },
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
          for (const includeStructure of [undefined, true]) {
            const read = await executeVocationalCall(
              documentCall({
                objectId: longInput!.objectId,
                pages: [1],
                ...(includeStructure && { includeStructure }),
              }),
            );
            expect(read.outcome).toBe('result');
            expect(Buffer.byteLength(read.text)).toBeLessThanOrEqual(128_000);
            expect(read.text).not.toContain('末尾标记');
            expect(JSON.parse(read.text)).toMatchObject({
              kind: 'docx',
              source: {
                objectId: longInput!.objectId,
                checksum: longInput!.checksum,
              },
              text: expect.stringContaining('中文开头'),
              truncated: true,
              units: [
                expect.objectContaining({
                  label: includeStructure ? '正文段落 1' : '正文',
                  text: expect.stringContaining('中文开头'),
                }),
              ],
              warnings: expect.arrayContaining([
                expect.stringContaining('已忽略仅适用于 PDF 的 pages 参数'),
                expect.stringContaining('达到传输字节上限'),
              ]),
            });
          }
          await expect(
            executeVocationalCall(
              documentCall({ objectId: pdfInput!.objectId, pages: [999] }),
            ),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            code: 'PDF_PAGE_OUT_OF_RANGE',
            fields: ['pages'],
          });
          const [wordRow] = await db<
            { object_key: string; checksum: string }[]
          >`
            select object_key,checksum from allrice_storage_objects where id=${word.objectId}
          `;
          const wordBytes = await readFile(
            join(isolated.storageRoot, wordRow!.object_key),
          );
          const unselectedWord = async (
            context: typeof f.context,
            workspaceId: string,
            threadId: string,
          ) => {
            const { object } = await createStorageMetadata(context, {
              id: randomUUID(),
              workspaceId,
              category: 'uploads',
              mediaType: officeMediaTypes.docx,
              sizeBytes: wordBytes.length,
              checksum: wordRow!.checksum,
              visibility: 'private',
              immutable: true,
              retentionUntil: null,
            });
            await storage.put(
              object,
              new Blob([new Uint8Array(wordBytes)]).stream(),
            );
            await markStorageReady(context, object.id);
            await db`insert into allrice_file_references(organization_id,workspace_id,session_id,owner_id,object_id,file_name)
              values(${context.organizationId},${workspaceId},${threadId},${context.actor.id},${object.id},'unselected.docx')`;
            return object.id;
          };
          const unselected = await unselectedWord(
            f.context,
            workspaceId,
            threadId,
          );
          const other = await createRunAuthorityFixture(db, {
            configure: false,
          });
          const otherLogin = await createSession(other.user);
          const otherContext = await authenticateSession(otherLogin.token, {
            organizationId: other.org,
            workspaceId: other.workspace,
          });
          if (!otherContext) throw Error('fixture_login');
          const foreign = await unselectedWord(
            otherContext,
            other.workspace,
            other.session,
          );
          const storageRead = LocalStorageAdapter.prototype.get;
          const readStorage = vi.spyOn(LocalStorageAdapter.prototype, 'get');
          try {
            for (const pages of [
              [],
              [0],
              [-1],
              [1.5],
              ['1'],
              Array(11).fill(1),
            ]) {
              await expect(
                executeVocationalCall(
                  documentCall({ objectId: word.objectId, pages }),
                ),
              ).resolves.toMatchObject({
                outcome: 'rejected',
                code: 'TOOL_INPUT_INVALID',
                fields: ['pages'],
              });
            }
            await expect(
              executeVocationalCall(
                documentCall({
                  objectId: JSON.parse(plain.text).objectId,
                  pages: [1],
                }),
              ),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              code: 'TOOL_INPUT_INVALID',
              fields: ['pages'],
              text: expect.stringContaining('请省略 pages'),
            });
            for (const objectId of [randomUUID(), unselected, foreign]) {
              await expect(
                executeVocationalCall(documentCall({ objectId, pages: [1] })),
              ).rejects.toMatchObject({ code: 'cloud_input_not_authorized' });
            }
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

            const changedBytes = new Uint8Array(wordBytes);
            changedBytes[0] = changedBytes[0]! ^ 1;
            readStorage.mockResolvedValueOnce(
              new Blob([changedBytes]).stream(),
            );
            await expect(
              executeVocationalCall(
                documentCall({ objectId: word.objectId, pages: [1] }),
              ),
            ).rejects.toMatchObject({ code: 'content_changed' });

            const realBegin = db.begin;
            const recheck = vi.spyOn(db, 'begin');
            readStorage.mockImplementationOnce(async function (
              this: LocalStorageAdapter,
              ...args
            ) {
              const stream = await storageRead.apply(this, args);
              // Immutable rows cannot change in this schema. Alter only the
              // second receipt after real authorization to test the fence.
              recheck.mockImplementationOnce((async (...options: unknown[]) => {
                const current = (await Reflect.apply(
                  realBegin,
                  db,
                  options,
                )) as Awaited<
                  ReturnType<typeof readDEntryVocationalDocumentFile>
                >;
                expect(current.object).toMatchObject({
                  id: word.objectId,
                  checksum: wordRow!.checksum,
                });
                return {
                  ...current,
                  object: {
                    ...current.object,
                    checksum: `sha256:${'f'.repeat(64)}`,
                  },
                };
              }) as typeof db.begin);
              return stream;
            });
            try {
              await expect(
                executeVocationalCall(
                  documentCall({ objectId: word.objectId, pages: [1] }),
                ),
              ).rejects.toMatchObject({ code: 'TOOL_SOURCE_CHANGED' });
            } finally {
              recheck.mockRestore();
            }

            // Expire the exact source after the first authorization and before
            // the already-open storage stream supplies its verified bytes.
            readStorage.mockImplementationOnce(async function (
              this: LocalStorageAdapter,
              ...args
            ) {
              const stream = await storageRead.apply(this, args);
              await db`update allrice_storage_objects set retention_until=clock_timestamp()
                where id=${word.objectId}`;
              return stream;
            });
            try {
              await expect(
                executeVocationalCall(
                  documentCall({ objectId: word.objectId, pages: [1] }),
                ),
              ).rejects.toMatchObject({ code: 'cloud_input_not_authorized' });
              expect(readStorage).toHaveBeenCalledTimes(4);
            } finally {
              await db`update allrice_storage_objects set retention_until=null where id=${word.objectId}`;
            }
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
          await expect(executeVocationalCall(call)).resolves.toEqual(flushed);
          await expect(
            executeVocationalCall({
              ...call,
              args: {
                ...call.args,
                content: 'different arguments for the same native call',
              },
            }),
          ).rejects.toThrow('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');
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
            ...f.initial,
            session: f.a,
            taskId: queued.id,
            taskClaimId: reserved.claimId,
            runId,
            humanKind: 'ordinary-human-message' as const,
            scopeId: armed.attempt!.attemptId,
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
        ) => {
          const transactionWork = (
            transaction: Parameters<typeof assertDEntryAccountHostWriter>[0],
          ) =>
            prepareDEntryVocationalBackend(
              {
                ...attempt,
                transaction,
                workerId,
                storageRoot: isolated.storageRoot,
              },
              { db, ...options },
            );
          // Match production admission while the open workspace heartbeat
          // can own Root. Never retry physical browser dispatch here.
          return sidebarLogin || outcome === 'screenshot_stage_recovery'
            ? withRetryableTransaction(db, transactionWork, {
                site: 'test_d_entry_browser_admission',
                signal,
                ...dEntryBrowserAdmissionRetry,
              })
            : db.begin(transactionWork);
        };
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lAEAAAAASUVORK5CYII=',
          'base64',
        );
        if (kind === 'static') {
          const rootContendedStart =
            outcome === 'revoked_before_start_aborted_with_root_locked';
          const contendedStart =
            outcome === 'revoked_before_start_contended' || rootContendedStart;
          const revokedStart =
            outcome === 'revoked_before_start' || contendedStart;
          if (
            outcome === 'canceled_before_dispatch' ||
            outcome === 'revoked_before_dispatch' ||
            outcome === 'employee_revoked_before_dispatch' ||
            revokedStart ||
            outcome === 'start_ack_lost' ||
            outcome === 'aborted_replay_with_lease'
          ) {
            const created = await db.begin((transaction) =>
              createDEntryBrowserRun(
                { ...authority, transaction, workerId },
                db,
              ),
            );
            const { attempt, task, execution } = created.snapshot.binding;
            const backend = new CloudRunnerBackend();
            const launch = vi
              .spyOn(backend, 'executeStaticBrowser')
              .mockRejectedValue(Error('Verifier launched unexpectedly'));
            const start = created.ledger.startOperation;
            if (outcome === 'start_ack_lost') {
              const lost = Error('Start acknowledgment lost after commit');
              const releaseRoot = deferred();
              const abortAfterStart = new AbortController();
              const site = 'd-entry-browser-cancel-before-start:55P03:retrying';
              const before = transactionRetryCounts()[site] ?? 0;
              let holdRoot: Promise<void> | undefined;
              vi.spyOn(created.ledger, 'startOperation').mockImplementationOnce(
                async (receipt) => {
                  expect(await start(receipt)).toMatchObject({
                    mayExecute: true,
                  });
                  const rootLocked = deferred();
                  holdRoot = db.begin(async (tx) => {
                    expect(
                      await tx`select root_run_id from allrice_runtime_roots
                        where root_run_id=${task.rootRunId} for update`,
                    ).toHaveLength(1);
                    rootLocked.resolve();
                    await releaseRoot.promise;
                  });
                  await Promise.race([rootLocked.promise, holdRoot]);
                  throw lost;
                },
              );
              const verification = verifyDEntryStaticBrowser(
                created,
                storage,
                AbortSignal.any([signal, abortAfterStart.signal]),
                db,
                backend,
              );
              void verification.catch(() => {});
              try {
                await expect
                  .poll(() => transactionRetryCounts()[site] ?? 0, {
                    timeout: 5000,
                  })
                  .toBeGreaterThan(before);
                abortAfterStart.abort();
              } finally {
                releaseRoot.resolve();
                await holdRoot;
              }
              await expect(verification).rejects.toBe(lost);
              expect(launch).not.toHaveBeenCalled();
              await expect(
                created.ledger.readOperation(task.scope, attempt.operationId),
              ).resolves.toMatchObject({ status: 'cancel_requested' });
              expect(
                await db`select payload->>'kind' as kind
                  from allrice_runtime_operation_receipts
                  where operation_id=${attempt.operationId}`,
              ).toEqual([{ kind: 'execution_preflight' }]);
              expect(
                await db`select state,stopped_at from allrice_browser_workspaces
                  where id=${created.workspaceId}`,
              ).toEqual([{ state: 'starting', stopped_at: null }]);
              return;
            }
            if (outcome === 'aborted_replay_with_lease') {
              const lease = await created.ledger.dispatch({
                scope: task.scope,
                operationId: attempt.operationId,
                leaseOwner: workerId,
                leaseMs: 15_000,
              });
              const canceled = Error('Duplicate verifier caller canceled');
              await expect(
                verifyDEntryStaticBrowser(
                  created,
                  storage,
                  AbortSignal.abort(canceled),
                  db,
                  backend,
                ),
              ).rejects.toBe(canceled);
              expect(launch).not.toHaveBeenCalled();
              await expect(
                created.ledger.startOperation({
                  scope: task.scope,
                  operationId: attempt.operationId,
                  attempt,
                  leaseToken: lease.leaseToken,
                  receiptId: randomUUID(),
                }),
              ).resolves.toMatchObject({ mayExecute: true });
              return;
            }
            const cancel = () =>
              created.ledger.cancelDEntryOperation(
                task.scope,
                attempt.operationId,
                randomUUID(),
              );
            const releaseLock = deferred();
            let holdLock: Promise<void> | undefined;
            const abortStart = new AbortController();
            const originalCancel = created.ledger.cancelDEntryOperation;
            const cancelAfterAbortedStart = rootContendedStart
              ? vi
                  .spyOn(created.ledger, 'cancelDEntryOperation')
                  .mockImplementation((...args) => {
                    if (abortStart.signal.aborted && !args[3])
                      throw Error(
                        'Cancel tried to acquire Root outside the cleanup transaction',
                      );
                    return originalCancel(...args);
                  })
              : undefined;
            const exhausted =
              'd-entry-browser-cancel-before-start:55P03:exhausted';
            const previousExhaustions =
              transactionRetryCounts()[exhausted] ?? 0;
            if (outcome !== 'canceled_before_dispatch') {
              if (outcome === 'revoked_before_dispatch') {
                await revokeBrowserControlGrant(
                  f.context,
                  execution.grantId,
                  db,
                );
                expect(
                  await db`select state from allrice_browser_workspaces where id=${created.workspaceId}`,
                ).toEqual([{ state: 'close_pending' }]);
              } else if (revokedStart) {
                vi.spyOn(
                  created.ledger,
                  'startOperation',
                ).mockImplementationOnce(async (receipt) => {
                  expect(
                    await created.ledger.readOperation(
                      task.scope,
                      attempt.operationId,
                    ),
                  ).toMatchObject({ status: 'dispatched' });
                  await revokeBrowserControlGrant(
                    f.context,
                    execution.grantId,
                    db,
                  );
                  if (rootContendedStart) {
                    try {
                      return await start(receipt);
                    } catch (error) {
                      const rootLocked = deferred();
                      holdLock = db.begin(async (tx) => {
                        expect(
                          await tx`select root_run_id from allrice_runtime_roots
                            where root_run_id=${task.rootRunId} for update`,
                        ).toHaveLength(1);
                        rootLocked.resolve();
                        await releaseLock.promise;
                      });
                      await Promise.race([rootLocked.promise, holdLock]);
                      abortStart.abort();
                      throw error;
                    }
                  }
                  if (contendedStart) {
                    const workspaceLocked = deferred();
                    holdLock = db.begin(async (tx) => {
                      expect(
                        await tx`select id from allrice_browser_workspaces
                          where id=${created.workspaceId} for update`,
                      ).toHaveLength(1);
                      workspaceLocked.resolve();
                      await releaseLock.promise;
                    });
                    await Promise.race([workspaceLocked.promise, holdLock]);
                  }
                  return start(receipt);
                });
              } else {
                await db`update allrice_employee_assignments set active=false
                  where id=(select assignment_id from allrice_employee_instances
                    where id=${f.a.employeeInstanceId})`;
              }
              try {
                await expect(
                  verifyDEntryStaticBrowser(
                    created,
                    storage,
                    AbortSignal.any([signal, abortStart.signal]),
                    db,
                    backend,
                  ),
                ).rejects.toMatchObject({
                  code:
                    outcome === 'revoked_before_dispatch' || revokedStart
                      ? 'browser_authority_unavailable'
                      : 'authorization_denied',
                });
                if (contendedStart) {
                  expect(transactionRetryCounts()[exhausted]).toBe(
                    previousExhaustions + 1,
                  );
                  await expect(
                    hasUnfinishedDEntryHostToolOperations(f.initial, db),
                  ).resolves.toBe(true);
                }
              } finally {
                releaseLock.resolve();
                await holdLock;
                cancelAfterAbortedStart?.mockRestore();
              }
              if (contendedStart) {
                await recoverDEntryBrowserStartCancellations(db);
                await recoverDEntryBrowserStartCancellations(db);
              }
              expect(launch).not.toHaveBeenCalled();
              await expect(
                created.ledger.readOperation(task.scope, attempt.operationId),
              ).resolves.toMatchObject({ status: 'canceled' });
            } else {
              await expect(cancel()).resolves.toMatchObject({
                status: 'canceled',
              });
            }
            await expect(cancel()).resolves.toMatchObject({
              status: 'canceled',
            });
            const receipts =
              await db`select v.state,v.container_id,v.execution_failure,v.completed_at,
                r.receipt_id,r.payload->'evidence' as evidence
                from allrice_static_browser_verifications v
                join allrice_runtime_operation_receipts r on r.operation_id=v.id
                where v.id=${attempt.operationId}`;
            expect(receipts).toHaveLength(1);
            const receipt = receipts[0]!;
            expect(receipt).toMatchObject({
              state: 'failed',
              container_id: null,
              completed_at: expect.any(Date),
              execution_failure: {
                source: 'd-entry-a5',
                verificationId: attempt.operationId,
                attemptId: attempt.attemptId,
                receiptId: receipt.receipt_id,
                receiptDigest: runtimePolicyDigest(receipt.evidence),
                reason: 'canceled',
                physicalState: 'not_started',
                physicalStopConfirmed: false,
                containerId: null,
              },
              evidence: { output: { notExecuted: true } },
            });
            expect(
              await db`select w.state,w.stopped_at,t.status from allrice_browser_workspaces w
                join allrice_managed_browser_tasks t on t.id=w.task_id
                where w.id=${created.workspaceId}`,
            ).toEqual([
              {
                state: 'closed',
                stopped_at: expect.any(Date),
                status: 'canceled',
              },
            ]);
            await expect(
              hasUnfinishedDEntryHostToolOperations(f.initial, db),
            ).resolves.toBe(false);
            if (revokedStart)
              expect(
                await db`select r.settled_amount::int as settled_amount
                  from allrice_runtime_reservations r
                  where r.operation_id=${attempt.operationId} and r.metric='tool_calls'`,
              ).toEqual([{ settled_amount: 0 }]);
            return;
          }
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
        if (sidebarLogin) {
          const selection = {
            workspaceId,
            threadId,
            employeeInstanceId: f.a.employeeInstanceId,
          };
          const firstIdentity = await requireDEntryNativeIdentity(
            f.context,
            selection,
          );
          expect(
            await readDEntrySidebarBrowserStatus(
              firstIdentity,
              f.context.sessionId!,
              db,
            ),
          ).toMatchObject({ availability: 'unavailable' });
          const report = {
            workerId,
            compute: { available: false, profile: null, reason: null },
          };
          const browserProfile = BrowserProfileSchema.parse({
            version: 1,
            origins: ['https://example.com'],
            allowHumanCredentials: true,
          });
          try {
            await recordManagedCloudEnvironment(
              {
                ...report,
                browser: { available: false, profile: null, reason: null },
              },
              db,
            );
            expect(
              await readDEntrySidebarBrowserStatus(
                firstIdentity,
                f.context.sessionId!,
                db,
              ),
            ).toMatchObject({ availability: 'unavailable' });
            const onlineTargets = await db`update allrice_execution_targets
              set state='online',
                metadata=metadata || jsonb_build_object('browserProfile',${db.json(browserProfile)}::jsonb)
              where organization_id=${organizationId} and workspace_id=${workspaceId}
                and target_key='allrice.cloud.browser'
              returning id`;
            expect(onlineTargets).toHaveLength(1);
            expect(
              await readDEntrySidebarBrowserStatus(
                firstIdentity,
                f.context.sessionId!,
                db,
              ),
            ).toMatchObject({ availability: 'unavailable' });
            await recordManagedCloudEnvironment(
              {
                ...report,
                browser: {
                  available: true,
                  profile: browserProfile,
                  reason: null,
                },
              },
              db,
            );
          } finally {
            await db`delete from allrice_runtime_metadata
              where key=${`managed-cloud-environments:${workerId}`}`;
          }
          const [grant] = await db<{ target_id: string }[]>`
            select target_id from allrice_browser_control_grants
            where organization_id=${organizationId} and workspace_id=${workspaceId}
              and owner_id=${personId} and enabled and revoked_at is null`;
          if (!grant)
            throw Error('Missing browser grant after health publication');
          const targetId = grant.target_id;
          expect(
            await readDEntrySidebarBrowserStatus(
              firstIdentity,
              f.context.sessionId!,
              db,
            ),
          ).toMatchObject({ availability: 'available' });
          const browser = await chromium.launch({ chromiumSandbox: true });
          const context = await browser.newContext({
            viewport: { width: 960, height: 540 },
            serviceWorkers: 'block',
          });
          const password = 'synthetic-private-319';
          let authorizedPosts = 0;
          const gateway = createSidebarBrowserWorkerSocket();
          const sidebarRoute =
            '../../../web/app/api/v1/d-entry/sidebar-browser/route.ts';
          const { GET: readDirect, HEAD: authorizePortal } = (await import(
            sidebarRoute
          )) as {
            GET(request: Request): Promise<Response>;
            HEAD(request: Request): Response;
          };
          const server = createServer((request, response) => {
            const host = request.headers.host!;
            const result = authorizePortal(
              new Request(`http://${host}${request.url}`, {
                method: 'HEAD',
                headers: { host, cookie: request.headers.cookie ?? '' },
              }),
            );
            response
              .writeHead(result.status, Object.fromEntries(result.headers))
              .end();
          });
          let web: ReturnType<typeof createSidebarBrowserGateway> | undefined;
          server.on('upgrade', (request, socket, head) => {
            const transport = gateway.matches(request) ? gateway : web;
            if (transport) void transport.upgrade(request, socket, head);
            else socket.destroy();
          });
          const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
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
            } else if (
              continuing &&
              new URL(request.url()).pathname === '/public'
            ) {
              await route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: '<title>Public archive</title><article>Public results</article>',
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
          let queuedStartEntered = false;
          const releaseQueuedStart = deferred();
          async function prepareOtherEmployee() {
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
            const createOpening = dEntryBrowserRuns.createDEntryBrowserRun;
            const observeStart = revokeHandoff
              ? vi
                  .spyOn(dEntryBrowserRuns, 'createDEntryBrowserRun')
                  .mockImplementation(async (...args) => {
                    const opening = await createOpening(...args);
                    const start = opening.ledger.startOperation;
                    vi.spyOn(
                      opening.ledger,
                      'startOperation',
                    ).mockImplementationOnce(async (receipt) => {
                      queuedStartEntered = true;
                      await releaseQueuedStart.promise;
                      return start(receipt);
                    });
                    return opening;
                  })
              : undefined;
            try {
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
              return { runId, start };
            } finally {
              observeStart?.mockRestore();
            }
          }
          let beforeInputClear: (() => Promise<void>) | undefined;
          const closingPhysical = deferred();
          const releasePhysical = deferred();
          const journalOwner = {
            ...f.initial,
            vmInstanceId: f.initial.instanceId,
            workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
            employeeRelease,
          };
          const publishTerminal = async (
            id: string,
            turn: number,
            reason: 'completed' | 'error' = 'completed',
          ) => {
            const { candidates } = await listDEntryNativeRunCandidates(
              journalOwner,
              undefined,
              64,
              undefined,
              db,
            );
            const candidate = candidates.find(({ runId }) => runId === id);
            if (!candidate) throw Error('Missing browser test Run');
            return publishDEntryNativeRunTerminal(
              candidate,
              {
                sessionId: nativeSessionId,
                turn,
                sequence: candidate.attempt.cursor + 100,
                reason,
                occurredAt: new Date().toISOString(),
              },
              signal,
              { owner: journalOwner },
              db,
            );
          };
          const cleanUpSidebarScenario = async (scenarioFailure: unknown) => {
            releaseQueuedStart.resolve();
            releasePhysical.resolve();
            const cleanup = await Promise.allSettled([
              web?.close(),
              gateway.close(),
              server.listening
                ? new Promise<void>((resolve, reject) =>
                    server.close((error) =>
                      error ? reject(error) : resolve(),
                    ),
                  )
                : undefined,
              stopDEntryBrowserWorkspaces(),
            ]);
            await Promise.allSettled([opened, queuedResult]);
            cleanup.push(
              ...(await Promise.allSettled([
                queuedBrowser?.close(),
                browser.close(),
              ])),
            );
            if (previousWorkerUrl === undefined)
              delete process.env.ALLRICE_WORKER_INTERNAL_URL;
            else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
            const cleanupErrors = cleanup.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            );
            if (cleanupErrors.length)
              throw new AggregateError(
                scenarioFailure === undefined
                  ? cleanupErrors
                  : [scenarioFailure, ...cleanupErrors],
                'Sidebar browser integration cleanup failed',
              );
          };
          let scenarioFailure: unknown;
          try {
            const start = await prepare(authority, {
              browser: async (options) => {
                options.onStarting?.();
                const driver = await attachControlledContext(
                  context,
                  browser,
                  options,
                  async () => {},
                );
                return {
                  ...driver,
                  async clearInput() {
                    await beforeInputClear?.();
                    await driver.clearInput();
                  },
                  async close() {
                    if (continuing) {
                      closingPhysical.resolve();
                      await releasePhysical.promise;
                    }
                    await driver.close();
                  },
                };
              },
            });
            opened = start();
            void opened.catch(() => {});
            const openingApproval = continuing
              ? await vi.waitFor(
                  async () => {
                    const [approval] = await db<{ runtime_request: unknown }[]>`
                    select a.runtime_request from allrice_approval_requests a
                    join allrice_runtime_operations o on o.id=a.resource_id
                    where o.run_id=${runId} and a.resource_type='runtime_operation'
                      and a.status='pending'`;
                    expect(approval).toBeDefined();
                    return RuntimeActionApprovalRequestSchema.parse(
                      approval!.runtime_request,
                    );
                  },
                  { timeout: 6000 },
                )
              : null;
            if (openingApproval) {
              const { approvalId, requestId, requestDigest, version, task } =
                openingApproval;
              await decideRuntimeActionApproval(
                f.context,
                approvalId,
                {
                  contractVersion: 1,
                  direction: 'response',
                  kind: 'action_approval',
                  requestId,
                  version,
                  requestDigest,
                  task,
                  responseId: randomUUID(),
                  respondedBy: personId,
                  respondedAt: new Date().toISOString(),
                  approvalId,
                  decision: 'approved',
                },
                db,
              );
            }
            const workspace = async () => {
              const [row] = await db<
                {
                  id: string;
                  grant_id: string;
                  profile_id: string;
                  state: string;
                  control_fence: number;
                  stopped_at: Date | null;
                  observation: unknown;
                }[]
              >`
                select id,grant_id,profile_id,state,control_fence,stopped_at,observation
                from allrice_browser_workspaces where run_id=${runId}`;
              return row;
            };
            await expect
              .poll(async () => (await workspace())?.state, { timeout: 8000 })
              .toBe('paused');
            const paused = (await workspace())!;
            if (continuing)
              await expect(publishTerminal(runId, 1)).resolves.toBe(false);
            if (renameFirst) {
              const auditLocked = deferred();
              const releaseAudit = deferred();
              let auditPid: number | undefined;
              const audit = db.begin(async (tx) => {
                // Pause the real rename at its final audit write. It already
                // owns the employee row and has updated the profile revision.
                await tx`lock table allrice_audit_events in share mode`;
                const [row] = await tx<
                  { pid: number }[]
                >`select pg_backend_pid() as pid`;
                auditPid = row!.pid;
                auditLocked.resolve();
                await releaseAudit.promise;
              });
              void audit.catch(() => {});
              let rename: Promise<void> | undefined;
              try {
                await Promise.race([auditLocked.promise, audit]);
                rename = renameSidebarEmployee(f);
                void rename.catch(() => {});
                let renamePid: number | undefined;
                await expect
                  .poll(
                    async () => {
                      const [row] = await db<
                        { pid: number }[]
                      >`select pid from pg_stat_activity
                    where ${auditPid!}=any(pg_blocking_pids(pid))
                      and query like '%insert into allrice_audit_events%'`;
                      return (renamePid = row?.pid);
                    },
                    { timeout: 4000, interval: 10 },
                  )
                  .toBeTypeOf('number');
                await expect
                  .poll(
                    async () => db`select 1 as waiting from pg_stat_activity
                  where ${renamePid!}=any(pg_blocking_pids(pid))
                    and query like '%allrice_employee_instances i%'`,
                    { timeout: 3500, interval: 10 },
                  )
                  .not.toEqual([]);
              } finally {
                releaseAudit.resolve();
                await Promise.allSettled([audit, rename]);
              }
              await audit;
              await rename;
            } else if (!revokeHandoff && !continuing) {
              const releaseEmployeeRead = deferred();
              const readEmployee = employeeInstances.getEmployeeInstance;
              let heartbeatPid: number | undefined;
              const holdHeartbeat = vi
                .spyOn(employeeInstances, 'getEmployeeInstance')
                .mockImplementation(async (context, id, sql) => {
                  const employee = await readEmployee(context, id, sql);
                  if (
                    sql &&
                    id === f.a.employeeInstanceId &&
                    heartbeatPid === undefined
                  ) {
                    const [row] = await sql<
                      { pid: number }[]
                    >`select pg_backend_pid() as pid`;
                    heartbeatPid = row!.pid;
                    await releaseEmployeeRead.promise;
                  }
                  return employee;
                });
              let rename: Promise<void> | undefined;
              try {
                // The browser is waiting for login, so its heartbeat is the
                // only caller reading this employee in a transaction.
                await expect
                  .poll(() => heartbeatPid, { timeout: 8000, interval: 10 })
                  .toBeTypeOf('number');
                rename = renameSidebarEmployee(f);
                void rename.catch(() => {});
                await expect
                  .poll(
                    async () =>
                      db`select 1 as blocked from pg_stat_activity
                        where ${heartbeatPid!}=any(pg_blocking_pids(pid))
                          and query like '%select revision,profile,archived_at from allrice_employee_instances%'`,
                    { timeout: 1500, interval: 10 },
                  )
                  .toEqual([{ blocked: 1 }]);
              } finally {
                releaseEmployeeRead.resolve();
                holdHeartbeat.mockRestore();
                await Promise.allSettled([rename]);
              }
              await rename;
            }
            const pausedIdentity = await requireDEntryNativeIdentity(
              f.context,
              selection,
            );
            expect(pausedIdentity.employeeRevision).toBe(continuing ? 1 : 2);
            expect(pausedIdentity.employeeVersionId).toBe(
              f.a.preset.employeeVersionId,
            );
            expect(
              await readDEntryEmployeeSessionOrigin(f.a, db),
            ).toMatchObject({ binding: { preset: f.a.preset } });
            expect(f.a.preset.employeeRevision).toBe(1);
            const noWorkspace = randomUUID();
            await expect(
              readMissingSidebarBrowserStopWorkspaces(
                [paused.id, noWorkspace],
                db,
              ),
            ).resolves.toEqual([noWorkspace]);
            const pausedTarget = { id: paused.id, fence: paused.control_fence };
            const authorized = await readDEntrySidebarBrowser(
              pausedIdentity,
              f.context.sessionId!,
              pausedTarget,
              db,
            );
            expect(authorized).toMatchObject({
              view: { mode: 'login' },
              opening: {
                vmId: f.a.vmId,
                nativeSessionId: f.a.nativeSessionId,
                presetId: f.a.preset.agentPreset,
              },
            });
            expect(
              currentSidebarBrowserOwner(
                pausedIdentity,
                f.context.sessionId!,
                authorized!,
              ).canView(pausedTarget.fence),
            ).toBe(true);
            for (const key of [
              'claimId',
              'vmId',
              'nativeSessionId',
              'presetId',
            ] as const) {
              expect(() =>
                currentSidebarBrowserOwner(
                  pausedIdentity,
                  f.context.sessionId!,
                  {
                    ...authorized!,
                    opening: { ...authorized!.opening, [key]: randomUUID() },
                  },
                ),
              ).toThrow('BROWSER_CONTROLLER_UNAVAILABLE');
            }
            const activeLogins = new Set([f.context.sessionId!]);
            const frameTarget = {
              ...pausedIdentity,
              ...pausedTarget,
              grantId: authorized!.watch.grantId,
              targetId: authorized!.watch.targetId,
              loginSessionId: f.context.sessionId!,
            };
            const proveFrames = async (
              tx: Parameters<typeof lockDEntrySidebarFrameScopes>[0],
              targets = [frameTarget],
            ) =>
              lockDEntrySidebarFrameTargets(
                tx,
                targets,
                activeLogins,
                await lockDEntrySidebarFrameScopes(tx, targets),
              );
            const rollback = Error('read-only authority fixture rollback');
            if (!continuing) {
              const query = new URLSearchParams({
                organizationId,
                ...selection,
                id: paused.id,
                fence: String(paused.control_fence),
              });
              const publishView = await withDEntryLoginHttpPublication(
                async (current) => {
                  const response = await readDirect(
                    new Request(
                      `http://127.0.0.1/api/v1/d-entry/sidebar-browser?${query}`,
                      {
                        headers: { cookie: `allrice_session=${f.login.token}` },
                      },
                    ),
                  );
                  expect(response.status).toBe(200);
                  expect(await response.json()).toEqual({
                    view: authorized!.view,
                  });
                  const publish = current()?.publish;
                  if (!publish) throw Error('Missing sidebar view publication');
                  return publish;
                },
              );
              const writeView = vi.fn();
              const policyLocked = deferred();
              const releasePolicy = deferred();
              const readyToPublish = deferred();
              const releaseRoot = deferred();
              const guard = db.begin(async (tx) => {
                await tx`set local lock_timeout='2s'`;
                // Both lease renewal and scoped rechecks take the root before
                // policy. An operation share lock alone cannot join a recheck.
                const [root] = await tx`
                  select root_run_id from allrice_runtime_roots
                  where root_run_id=${runId} and organization_id=${organizationId}
                    and workspace_id=${workspaceId} for share`;
                expect(root?.root_run_id).toBe(runId);
                if (renameFirst) {
                  await expect(
                    tx.savepoint(async (policy) => {
                      const [held] = await policy`
                        select version from allrice_runtime_policy_controls
                        where organization_id=${organizationId}
                          and workspace_id=${workspaceId} for update`;
                      expect(held?.version).toBeTypeOf('number');
                      policyLocked.resolve();
                      await releasePolicy.promise;
                      // Roll back only the policy lock. Keep later rechecks
                      // behind the root until both publication probes finish.
                      throw rollback;
                    }),
                  ).rejects.toBe(rollback);
                }
                readyToPublish.resolve();
                await releaseRoot.promise;
              });
              try {
                if (renameFirst) {
                  await Promise.race([policyLocked.promise, guard]);
                  await expect(
                    publishView(signal, writeView),
                  ).rejects.toMatchObject({
                    code: '55P03',
                    message:
                      'could not obtain lock on row in relation "allrice_runtime_policy_controls"',
                  });
                  expect(writeView).not.toHaveBeenCalled();
                  await expect(
                    db.begin((tx) => proveFrames(tx)),
                  ).resolves.toEqual({
                    allowed: new Set(),
                    pending: new Set([0]),
                  });
                  releasePolicy.resolve();
                }
                await Promise.race([readyToPublish.promise, guard]);
                await publishView(signal, writeView);
                expect(writeView).toHaveBeenCalledOnce();
                await expect(
                  db.begin((tx) => proveFrames(tx, [frameTarget, frameTarget])),
                ).resolves.toEqual({
                  allowed: new Set([0, 1]),
                  pending: new Set(),
                });
              } finally {
                releasePolicy.resolve();
                releaseRoot.resolve();
                await guard;
              }
              await db.begin(async (renewal) => {
                const [held] = await renewal`
                  select o.id from allrice_runtime_operations o
                  join allrice_browser_workspaces w on o.id=(w.execution_context->>'operationId')::uuid
                  where w.id=${paused.id} for update of o`;
                expect(held?.id).toBeTruthy();
                await expect(
                  db.begin((tx) => proveFrames(tx)),
                ).resolves.toEqual({
                  allowed: new Set(),
                  pending: new Set([0]),
                });
              });
              await expect(
                db.begin(async (tx) => {
                  await tx`update allrice_browser_control_grants
                  set enabled=false,revoked_at=clock_timestamp() where id=${paused.grant_id}`;
                  await expect(
                    lockDEntrySidebarBrowserView(
                      pausedIdentity,
                      f.context.sessionId!,
                      authorized!.view,
                      pausedTarget,
                      tx,
                    ),
                  ).rejects.toMatchObject({ code: 'not_found' });
                  await expect(proveFrames(tx)).resolves.toEqual({
                    allowed: new Set(),
                    pending: new Set(),
                  });
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
              await expect(
                db.begin(async (tx) => {
                  const nextVersion = randomUUID();
                  await tx`insert into allrice_employee_versions
                    (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
                    select ${nextVersion},organization_id,workspace_id,employee_id,version+1,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
                    from allrice_employee_versions where id=${pausedIdentity.employeeVersionId}`;
                  await tx`update allrice_employee_assignments a set employee_version_id=${nextVersion}
                    from allrice_employee_instances i
                    where i.id=${f.a.employeeInstanceId} and a.id=i.assignment_id`;
                  const updatedIdentity = await requireDEntryNativeIdentity(
                    f.context,
                    selection,
                    { tx, deferDenialAudit: () => {} },
                  );
                  expect(updatedIdentity.employeeVersionId).toBe(nextVersion);
                  await expect(
                    proveFrames(tx, [
                      frameTarget,
                      { ...frameTarget, employeeVersionId: nextVersion },
                    ]),
                  ).resolves.toEqual({
                    allowed: new Set(),
                    pending: new Set(),
                  });
                  for (const identity of [pausedIdentity, updatedIdentity]) {
                    await expect(
                      readDEntrySidebarBrowser(
                        identity,
                        f.context.sessionId!,
                        pausedTarget,
                        tx,
                      ),
                    ).resolves.toBeNull();
                    await expect(
                      readDEntrySidebarBrowserStatus(
                        identity,
                        f.context.sessionId!,
                        tx,
                      ),
                    ).resolves.toEqual({
                      availability: 'available',
                      view: null,
                    });
                  }
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
              for (const [table, id] of [
                ['allrice_organizations', pausedIdentity.organizationId],
                ['allrice_workspaces', pausedIdentity.workspaceId],
                [
                  'allrice_employee_instances',
                  pausedIdentity.employeeInstanceId,
                ],
                ['allrice_chat_sessions', pausedIdentity.threadId],
              ] as const) {
                await expect(
                  db.begin(async (tx) => {
                    await tx`update ${tx(table)} set archived_at=clock_timestamp() where id=${id}`;
                    await expect(proveFrames(tx)).resolves.toEqual({
                      allowed: new Set(),
                      pending: new Set(),
                    });
                    throw rollback;
                  }),
                ).rejects.toBe(rollback);
              }
              await expect(
                db.begin(async (tx) => {
                  // The caller already resolved its identity before the login changed.
                  await tx`update allrice_sessions set revoked_at=clock_timestamp()
                    where id=${f.context.sessionId!}`;
                  await expect(
                    readDEntrySidebarBrowser(
                      pausedIdentity,
                      f.context.sessionId!,
                      pausedTarget,
                      tx,
                    ),
                  ).resolves.toBeNull();
                  await expect(
                    readDEntrySidebarBrowserStatus(
                      pausedIdentity,
                      f.context.sessionId!,
                      tx,
                    ),
                  ).resolves.toEqual({ availability: 'denied', view: null });
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
              await expect(
                db.begin(async (tx) => {
                  await tx`update allrice_runs set state='canceled' where id=${runId}`;
                  await expect(
                    readDEntrySidebarBrowser(
                      pausedIdentity,
                      f.context.sessionId!,
                      pausedTarget,
                      tx,
                    ),
                  ).resolves.toBeNull();
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
              const unconfirmed = {
                id: paused.id,
                mode: 'unconfirmed',
                address: null,
              };
              await expect(
                db.begin(async (tx) => {
                  await tx`update allrice_execution_targets set timeout_seconds=1 where id=${targetId}`;
                  await tx`update allrice_managed_browser_tasks
                    set created_at=clock_timestamp()-interval '3 seconds',started_at=clock_timestamp()-interval '2 seconds'
                    where run_id=${runId} and target_id=${targetId}`;
                  expect(
                    await tx`select lease_expires_at>clock_timestamp() as active
                    from allrice_runtime_operations
                    where id=(select (execution_context->>'operationId')::uuid from allrice_browser_workspaces where id=${paused.id})`,
                  ).toEqual([{ active: true }]);
                  await expect(
                    readDEntrySidebarBrowser(
                      pausedIdentity,
                      f.context.sessionId!,
                      pausedTarget,
                      tx,
                    ),
                  ).resolves.toBeNull();
                  await expect(
                    readDEntrySidebarBrowserStatus(
                      pausedIdentity,
                      f.context.sessionId!,
                      tx,
                    ),
                  ).resolves.toMatchObject({ view: unconfirmed });
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
              await expect(
                db.begin(async (tx) => {
                  await tx`update allrice_browser_workspaces set state='close_pending',desired_control='closed'
                    where id=${paused.id}`;
                  await expect(
                    readDEntrySidebarBrowserStatus(
                      pausedIdentity,
                      f.context.sessionId!,
                      tx,
                    ),
                  ).resolves.toMatchObject({
                    view: { id: paused.id, mode: 'closing', address: null },
                  });
                  await tx`update allrice_runtime_operations set lease_expires_at=clock_timestamp()-interval '1 second'
                    where id=(select (execution_context->>'operationId')::uuid from allrice_browser_workspaces where id=${paused.id})`;
                  await expect(
                    readDEntrySidebarBrowserStatus(
                      pausedIdentity,
                      f.context.sessionId!,
                      tx,
                    ),
                  ).resolves.toMatchObject({ view: unconfirmed });
                  // A still-visible fence cannot attach after loss of the lease.
                  await tx`update allrice_browser_workspaces set state='paused',desired_control='paused'
                    where id=${paused.id}`;
                  await expect(
                    readDEntrySidebarBrowser(
                      pausedIdentity,
                      f.context.sessionId!,
                      pausedTarget,
                      tx,
                    ),
                  ).resolves.toBeNull();
                  throw rollback;
                }),
              ).rejects.toBe(rollback);
            }
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const socketAddress = server.address();
            if (!socketAddress || typeof socketAddress === 'string')
              throw Error('Missing fixture WebSocket port');
            const host = `127.0.0.1:${socketAddress.port}`;
            const origin = `http://${host}`;
            process.env.ALLRICE_WORKER_INTERNAL_URL = origin;
            web = createSidebarBrowserGateway({
              port: socketAddress.port,
              browserSession: (request: IncomingMessage) =>
                request.headers.cookie?.slice('allrice_session='.length),
            });
            const statusQuery = new URLSearchParams({
              organizationId,
              ...selection,
            });
            const targetQuery = (fence: number) =>
              new URLSearchParams({
                ...Object.fromEntries(statusQuery),
                id: paused.id,
                fence: String(fence),
              });
            const direct = (query: URLSearchParams, token = f.login.token) =>
              readDirect(
                new Request(
                  `${origin}/api/v1/d-entry/sidebar-browser?${query}`,
                  {
                    headers: { host, cookie: `allrice_session=${token}` },
                  },
                ),
              );
            const connect = (query: URLSearchParams, token = f.login.token) =>
              new WebSocket(
                `ws://${host}/api/v1/d-entry/sidebar-browser?${query}`,
                {
                  origin,
                  headers: { cookie: `allrice_session=${token}` },
                  handshakeTimeout: 6000,
                },
              );
            async function verifyFrameWithdrawal(
              query: URLSearchParams,
              browserId: string,
              withdraw: () => Promise<unknown>,
            ) {
              const allowWitness = deferred();
              let witnessedEgress = false;
              const subscribe = dEntryAuthority.subscribeDEntryScopedChanges;
              const observation = vi
                .spyOn(dEntryAuthority, 'subscribeDEntryScopedChanges')
                .mockImplementation(async (...args) => {
                  const subscribed = await subscribe(...args);
                  const watch = args[10];
                  if (watch?.browserId !== browserId || watch.checkVm)
                    return subscribed;
                  let upgraded = false;
                  return {
                    ...subscribed,
                    async throughCommit(active) {
                      if (upgraded) {
                        witnessedEgress = true;
                        await allowWitness.promise;
                      }
                      await subscribed.throughCommit(active);
                      upgraded = true;
                    },
                  };
                });
              const offered = vi.spyOn(WebSocket.prototype, 'send');
              const wire = connect(query);
              try {
                const messages: number[] = [];
                wire.on('message', (data) => {
                  messages.push(Buffer.isBuffer(data) ? data.length : 1);
                });
                await once(wire, 'open');
                wire.send(JSON.stringify({ kind: 'ready' }));
                await expect
                  .poll(() => witnessedEgress, { timeout: 8000 })
                  .toBe(true);
                await expect
                  .poll(
                    () => {
                      const packets = offered.mock.calls.map(([data]) => data);
                      return {
                        state: packets.some(
                          (data) =>
                            typeof data === 'string' &&
                            data.includes(browserId) &&
                            data.includes('"kind":"state"'),
                        ),
                        jpeg: packets.some(
                          (data) =>
                            Buffer.isBuffer(data) &&
                            data.length >= sidebarBrowserFrameHeaderBytes + 2 &&
                            data.readUInt32BE(0) ===
                              Number(query.get('fence')) &&
                            data.readUInt32BE(4) > 0 &&
                            data[sidebarBrowserFrameHeaderBytes] === 0xff &&
                            data[sidebarBrowserFrameHeaderBytes + 1] === 0xd8,
                        ),
                      };
                    },
                    { timeout: 8000 },
                  )
                  .toEqual({ state: true, jpeg: true });
                expect(messages).toEqual([]);
                expect((await direct(query)).status).toBe(200);
                const disconnected = once(wire, 'close');
                await withdraw();
                expect((await direct(query)).status).toBe(404);
                allowWitness.resolve();
                await disconnected;
                expect(messages).toEqual([]);
              } finally {
                allowWitness.resolve();
                observation.mockRestore();
                offered.mockRestore();
                wire.terminate();
              }
            }
            async function expectNoSidebarUpgrade(
              query: URLSearchParams,
              token?: string,
            ) {
              const socket = connect(query, token);
              try {
                await expect(once(socket, 'open')).rejects.toThrow(
                  'Unexpected server response: 403',
                );
              } finally {
                socket.terminate();
              }
            }
            const status = await direct(statusQuery);
            expect(status.status).toBe(200);
            const loginView = {
              id: paused.id,
              fence: paused.control_fence,
              mode: 'login',
            };
            expect(await status.json()).toEqual({
              view: { ...loginView, address: null, occupyingEmployee: null },
            });
            const loginQuery = targetQuery(paused.control_fence);
            expect((await direct(loginQuery)).status).toBe(200);
            const otherLogin = await createSession(personId);
            expect((await direct(loginQuery, otherLogin.token)).status).toBe(
              404,
            );
            await expectNoSidebarUpgrade(loginQuery, otherLogin.token);
            const foreign = new WebSocket(
              `ws://${host}/internal/d-entry/sidebar-browser?${loginQuery}`,
              {
                headers: { authorization: `Bearer ${otherLogin.token}` },
                handshakeTimeout: 5000,
              },
            );
            await new Promise<void>((resolve, reject) => {
              foreign.once('error', () => resolve());
              foreign.once('open', () =>
                reject(Error('A different login obtained a private view')),
              );
            });
            async function attach(fence: number, mode: string) {
              const socket = connect(targetQuery(fence));
              let frame: Buffer | undefined;
              let currentMode: string | undefined;
              let notice: string | undefined;
              let viewportRevision = 0;
              let seq = 0;
              let acknowledged:
                | {
                    seq: number;
                    failed?: boolean;
                    viewport?: { viewportRevision: number };
                  }
                | undefined;
              socket.on('message', (data, binary) => {
                if (binary) {
                  if (Buffer.isBuffer(data)) frame = data;
                  return;
                }
                const message = JSON.parse(data.toString());
                if (message.kind === 'state') {
                  currentMode = message.view.mode;
                  if (message.viewport)
                    viewportRevision = message.viewport.viewportRevision;
                }
                if (message.kind === 'notice') notice = message.code;
                if (message.kind === 'ack') {
                  acknowledged = message;
                  if (message.viewport)
                    viewportRevision = message.viewport.viewportRevision;
                }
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
                notice: () => notice,
                async input(input: SidebarBrowserInput) {
                  socket.send(
                    JSON.stringify({
                      kind: 'input',
                      seq: ++seq,
                      input,
                      viewportRevision,
                    }),
                  );
                  await expect.poll(() => acknowledged?.seq).toBe(seq);
                  expect(acknowledged?.failed).toBeUndefined();
                  return acknowledged;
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
            const earlier = await attach(paused.control_fence, 'login');
            const displaced = once(earlier.socket, 'close');
            const viewer = await attach(paused.control_fence, 'login');
            expect((await displaced)[0]).toBe(4409);
            await expect.poll(viewer.frame, { timeout: 5000 }).toBeDefined();
            const frame = viewer.frame()!;
            expect(frame.readUInt32BE()).toBe(paused.control_fence);
            expect(frame.readUInt32BE(4)).toBe(1);
            expect([...frame.subarray(8, 10)]).toEqual([0xff, 0xd8]);
            viewer.control('takeover');
            await expect
              .poll(() => viewer.socket.readyState)
              .toBe(WebSocket.CLOSED);
            await expect
              .poll(async () => (await workspace())?.state)
              .toBe('human');
            const human = (await workspace())!;
            expect(human).toMatchObject({ state: 'human', observation: null });
            expect((await direct(loginQuery)).status).toBe(404);
            await expectNoSidebarUpgrade(loginQuery);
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
            await expect
              .poll(() => humanViewer.socket.readyState)
              .toBe(WebSocket.CLOSED);
            const afterLogin = await direct(statusQuery);
            expect(afterLogin.status).toBe(200);
            expect(await afterLogin.json()).toMatchObject({
              view: { id: safe.id, mode: 'agent', fence: safe.control_fence },
            });
            if (revokeLiveApproval) {
              releasePhysical.resolve();
              await verifyFrameWithdrawal(
                targetQuery(safe.control_fence),
                safe.id,
                () =>
                  revokeRuntimeActionApproval(
                    f.context,
                    openingApproval!.approvalId,
                    db,
                  ),
              );
              await expect
                .poll(async () => (await workspace())?.stopped_at, {
                  timeout: 6000,
                })
                .toBeInstanceOf(Date);
              return;
            }
            if (continuing) {
              await updateWorkAutomation(
                f.context,
                workspaceId,
                { expectedRevision: 1, capability: 'cloud', enabled: true },
                db,
              );
              const firstObservation = BrowserObservationSchema.parse(
                safe.observation,
              );
              const observe = (fence: number) => ({
                command: 'act',
                workspaceId: safe.id,
                profileId: safe.profile_id,
                fence,
                observationId: null,
                action: { type: 'observe' },
              });
              const pending = await prepare(
                await witness(observe(safe.control_fence)),
              );
              // The action is admitted but the physical operation has not
              // received its dispatch or observation receipt.
              await expect(publishTerminal(runId, 1)).resolves.toBe(false);
              await expect(publishTerminal(runId, 1, 'error')).resolves.toBe(
                false,
              );
              await pending();
              const [opening] = await db<
                { a5_call_id: string; operation_id: string }[]
              >`
                select a5_call_id,execution_context->>'operationId' as operation_id
                from allrice_browser_workspaces where id=${safe.id}`;
              await db`insert into allrice_task_resource_waits
                (id,run_id,organization_id,workspace_id,worker_id,call_id,operation_id,a5_call_id,state,reason)
                values (${randomUUID()},${runId},${organizationId},${workspaceId},${workerId},${callId},
                  ${opening!.operation_id},${opening!.a5_call_id},'waiting','sandbox_capacity')`;
              await expect(publishTerminal(runId, 1)).resolves.toBe(false);
              await db`update allrice_task_resource_waits set state='unknown' where a5_call_id=${opening!.a5_call_id}`;
              await expect(publishTerminal(runId, 1)).resolves.toBe(false);
              await db`update allrice_task_resource_waits set state='completed',finished_at=clock_timestamp()
                where a5_call_id=${opening!.a5_call_id}`;
              await db`insert into allrice_cloud_execution_attempts(operation_id,lease_token)
                values (${opening!.operation_id},${randomUUID()})`;
              await expect(publishTerminal(runId, 1)).resolves.toBe(false);
              await db`update allrice_cloud_execution_attempts set cleanup_confirmed_at=clock_timestamp()
                where operation_id=${opening!.operation_id}`;
              await expect(publishTerminal(runId, 1, 'error')).resolves.toBe(
                false,
              );
              const whileGrantIsBeingWithdrawn = async (
                attempt: () => Promise<boolean>,
              ) => {
                await expect(
                  db.begin(async (tx) => {
                    await tx`update allrice_browser_control_grants
                    set enabled=false,revoked_at=clock_timestamp() where id=${safe.grant_id}`;
                    // Other transactions still see the old grant value until
                    // commit. Settlement must defer while its writer owns it.
                    await expect(attempt()).resolves.toBe(false);
                    throw rollback;
                  }),
                ).rejects.toBe(rollback);
              };
              await whileGrantIsBeingWithdrawn(() => publishTerminal(runId, 1));
              await expect
                .poll(() => publishTerminal(runId, 1), { timeout: 5000 })
                .toBe(true);
              const lease = async () => {
                const [row] = await db<{ expires: Date }[]>`
                select o.lease_expires_at as expires
                from allrice_runtime_operations o join allrice_browser_workspaces w
                  on o.id=(w.execution_context->>'operationId')::uuid
                where w.id=${safe.id} and o.snapshot->>'status'='running'`;
                return row?.expires.getTime() ?? 0;
              };
              const beforeAck = await lease();
              await expect
                .poll(lease, { timeout: 4000 })
                .toBeGreaterThan(beforeAck);
              const finishOpeningQueue = () =>
                nativeQueue.terminal(
                  f.initial,
                  armed,
                  'succeeded',
                  accepted.receiptId,
                  accepted,
                  1,
                );
              await whileGrantIsBeingWithdrawn(finishOpeningQueue);
              await expect
                .poll(finishOpeningQueue, { timeout: 5000 })
                .toBe(true);
              expect(
                await db`select state,claim_id from allrice_d_entry_task_queue where id=${runId}`,
              ).toEqual([{ state: 'succeeded', claim_id: null }]);
              const afterAck = await lease();
              await expect
                .poll(lease, { timeout: 4000 })
                .toBeGreaterThan(afterAck);
              expect(browser.isConnected()).toBe(true);
              await expect(
                hasUnfinishedDEntryHostToolOperations(f.initial, db),
              ).resolves.toBe(true);
              await expect(
                prepare(await witness(observe(safe.control_fence))),
              ).rejects.toThrow('d_entry_tool_authority_unavailable');

              if (revokeOpeningApproval) {
                releasePhysical.resolve();
                await verifyFrameWithdrawal(
                  targetQuery(safe.control_fence),
                  safe.id,
                  () =>
                    revokeRuntimeActionApproval(
                      f.context,
                      openingApproval!.approvalId,
                      db,
                    ),
                );
                await expect
                  .poll(async () => (await workspace())?.stopped_at, {
                    timeout: 6000,
                  })
                  .toBeInstanceOf(Date);
                expect(browser.isConnected()).toBe(false);
                return;
              }

              const resident = await attach(safe.control_fence, 'agent');
              await expect.poll(resident.frame).toBeDefined();
              const currentFrame = {
                ...frameTarget,
                fence: safe.control_fence,
              };
              await expect
                .poll(() =>
                  db.begin((tx) =>
                    proveFrames(tx, [
                      currentFrame,
                      frameTarget,
                      { ...currentFrame, threadId: f.b.threadId },
                      {
                        ...currentFrame,
                        employeeInstanceId: f.b.employeeInstanceId,
                      },
                      { ...currentFrame, organizationId: randomUUID() },
                      { ...currentFrame, loginSessionId: randomUUID() },
                      { ...currentFrame, personId: randomUUID() },
                    ]),
                  ),
                )
                .toEqual({ allowed: new Set([0]), pending: new Set() });
              for (const withdraw of [
                async (tx: Parameters<typeof proveFrames>[0]) => {
                  const [revoked] = await tx`update allrice_approval_requests
                    set runtime_revoked_at=clock_timestamp()
                    where id=${openingApproval!.approvalId} and runtime_consumed_at is not null
                    returning id`;
                  expect(revoked?.id).toBe(openingApproval!.approvalId);
                },
                async (tx: Parameters<typeof proveFrames>[0]) => {
                  await tx`update allrice_runtime_policy_controls
                    set controls=jsonb_set(controls,'{enabled}','false')
                    where organization_id=${organizationId} and workspace_id=${workspaceId}`;
                },
                async (tx: Parameters<typeof proveFrames>[0]) => {
                  await tx`update allrice_browser_control_grants set enabled=false,revoked_at=clock_timestamp()
                    where id=${safe.grant_id}`;
                },
                async (tx: Parameters<typeof proveFrames>[0]) => {
                  await tx`update allrice_browser_workspaces set expires_at=clock_timestamp()-interval '1 second'
                    where id=${safe.id}`;
                },
                async (tx: Parameters<typeof proveFrames>[0]) => {
                  await tx`update allrice_d_entry_account_hosts set generation=${randomUUID()}
                    where vm_id=${f.initial.vmId}`;
                },
              ]) {
                await expect(
                  db.begin(async (tx) => {
                    await withdraw(tx);
                    expect(await proveFrames(tx, [currentFrame])).toEqual({
                      allowed: new Set(),
                      pending: new Set(),
                    });
                    await expect(
                      readDEntrySidebarBrowser(
                        pausedIdentity,
                        f.context.sessionId!,
                        currentFrame,
                        tx,
                      ),
                    ).resolves.toBeNull();
                    throw rollback;
                  }),
                ).rejects.toBe(rollback);
              }
              const releaseTakeover = deferred();
              beforeInputClear = () => releaseTakeover.promise;
              resident.control('takeover');
              try {
                await expect
                  .poll(async () => (await workspace())?.state)
                  .toBe('takeover_pending');
                const pendingLease = await lease();
                await expect
                  .poll(lease, { timeout: 4000 })
                  .toBeGreaterThan(pendingLease);
              } finally {
                releaseTakeover.resolve();
                beforeInputClear = undefined;
              }
              await expect
                .poll(async () => (await workspace())?.state)
                .toBe('human');
              const takeover = (await workspace())!;
              const secondHuman = await attach(takeover.control_fence, 'human');
              await expect.poll(secondHuman.frame).toBeDefined();
              const beforeZoom = secondHuman.frame()!.readUInt32BE(4);
              const zoom = await secondHuman.input({
                type: 'zoom',
                scale: 1.25,
              });
              expect(zoom?.viewport?.viewportRevision).toBe(beforeZoom + 1);
              await expect
                .poll(() => secondHuman.frame()?.readUInt32BE(4) ?? 0, {
                  timeout: 4000,
                })
                .toBeGreaterThan(beforeZoom);
              secondHuman.control('return');
              await expect
                .poll(async () => (await workspace())?.state)
                .toBe('agent');
              const returned = (await workspace())!;
              expect(returned.control_fence).toBe(safe.control_fence + 2);

              async function nextTurn(turn: number, text: string) {
                const requestId = randomUUID();
                const queued = await nativeQueue.enqueuePrompt(
                  f.context,
                  f.a,
                  {
                    requestId,
                    input: {
                      request: {
                        sessionId: nativeSessionId,
                        requestId,
                        mode: 'queue',
                        content: [{ type: 'text', text }],
                      },
                    },
                  },
                  signal,
                );
                const reserved = (await nativeQueue.reserve(f.initial))!;
                expect(reserved.id).toBe(queued.id);
                const armed = (await nativeQueue.arm(
                  f.initial,
                  reserved,
                  'dispatch',
                ))!;
                const accepted = acceptance(armed);
                await nativeQueue.accepted(f.initial, armed, accepted);
                const executionId = randomUUID();
                const attemptId = randomUUID();
                const cursor = accepted.cursor;
                const human = {
                  kind: 'ordinary-human-message' as const,
                  sequence: cursor,
                  digest,
                  occurrence: {
                    requestId,
                    messageId: accepted.messageId,
                    sessionId: nativeSessionId,
                    turn,
                    scopeId: randomUUID(),
                  },
                };
                const admission = await prepareVocationalAdmission(
                  {
                    context: f.context,
                    session: f.a,
                    memoryPrompt: { revoked: signal, register() {} },
                    vocationalSource: {
                      instanceId: f.initial.instanceId,
                      leaseEpoch: f.initial.leaseEpoch,
                      generation: f.initial.generation,
                      taskId: queued.id,
                      taskClaimId: armed.claimId,
                      loginSessionId: f.context.sessionId!,
                    },
                    goal: undefined,
                    messages: undefined,
                    attempt: { delegated: false },
                    execution: { runId: queued.id, executionId },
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
                );
                if (!admission)
                  throw Error('Missing follow-up vocational admission');
                const declaration = admission.declarations[tool]!;
                await withDEntryBusinessAuthority(
                  { address: f.a, host: f.initial, source },
                  signal,
                  async (scope, tx) => {
                    await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
                      values(${queued.id},${organizationId},${workspaceId},${personId},'running',${tx.json({ ...spec, nativeRequestId: requestId })})`;
                    await recordDEntryBusinessRunOrigin(
                      tx,
                      scope,
                      queued.id,
                      source,
                    );
                    await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
                      values (${executionId},${organizationId},${workspaceId},${queued.id},0,'step.started',
                        ${tx.json({
                          source: 'dsh-native-attempt',
                          sessionId: nativeSessionId,
                          attemptId,
                          kind: 'assistant',
                          turn,
                          cursor,
                          vmInstanceId: f.initial.instanceId,
                          leaseEpoch: f.initial.leaseEpoch,
                          contributingRequestIds: [requestId],
                          profile: 'native-web',
                          parentSessionId: null,
                          nativeInstanceId: f.initial.instanceId,
                        })}),
                        (${randomUUID()},${organizationId},${workspaceId},${queued.id},1,'harness.native',
                        ${tx.json({
                          source: 'dsh-native-execution-evidence-v1',
                          kind: 'request',
                          b: queued.id,
                          executionId,
                          nativeAttemptId: attemptId,
                          nativeCursor: cursor,
                          turn,
                          managedTools: admission.declarations,
                        })})`;
                  },
                );
                let callSequence = cursor + 2;
                return {
                  id: queued.id,
                  async finish() {
                    // Real terminal delivery retries while a heartbeat pins
                    // the opening. Keep the same Run and inbox witness.
                    await expect
                      .poll(() => publishTerminal(queued.id, turn), {
                        timeout: 5000,
                      })
                      .toBe(true);
                    await expect
                      .poll(
                        () =>
                          nativeQueue.terminal(
                            f.initial,
                            armed,
                            'succeeded',
                            accepted.receiptId,
                            accepted,
                            turn,
                          ),
                        { timeout: 5000 },
                      )
                      .toBe(true);
                  },
                  nativeCall(arguments_: unknown) {
                    const receipt = {
                      run: {
                        runId: queued.id,
                        organizationId,
                        workspaceId,
                        ownerId: personId,
                      },
                      request: {
                        source: 'dsh-native-execution-evidence-v1' as const,
                        kind: 'request' as const,
                        b: queued.id,
                        executionId,
                        gatewayCallId: randomUUID(),
                        nativeAttemptId: attemptId,
                        nativeCursor: cursor,
                        turn,
                        adoptedModelConfiguration: null,
                        contributingRequestIds: [requestId],
                        human,
                      },
                    };
                    const fact = {
                      attemptId,
                      human,
                      assistantSequence: cursor + 2,
                      callId: randomUUID(),
                      name: nativeTool.name,
                      sequence: ++callSequence,
                      executionSessionRef: nativeSessionId,
                      executionParentRef: null,
                      dispatch: {
                        kind: 'sealed-handler' as const,
                        version: nativeTool.version,
                      },
                    };
                    return async () => {
                      const result = await executeVocationalCall({
                        admission,
                        receipt,
                        fact,
                        args: arguments_,
                        workerId,
                        storageRoot: isolated.storageRoot,
                        signal,
                      });
                      expect(result.outcome).toBe('result');
                      return JSON.parse(result.text);
                    };
                  },
                  async call(arguments_: unknown, lookupOnly = false) {
                    const callId = randomUUID();
                    const witnessId = randomUUID();
                    const witness = {
                      ...observed,
                      toolVersion: declaration.version,
                      toolSchemaDigest: declaration.schemaDigest,
                      executionId,
                      attemptId,
                      turn,
                      cursor,
                      callId,
                      assistantSequence: cursor + 2,
                      callSequence: ++callSequence,
                      argumentsDigest: runtimePolicyDigest(arguments_),
                    };
                    await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
                      select ${witnessId},${organizationId},${workspaceId},${queued.id},max(sequence)+1,'harness.native',
                        ${db.json({ ...witness, source: claim.source, kind: 'witness' })}
                      from allrice_run_events where run_id=${queued.id}`;
                    const invocation = {
                      ...authority,
                      runId: queued.id,
                      arguments: arguments_,
                      claim: {
                        ...claim,
                        toolVersion: declaration.version,
                        toolSchemaDigest: declaration.schemaDigest,
                        executionId,
                        attemptId,
                        turn,
                        cursor,
                        callId,
                        assistantSequence: witness.assistantSequence,
                        callSequence: witness.callSequence,
                        argumentsDigest: witness.argumentsDigest,
                        witnessId,
                        taskId: queued.id,
                        taskClaimId: armed.claimId,
                        callKey: runtimePolicyDigest([
                          nativeSessionId,
                          turn,
                          callId,
                        ]),
                      },
                    };
                    if (lookupOnly)
                      return () =>
                        db.begin((transaction) =>
                          dEntryBrowserRuns.readDEntryContinuingBrowserWorkspace(
                            {
                              ...invocation,
                              workerId,
                              transaction,
                            },
                          ),
                        );
                    return prepare(invocation);
                  },
                };
              }

              const ordinary = await nextTurn(2, '再说一句普通消息');
              await ordinary.finish();
              expect(browser.isConnected()).toBe(true);
              const followUp = await nextTurn(3, '继续使用同一个浏览器');
              await expect(
                (await followUp.call({ command: 'profiles' }))(),
              ).resolves.toMatchObject({
                workspace: {
                  workspaceId: safe.id,
                  fence: returned.control_fence,
                },
              });
              await expect(
                (
                  await followUp.call({
                    command: 'open',
                    url: 'https://example.com/',
                  })
                )(),
              ).resolves.toMatchObject({
                workspace: {
                  workspaceId: safe.id,
                  fence: returned.control_fence,
                },
              });
              for (const local of [
                { location: 'local' },
                { requireLocalInputs: true },
              ]) {
                const lookup = await followUp.call(
                  {
                    command: 'open',
                    url: 'https://example.com/',
                    ...local,
                  },
                  true,
                );
                await expect(lookup()).resolves.toBeNull();
              }
              await expect(
                followUp.call({
                  ...observe(returned.control_fence),
                  observationId: firstObservation.id,
                  action: {
                    type: 'click',
                    elementId: firstObservation.elements[0]!.id,
                  },
                }),
              ).rejects.toThrow('browser_authority_unavailable');
              const createAction = dEntryBrowserRuns.createDEntryBrowserAction;
              const startFailure = vi
                .spyOn(dEntryBrowserRuns, 'createDEntryBrowserAction')
                .mockImplementationOnce(async (...args) => {
                  const action = await createAction(...args);
                  vi.spyOn(
                    action.ledger,
                    'startOperation',
                  ).mockRejectedValueOnce(Error('Action did not start'));
                  return action;
                });
              try {
                const start = await followUp.call(
                  observe(returned.control_fence),
                );
                await expect(start()).rejects.toThrow('Action did not start');
              } finally {
                startFailure.mockRestore();
              }
              expect(
                await db`select o.snapshot->>'status' status,i.receipt#>>'{signal,type}' signal,r.settled_amount::int as charge
                from allrice_browser_operation_inputs i join allrice_runtime_operations o on o.id=i.operation_id
                join allrice_runtime_reservations r on r.operation_id=o.id and r.metric='tool_calls'
                where i.browser_workspace_id=${safe.id} and o.run_id=${followUp.id}`,
              ).toEqual([
                { status: 'canceled', signal: 'operation.stopped', charge: 0 },
              ]);
              expect(browser.isConnected()).toBe(true);
              const fresh = (await (
                await followUp.call(observe(returned.control_fence))
              )()) as {
                observation: BrowserObservation;
              };
              const elementId = fresh.observation.elements[0]!.id;
              await expect(
                (
                  await followUp.call({
                    ...observe(returned.control_fence),
                    observationId: fresh.observation.id,
                    action: { type: 'click', elementId },
                  })
                )(),
              ).resolves.toMatchObject({
                workspaceId: safe.id,
                observation: {
                  text: expect.stringContaining('Station totals read 1'),
                },
              });
              await expect(
                (
                  await followUp.call({
                    ...observe(returned.control_fence),
                    action: {
                      type: 'navigate',
                      url: 'https://example.com/public',
                    },
                  })
                )(),
              ).resolves.toMatchObject({ workspaceId: safe.id });
              expect(
                await db`select w.id,w.run_id from allrice_browser_workspaces w where w.session_id=${threadId}`,
              ).toEqual([{ id: safe.id, run_id: runId }]);
              expect(
                await db`select o.run_id from allrice_browser_operation_inputs i
                join allrice_runtime_operations o on o.id=i.operation_id
                where i.browser_workspace_id=${safe.id} and o.run_id=${followUp.id}`,
              ).toHaveLength(4);

              const close = followUp.nativeCall({
                command: 'close',
                workspaceId: safe.id,
                fence: returned.control_fence,
              });
              const workspacePinned = deferred();
              const releaseWorkspace = deferred();
              const pin = db.begin(async (tx) => {
                await tx`select id from allrice_browser_workspaces where id=${safe.id} for share`;
                workspacePinned.resolve();
                await releaseWorkspace.promise;
              });
              const closeRetryCount =
                transactionRetryCounts()[
                  'd-entry-browser-close:55P03:retrying'
                ] ?? 0;
              await workspacePinned.promise;
              const closing = close();
              void closing.catch(() => {});
              try {
                await expect
                  .poll(
                    () =>
                      transactionRetryCounts()[
                        'd-entry-browser-close:55P03:retrying'
                      ] ?? 0,
                  )
                  .toBeGreaterThan(closeRetryCount);
                expect(browser.isConnected()).toBe(true);
              } finally {
                releaseWorkspace.resolve();
                await pin;
              }
              try {
                await Promise.race([closingPhysical.promise, closing]);
                expect(browser.isConnected()).toBe(true);
                expect((await workspace())?.stopped_at).toBeNull();
                await expect(
                  hasUnfinishedDEntryHostToolOperations(f.initial, db),
                ).resolves.toBe(true);
              } finally {
                releasePhysical.resolve();
              }
              await expect(closing).resolves.toMatchObject({
                confirmedStopped: true,
              });
              expect(browser.isConnected()).toBe(false);
              expect((await workspace())?.stopped_at).toBeInstanceOf(Date);
              // Simulate a lost close receipt. The same native call returns
              // the durable proof with the existing control request.
              await expect(close()).resolves.toMatchObject({
                confirmedStopped: true,
              });
              expect(
                await db`select request_id from allrice_browser_control_requests
                where workspace_id=${safe.id} and request->>'command'='close'`,
              ).toHaveLength(1);
              await revokeRuntimeActionApproval(
                f.context,
                openingApproval!.approvalId,
                db,
              );
              const closedStatus = await direct(statusQuery);
              expect(closedStatus.status).toBe(200);
              expect(await closedStatus.json()).toMatchObject({
                view: { mode: 'closed' },
              });
              await expect(
                hasUnfinishedDEntryHostToolOperations(f.initial, db),
              ).resolves.toBe(false);
              await followUp.finish();
              return;
            }
            const { runId: secondRunId, start: startQueued } =
              await prepareOtherEmployee();
            const secondIdentity = {
              organizationId,
              workspaceId,
              personId,
              threadId: f.b.threadId,
              employeeInstanceId: f.b.employeeInstanceId,
              employeeRevision: f.b.preset.employeeRevision,
              employeeVersionId: f.b.preset.employeeVersionId,
            };
            expect(
              await readDEntrySidebarBrowserStatus(
                secondIdentity,
                f.context.sessionId!,
                db,
              ),
            ).toMatchObject({ availability: 'available' });
            await expect(
              db.begin(async (tx) => {
                // Check approval waiting before the dispatch closure can issue a lease.
                const waiting = await tx`update allrice_runtime_operations o
                  set snapshot=jsonb_set(o.snapshot,'{status}','"waiting_user"')
                  from allrice_browser_workspaces w
                  where o.id=(w.execution_context->>'operationId')::uuid and w.run_id=${secondRunId}
                    and o.lease_expires_at is null
                  returning o.id`;
                expect(waiting).toHaveLength(1);
                await expect(
                  readDEntrySidebarBrowserStatus(
                    secondIdentity,
                    f.context.sessionId!,
                    tx,
                  ),
                ).resolves.toMatchObject({
                  view: { mode: 'queued', occupyingEmployee: null },
                });
                throw rollback;
              }),
            ).rejects.toBe(rollback);
            queuedResult = startQueued();
            void queuedResult.catch(() => {});
            if (revokeHandoff)
              await expect.poll(() => queuedStartEntered).toBe(true);
            await expect
              .poll(() =>
                readDEntrySidebarBrowserStatus(
                  secondIdentity,
                  f.context.sessionId!,
                  db,
                ),
              )
              .toMatchObject({
                view: { mode: 'queued', occupyingEmployee: renamedEmployee },
              });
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

            function holdWorkspaceShare(site: string, state: string) {
              const acquired = deferred();
              const release = deferred();
              const priorRetries = transactionRetryCounts()[site] ?? 0;
              const retried = () =>
                (transactionRetryCounts()[site] ?? 0) > priorRetries;
              const warn = console.warn.bind(console);
              const retryLog = vi
                .spyOn(console, 'warn')
                .mockImplementation((...args) => {
                  // Release on the first rollback, before the next attempt can
                  // consume its lock budget on a slow test runner.
                  if (retried()) release.resolve();
                  warn(...args);
                });
              const holding = db.begin(async (tx) => {
                expect(
                  await tx`select state from allrice_browser_workspaces
                    where id=${safe.id} for share`,
                ).toEqual([{ state }]);
                acquired.resolve();
                await release.promise;
              });
              return {
                acquired: Promise.race([acquired.promise, holding]),
                retried,
                async release() {
                  retryLog.mockRestore();
                  release.resolve();
                  await holding;
                },
              };
            }
            const agentViewer = await attach(safe.control_fence, 'agent');
            const requestRetry =
              'sidebar-browser-control-request:55P03:retrying';
            const ackRetry =
              'sidebar-browser-control-acknowledge:55P03:retrying';
            const clearingInput = deferred();
            const clearInput = deferred();
            beforeInputClear = async () => {
              clearingInput.resolve();
              await clearInput.promise;
            };
            try {
              const beforeRequest = holdWorkspaceShare(requestRetry, 'agent');
              try {
                await beforeRequest.acquired;
                agentViewer.control('takeover');
                await expect.poll(beforeRequest.retried).toBe(true);
              } finally {
                await beforeRequest.release();
              }
              await clearingInput.promise;
              const beforeAck = holdWorkspaceShare(
                ackRetry,
                'takeover_pending',
              );
              try {
                await beforeAck.acquired;
                clearInput.resolve();
                await expect.poll(beforeAck.retried).toBe(true);
                expect(browser.isConnected()).toBe(true);
              } finally {
                await beforeAck.release();
              }
            } finally {
              beforeInputClear = undefined;
              clearInput.resolve();
            }
            await expect
              .poll(async () => ({
                state: (await workspace())?.state,
                controlNotice: agentViewer.notice(),
              }))
              .toEqual({ state: 'human', controlNotice: undefined });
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
            const handoff = await prepare(
              await witness({
                command: 'act',
                workspaceId: returned.id,
                profileId: returned.profile_id,
                fence: safe.control_fence,
                observationId: firstObservation.id,
                action: { type: 'observe' },
              }),
            );
            const retrySite = 'd_entry_sidebar_browser_handoff:55P03:retrying';
            const priorRetries = transactionRetryCounts()[retrySite] ?? 0;
            const rootLocked = deferred();
            const releaseRoot = deferred();
            const holdRoot = db.begin(async (tx) => {
              expect(
                await tx`select root_run_id from allrice_runtime_roots where root_run_id=${runId} for update`,
              ).toHaveLength(1);
              rootLocked.resolve();
              await releaseRoot.promise;
            });
            let readHandoff: ReturnType<typeof handoff> | undefined;
            let handoffSettled = false;
            try {
              await Promise.race([rootLocked.promise, holdRoot]);
              readHandoff = handoff().finally(() => {
                handoffSettled = true;
              });
              void readHandoff.catch(() => {});
              await expect
                .poll(() => transactionRetryCounts()[retrySite] ?? 0, {
                  interval: 5,
                })
                .toBeGreaterThan(priorRetries);
              // Keep the Root locked past the default two backoffs.
              await delay(125);
              expect(handoffSettled).toBe(false);
              if (revokeHandoff)
                await revokeBrowserControlGrant(
                  f.context,
                  returned.grant_id,
                  db,
                );
            } finally {
              releaseRoot.resolve();
              await holdRoot;
              await Promise.allSettled([readHandoff]);
            }
            if (revokeHandoff) {
              await expect(readHandoff).rejects.toThrow(
                'BROWSER_CONTROL_CHANGED',
              );
              const revokedQuery = targetQuery(returned.control_fence);
              expect((await direct(revokedQuery)).status).toBe(404);
              await expectNoSidebarUpgrade(revokedQuery);
              // Join shutdown while the second employee's lease has no start
              // acknowledgment. Revocation must settle it without launching.
              const stopping = stopDEntryBrowserWorkspaces();
              releaseQueuedStart.resolve();
              await expect(stopping).resolves.toBeUndefined();
              await expect(queuedResult).rejects.toThrow(
                'BROWSER_CONTROLLER_UNAVAILABLE',
              );
              expect(queuedBrowser).toBeUndefined();
              expect(browser.isConnected()).toBe(false);
              const stopped = await db`
                select w.state,t.status,w.stopped_at is not null as stopped
                from allrice_browser_workspaces w
                join allrice_managed_browser_tasks t on t.id=w.task_id
                where w.run_id in (${runId},${secondRunId})`;
              expect(stopped).toEqual([
                { state: 'closed', status: 'canceled', stopped: true },
                { state: 'closed', status: 'canceled', stopped: true },
              ]);
              expect(
                await db`
                select i.receipt#>'{evidence,output,notExecuted}' as not_executed,
                  exists(select 1 from allrice_runtime_operation_events e
                    where e.operation_id=i.operation_id and e.payload#>>'{signal,type}'='operation.started') as started,
                  exists(select 1 from allrice_runtime_operation_receipts r
                    where r.operation_id=i.operation_id and r.payload->>'kind'='execution_preflight') as start_receipt
                from allrice_browser_workspaces w
                join allrice_browser_operation_inputs i on i.operation_id=(w.execution_context->>'operationId')::uuid
                where w.run_id=${secondRunId}`,
              ).toEqual([
                { not_executed: true, started: false, start_receipt: false },
              ]);
              return;
            }
            await expect(readHandoff).resolves.toMatchObject({
              fence: returned.control_fence,
              observation: nextObservation,
            });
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
            const [secondWorkspace] = await db<
              { id: string; control_fence: number }[]
            >`
              select id,control_fence from allrice_browser_workspaces where run_id=${secondRunId}`;
            if (!secondWorkspace)
              throw Error('Missing queued browser workspace');
            const query = new URLSearchParams({
              organizationId,
              workspaceId,
              employeeInstanceId: secondIdentity.employeeInstanceId,
              threadId: secondIdentity.threadId,
              id: secondWorkspace.id,
              fence: String(secondWorkspace.control_fence),
            });
            await verifyFrameWithdrawal(query, secondWorkspace.id, async () => {
              await db`update allrice_execution_targets set state='offline' where id=${targetId}`;
            });
            await expect.poll(() => queuedBrowser?.isConnected()).toBe(false);
            expect(
              await readDEntrySidebarBrowserStatus(
                secondIdentity,
                f.context.sessionId!,
                db,
              ),
            ).toMatchObject({ availability: 'unavailable' });
            await expect
              .poll(async () => {
                const [stopped] =
                  await db`select stopped_at from allrice_browser_workspaces where run_id=${secondRunId}`;
                return stopped?.stopped_at;
              })
              .toBeInstanceOf(Date);

            // The browsers have exited. Model a lost stop write for both
            // attempts, then keep one root locked during the recovery sweep.
            const proofs = await db<
              Parameters<typeof recordRecoveredDEntryBrowserStops>[0]
            >`select w.id as "workspaceId",w.worker_id as "workerId",o.id as "operationId",
                w.organization_id as "organizationId",w.workspace_id as "tenantWorkspaceId",
                o.root_run_id as "rootRunId",o.lease_token_hash as "leaseDigest"
              from allrice_browser_workspaces w
              join allrice_runtime_operations o on o.id=(w.execution_context->>'operationId')::uuid
              where w.run_id in (${runId},${secondRunId}) order by w.id`;
            expect(proofs).toHaveLength(2);
            const [held, free] = proofs;
            const original = await db<{ id: string; control_fence: number }[]>`
              select id,control_fence from allrice_browser_workspaces
              where id in (${held!.workspaceId},${free!.workspaceId}) order by id`;
            await db.begin(async (tx) => {
              await tx`update allrice_browser_workspaces set state='unknown',stopped_at=null
                where id in (${held!.workspaceId},${free!.workspaceId})`;
              await tx`update allrice_managed_browser_tasks t set status='running',completed_at=null
                from allrice_browser_workspaces w where t.id=w.task_id
                  and w.id in (${held!.workspaceId},${free!.workspaceId})`;
            });
            const locked = deferred();
            const unlock = deferred();
            const hold = db.begin(async (tx) => {
              await tx`select root_run_id from allrice_runtime_roots where root_run_id=${held!.rootRunId} for update`;
              locked.resolve();
              await unlock.promise;
            });
            try {
              await locked.promise;
              await expect(
                recordRecoveredDEntryBrowserStops(proofs, db),
              ).resolves.toEqual([free!.workspaceId]);
            } finally {
              unlock.resolve();
              await hold;
            }
            await db.begin(async (blocker) => {
              await blocker`select t.id from allrice_managed_browser_tasks t
                join allrice_browser_workspaces w on w.task_id=t.id
                where w.id=${held!.workspaceId} for update of t`;
              await expect(
                recordRecoveredDEntryBrowserStops(proofs, db),
              ).resolves.toEqual([free!.workspaceId]);
            });
            await expect(
              recordRecoveredDEntryBrowserStops(proofs, db),
            ).resolves.toEqual(proofs.map(({ workspaceId }) => workspaceId));
            expect(
              await db`select w.id,w.control_fence,t.status from allrice_browser_workspaces w
              join allrice_managed_browser_tasks t on t.id=w.task_id
              where w.id in (${held!.workspaceId},${free!.workspaceId}) order by w.id`,
            ).toEqual(
              original.map(({ id, control_fence }) => ({
                id,
                control_fence: control_fence + 1,
                status: 'canceled',
              })),
            );
          } catch (error) {
            scenarioFailure = error;
            throw error;
          } finally {
            await cleanUpSidebarScenario(scenarioFailure);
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
        if (kind === 'workspace' && outcome === 'screenshot_stage_recovery') {
          const browser = await chromium.launch({
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
            headless: true,
          });
          try {
            const context = await browser.newContext();
            await context.route(browserArgs.url, (route) =>
              route.fulfill({
                contentType: 'text/html',
                body: `<button id="details">Details</button><output>Clicks: 0</output>
                  <script>
                    const output = document.querySelector('output');
                    let clicks = 0;
                    document.getElementById('details').onclick = () => {
                      output.textContent = 'Clicks: ' + ++clicks;
                    };
                  </script>`,
              }),
            );
            type WorkspaceView = {
              workspaceId: string;
              profileId: string;
              fence: number;
              observation: BrowserObservation;
            };
            const open = await prepare(authority, {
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
            const opened = (await open()) as WorkspaceView;
            const output = context.pages()[0]!.locator('output');
            const act = async (view: WorkspaceView, action: BrowserAction) => {
              const call = await witness({
                command: 'act',
                workspaceId: view.workspaceId,
                profileId: view.profileId,
                fence: view.fence,
                observationId: view.observation.id,
                action,
              });
              const dispatch = await prepare(call);
              return (await dispatch()) as WorkspaceView;
            };
            const click = (view: WorkspaceView): BrowserAction => {
              const button = view.observation.elements.find(
                ({ label }) => label === 'Details',
              );
              if (!button)
                throw Error('Missing Details button in the observation');
              return { type: 'click', elementId: button.id };
            };
            const storageWrite = vi
              .spyOn(LocalStorageAdapter.prototype, 'put')
              .mockRejectedValueOnce(Error('Screenshot write failed'));
            try {
              await expect(act(opened, click(opened))).rejects.toThrow(
                'BROWSER_CONTROLLER_UNAVAILABLE',
              );
              expect(storageWrite).toHaveBeenCalledOnce();
            } finally {
              storageWrite.mockRestore();
            }
            expect(await output.textContent()).toBe('Clicks: 1');
            await expect(act(opened, click(opened))).rejects.toThrow(
              'BROWSER_CONTROLLER_UNAVAILABLE',
            );
            expect(await output.textContent()).toBe('Clicks: 1');
            const fresh = await act(opened, { type: 'observe' });
            expect(fresh.observation.id).not.toBe(opened.observation.id);
            expect(fresh.observation.screenshotObjectId).toBeTruthy();
            expect(fresh.observation.screenshotObjectId).not.toBe(
              opened.observation.screenshotObjectId,
            );
            expect(fresh.observation.text).toContain('Clicks: 1');
            const updated = await act(fresh, click(fresh));
            expect(updated.observation.revision).toBe(
              fresh.observation.revision + 1,
            );
            expect(await output.textContent()).toBe('Clicks: 2');
          } finally {
            await stopDEntryBrowserWorkspaces();
            await browser.close();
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
                const account = call.admission.account;
                const lock = account.lockVocationalAdmission;
                let admissions = 0;
                let firstAdmission: string | undefined;
                account.lockVocationalAdmission = async (active, tx) => {
                  await lock(active, tx);
                  if (++admissions === 1) {
                    const [attempt] = await tx<{ xid: string }[]>`
                      select pg_current_xact_id()::text as xid`;
                    firstAdmission = attempt!.xid;
                  }
                };
                const execute = executeVocationalCall({
                  ...call,
                  fact: { ...call.fact, sequence: ++nextSequence },
                  args: action,
                });
                try {
                  await Promise.race([
                    expect
                      .poll(() => transactionRetryCounts()[key] ?? 0, {
                        interval: 5,
                      })
                      .toBeGreaterThan(before),
                    execute.then(() => {
                      throw Error(
                        'Browser admission settled while Root was held',
                      );
                    }),
                  ]);
                  expect(firstAdmission).toBeDefined();
                  expect(
                    await db`select pg_xact_status(${firstAdmission!}::xid8) as status`,
                  ).toEqual([{ status: 'aborted' }]);
                  // Model a short Root holder that outlasts the default
                  // 25ms/50ms backoff while admission runs lock-free.
                  await delay(125);
                  expect(perform).toHaveBeenCalledOnce();
                } finally {
                  release.resolve();
                  await Promise.allSettled([heartbeat, execute]);
                }
                const result = await execute;
                expect(admissions).toBeGreaterThanOrEqual(2);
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
                ...dEntryBrowserAdmissionRetry,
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
            const quotaFailure = outcome === 'screenshot_stage_quota_failed';
            const writeFailure = outcome === 'screenshot_stage_write_failed';
            if (quotaFailure || writeFailure) {
              if (quotaFailure)
                await db`insert into allrice_storage_quotas(organization_id,workspace_id,limit_bytes)
                  select ${organizationId},${workspaceId},sum(size_bytes)
                  from allrice_storage_objects where organization_id=${organizationId}
                    and workspace_id=${workspaceId} and state<>'deleted'`;
              const write = vi.spyOn(LocalStorageAdapter.prototype, 'put');
              if (writeFailure)
                write.mockRejectedValueOnce(Error('Screenshot write failed'));
              try {
                await expect(dispatch()).rejects.toThrow(
                  'BROWSER_CONTROLLER_UNAVAILABLE',
                );
                expect(write).toHaveBeenCalledTimes(writeFailure ? 1 : 0);
              } finally {
                write.mockRestore();
              }
              expect(opened.observation.screenshotObjectId).toBeTruthy();
              expect(
                await db`select observation from allrice_browser_workspaces
                  where id=${opened.workspaceId}`,
              ).toEqual([{ observation: opened.observation }]);
              expect(
                await db`select o.snapshot->>'status' as status,i.result,
                  r.disposition,u.settled_amount::int
                  from allrice_browser_operation_inputs i
                  join allrice_runtime_operations o on o.id=i.operation_id
                  join allrice_runtime_operation_receipts r on r.operation_id=o.id
                    and r.payload->'signal'->>'type'='operation.stopped'
                  join allrice_runtime_reservations u on u.operation_id=o.id
                    and u.metric='tool_calls'
                  where i.browser_workspace_id=${opened.workspaceId}
                    and i.payload#>>'{action,type}'='click'`,
              ).toEqual([
                {
                  status: 'canceled',
                  result: { stopped: true },
                  disposition: 'applied',
                  settled_amount: 1,
                },
              ]);
              expect(
                await db`select id from allrice_storage_objects
                  where organization_id=${organizationId} and workspace_id=${workspaceId}
                    and category='exports' and media_type='image/png' and state='ready'`,
              ).toEqual([{ id: opened.observation.screenshotObjectId }]);
            } else {
              const next = (await dispatch()) as typeof opened;
              expect(next.observation.revision).toBe(
                opened.observation.revision + 1,
              );
              expect(next.observation.screenshotObjectId).toBeTruthy();
              const stale = await witness(act.arguments);
              await expect(prepareWithRetry(stale)).rejects.toThrow(
                'browser_authority_unavailable',
              );
            }
            expect(browser).toHaveBeenCalledOnce();
            expect(perform).toHaveBeenCalledTimes(2);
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
            const io = { get: 0, exists: 0, put: 0 };
            const observedStorage: StoragePort = Object.create(storage);
            const assertUnlocked = async (
              operation: keyof typeof io,
              id: string,
            ) => {
              io[operation]++;
              await db.begin(async (tx) => {
                expect(
                  await tx`select pg_try_advisory_xact_lock(
                  hashtextextended(${organizationId + ':' + workspaceId}::text,42)) as free`,
                ).toEqual([{ free: true }]);
                const [row] =
                  await tx`select id from allrice_storage_objects where id=${id} for update nowait`;
                expect(row?.id).toBe(id);
              });
            };
            observedStorage.get = async (object) => {
              await assertUnlocked('get', object.id);
              return storage.get(object);
            };
            observedStorage.exists = async (object) => {
              await assertUnlocked('exists', object.id);
              return storage.exists(object);
            };
            observedStorage.put = async (object, bytes) => {
              await assertUnlocked('put', object.id);
              return storage.put(object, bytes);
            };
            const stored = await executeDEntryProjectWorkspace(
              authority,
              observedStorage,
              db,
            );
            expect(stored).toMatchObject({
              saved: true,
              executed: false,
              fileCount: 2,
              version: 1,
            });
            expect(io).toEqual({ get: 0, exists: 1, put: 1 });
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
              observedStorage,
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
            expect(io).toEqual({ get: 1, exists: 3, put: 3 });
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

            const edit = (text: string) =>
              witness({
                action: 'apply',
                expectedHead: stored.project,
                proposal: {
                  files: [
                    {
                      path: 'src/main.mjs',
                      before: 'export const ready = true;\n',
                      after: text,
                    },
                  ],
                },
              });
            const losingEdit = await edit('export const ready = false;\n');
            const winningEdit = await edit('export const ready = 2;\n');
            const staged = deferred();
            const release = deferred();
            const delayedStorage: StoragePort = Object.create(observedStorage);
            delayedStorage.put = async (object, bytes) => {
              await observedStorage.put(object, bytes);
              staged.resolve();
              await release.promise;
            };
            const losing = executeDEntryProjectWorkspace(
              losingEdit,
              delayedStorage,
              db,
            );
            void losing.catch(() => {});
            try {
              await Promise.race([staged.promise, losing]);
              const winner = await executeDEntryProjectWorkspace(
                winningEdit,
                observedStorage,
                db,
              );
              expect(winner).toMatchObject({ saved: true, version: 2 });
              release.resolve();
              await expect(losing).rejects.toMatchObject({
                code: 'head_conflict',
              });
              expect(io).toEqual({ get: 3, exists: 5, put: 5 });
              await expect(
                executeDEntryProjectWorkspace(winningEdit, observedStorage, db),
              ).resolves.toEqual(winner);
              expect(
                await db`select revision,head_artifact_id from allrice_project_workspace_heads where root_run_id=${runId}`,
              ).toEqual([
                { revision: 1, head_artifact_id: winner.project.snapshot.id },
              ]);
              console.info(
                '[project-storage] isolated PostgreSQL',
                JSON.stringify({
                  open: { get: 0, exists: 1, put: 1 },
                  deliver: { get: 1, exists: 2, put: 2 },
                  apply: { get: 1, exists: 1, put: 1 },
                  storageIoWhileLocked: 0,
                }),
              );
            } finally {
              release.resolve();
              await Promise.allSettled([losing]);
            }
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
    30_000, // Live sidebar coverage starts Chromium and exercises two lock timeouts.
  );

  it(
    'publishes and reads four formats for each of two isolated Team returns, with no duplicate publication',
    () => testTeamReturns(false),
    60_000,
  );
  it(
    'resolves formal cross-workspace deliveries only inside their disclosed Team return',
    () => testTeamReturns(true),
    60_000,
  );
  it(
    'keeps Brand Media and personal memory independent of a revoked cross-workspace Office export on a later human turn',
    () => testTeamReturns(true, true),
    60_000,
  );

  async function testTeamReturns(
    crossWorkspace: boolean,
    humanFollowUp = false,
  ) {
    const gates = [
      'ALLRICE_CLOUD_RUNNER_ENABLED',
      'ALLRICE_RUNTIME_POLICY_ENABLED',
    ];
    const before = gates.map((gate) => process.env[gate]);
    for (const gate of gates) vi.stubEnv(gate, '1');
    const { db, storageRoot } = isolated;
    await openModelGate();

    async function startReturn(label: string) {
      const f = await setup(crossWorkspace);
      const host = f.initial;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const { organizationId, workspaceId, personId, nativeSessionId } = f.a;
      const employee = await requireEmployeePanelsAccess(
        f.context,
        { workspaceId, employeeInstanceId: f.a.employeeInstanceId },
        db,
      );
      const builtIn = crossWorkspace && label === 'N1';
      const plugin = builtIn
        ? undefined
        : await changeTeamTaskPlugin(
            f.context,
            employee,
            {
              operation: 'install',
              revision: 0,
              employeeIds: [f.a.employeeInstanceId],
            },
            signal,
            db,
          );
      const grantEpoch = await db.begin((tx) =>
        builtIn
          ? readDEntryTeamEpoch(tx, f.a)
          : readTeamTaskPluginGrant(tx, f.a),
      );
      if (!grantEpoch) throw Error('Missing fixture Team grant');
      const authorization:
        | { kind: 'built-in'; grantEpoch: string }
        | { grantEpoch: string; preferenceRevision: number } = builtIn
        ? { kind: 'built-in', grantEpoch }
        : { grantEpoch, preferenceRevision: 1 };
      const { skills } = await readOfficialSkillSources(
        signal,
        vocationalManagedTools,
      );
      const skill = skills.find(({ name }) => name === 'operations-review')!;
      expect(skill.requiredToolRefs).toContain('python.execute');
      const select = async () => {};
      const selection = {
        source: 'official' as const,
        workspaceId,
        installationId: skill.id,
      };
      const enabled = await manageOfficialVocationalSkill(
        f.context,
        {
          ...selection,
          operation: 'enable',
          requestId: randomUUID(),
          expectedRevision: 0,
          instanceId: f.a.employeeInstanceId,
        },
        select,
        vocationalManagedTools,
      );
      const science = skills.find(
        ({ name }) => name === 'scientific-analysis',
      )!;
      await manageOfficialVocationalSkill(
        f.context,
        {
          ...selection,
          installationId: science.id,
          requestId: randomUUID(),
          expectedRevision: 0,
          operation: 'enable',
          instanceId: f.a.employeeInstanceId,
        },
        select,
        vocationalManagedTools,
      );
      async function uploadNote(text: string) {
        const content = Buffer.from(text);
        const objectId = randomUUID();
        const checksum =
          'sha256:' + createHash('sha256').update(content).digest('hex');
        const pending = await createStorageMetadata(f.context, {
          id: objectId,
          workspaceId,
          category: 'uploads',
          mediaType: 'text/plain',
          sizeBytes: content.length,
          checksum,
          visibility: 'private',
          immutable: true,
          retentionUntil: null,
        });
        await new LocalStorageAdapter(storageRoot).put(
          pending.object,
          new Blob([text]).stream(),
        );
        await markStorageReady(f.context, objectId);
        await db`insert into allrice_file_references (organization_id,workspace_id,session_id,owner_id,object_id,file_name)
        values (${organizationId},${workspaceId},${f.a.threadId},${personId},${objectId},'notes.txt')`;
        return { kind: 'deliverable' as const, objectId, checksum };
      }
      const selected = await uploadNote('Lead input selected for ' + label);
      const unrelated = await uploadNote(
        'Unselected file in the same conversation',
      );
      const uploadMention = encodeEmployeeFileMention({
        threadId: f.a.threadId,
        label: 'notes.txt',
        pin: selected,
      });
      const requestId = randomUUID();
      const lead = await queue.enqueuePrompt(
        f.context,
        f.a,
        {
          requestId,
          input: {
            request: {
              requestId,
              sessionId: nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: label + '\n' + uploadMention }],
            },
          },
        },
        signal,
        undefined,
        builtIn ? { guardFirstPrompt: true } : undefined,
      );
      const admit = async (id: string) => {
        const reserved = (await queue.reserve(host))!;
        expect(reserved.id).toBe(id);
        const claim = (await queue.arm(host, reserved, 'dispatch'))!;
        const receipt = acceptance(claim);
        expect(await queue.accepted(host, claim, receipt)).toBe(true);
        return { claim, receipt };
      };
      const leadTask = await admit(lead.id);
      const spec = {
        generation: '4.0',
        threadId: f.a.threadId,
        vmId: host.vmId,
        personId,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: f.a.preset.employeeVersionId,
        rootSessionId: nativeSessionId,
      };
      const startRun = (
        runId: string,
        source: Parameters<typeof recordDEntryBusinessRunOrigin>[3],
      ) =>
        withDEntryBusinessAuthority(
          { address: f.a, host, source },
          signal,
          async (scope, tx) => {
            await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
          values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
            await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
          },
        );
      await startRun(lead.id, { kind: 'human', context: f.context });
      const colleagueRequest = randomUUID();
      const memberIssuer = {
        runId: lead.id,
        nativeSessionId,
        callId: randomUUID(),
      };
      const member = await queue.enqueueDelegation(
        host,
        f.b,
        {
          requestId: colleagueRequest,
          input: {
            delegation: memberIssuer,
            teamReturnAuthorization: authorization,
            request: {
              requestId: colleagueRequest,
              sessionId: f.b.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: 'Report the verified total' }],
            },
          },
        },
        signal,
      );
      const memberTask = await admit(member.id);
      const title = 'Cross workspace verified amount for ' + label;
      const contents = crossWorkspace ? await wordFixture(title) : undefined;
      const memberSpec = {
        ...spec,
        source: 'dsh-native-delegation',
        employeeInstanceId: f.b.employeeInstanceId,
        threadId: f.b.threadId,
        rootSessionId: f.b.nativeSessionId,
        employeeRelease: f.b.preset.employeeVersionId,
        adapterId: 'native-web',
        nativeRequestId: memberTask.receipt.messageId,
        loginSessionId: f.context.sessionId!,
      };
      const memberOwner = {
        organizationId,
        workspaceId: f.b.workspaceId,
        personId,
        vmId: host.vmId,
        vmInstanceId: host.instanceId,
        leaseEpoch: host.leaseEpoch,
        employeeInstanceId: f.b.employeeInstanceId,
        employeeRelease: memberSpec.employeeRelease,
      };
      const memberSource = {
        kind: 'delegation' as const,
        executionId: member.id,
        loginSessionId: memberSpec.loginSessionId,
        issuer: memberIssuer,
      };
      await withDEntryBusinessAuthority(
        { address: f.b, host, source: memberSource },
        signal,
        async (scope, tx) => {
          await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            values (${member.id},${organizationId},${f.b.workspaceId},${personId},'running',${tx.json(memberSpec)})`;
          await recordDEntryBusinessRunOrigin(
            tx,
            scope,
            member.id,
            memberSource,
          );
          await tx`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
            values (${organizationId},${f.b.workspaceId},${member.id},0,'step.started',${tx.json(
              {
                source: 'dsh-native-attempt',
                profile: memberSpec.adapterId,
                sessionId: f.b.nativeSessionId,
                parentSessionId: null,
                vmInstanceId: host.instanceId,
                nativeInstanceId: randomUUID(),
                leaseEpoch: host.leaseEpoch,
                attemptId: memberTask.receipt.attemptId,
                kind: 'assistant',
                cursor: memberTask.receipt.cursor,
                turn: 1,
                contributingRequestIds: [memberSpec.nativeRequestId],
              },
            )})`;
        },
      );
      const storage = new LocalStorageAdapter(storageRoot);
      type MemberDelivery = {
        versionId: string;
        seriesId: string;
        objectId: string;
        checksum: string;
      };
      let source: MemberDelivery | undefined;
      if (contents) {
        const {
          candidates: [candidate],
        } = await listDEntryNativeRunCandidates(memberOwner);
        if (
          !candidate ||
          candidate.runId !== member.id ||
          !candidate.attempt.turn
        )
          throw Error('Missing running member delivery candidate');
        const count = label === 'S1' ? 51 : 1;
        const files = Array.from({ length: count }, (_, index) => ({
          path:
            f.b.cwd +
            '/' +
            (index === 0 ? 'member-report.docx' : 'report-' + index + '.docx'),
          base64: contents.toString('base64'),
        }));
        for (let offset = 0; offset < files.length; offset += 8) {
          const result = await publishCapturedDEntryDelivery(
            candidate,
            {
              ticket: randomUUID(),
              sessionId: candidate.attempt.sessionId,
              turn: candidate.attempt.turn,
              cursor: candidate.attempt.cursor,
              attemptId: candidate.attempt.attemptId,
              callId: randomUUID(),
              callSequence: candidate.attempt.cursor + 1 + offset,
              files: files.slice(offset, offset + 8),
            },
            storage,
            (tx) =>
              assertDEntryNativeDeliveryRun(tx, candidate, memberOwner, signal),
            signal,
            db,
          );
          expect(result.outcome).toBe('published');
          expect(result.versionIds).toHaveLength(
            Math.min(8, files.length - offset),
          );
        }
        [source] = await db<
          MemberDelivery[]
        >`select v.id as "versionId",v.series_id as "seriesId",
          v.object_id as "objectId",o.checksum
          from allrice_deliverable_versions v join allrice_workbench_artifacts a on a.version_id=v.id
          join allrice_storage_objects o on o.id=v.object_id
          where a.run_id=${member.id} and v.file_name='member-report.docx'`;
        if (!source) throw Error('Missing persisted member delivery');
      }
      const replaceMemberDocument = async (original: MemberDelivery) => {
        const context = await authenticateSession(f.login.token, {
          organizationId,
          workspaceId: f.b.workspaceId,
        });
        if (!context || !contents)
          throw Error('Missing member delivery fixture');
        const versionId = randomUUID();
        const pending = await createStorageMetadata(context, {
          id: randomUUID(),
          workspaceId: f.b.workspaceId,
          category: 'exports',
          mediaType: officeMediaTypes.docx,
          sizeBytes: contents.length,
          checksum: original.checksum,
          visibility: 'private',
          immutable: true,
          retentionUntil: null,
        });
        await storage.put(
          pending.object,
          new Blob([new Uint8Array(contents)]).stream(),
        );
        await markStorageReady(context, pending.object.id);
        await db`insert into allrice_deliverable_versions
          (id,organization_id,workspace_id,owner_id,object_id,series_id,version,parent_version_id,session_id,file_name,format)
          values(${versionId},${organizationId},${f.b.workspaceId},${personId},${pending.object.id},
            ${original.seriesId},2,${original.versionId},${f.b.threadId},'member-report.docx','docx')`;
      };
      await db`update allrice_runs set state='succeeded' where id=${member.id}`;
      await db`update allrice_runs set state='succeeded' where id=${lead.id}`;
      for (const task of [memberTask, leadTask]) {
        expect(
          await queue.terminal(
            host,
            task.claim,
            'succeeded',
            task.receipt.receiptId,
            task.receipt,
          ),
        ).toBe(true);
      }
      const [delivery] = await readDEntryTeamReturns(db, host, lead.id);
      expect(delivery?.members.map(({ id }) => id)).toEqual([member.id]);
      const prepareReport = () =>
        resolveAccountTeamReturn(
          host,
          delivery!,
          signal,
          async ({ items }) => ({
            results: items.map(() => ({
              ok: true,
              result: 'Verified result',
            })),
          }),
          async () => ({ enabled: true, revision: 1 }),
        );
      const report = source ? await prepareReport() : undefined;
      const replay = source ? await prepareReport() : undefined;
      expect(replay?.text).toBe(report?.text);
      const returned = await queue.enqueueTeamReturn(
        host,
        delivery!,
        report?.text ?? label,
        grantEpoch,
        [member.id],
        async () => true,
        signal,
      );
      const reservedReturn = (await queue.reserve(host))!;
      expect(reservedReturn.id).toBe(returned.id);
      const claim = (await queue.arm(host, reservedReturn, 'dispatch'))!;
      const nativeReceipt = acceptance(claim);
      const readStatus = () =>
        readAccountDelegationStatuses(
          host,
          f.context,
          { threadId: f.a.threadId, statusIds: [member.id] },
          signal,
          { readResult: async () => 'Verified result' },
        );
      if (source)
        expect(
          (await readStatus()).statuses[0]!.delegatedArtifacts,
        ).toBeUndefined();
      if (source) {
        if (label === 'S1') {
          // An officially delivered file can expire between report capture
          // and the exact native offer. The other 50 references still publish.
          await db`update allrice_storage_objects o set retention_until=clock_timestamp()
            from allrice_deliverable_versions v join allrice_workbench_artifacts a on a.version_id=v.id
            where a.run_id=${member.id} and v.file_name='report-50.docx' and o.id=v.object_id`;
        }
        const offer = await prepareAccountTeamReturn(
          (use) =>
            db
              .begin(async (tx) => ({ value: await use(signal, tx) }))
              .then(({ value }) => value),
          host,
          f.a,
          claim,
          async () => ({ enabled: true, revision: 1 }),
          signal,
        );
        expect(offer?.text).toBe('团队任务的结果已返回。');
      } else {
        await db`update allrice_d_entry_task_queue
          set input=jsonb_set(input, '{teamReturnDisclosedMemberIds}', ${db.json([member.id])}::jsonb)
          where id=${claim.id}`;
      }
      if (source)
        expect(
          (await readStatus()).statuses[0]!.delegatedArtifacts,
        ).toBeUndefined();
      expect(await queue.accepted(host, claim, nativeReceipt)).toBe(true);
      const [storedReturn] = await db<{ input: typeof claim.input }[]>`
        select input from allrice_d_entry_task_queue where id=${claim.id}`;
      if (!storedReturn) throw Error('Missing sealed Team return');
      const { input } = storedReturn;
      if (source && label === 'S1') {
        const request = input.request as { content: { text: string }[] };
        const report = JSON.parse(
          request.content[0]!.text.split('\n').slice(1).join('\n'),
        );
        expect(report.reports[0].delegatedArtifactIds).toHaveLength(50);
      }
      const received = source
        ? ((await readStatus()).statuses[0]!.delegatedArtifacts ?? [])
        : [];
      const reference = received.find(
        ({ fileName }) => fileName === 'member-report.docx',
      );
      if (source)
        expect(reference).toMatchObject({
          kind: 'delegated-artifact',
          fileName: 'member-report.docx',
          format: 'docx',
        });
      const issuer = {
        runId: lead.id,
        nativeSessionId,
        callId: claim.requestId,
      };
      const authority = {
        issuer,
        authorization,
        messageId: nativeReceipt.messageId,
        memberIds: [member.id],
      };
      const runId = claim.id;
      await startRun(runId, {
        kind: 'delegation',
        issuer,
        executionId: runId,
        loginSessionId: f.context.sessionId!,
      });
      const executionId = randomUUID();
      const attemptId = randomUUID();
      const occurrence = {
        sessionId: nativeSessionId,
        messageId: authority.messageId,
        requestId: claim.requestId,
        turn: 2,
        scopeId: randomUUID(),
      };
      const teamReturn = {
        kind: 'team-return' as const,
        occurrence,
        sequence: nativeReceipt.cursor,
        digest: runtimePolicyDigest([label]),
      };
      const account = {
        context: f.context,
        session: f.a,
        memoryPrompt: undefined,
        vocationalSource: {
          ...host,
          taskId: runId,
          taskClaimId: claim.claimId,
          loginSessionId: f.context.sessionId!,
        },
        teamReturnVocational: {
          authority,
          readPrompt: async () => null,
          async prepareLock() {
            const fence = await readSkillDispatchFence(f.a, signal, db);
            const preference = {
              snapshot: { enabled: true, revision: 1 },
              mutationVersion: readTeamTaskEmployeeVersion(f.a),
            };
            const lock: NonNullable<
              DEntryDataAction['lockTeamReturn']
            > = async (tx, active, locked) => {
              await assertAccountTeamReturn(
                tx,
                host,
                f.a,
                { ...claim, input },
                active,
                preference,
                false,
                locked,
              );
              if (!(await matchesSkillDispatchFence(f.a, fence, active, tx)))
                throw new RuntimePolicyError(
                  'd_entry_tool_authority_unavailable',
                );
            };
            return lock;
          },
        },
        goal: undefined,
        messages: undefined,
        attempt: { delegated: false },
        execution: { runId, executionId },
        async lockVocationalAdmission(
          active: AbortSignal,
          tx: Parameters<typeof assertDEntryAccountHostWriter>[0],
        ) {
          await assertDEntryAccountHostWriter(tx, host, true);
          active.throwIfAborted();
        },
        async assertAdmission(active: AbortSignal) {
          active.throwIfAborted();
        },
      };
      const refs = [
        'workspace.export.create',
        'workspace.document.read',
        'workspace.skill.read',
      ];
      const declared = vocationalTools.filter(({ ref }) => refs.includes(ref));
      const observation = {
        request: null,
        human: null,
        teamReturn,
        proofState: 'adopted' as const,
        vocationalToolVersions: declared.map(({ name, version }) => ({
          name,
          version,
        })),
      };
      const admission = (await prepareVocationalAdmission(
        account,
        observation,
        signal,
      ))!;
      expect(Object.keys(admission.declarations).sort()).toEqual(
        refs.toSorted(),
      );
      for (const invalid of [
        { ...account, teamReturnVocational: undefined },
        { ...account, attempt: { delegated: true } },
        { ...account, messages: [{ messageId: 'schedule' }] },
        { ...account, goal: {} },
      ]) {
        await expect(
          prepareVocationalAdmission(
            invalid as typeof account,
            observation,
            signal,
          ),
        ).rejects.toThrow('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');
      }
      await expect(
        prepareVocationalAdmission(
          account,
          {
            ...observation,
            teamReturn: {
              ...teamReturn,
              occurrence: { ...occurrence, messageId: randomUUID() },
            },
          },
          signal,
        ),
      ).rejects.toThrow('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');

      const receipt = {
        run: { runId, organizationId, workspaceId, ownerId: personId },
        request: {
          source: 'dsh-native-execution-evidence-v1' as const,
          kind: 'request' as const,
          b: runId,
          executionId,
          gatewayCallId: randomUUID(),
          nativeAttemptId: attemptId,
          nativeCursor: nativeReceipt.cursor,
          turn: 2,
          adoptedModelConfiguration: null,
          contributingRequestIds: [claim.requestId],
          managedTools: admission.declarations,
          human: null,
          teamReturn,
          teamReturnAuthority: authority,
        },
      };
      await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${db.json(
        {
          source: 'dsh-native-attempt',
          sessionId: nativeSessionId,
          parentSessionId: null,
          attemptId,
          kind: 'assistant',
          turn: 2,
          cursor: nativeReceipt.cursor,
          vmInstanceId: host.instanceId,
          leaseEpoch: host.leaseEpoch,
          contributingRequestIds: [claim.requestId],
        },
      )}),(${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${db.json(receipt.request)})`;
      let sequence = nativeReceipt.cursor + 1;
      const confirmedWorkspaceExportCalls: {
        turn: number;
        callId: string;
      }[] = [];
      const call = (ref: string, args: unknown, callId = randomUUID()) => {
        const tool = vocationalTools.find(({ ref: name }) => name === ref);
        const pending = executeVocationalCall({
          admission,
          receipt,
          args,
          workerId: randomUUID(),
          storageRoot,
          signal,
          fact: {
            attemptId,
            teamReturn,
            assistantSequence: ++sequence,
            sequence: ++sequence,
            name: tool?.name ?? ref,
            callId,
            executionSessionRef: nativeSessionId,
            executionParentRef: null,
            dispatch: {
              kind: 'sealed-handler',
              version: tool?.version ?? runtimePolicyDigest(ref),
            },
            confirmedWorkspaceExportCalls: [...confirmedWorkspaceExportCalls],
          },
        });
        return { callId, pending };
      };
      async function countPublished() {
        const [row] = await db<
          { count: number }[]
        >`select count(*)::int as count from allrice_workbench_artifacts where run_id=${runId}`;
        return row?.count;
      }
      async function revokeSkill() {
        await manageOfficialVocationalSkill(
          f.context,
          {
            ...selection,
            operation: 'disable',
            requestId: randomUUID(),
            expectedRevision: enabled.revision,
            instanceId: f.a.employeeInstanceId,
          },
          select,
          vocationalManagedTools,
        );
      }
      const revokeTeam = () => {
        if (!plugin) throw Error('Legacy Team fixture required');
        return changeTeamTaskPlugin(
          f.context,
          employee,
          {
            operation: 'uninstall',
            revision: plugin.revision,
          },
          signal,
          db,
        );
      };
      async function rejectForgedReturn() {
        await db`update allrice_d_entry_task_queue
        set input=input-'teamReturnToLead' where id=${runId}`;
        try {
          const result = await call('workspace.export.create', {
            format: 'text',
            fileName: 'forged',
            content: 'must not publish',
          }).pending;
          expect(result).toMatchObject({
            outcome: 'rejected',
            code: 'EXPORT_AUTHORITY_UNAVAILABLE',
          });
          expect(await countPublished()).toBe(0);
        } finally {
          await db`update allrice_d_entry_task_queue set input=${db.json(input)} where id=${runId}`;
        }
      }
      async function testRevisionRecovery(parentObjectId: string) {
        const args = {
          fileName: label + '-report',
          format: 'docx',
          content: 'Revised total 43',
          parentObjectId,
        };
        const original = await call('workspace.export.create', args).pending;
        expect(original.outcome).toBe('result');
        const artifact = JSON.parse(original.text);
        expect(artifact.version).toBe(2);
        const countObjects = async () => {
          const [row] = await db<{ count: number }[]>`
          select count(*)::int as count from allrice_storage_objects
          where organization_id=${organizationId} and workspace_id=${workspaceId}`;
          return row!.count;
        };
        const totalObjects = await countObjects();
        await db`insert into allrice_storage_quotas(organization_id,workspace_id,limit_bytes)
        select ${organizationId},${workspaceId},sum(size_bytes)
        from allrice_storage_objects where organization_id=${organizationId} and workspace_id=${workspaceId}
          and state<>'deleted'`;
        try {
          const retry = call('workspace.export.create', args);
          expect(JSON.parse((await retry.pending).text)).toMatchObject({
            objectId: artifact.objectId,
            versionId: artifact.versionId,
          });
          expect(await countObjects()).toBe(totalObjects);
          confirmedWorkspaceExportCalls.push({
            turn: 2,
            callId: retry.callId,
          });
        } finally {
          await db`delete from allrice_storage_quotas where organization_id=${organizationId} and workspace_id=${workspaceId}`;
        }
      }
      async function testFileWithdrawal(id: string) {
        expect(
          await db.begin((tx) =>
            readDEntryReturnFileProofs(tx, f.a, [id], true),
          ),
        ).toEqual([id]);
        await db`update allrice_storage_objects set retention_until=clock_timestamp() where id=${selected.objectId}`;
        expect(
          await db.begin((tx) =>
            readDEntryReturnFileProofs(tx, f.a, [id], true),
          ),
        ).toEqual([]);
      }
      const preview = (id: string) =>
        db.begin((tx) =>
          authorizeDEntryAccountPreviewTransaction(
            tx,
            {
              organizationId,
              workspaceId,
              personId,
              loginSessionId: f.context.sessionId!,
              rootEmployeeInstanceId: f.a.employeeInstanceId,
              rootThreadId: f.a.threadId,
              rootNativeSessionId: nativeSessionId,
              employeeIds: [f.a.employeeInstanceId],
              delegatedArtifact: {
                vmId: host.vmId,
                referenceId: id,
                format: 'docx',
              },
            },
            signal,
          ),
        );
      const publishPreview = (
        sources: Awaited<ReturnType<typeof preview>>['sources'],
        write: () => void,
      ) =>
        publishDEntryAccountOutput(
          {
            organizationId,
            workspaceId,
            personId,
            loginSessionId: f.context.sessionId!,
            owner: {
              vmId: host.vmId,
              instanceId: host.instanceId,
              leaseEpoch: host.leaseEpoch,
              generation: host.generation,
              accountId: randomUUID(),
              jobId: f.jobId,
            },
            sources,
          },
          f.login.token,
          signal,
          write,
          db,
        );
      const inspect = (referenceIds: readonly string[]) =>
        db.begin((tx) =>
          readDEntryDelegatedArtifacts(
            tx,
            f.a,
            { referenceIds },
            { loginSessionId: f.context.sessionId, lock: true, signal },
          ),
        );
      async function verifyBatchBudget() {
        expect(received).toHaveLength(50);
        const measurements = [];
        const original = db.options.debug;
        for (const size of [0, 1, 8, 50]) {
          const connections = new Set<number>();
          let queries = 0;
          db.options.debug = (connection, sql) => {
            if (/^(?:begin|commit|rollback)\b/u.test(sql)) return;
            connections.add(connection);
            queries++;
          };
          try {
            const rows = await inspect(
              received.slice(0, size).map(({ id }) => id),
            );
            expect(rows).toHaveLength(size);
            expect(connections.size).toBe(size ? 1 : 0);
            measurements.push(queries);
          } finally {
            db.options.debug = original;
          }
        }
        console.info(
          'Delegated artifacts PG statements for 0/1/8/50:',
          measurements,
        );
        expect(measurements[0]).toBe(0);
        expect(measurements[1]).toBeGreaterThan(0);
        expect(measurements[1]).toBeLessThanOrEqual(12);
        expect(measurements.slice(1)).toEqual(Array(3).fill(measurements[1]));
      }
      async function exerciseDelegatedRead(foreign?: string) {
        if (!source || !reference) throw Error('Missing received reference');
        expect(JSON.stringify(reference)).not.toContain(source.objectId);
        expect(reference.id).not.toBe(source.versionId);
        await expect(
          db.begin((tx) =>
            readDEntryVocationalDocumentFile(
              tx,
              lead.id,
              {
                session: f.a,
                taskId: lead.id,
                taskClaimId: leadTask.claim.claimId,
                loginSessionId: f.context.sessionId!,
              },
              { objectId: reference.id },
            ),
          ),
        ).rejects.toMatchObject({ code: 'cloud_input_not_authorized' });
        for (const id of [
          source.objectId,
          randomUUID(),
          ...(foreign ? [foreign] : []),
        ]) {
          expect(
            await call('workspace.document.read', { objectId: id }).pending,
          ).toMatchObject({
            outcome: 'rejected',
            code: 'TOOL_RESOURCE_UNAVAILABLE',
          });
          await expect(preview(id)).rejects.toMatchObject({
            code: 'authorization_denied',
          });
        }
        for (const objectId of [source.objectId, reference.id])
          await expect(
            db.begin((tx) =>
              readDEntryRunInputFile(
                tx,
                runId,
                {
                  session: f.a,
                  taskId: claim.id,
                  taskClaimId: claim.claimId,
                  teamReturn: authority,
                },
                { objectId },
              ),
            ),
          ).rejects.toMatchObject({ code: 'cloud_input_not_authorized' });
        expect(
          await call('workspace.export.create', {
            fileName: 'illegal-parent',
            format: 'docx',
            content: title,
            parentObjectId: reference.id,
          }).pending,
        ).toMatchObject({
          outcome: 'rejected',
          code: 'EXPORT_PARENT_UNAVAILABLE',
        });
        const read = await call('workspace.document.read', {
          objectId: reference.id,
        }).pending;
        expect(read).toMatchObject({
          outcome: 'result',
          skillSource: { returnFileProofId: expect.any(String) },
        });
        const document = JSON.parse(read.text);
        expect(document.source).toEqual(reference);
        expect(document.text).toContain(title);
        expect(read.text).not.toContain(source.objectId);
        const proof =
          read.outcome === 'result' && read.skillSource?.returnFileProofId;
        if (!proof) throw Error('Missing return document proof');
        expect(
          await db.begin((tx) =>
            readDEntryReturnFileProofs(tx, f.a, [proof], true),
          ),
        ).toEqual([proof]);
        const allowed = await preview(reference.id);
        expect(allowed).toMatchObject({
          object: {
            id: source.objectId,
            workspaceId: f.b.workspaceId,
            checksum: source.checksum,
          },
        });
        const path = '/.allrice-delegated-artifacts/' + reference.id + '.docx';
        const request = accountPreviewRequest('workspaceFiles/readBytes', {
          args: { workspaceFileScopeId: nativeSessionId, path, options: {} },
        });
        const data = await readAccountDelegatedPreview(
          request,
          reference,
          allowed.object!,
          new LocalStorageAdapter(storageRoot),
          signal,
        );
        const reply = await accountPreviewResult('rpc', request, {
          absolutePath: path,
          data,
        }).formData();
        const write = vi.fn();
        await publishPreview(allowed.sources, write);
        expect(write).toHaveBeenCalledTimes(1);
        expect(
          Buffer.from(await (reply.get('bytes-0') as Blob).arrayBuffer())
            .subarray(0, 5)
            .toString(),
        ).toBe('%PDF-');
        return { proof, reference, text: document.text as string };
      }
      async function exerciseDelegatedWithdrawal(
        proof: string,
        output: { objectId: string; checksum: string },
      ) {
        if (!source || !reference) throw Error('Missing received reference');
        const current = () => inspect([reference.id]);
        const lineage = () =>
          db.begin((tx) => readDEntryReturnFileProofs(tx, f.a, [proof], true));
        const checkWithdrawn = async () => {
          expect(await current()).toEqual([]);
          expect(await lineage()).toEqual([]);
          await expect(preview(reference.id)).rejects.toMatchObject({
            code: 'authorization_denied',
          });
        };
        expect(await current()).toHaveLength(1);
        const mention = (send: () => Promise<void>) =>
          db.begin((tx) =>
            withEmployeeFileMentions(
              f.context,
              {
                workspaceId,
                employeeInstanceId: f.a.employeeInstanceId,
                threadId: f.a.threadId,
                employeeVersionId: f.a.preset.employeeVersionId,
              },
              [{ kind: 'deliverable', ...output }],
              signal,
              async () => {},
              send,
              {
                transaction: tx as unknown as ReturnType<
                  typeof database.getDatabase
                >,
              },
            ),
          );
        const sent = vi.fn(async () => {});
        const file = () => readWorkbenchFile(f.context, output.objectId);
        const readFileInAllTransactions = [
          file,
          () =>
            db.begin((tx) => readWorkbenchFile(f.context, output.objectId, tx)),
          () =>
            withDedicatedCallerTransaction(db, (tx) => {
              expect(() => tx.begin).toThrow('authorization_denied');
              return readWorkbenchFile(f.context, output.objectId, tx);
            }),
        ];
        const portalPreview = () =>
          readWorkbenchFileForPortal(f.context, output.objectId, 'employee');
        const directory = () =>
          readWorkbenchDeliverables(f.context, { workspaceId });
        const directoryEntry = () =>
          readWorkbenchDeliverables(f.context, {
            workspaceId,
            objectId: output.objectId,
          });
        const badge = () => readWorkbenchDeliverableIds(f.context, workspaceId);
        expect(
          await getStoredFileForDownload(f.context, output.objectId),
        ).toMatchObject({
          derived: true,
        });
        const rootFile = await file();
        expect(rootFile.object).toMatchObject({ id: output.objectId });
        for (const read of readFileInAllTransactions.slice(1))
          expect(await read()).toEqual(rootFile);
        const legacyFiles = () => listWorkspaceFiles(f.context, workspaceId);
        const legacyVersions = () =>
          listDeliverableVersions({
            context: f.context,
            workspaceId,
            objectId: output.objectId,
          });
        expect(await legacyFiles()).toContainEqual(
          expect.objectContaining({ id: output.objectId }),
        );
        expect(await legacyVersions()).toContainEqual(
          expect.objectContaining({ objectId: output.objectId }),
        );
        const legacy = await createChatSession(
          f.context,
          {
            workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
            title: '旧工作区挂接边界',
          },
          { executionGeneration: '3.x' },
        );
        await expect(
          linkWorkspaceFileToSession({
            context: f.context,
            workspaceId,
            sessionId: legacy.id,
            objectId: output.objectId,
          }),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect((await portalPreview()).object.id).toBe(output.objectId);
        expect((await directoryEntry()).files).toMatchObject([
          { objectId: output.objectId },
        ]);
        expect(await badge()).toContain(output.objectId);
        await mention(sent);
        expect(sent).toHaveBeenCalledTimes(1);
        const defaultSend = vi.fn(async () => {});
        await withEmployeeFileMentions(
          f.context,
          {
            workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
            threadId: f.a.threadId,
            employeeVersionId: f.a.preset.employeeVersionId,
          },
          [{ kind: 'deliverable', ...output }],
          signal,
          async () => {},
          defaultSend,
        );
        expect(defaultSend).toHaveBeenCalledWith(
          [
            expect.objectContaining({
              object: expect.objectContaining({ id: output.objectId }),
            }),
          ],
          expect.any(Function),
          expect.any(AbortSignal),
        );
        await db`update allrice_storage_objects set retention_until=clock_timestamp() where id=${output.objectId}`;
        await expect(
          getStoredFileForDownload(f.context, output.objectId),
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(mention(sent)).rejects.toMatchObject({
          code: 'not_found',
        });
        for (const read of readFileInAllTransactions)
          await expect(read()).rejects.toMatchObject({ code: 'not_found' });
        expect(sent).toHaveBeenCalledTimes(1);
        expect(await current()).toHaveLength(1);
        await db`update allrice_storage_objects set retention_until=null where id=${output.objectId}`;

        const expiry = new Date(Date.now() + 120_000);
        await db`update allrice_storage_objects set retention_until=${expiry} where id=${source.objectId}`;
        const expiryError = () => {
          throw Error('source expired before delivery');
        };
        const { proofs, assertCurrent } = await db.begin((tx) =>
          pinDEntryReturnFileProofValidity(tx, f.a, [proof], expiryError),
        );
        expect(proofs[0]?.deadline).toBe(expiry.getTime());
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(expiry);
          expect(assertCurrent).toThrow('source expired before delivery');
        } finally {
          vi.useRealTimers();
        }
        await db`update allrice_storage_objects set retention_until=null where id=${source.objectId}`;
        const authorizedResponse = await preview(reference.id);
        const finalWrite = vi.fn();
        await db.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${organizationId + ':' + f.b.workspaceId}::text,42))`;
          await expect(current()).rejects.toMatchObject({ code: '55P03' });
        });
        expect(await current()).toHaveLength(1);
        for (const lock of ['advisory', 'settings'] as const) {
          await db.begin(async (holder) => {
            if (lock === 'advisory')
              await holder`select pg_advisory_xact_lock(hashtextextended(${dEntryReleasePolicyKey},0))`;
            else
              expect(
                await holder`select id from allrice_settings
                where scope_type='system' and key=${dEntryReleasePolicyKey} for update`,
              ).toHaveLength(1);
            await expect(
              db.begin(async (tx) => {
                await tx`set local statement_timeout = '1000ms'`;
                return readDEntryReturnFileProofs(tx, f.a, [proof], true);
              }),
            ).rejects.toMatchObject({ code: '55P03' });
          });
          expect(await lineage()).toEqual([proof]);
        }
        const [localProof] = await db.begin((tx) =>
          recordDEntryDerivedFileMentions(tx, f.a, runId, randomUUID(), [
            { ...output, fileThreadId: f.a.threadId },
          ]),
        );
        if (!localProof) throw Error('Missing same-workspace proof');
        const mixed = () =>
          db.begin(async (tx) => {
            await tx`set local statement_timeout = '1000ms'`;
            return readDEntryReturnFileProofs(
              tx,
              f.a,
              [proof, localProof],
              true,
            );
          });
        await db.begin(async (holder) => {
          await holder`select pg_advisory_xact_lock(hashtextextended(${dEntryReleasePolicyKey},0))`;
          await holder`select id from allrice_storage_objects where id=${output.objectId} for update`;
          // The mixed proof must fail on policy before it reaches the local row.
          await expect(mixed()).rejects.toMatchObject({
            code: '55P03',
            message: 'D entry release policy is being published',
          });
        });
        expect(await mixed()).toEqual([proof, localProof]);

        await db`update allrice_employee_assignments set active=false
          where id=(select assignment_id from allrice_employee_instances where id=${f.b.employeeInstanceId})`;
        await checkWithdrawn();
        await expect(readStatus()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        await db`update allrice_employee_assignments set active=true
          where id=(select assignment_id from allrice_employee_instances where id=${f.b.employeeInstanceId})`;
        expect(await current()).toHaveLength(1);

        const revokeFile =
          () => db`update allrice_storage_objects set retention_until=clock_timestamp()
          where id=${source.objectId}`;
        const put = LocalStorageAdapter.prototype.put;
        const blocked = vi
          .spyOn(LocalStorageAdapter.prototype, 'put')
          .mockImplementationOnce(async function (
            this: LocalStorageAdapter,
            ...args
          ) {
            await put.apply(this, args);
            await revokeFile();
          });
        try {
          const result = await call('workspace.export.create', {
            format: 'docx',
            fileName: 'pending-withdrawn-source',
            content: title,
          }).pending;
          expect(blocked).toHaveBeenCalledTimes(1);
          expect(result).toMatchObject({
            outcome: 'rejected',
            code: 'EXPORT_AUTHORITY_UNAVAILABLE',
          });
        } finally {
          blocked.mockRestore();
        }
        expect(await countPublished()).toBe(5);
        await expect(
          publishPreview(authorizedResponse.sources, finalWrite),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(finalWrite).not.toHaveBeenCalled();
        await checkWithdrawn();
        await expect(
          getStoredFileForDownload(f.context, output.objectId),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await expect(file()).rejects.toMatchObject({ code: 'not_found' });
        expect(await legacyFiles()).not.toContainEqual(
          expect.objectContaining({ id: output.objectId }),
        );
        await expect(legacyVersions()).rejects.toMatchObject({
          code: 'not_found',
        });
        await expect(portalPreview()).rejects.toMatchObject({
          code: 'not_found',
        });
        await expect(directoryEntry()).rejects.toMatchObject({
          code: 'not_found',
        });
        const files = (await directory()).files;
        expect(files).not.toContainEqual(
          expect.objectContaining({ objectId: output.objectId }),
        );
        expect(files).toContainEqual(
          expect.objectContaining({
            objectId: unrelated.objectId,
            category: 'upload',
          }),
        );
        expect(await badge()).not.toContain(output.objectId);
        sent.mockClear();
        await expect(mention(sent)).rejects.toMatchObject({
          code: 'not_found',
        });
        expect(sent).not.toHaveBeenCalled();
        expect(
          (await readStatus()).statuses[0]!.delegatedArtifacts,
        ).toBeUndefined();
        await expect(
          db.begin((tx) =>
            assertAccountTeamReturn(tx, host, f.a, { ...claim, input }, signal),
          ),
        ).rejects.toBeInstanceOf(AccountTeamReturnRevoked);
        await db`update allrice_storage_objects set retention_until=null where id=${source.objectId}`;
        expect(await current()).toHaveLength(1);

        const [savedLogin] = await db<
          { expires_at: Date }[]
        >`select expires_at from allrice_sessions where id=${f.context.sessionId!}`;
        await db`update allrice_sessions set expires_at=clock_timestamp() where id=${f.context.sessionId!}`;
        await checkWithdrawn();
        await db`update allrice_sessions set expires_at=${savedLogin!.expires_at} where id=${f.context.sessionId!}`;
        expect(await current()).toHaveLength(1);

        await replaceMemberDocument(source);
        await checkWithdrawn();
        expect(
          (await readStatus()).statuses[0]!.delegatedArtifacts,
        ).toBeUndefined();
      }
      async function exerciseHumanFollowUp(proof: string) {
        if (!source || !reference)
          throw Error('Missing received Office source');
        const identity = {
          organizationId,
          workspaceId,
          personId,
          employeeInstanceId: f.a.employeeInstanceId,
          employeeVersionId: f.a.preset.employeeVersionId,
          employeeRevision: f.a.preset.employeeRevision,
          threadId: f.a.threadId,
        };
        await addEmployeeInstanceModule(
          f.context,
          {
            workspaceId,
            instanceId: identity.employeeInstanceId,
            release: brandMediaRelease,
            requestId: randomUUID(),
          },
          db,
          { identity, signal },
        );
        const brandGrant = () =>
          db.begin((tx) => readAccountBrandMediaGrant(tx, f.a));
        const brand = await brandGrant();
        expect(brand).toMatch(/^sha256:/u);
        const [employeeRow] = await db<{ employee_id: string }[]>`
          select a.employee_id from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
          where i.id=${identity.employeeInstanceId}`;
        if (!employeeRow) throw Error('Missing memory owner');
        const memory = {
          summary: '个人记忆组合回归',
          details: '仅保存到当前员工的个人记忆',
        };
        await db.begin((tx) =>
          insertEmployeeMemoryPair(
            tx,
            f.context,
            {
              organizationId,
              workspaceId,
              ownerId: personId,
              instanceId: identity.employeeInstanceId,
              employeeId: employeeRow.employee_id,
            },
            memory,
            {
              sourceType: 'user',
              sourceId: null,
              sourceLabel: 'fixture owner confirmed',
              trust: 'user_confirmed',
              lifecycleState: 'durable',
              confidence: 1,
              memoryClass: 'work_note',
            },
          ),
        );
        const memories = () =>
          listPersonalEmployeeMemories(
            f.context,
            workspaceId,
            identity.employeeInstanceId,
          );
        const memoryBefore = await memories();
        expect(memoryBefore.active).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ summary: memory.summary }),
          ]),
        );

        await db`update allrice_runs set state='succeeded' where id=${runId}`;
        expect(
          await queue.terminal(
            host,
            claim,
            'succeeded',
            nativeReceipt.receiptId,
            nativeReceipt,
          ),
        ).toBe(true);
        const requestId = randomUUID();
        const instructions = '用同事的跨区交付物生成 Word 文档';
        const followUp = await queue.enqueuePrompt(
          f.context,
          f.a,
          {
            requestId,
            input: {
              request: {
                requestId,
                sessionId: nativeSessionId,
                mode: 'queue',
                content: [{ type: 'text', text: instructions }],
              },
            },
          },
          signal,
        );
        const next = await admit(followUp.id);
        await startRun(followUp.id, { kind: 'human', context: f.context });
        const execution = { runId: followUp.id, executionId: randomUUID() };
        const nativeAttemptId = randomUUID();
        const human = {
          kind: 'ordinary-human-message' as const,
          sequence: next.receipt.cursor,
          digest: runtimePolicyDigest(instructions),
          occurrence: {
            requestId,
            messageId: next.receipt.messageId,
            sessionId: nativeSessionId,
            turn: 3,
            scopeId: randomUUID(),
          },
        };
        const tool = declared.find(
          ({ ref }) => ref === 'workspace.export.create',
        )!;
        const admitted = await prepareVocationalAdmission(
          {
            ...account,
            teamReturnVocational: undefined,
            returnFileProofIds: [proof],
            memoryPrompt: { revoked: signal, register() {} },
            vocationalSource: {
              ...account.vocationalSource,
              taskId: followUp.id,
              taskClaimId: next.claim.claimId,
            },
            execution,
          },
          {
            request: null,
            human,
            proofState: 'adopted',
            vocationalToolVersions: vocationalTools
              .filter(({ ref }) => skill.requiredToolRefs.includes(ref))
              .map(({ name, version }) => ({ name, version })),
          },
          signal,
        );
        if (!admitted)
          throw Error('Missing Office admission for the human turn');
        const request = {
          source: 'dsh-native-execution-evidence-v1' as const,
          kind: 'request' as const,
          b: followUp.id,
          executionId: execution.executionId,
          gatewayCallId: randomUUID(),
          nativeAttemptId,
          nativeCursor: next.receipt.cursor,
          turn: 3,
          adoptedModelConfiguration: null,
          contributingRequestIds: [requestId],
          managedTools: admitted.declarations,
          human,
        };
        await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
          values(${execution.executionId},${organizationId},${workspaceId},${followUp.id},0,'step.started',${db.json(
            {
              source: 'dsh-native-attempt',
              sessionId: nativeSessionId,
              parentSessionId: null,
              attemptId: nativeAttemptId,
              kind: 'assistant',
              turn: 3,
              cursor: next.receipt.cursor,
              vmInstanceId: host.instanceId,
              leaseEpoch: host.leaseEpoch,
              contributingRequestIds: [requestId],
            },
          )}),(${randomUUID()},${organizationId},${workspaceId},${followUp.id},1,'harness.native',${db.json(request)})`;
        let seq = next.receipt.cursor;
        const invocation = (
          fileName: string,
          confirmedCalls: string[] = [],
          quoted?: { kind: 'quote'; encoded: string; derived: true },
          recoverWithoutSource = false,
        ) => {
          const callId = randomUUID();
          const fact = {
            attemptId: nativeAttemptId,
            human,
            assistantSequence: ++seq,
            sequence: ++seq,
            name: tool.name,
            callId,
            executionSessionRef: nativeSessionId,
            executionParentRef: null,
            dispatch: {
              kind: 'sealed-handler' as const,
              version: tool.version,
            },
            confirmedWorkspaceExportCalls: confirmedCalls.map((id) => ({
              turn: 3,
              callId: id,
            })),
          };
          return {
            callId,
            run: () =>
              executeVocationalCall({
                admission: quoted
                  ? {
                      ...admitted,
                      account: {
                        ...admitted.account,
                        returnFileProofIds: undefined,
                        async lockVocationalAdmission(active, tx, office) {
                          await account.lockVocationalAdmission(active, tx);
                          if (!office) return;
                          const sources = office?.currentSources ?? [];
                          const current = await readDEntryMaterialHistory(
                            tx,
                            f.context,
                            f.a.threadId,
                            sources,
                            true,
                          );
                          expect(sources).toEqual([quoted]);
                          expect(sources.every(current.allows)).toBe(true);
                          return { derivedFiles: current.derivedFiles };
                        },
                      },
                    }
                  : recoverWithoutSource
                    ? {
                        ...admitted,
                        account: {
                          ...admitted.account,
                          returnFileProofIds: undefined,
                        },
                      }
                    : admitted,
                receipt: {
                  run: {
                    runId: followUp.id,
                    organizationId,
                    workspaceId,
                    ownerId: personId,
                  },
                  request,
                  ...(quoted && { readCurrentMaterialHistory: () => [quoted] }),
                },
                fact,
                args: { format: 'docx', fileName, content: title },
                workerId: randomUUID(),
                storageRoot,
                signal,
              }),
          };
        };
        const original = invocation('follow-up');
        const exported = await original.run();
        expect(exported.outcome).toBe('result');
        const output = JSON.parse(exported.text) as {
          objectId: string;
          versionId: string;
          checksum: string;
        };
        expect(
          await getStoredFileForDownload(f.context, output.objectId),
        ).toMatchObject({
          derived: true,
        });
        const threadId = f.a.threadId;
        const quote = {
          kind: 'quote' as const,
          derived: true as const,
          encoded: encodeEmployeeFileMention({
            threadId,
            label: 'follow-up',
            pin: {
              kind: 'deliverable',
              objectId: output.objectId,
              checksum: (
                await getWorkbenchArtifact(
                  f.context,
                  threadId,
                  output.versionId,
                  db,
                )
              ).object.checksum,
            },
          }),
        };
        const list = () =>
          listWorkbenchArtifacts(f.context, threadId, undefined, db);
        const history = () =>
          db.begin((tx) =>
            readDEntryMaterialHistory(tx, f.context, threadId, [quote], false),
          );
        expect(
          (await list()).artifacts.map(({ version }) => version.id),
        ).toContain(output.versionId);
        expect((await history()).allows(quote)).toBe(true);
        const repeated = await original.run();
        expect(repeated.text).toContain(output.versionId);
        const unknown = invocation('follow-up', [], undefined, true);
        const recovered = await unknown.run();
        expect(recovered.text).toContain(output.versionId);
        const recoveredProof =
          recovered.outcome === 'result' &&
          recovered.skillSource?.returnFileProofId;
        if (!recoveredProof)
          throw Error('Missing original Office result proof');
        expect(
          await db.begin((tx) =>
            readDEntryReturnFileProofs(tx, f.a, [recoveredProof]),
          ),
        ).toEqual([recoveredProof]);
        const descendant = invocation(
          'quoted-follow-up',
          [original.callId, unknown.callId],
          quote,
        );
        const quotedOutput = await descendant.run();
        expect(quotedOutput.outcome).toBe('result');
        const child = JSON.parse(quotedOutput.text) as {
          objectId: string;
          versionId: string;
          checksum: string;
        };
        expect(
          await getStoredFileForDownload(f.context, child.objectId),
        ).toMatchObject({
          derived: true,
        });
        const pins = [output, child].map(({ objectId, checksum }) => ({
          kind: 'deliverable' as const,
          objectId,
          checksum,
        }));
        const references = () =>
          withDEntryBusinessAuthority(
            {
              address: f.a,
              host,
              source: { kind: 'human', context: f.context },
            },
            signal,
            (scope, tx, active) =>
              readDEntryBusinessFileMentions(tx, scope, pins, active),
          );
        expect((await references()).map((file) => file?.object.id)).toEqual([
          output.objectId,
          child.objectId,
        ]);
        const materialStorage = new LocalStorageAdapter(storageRoot);
        const materials: Awaited<ReturnType<typeof publishReference>>[] = [];
        for (const name of ['context', 'related']) {
          materials.push(
            await publishReference(
              f.context,
              {
                origin: 'upload',
                workspaceId,
                requestId: randomUUID(),
                audience: { scope: 'personal', departmentIds: [] },
                purpose: '',
                fileName: name + '.txt',
                mediaType: 'text/plain',
                contentBase64: Buffer.from(name).toString('base64'),
              },
              materialStorage,
            ),
          );
        }
        const [firstMaterial, secondMaterial] = materials;
        if (!firstMaterial || !secondMaterial)
          throw Error('Missing published materials');
        const mixed = await withDEntryBusinessAuthority(
          { address: f.a, host, source: { kind: 'human', context: f.context } },
          signal,
          async (scope, tx, active) => {
            const links = materials.map(({ sourceId, revisionId }, index) => ({
              kind: 'material-link' as const,
              location:
                index === 1
                  ? {
                      sourceId: sourceId.toUpperCase(),
                      revisionId: revisionId.toUpperCase(),
                    }
                  : { sourceId, revisionId },
            }));
            const previousDebug = db.options.debug;
            let statements = 0;
            const connections = new Set<number>();
            db.options.debug = (connection) => {
              statements++;
              connections.add(connection);
            };
            try {
              const one = await readDEntryBusinessFileMentions(
                tx,
                scope,
                [links[0]!, pins[0]!],
                active,
              );
              const budget = statements;
              statements = 0;
              const two = await readDEntryBusinessFileMentions(
                tx,
                scope,
                [links[0]!, pins[0]!, links[1]!],
                active,
              );
              expect(statements).toBe(budget);
              expect(connections.size).toBe(1);
              expect(one).toEqual(two.slice(0, 2));
              console.info(
                'Delegated and material model quotes PG statements for 2/3:',
                [budget, statements],
              );
              const optional = await readDEntryBusinessFileMentions(
                tx,
                scope,
                [
                  {
                    kind: 'material-link',
                    location: { ...links[0]!.location, sourceId: randomUUID() },
                  },
                ],
                active,
              );
              expect(optional).toEqual([null]);
              return two;
            } finally {
              db.options.debug = previousDebug;
            }
          },
        );
        expect(mixed.map((file) => file?.pin)).toEqual([
          expect.objectContaining({
            kind: 'material',
            revisionId: firstMaterial.revisionId,
          }),
          pins[0],
          expect.objectContaining({
            kind: 'material',
            revisionId: secondMaterial.revisionId,
          }),
        ]);

        const fresh = await createSession(personId);
        const publisher = await authenticateSession(fresh.token, {
          organizationId,
          workspaceId,
        });
        const [issuingLogin] = await db<{ expires_at: Date }[]>`
          select expires_at from allrice_sessions where id=${f.context.sessionId!}`;
        if (!brand || !publisher?.sessionId || !issuingLogin)
          throw Error('Missing Brand Media publication authority');
        const deadline = new Date(Date.now() + 120_000);
        await db`update allrice_sessions set expires_at=${deadline} where id=${f.context.sessionId!}`;
        try {
          await db.begin(async (tx) => {
            const check = await lockDEntryModelDisclosure(
              tx,
              host,
              publisher.sessionId!,
              f.a,
              {
                sourceNativeSessionId: f.a.nativeSessionId,
                proofs: [
                  {
                    brandMedia: {
                      rootNativeSessionId: f.a.nativeSessionId,
                      grant: brand,
                      sources: [{ kind: 'quote', encoded: quote.encoded }],
                    },
                  },
                  {},
                ],
              },
              signal,
              Infinity,
            );
            expect(check()).toEqual([true, true]);
            const clock = vi
              .spyOn(Date, 'now')
              .mockReturnValue(deadline.getTime());
            try {
              expect(check()).toEqual([false, true]);
            } finally {
              clock.mockRestore();
            }
          });
        } finally {
          await db`update allrice_sessions set expires_at=${issuingLogin.expires_at} where id=${f.context.sessionId!}`;
          await revokeSession(fresh.token);
        }
        const previewBefore = await preview(reference.id);
        const deliver = vi.fn();
        const put = LocalStorageAdapter.prototype.put;
        const revoke = vi
          .spyOn(LocalStorageAdapter.prototype, 'put')
          .mockImplementationOnce(async function (
            this: LocalStorageAdapter,
            ...args
          ) {
            await put.apply(this, args);
            await db`update allrice_storage_objects set retention_until=clock_timestamp() where id=${source.objectId}`;
          });
        try {
          expect(
            await invocation('revoked-before-register', [
              original.callId,
              unknown.callId,
              descendant.callId,
            ]).run(),
          ).toMatchObject({
            outcome: 'rejected',
            code: 'EXPORT_AUTHORITY_UNAVAILABLE',
          });
          expect(revoke).toHaveBeenCalledOnce();
        } finally {
          revoke.mockRestore();
        }
        await expect(
          publishPreview(previewBefore.sources, deliver),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(deliver).not.toHaveBeenCalled();
        await expect(
          getStoredFileForDownload(f.context, output.objectId),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await expect(
          getWorkbenchArtifact(f.context, threadId, output.versionId, db),
        ).rejects.toMatchObject({ code: 'artifact_not_found' });
        await expect(
          getStoredFileForDownload(f.context, child.objectId),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(
          (await list()).artifacts.map(({ version }) => version.id),
        ).not.toContain(output.versionId);
        expect((await history()).allows(quote)).toBe(false);
        await expect(references()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(
          await db.begin((tx) =>
            readDEntryReturnFileProofs(tx, f.a, [recoveredProof]),
          ),
        ).toEqual([]);
        const afterWithdrawal = await unknown.run();
        expect(afterWithdrawal.text).not.toContain(output.versionId);
        expect(afterWithdrawal.text).not.toContain(title);
        const published = await db<
          { version_id: string }[]
        >`select version_id from allrice_workbench_artifacts where run_id=${followUp.id}`;
        expect(published.map(({ version_id }) => version_id).sort()).toEqual(
          [output.versionId, child.versionId].sort(),
        );
        expect(await brandGrant()).toBe(brand);
        expect(await memories()).toEqual(memoryBefore);
      }
      return {
        call,
        countPublished,
        confirmedWorkspaceExportCalls,
        reference,
        exerciseDelegatedRead,
        exerciseDelegatedWithdrawal,
        exerciseHumanFollowUp,
        verifyBatchBudget,
        logout: () => revokeSession(f.login.token),
        revokeSkill,
        revokeTeam,
        testRevisionRecovery,
        testFileWithdrawal,
        rejectForgedReturn,
        selected: selected.objectId,
        unrelated: unrelated.objectId,
      };
    }
    try {
      if (humanFollowUp) {
        const combined = await startReturn('brand-memory-office');
        const dependency = await combined.exerciseDelegatedRead();
        if (!dependency) throw Error('Missing combined file proof');
        await combined.exerciseHumanFollowUp(dependency.proof);
        return;
      }
      const first = await startReturn('S1');
      const second = await startReturn('N1');
      await first.rejectForgedReturn();
      let otherTenantFile: string | undefined;
      let secondProof: string | undefined;
      let secondOutput: { objectId: string; checksum: string } | undefined;
      for (const [label, scoped] of [
        ['S1', first],
        ['N1', second],
      ] as const) {
        for (const name of [
          'python.execute',
          'mcp__allrice__memory_read',
          'mcp__allrice__vocational_author_personal_skill',
          'market.quote',
        ]) {
          await expect(scoped.call(name, {}).pending).rejects.toThrow(
            'D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE',
          );
        }
        expect(await scoped.countPublished()).toBe(0);
        const foreign = (label === 'S1' ? second : first).reference?.id;
        const delegated = crossWorkspace
          ? await scoped.exerciseDelegatedRead(foreign)
          : undefined;
        if (delegated && label === 'S1') await scoped.verifyBatchBudget();
        if (delegated && label === 'N1') secondProof = delegated.proof;
        const selected = await scoped.call('workspace.document.read', {
          objectId: scoped.selected,
        }).pending;
        expect(selected).toMatchObject({
          outcome: 'result',
          text: expect.stringContaining('Lead input selected for ' + label),
          skillSource: { returnFileProofId: expect.any(String) },
        });
        if (
          selected.outcome !== 'result' ||
          !selected.skillSource?.returnFileProofId
        )
          throw Error('Expected an exact document history proof');
        await scoped.testFileWithdrawal(selected.skillSource.returnFileProofId);
        expect(
          await scoped.call('workspace.document.read', {
            objectId: scoped.unrelated,
          }).pending,
        ).toMatchObject({
          outcome: 'rejected',
          code: 'TOOL_RESOURCE_UNAVAILABLE',
        });
        const skill = await scoped.call('workspace.skill.read', {
          skill: 'operations-review',
          path: 'references/delivery.md',
        }).pending;
        expect(skill).toMatchObject({
          outcome: 'result',
          skillSource: { name: 'operations-review' },
        });
        for (const format of ['docx', 'xlsx', 'pptx', 'pdf']) {
          const content =
            'Confirmed ' +
            label +
            ' total 42' +
            (delegated ? '\n' + delegated.text : '');
          const args = { fileName: label + '-report', format, content };
          const firstCall = scoped.call('workspace.export.create', args);
          const published = await firstCall.pending;
          expect(published.outcome).toBe('result');
          const artifact = JSON.parse(published.text);
          expect(artifact).toMatchObject({
            version: 1,
            fileName: label + '-report.' + format,
            downloadUrl: expect.any(String),
          });
          const read = await scoped.call('workspace.document.read', {
            objectId: artifact.objectId,
          }).pending;
          expect(read.outcome).toBe('result');
          if (delegated) {
            const extracted = JSON.parse(read.text).text;
            expect(extracted).toContain('Confirmed ' + label + ' total 42');
            expect(extracted).toContain(
              'Cross workspace verified amount for ' + label,
            );
          } else {
            expect(read.text).toContain(content);
          }
          if (format === 'docx') {
            // The model has not received the original tool result. A new
            // native call must read back the published version, not write.
            const retry = scoped.call('workspace.export.create', args);
            const recovered = await retry.pending;
            expect(JSON.parse(recovered.text)).toMatchObject({
              versionId: artifact.versionId,
              objectId: artifact.objectId,
            });
            expect(await scoped.countPublished()).toBe(1);
            scoped.confirmedWorkspaceExportCalls.push({
              turn: 2,
              callId: retry.callId,
            });
            if (label === 'S1') otherTenantFile = artifact.objectId;
            if (label === 'N1' && delegated)
              secondOutput = {
                objectId: artifact.objectId,
                checksum: artifact.checksum,
              };
            await scoped.testRevisionRecovery(artifact.objectId);
          } else {
            scoped.confirmedWorkspaceExportCalls.push({
              turn: 2,
              callId: firstCall.callId,
            });
          }
        }
        expect(await scoped.countPublished()).toBe(5);
      }
      const foreign = await second
        .call('workspace.document.read', { objectId: otherTenantFile })
        .pending.catch((error: unknown) => error);
      expect(foreign).toMatchObject({
        outcome: 'rejected',
        code: 'TOOL_RESOURCE_UNAVAILABLE',
      });
      expect(JSON.stringify(foreign)).not.toContain(otherTenantFile);
      const put = LocalStorageAdapter.prototype.put;
      const pendingWrite = vi
        .spyOn(LocalStorageAdapter.prototype, 'put')
        .mockImplementationOnce(async function (
          this: LocalStorageAdapter,
          ...args
        ) {
          const written = await put.apply(this, args);
          // Revocation commits after reservation and staging, before final publication.
          await first.revokeSkill();
          return written;
        });
      try {
        const revoked = await first
          .call('workspace.export.create', {
            format: 'markdown',
            fileName: 'revoked',
            content: 'must not publish',
          })
          .pending.catch((error: unknown) => error);
        expect(pendingWrite).toHaveBeenCalledTimes(1);
        expect(revoked).toMatchObject({
          outcome: 'rejected',
          code: 'EXPORT_AUTHORITY_UNAVAILABLE',
        });
      } finally {
        pendingWrite.mockRestore();
      }
      expect(await first.countPublished()).toBe(5);
      expect(await second.countPublished()).toBe(5);
      const revokedSkill = await first.call('workspace.skill.read', {
        skill: 'operations-review',
        path: 'references/delivery.md',
      }).pending;
      expect(revokedSkill).toMatchObject({
        outcome: 'rejected',
        code: 'TOOL_SKILL_NOT_AVAILABLE',
      });
      await first.revokeTeam();
      expect(
        await first.call('workspace.export.create', {
          format: 'markdown',
          fileName: 'team revoked',
          content: 'must not publish',
        }).pending,
      ).toMatchObject({
        outcome: 'rejected',
        code: 'EXPORT_AUTHORITY_UNAVAILABLE',
      });
      expect(await first.countPublished()).toBe(5);
      if (crossWorkspace) {
        if (!secondProof || !secondOutput)
          throw Error('Missing derived Office fixture');
        await second.exerciseDelegatedWithdrawal(secondProof, secondOutput);
        await second.logout();
      }
    } finally {
      gates.forEach((gate, index) => vi.stubEnv(gate, before[index]));
    }
  }

  it('checks ordinary Office source retention both before storage and at delivery', async () => {
    const { db } = isolated;
    const fixture = await runFixture(db);
    const { organizationId, workspaceId } = fixture.task.scope;
    const { actor } = fixture.context;
    if (actor.type !== 'user') throw Error('fixture_user_required');
    const login = await createSession(actor.id);
    const principal = await authenticateSession(login.token, {
      organizationId,
      workspaceId,
    });
    if (!principal) throw Error('fixture_login');
    const bytes = await wordFixture('仅供授权期间读取的正文');
    const { object } = await createStorageMetadata(principal, {
      id: randomUUID(),
      workspaceId,
      category: 'uploads',
      mediaType: officeMediaTypes.docx,
      sizeBytes: bytes.length,
      checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      visibility: 'private',
      immutable: true,
      retentionUntil: null,
    });
    await runtimeFixtureStorage(db).put(
      object,
      new Blob([new Uint8Array(bytes)]).stream(),
    );
    await markStorageReady(principal, object.id);
    const now = new Date();
    const read = () =>
      executeRiceTool({
        context: {
          executionId: randomUUID(),
          runId: fixture.task.runId,
          jobId: fixture.worker.jobId,
          worker: { type: 'worker', id: fixture.worker.workerId },
          delegatedBy: actor,
          organizationId,
          workspaceId,
          startedAt: now.toISOString(),
          policySnapshot: {
            id: randomUUID(),
            organizationId,
            subjectId: actor.id,
            version: 1,
            issuedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 60_000).toISOString(),
            memberships: principal.memberships,
            grants: [
              {
                action: 'resource:read',
                resourceType: 'storage_object',
                workspaceId,
              },
            ],
          },
        },
        storageRoot: isolated.storageRoot,
        capabilities: ['storage:read'],
        call: {
          id: randomUUID(),
          name: 'workspace.document.read',
          arguments: {
            objectId: object.id,
            pages: [1],
            includeStructure: true,
          },
        },
      });
    await expect(read()).resolves.toMatchObject({
      modelContent: expect.stringContaining('仅供授权期间读取的正文'),
    });
    const expire = () => db`update allrice_storage_objects
      set retention_until=clock_timestamp() where id=${object.id}`;
    const get = LocalStorageAdapter.prototype.get;
    const storageRead = vi.spyOn(LocalStorageAdapter.prototype, 'get');
    try {
      await expire();
      await expect(read()).rejects.toMatchObject({ code: 'not_found' });
      expect(storageRead).not.toHaveBeenCalled();
      await db`update allrice_storage_objects set retention_until=null where id=${object.id}`;
      storageRead.mockImplementationOnce(async function (
        this: LocalStorageAdapter,
        ...args
      ) {
        const stream = await get.apply(this, args);
        await expire();
        return stream;
      });
      await expect(read()).rejects.toMatchObject({ code: 'not_found' });
      expect(storageRead).toHaveBeenCalledOnce();
    } finally {
      storageRead.mockRestore();
    }
  });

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
          changeSummary: '首次发布原型',
        },
        workerId: randomUUID(),
        storageRoot: isolated.storageRoot,
        signal,
      });
      expect(exported.outcome).toBe('result');
      const saved = JSON.parse(exported.text) as {
        objectId: string;
        version: number;
      };
      expect(saved).toMatchObject({ objectId: expect.any(String), version: 1 });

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
      for (const invalid of [
        { command: 'open', url: 'http://example.com/' },
        {
          command: 'verify',
          artifact: {
            versionId: '00000000-0000-0000-0000-000000000000',
            checksum: foreignChecksum,
          },
          plan: verifyPlan,
        },
        {
          command: 'verify',
          artifact: {
            versionId: randomUUID(),
            checksum: 'sha256:' + '0'.repeat(64),
          },
          plan: verifyPlan,
        },
      ]) {
        await expect(
          invoke('browser.workspace', invalid),
        ).resolves.toMatchObject({
          outcome: 'rejected',
          code: 'TOOL_INPUT_INVALID',
        });
      }
      expect(
        await db`select id from allrice_browser_control_grants where owner_id=${personId}`,
      ).toEqual([]);
      expect(
        await db`select id from allrice_audit_events where organization_id=${organizationId}
        and workspace_id=${workspaceId} and action='tenant.cloud.prepared'`,
      ).toEqual([]);
      expect(
        await db`select id from allrice_runtime_operations where run_id=${runId}`,
      ).toEqual([]);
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
