import { executeNativeTool } from './native-tool-call.fixture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  IncomingMessage,
  ServerResponse,
  type Server,
} from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Socket, type AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  dEntryAdmittedTeamIntentKey,
  dEntryEmployeeAgentPresetId,
  DEntryDelegationStatusesSchema,
  DEntryGoalMutationSchema,
  DEntryGoalScopeSchema,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import type { DEntryScopeIssue } from '@allrice/d-entry-principal/types';
import {
  accountPublicationClaimPrefix,
  accountPublicationHeader,
  accountPublicationPeerHeader,
  authenticateSession,
  assertDEntryAccountHostReader,
  assertDEntryCutoverOpen,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  DEntryAccountHostFenceError,
  DEntryAccountPublicationSchema,
  DEntryAccountPublicationSourceDenied,
  explainDEntryAccountBrowserDenial,
  dEntryReleasePolicyKey,
  dEntryDelegationDeliveryIds,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  publishDEntryAccountHistoryCatalog,
  readDEntryAccountDirectory,
  readDEntryTeamReturns,
  recordDEntryDelegatedArtifactReferences,
  readDEntryActiveDelegationSessions,
  readDEntryDelegationTeam,
  readDEntryEmployeeSessionOriginsWithRoots,
  readDEntryEmployeeSessionOriginWithRoot,
  revokeSession,
  withDEntryAccountReadPublication,
} from '@allrice/database';
import { WebSocket } from 'ws';
import { Context } from '@deepseek-ai/cordis';
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import {
  AttachmentId,
  type ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment';
import {
  createAssistantMessage,
  createUserMessage,
  HarnessError,
} from '@deepseek-ai/dsh-llm';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import {
  SessionLogOffset,
  SessionSeq,
  type SessionId,
} from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import { changeSubagentPlugin } from '@allrice/database/subagent-plugin';
import {
  readDEntryTeamEpoch,
  teamTaskPluginSettingKey,
} from '@allrice/database/team-task-plugin';
import { dEntryTeamReturnRequestId } from '../../../packages/database/src/d-entry-team-returns.ts';
import { readStageAAccountGuestFiles } from '../src/native-web/account-guest-artifacts.js';
import type * as GuestControlModule from '../src/native-web/account-guest-control.js';
import type * as AccountTerminalModule from '../src/native-web/account-terminal-provider.js';
import {
  createEgressGateway,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import * as wakeRoster from '../../../packages/database/src/capabilities/person-vm-scheduled-wake.ts';
import * as database from '../../../packages/database/src/core/client.ts';
import * as authority from '../../../packages/database/src/d-entry-authority.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { admissionFixture } from '../../../packages/egress-gateway/src/admission.fixture.ts';
import { deferred } from '../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  authorizeAccountGuestGoalRound,
  createAccountGuestDelegationTool,
  postAccountGuestControl,
} from '../src/native-web/account-capabilities/guest-control.js';
import { createAccountHostCapabilityHandler } from '../src/native-web/account-host/capabilities.js';
import { createAccountHostDocument } from '../src/native-web/account-host/document.js';
import {
  readAccountDelegationStatus,
  readAccountDelegationStatuses,
  runAccountTeamDelegation,
} from '../src/native-web/account-host/delegation.js';
import { createAccountHostNative } from '../src/native-web/account-host/native.js';
import { createAccountHostReverseService } from '../src/native-web/account-host/reverse-envelope.js';
import type {
  AccountHostInput,
  Entry,
} from '../src/native-web/account-host/state.js';
import { touchAccountToolGrants } from '../src/native-web/account-host/team-lease.js';
import {
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../src/d-entry/account-workbench-http.js';
import * as releasedProfile from '../src/d-entry/released-profile.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';
import type { EmployeeInboxTransaction } from '../src/native-web/employee-session-authority.js';
import { createAccountGoalGuestFixture } from './account-goal-guest.fixture.js';
import {
  createFixtureSession,
  provideFixtureSessionQuery,
} from './native-session.fixture.js';
import { fixtureSkillPageAuthority } from './account-skill-page.fixture.js';
import { createProductionEgressAuthority } from '../src/person-vm/production-egress-authority.js';
import { bindProductionAccountControl } from '../src/person-vm/production-sources.js';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'account read publication under a real Host writer',
  () => {
    let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let useDatabase: MockInstance<typeof database.getDatabase>;
    const selections: { organizationId: string; personId: string }[] = [];

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      isolated = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        ownDatabase: true,
      });
      if (!isolated.databaseUrl) throw Error('Isolated database required');
      vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
      useDatabase = vi
        .spyOn(database, 'getDatabase')
        .mockReturnValue(isolated.db);
      const cutover = createDEntryCutoverGateStore(isolated.db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41' as const,
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await cutover.freeze(plan);
      const receipt = 'b'.repeat(64);
      await cutover.openOnce(plan, receipt, async () => receipt);
    }, 120_000);

    afterAll(async () => {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        if (isolated)
          expect(await isolated.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      }
    }, 30_000);

    async function setup(nativeGoalEnabled = false, withColleague = false) {
      const { db } = isolated;
      const fixture = await createRunAuthorityFixture(db, { configure: false });
      const {
        org: organizationId,
        workspace: workspaceId,
        user: personId,
      } = fixture;
      selections.push({ organizationId, personId });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections,
        })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      const login = await createSession(personId);
      const context = await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('Missing login');
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Read publication fixture' },
      });
      const colleague = withColleague
        ? await createEmployeeInstance(context, {
            expectedOwnerId: personId,
            workspaceId,
            requestId: randomUUID(),
            profile: { name: 'Authorized publication colleague' },
          })
        : undefined;
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employee.id,
          title: 'Original root',
        },
        { executionGeneration: '4.0' },
      );
      const host: DEntryAccountHostKey = {
        personId,
        organizationId,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = randomUUID();
      const target = {
        personId,
        organizationId,
        workspaceId,
        vmId: host.vmId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employees/' + employee.id,
      };
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          employee.revision,
          employee.source.employeeVersionId,
        ),
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      };
      const root = await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${host.vmId},${organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${personId},${organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},clock_timestamp())`;
        await claimDEntryEmployeeSessionRoot(tx, target, {
          ...preset,
          instructions: 'fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...target,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset,
        });
      });
      const epoch = randomUUID();
      await db`insert into allrice_settings(scope_type,scope_id,key,value)
        values('user',${personId},${teamTaskPluginSettingKey(root)},${db.json({
          schemaVersion: 1,
          revision: 1,
          installed: true,
          grants: [{ workspaceId, employeeInstanceId: employee.id, epoch }],
        })})`;
      const hostStore = createDEntryAccountHostStore(db);
      const entry: Entry = {
        host,
        secret: 'a'.repeat(64),
        launch: {} as Entry['launch'],
        web: {} as Entry['web'],
        profiles: new Map(),
        stop: new AbortController(),
        job: { binding: host, jobId, wait: vi.fn(), cancelAndWait: vi.fn() },
      };
      const entries = new Map([[personId, entry]]);
      // The synthetic Guest owns a sealed job. All PG authority checks are
      // production calls, including the reverse handler's locked projection.
      const input = {
        store: hostStore,
        configuration: { nativeGoalEnabled },
      } as AccountHostInput;
      const native = {
        ...createAccountHostNative(input, entries),
        assertExact: async (_entry: Entry, signal: AbortSignal) =>
          signal.throwIfAborted(),
      };
      const handler = createAccountHostCapabilityHandler(
        input,
        { entries, uploads: new Map() },
        native,
        vi.fn().mockRejectedValue(Error('Unexpected delegation')),
      );
      const service = createAccountHostReverseService(entries, native, handler);
      async function reverse(
        command:
          'read-ant-collab-grant' | 'read-subagent-grant' | 'watch-tool-grants',
        signal: AbortSignal,
      ) {
        const request = new IncomingMessage(new Socket());
        request.headers = { 'x-allrice-account-control': entry.secret };
        request.push(
          JSON.stringify({
            command,
            generation: host.generation,
            args: { id: root.nativeSessionId },
          }),
        );
        request.push(null);
        const resolved = await service.resolve(request, host, signal);
        await resolved.assertCurrent(signal);
        const response = new ServerResponse(request);
        const frames: unknown[] = [];
        const streamed = vi
          .spyOn(response, 'write')
          .mockImplementation((chunk) => {
            frames.push(JSON.parse(String(chunk)));
            return true;
          });
        const end = vi.spyOn(response, 'end');
        const run = () => resolved.dispatch(response, signal);
        return { run, response, end, frames, streamed };
      }
      return {
        db,
        context,
        login,
        jobId,
        host,
        hostStore,
        entry,
        entries,
        native,
        root,
        epoch,
        colleague,
        fixture,
        service,
        reverse,
      };
    }

    type Fixture = Awaited<ReturnType<typeof setup>>;

    it('classifies workbench entry publication loss at the workspace, login and account boundaries', async () => {
      const f = await setup(false, true);
      const { organizationId, personId } = f.host;
      const workspaceId = f.fixture.workspace;
      const loginSessionId = f.context.sessionId!;
      const colleagueId = f.colleague!.id;
      const directory = (employeeInstanceId: string) =>
        readDEntryAccountDirectory(
          f.context,
          { workspaceId, employeeInstanceId },
          f.host.vmId,
          new AbortController().signal,
          { draftStartup: true },
        );
      const output = vi.fn();
      const publish = () =>
        publishDEntryAccountOutput(
          {
            organizationId,
            personId,
            workspaceId,
            loginSessionId,
            sources: [
              {
                employeeInstanceId: f.root.employeeInstanceId.toUpperCase(),
                threadId: f.root.threadId.toUpperCase(),
              },
            ],
          },
          f.login.token,
          new AbortController().signal,
          output,
          f.db,
        );
      await publish();
      expect(output).toHaveBeenCalledTimes(1);
      await directory(colleagueId);
      await f.db`update allrice_employee_assignments set active=false
        where id=(select assignment_id from allrice_employee_instances where id=${colleagueId})`;
      await expect(directory(colleagueId)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(directory(f.root.employeeInstanceId)).resolves.toMatchObject(
        {
          workspace: { workspaceId },
        },
      );
      const survivingWorkspace = randomUUID();
      const survivingMembership = randomUUID();
      await f.db`insert into allrice_workspaces(id,organization_id,slug,name)
        values(${survivingWorkspace},${organizationId},'survivor','Surviving workspace')`;
      await f.db`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role)
        values(${survivingMembership},${organizationId},${survivingWorkspace},${personId},'member')`;
      await f.db`update allrice_memberships set active=false where id=${f.fixture.membership}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(
        explainDEntryAccountBrowserDenial(
          {
            organizationId,
            workspaceId,
            personId,
            loginSessionId,
            portalExpiresAt: Date.now() - 1,
          },
          f.login.token,
          new AbortController().signal,
          f.db,
        ),
      ).rejects.toMatchObject({ code: 'authentication_required' });
      const authenticate = (workspaceId: string) =>
        authenticateSession(f.login.token, { organizationId, workspaceId });
      await expect(authenticate(workspaceId)).rejects.toMatchObject({
        loginSessionId,
        code: 'tenant_context_invalid',
      });
      await expect(authenticate(survivingWorkspace)).resolves.toMatchObject({
        workspaceId: survivingWorkspace,
      });
      await f.db`update allrice_sessions set created_at=clock_timestamp()-interval '2 seconds',
        expires_at=clock_timestamp()-interval '1 second' where id=${loginSessionId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authentication_required',
      });
      await f.db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 hour' where id=${loginSessionId}`;
      await f.db`update allrice_memberships set active=false where id=${survivingMembership}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(authenticate(workspaceId)).rejects.toMatchObject({
        loginSessionId,
        code: 'tenant_context_invalid',
      });
      const otherOrganization = randomUUID();
      await f.db`insert into allrice_organizations(id,slug,name)
        values(${otherOrganization},${'survivor-' + otherOrganization},'Surviving organization')`;
      await f.db`insert into allrice_memberships(organization_id,user_id,role)
        values(${otherOrganization},${personId},'member')`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(authenticate(workspaceId)).rejects.toMatchObject({
        loginSessionId,
        code: 'tenant_context_invalid',
      });
      await expect(
        authenticateSession(f.login.token, {
          organizationId: otherOrganization,
        }),
      ).resolves.toMatchObject({ organizationId: otherOrganization });
      await f.db`update allrice_memberships set active=true where id=${f.fixture.membership}`;
      await f.db`update allrice_memberships set role='viewer' where id=${f.fixture.membership}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await f.db`update allrice_memberships set role='member',workspace_id=null where id=${f.fixture.membership}`;
      await f.db`update allrice_workspaces set archived_at=clock_timestamp() where organization_id=${organizationId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(authenticate(workspaceId)).rejects.toMatchObject({
        loginSessionId,
        code: 'tenant_context_invalid',
      });
      await f.db`update allrice_workspaces set archived_at=null where organization_id=${organizationId}`;
      await f.db`update allrice_memberships set workspace_id=${workspaceId} where id=${f.fixture.membership}`;
      await f.db`update allrice_workspaces set archived_at=clock_timestamp() where id=${workspaceId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await f.db`update allrice_workspaces set archived_at=null where id=${workspaceId}`;
      const releasePolicy = (
        allowed: typeof selections,
      ) => f.db`update allrice_settings
        set value=${f.db.json({ revision: randomUUID(), defaultGeneration: '3.x', selections: allowed })}
        where scope_type='system' and key=${dEntryReleasePolicyKey}`;
      await releasePolicy([
        ...selections.filter(
          (selection) =>
            selection.organizationId !== organizationId ||
            selection.personId !== personId,
        ),
        { organizationId: otherOrganization, personId },
      ]);
      await expect(directory(f.root.employeeInstanceId)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await releasePolicy(selections);
      await f.db`update allrice_sessions set revoked_at=now() where id=${loginSessionId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authentication_required',
      });
      await f.db`update allrice_users set status='disabled',updated_at=now() where id=${personId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(output).toHaveBeenCalledTimes(1);
    });

    it('publishes batched terminal delegation receipts and team progress through Web and Worker', async () => {
      const f = await setup();
      const { db, host, root, jobId } = f;
      const { organizationId, personId } = host;
      const workspaceId = root.workspaceId;
      const otherWorkspace = randomUUID();
      const foreignMembership = randomUUID();
      const foreignEmployee = randomUUID();
      const foreignVersion = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set verified_web_slot_capacity=32 where person_id=${personId}`;
        await tx`insert into allrice_workspaces(id,organization_id,slug,name)
          values(${otherWorkspace},${organizationId},'team-recipient','Team recipient')`;
        await tx`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role)
          values(${foreignMembership},${organizationId},${otherWorkspace},${personId},'member')`;
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          select ${foreignEmployee},organization_id,${otherWorkspace},employee_key,name
          from allrice_employees where id=${f.fixture.employee}`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
          select ${foreignVersion},organization_id,${otherWorkspace},${foreignEmployee},
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
          from allrice_employee_versions where id=${f.fixture.version}`;
        await tx`insert into allrice_employee_assignments(organization_id,workspace_id,
            employee_id,employee_version_id,user_id,is_default)
          values(${organizationId},${otherWorkspace},${foreignEmployee},${foreignVersion},${personId},false)`;
        await tx`insert into allrice_d_entry_task_quotas(person_id) values(${personId})`;
      });
      const foreign = await authenticateSession(f.login.token, {
        organizationId,
        workspaceId: otherWorkspace,
      });
      if (!foreign) throw Error('Missing recipient workspace fixture');
      async function seed(position: number) {
        const context = position % 2 ? foreign! : f.context;
        const workspaceId = context.workspaceId!;
        const employee = await createEmployeeInstance(context, {
          expectedOwnerId: personId,
          workspaceId,
          requestId: randomUUID(),
          profile: { name: 'Colleague ' + position },
        });
        const thread = await createChatSession(
          context,
          {
            workspaceId,
            employeeInstanceId: employee.id,
            title: 'Delegated ' + position,
          },
          { executionGeneration: '4.0' },
        );
        const id = randomUUID();
        const binding = await db.begin(async (tx) => {
          const preset = {
            agentPreset: dEntryEmployeeAgentPresetId(
              employee.id,
              employee.revision,
              employee.source.employeeVersionId,
            ),
            employeeRevision: employee.revision,
            employeeVersionId: employee.source.employeeVersionId,
          };
          const recipient = {
            organizationId,
            personId,
            workspaceId,
            vmId: host.vmId,
            employeeInstanceId: employee.id,
            nativeWorkspaceId: randomUUID(),
            threadId: thread.id,
            cwd: '/work/employees/' + employee.id,
          };
          await claimDEntryEmployeeSessionRoot(tx, recipient, {
            ...preset,
            instructions: 'fixture',
          });
          const seeded = await pinDEntryEmployeeSession(tx, {
            ...recipient,
            nativeSessionId: randomUUID(),
            preset,
            parentNativeSessionId: null,
          });
          await tx`insert into allrice_d_entry_task_queue(id,position,dispatch_position,person_id,
              organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
              source,request_id,login_session_id,input,state,native_message_id,native_cursor,updated_at)
            values(${id},${position},${position},${personId},${organizationId},${workspaceId},
              ${employee.id},${thread.id},${host.vmId},${seeded.nativeSessionId},'delegation',
              ${randomUUID()},${f.context.sessionId!},${tx.json({
                delegation: {
                  runId: randomUUID(),
                  nativeSessionId: root.nativeSessionId,
                  callId: randomUUID(),
                },
                request: {
                  content: [{ type: 'text', text: 'Delegated ' + position }],
                },
              })},'succeeded',${randomUUID()},1,'2026-01-01T00:01:49Z')`;
          const callId = randomUUID();
          await tx`insert into allrice_model_gateway_calls(id,native_key,person_id,organization_id,binding,request_digest)
              values(${callId},${callId},${personId},${organizationId},${tx.json(
                {
                  allriceThreadRef: thread.id,
                  vm: { vmId: host.vmId },
                  execution: { runId: id },
                },
              )},'test-digest')`;
          await tx`insert into allrice_model_gateway_attempts(id,call_id,person_id,owner_id,kind,protocol,intent_at,receipt,closed_at)
              values(${randomUUID()},${callId},${personId},'test','model','openai-responses','2026-01-01T00:00:00Z',
                '{"dispatchObserved":true,"usage":{"totalTokens":40000}}','2026-01-01T00:00:09Z'),
              (${randomUUID()},${callId},${personId},'test','model','openai-responses','2026-01-01T00:00:30Z',
                '{"dispatchObserved":true,"usage":{"totalTokens":21800}}','2026-01-01T00:01:47Z'),
              (${randomUUID()},${callId},${personId},'test','model','openai-responses','2026-01-01T00:00:15Z',
                '{"dispatchObserved":false,"usage":{}}','2026-01-01T00:00:16Z')`;
          return seeded;
        });
        return {
          id,
          workspaceId,
          threadId: thread.id,
          employeeInstanceId: employee.id,
          binding,
        };
      }

      async function publishBulkDeliveries(ids: readonly string[]) {
        return db.begin(async (tx) => {
          const loginSessionId = f.context.sessionId!;
          const checksum = 'sha256:' + 'a'.repeat(64);
          const authorization = {
            kind: 'built-in',
            grantEpoch: await readDEntryTeamEpoch(tx, root),
          };
          await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            select id,organization_id,workspace_id,person_id,'succeeded','{"generation":"4.0"}'::jsonb
            from allrice_d_entry_task_queue where id=any(${[...ids]}::uuid[])`;
          const affected = await tx<{ objectId: string }[]>`
            with files as materialized (
              select q.id as run_id,q.workspace_id,q.thread_id,gen_random_uuid() as object_id,
                gen_random_uuid() as version_id,'team-delivery-' || g.ordinal || '.docx' as file_name
              from allrice_d_entry_task_queue q cross join generate_series(1,50) as g(ordinal)
              where q.id=any(${[...ids]}::uuid[])
            ), objects as (
              insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,
                object_key,category,media_type,size_bytes,checksum,state,visibility,immutable)
              select object_id,${organizationId},workspace_id,${personId},
                concat('organizations/',${organizationId}::uuid,'/workspaces/',workspace_id,
                  '/owners/',${personId}::uuid,'/exports/',object_id),
                'exports','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                1,${checksum},'ready','private',true from files returning id
            ), versions as (
              insert into allrice_deliverable_versions(id,organization_id,workspace_id,owner_id,
                object_id,series_id,version,session_id,file_name,format)
              select f.version_id,${organizationId},f.workspace_id,${personId},f.object_id,
                f.version_id,1,f.thread_id,f.file_name,'docx'
              from files f join objects o on o.id=f.object_id returning id
            ), artifacts as (
              insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,
                owner_id,run_id,kind,provenance,request_id,request_digest)
              select f.version_id,${organizationId},f.workspace_id,${personId},f.run_id,'document',
                jsonb_build_object('kind','tool_result','runId',f.run_id),
                'dsh-delivery:' || f.version_id,${checksum}
              from files f join versions v on v.id=f.version_id returning version_id
            )
            select f.object_id as "objectId" from files f join artifacts a on a.version_id=f.version_id`;
          expect(affected).toHaveLength(ids.length * 50);
          const references = new Map<string, string[]>();
          async function sealedTask(
            id: string,
            position: number,
            source: 'prompt' | 'delegation',
            requestId: string,
            input: Parameters<typeof tx.json>[0],
          ) {
            await tx`insert into allrice_d_entry_task_queue(id,position,dispatch_position,person_id,
              organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
              source,request_id,login_session_id,input,state,native_attempt_id,native_operation,
              native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
              values(${id},${position},${position},${personId},${organizationId},${workspaceId},
                ${root.employeeInstanceId},${root.threadId},${host.vmId},${root.nativeSessionId},
                ${source},${requestId},${loginSessionId},${tx.json(input)},'succeeded',gen_random_uuid(),'dispatch',
                ${host.instanceId},${host.leaseEpoch},${host.generation},${id},${id},1)`;
          }
          for (let offset = 0; offset < ids.length; offset += 5) {
            const members = ids.slice(offset, offset + 5);
            const runId = randomUUID();
            const requestId = randomUUID();
            await sealedTask(runId, 1000 + offset, 'prompt', requestId, {
              builtInDelegation: {
                kind: 'built-in',
                taskId: runId,
                requestId,
                binding: root,
                loginSessionId,
              },
            });
            await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
              values(${runId},${organizationId},${workspaceId},${personId},'succeeded','{"generation":"4.0"}')`;
            await tx`update allrice_d_entry_task_queue q
              set input = q.input || jsonb_build_object(
                'delegation',jsonb_set(q.input->'delegation','{runId}',to_jsonb(${runId}::text)),
                'teamReturnAuthorization',${tx.json(authorization)}::jsonb),
              native_attempt_id=gen_random_uuid(),native_operation='dispatch',native_instance_id=${host.instanceId},
              native_epoch=${host.leaseEpoch},native_generation=${host.generation},native_receipt_id=q.id::text
              where q.id=any(${members}::uuid[])`;
            const [delivery] = await readDEntryTeamReturns(tx, host, runId);
            if (!delivery) throw Error('Missing bulk Team return');
            const files = await recordDEntryDelegatedArtifactReferences(
              tx,
              host,
              delivery,
              members,
            );
            for (const member of members) {
              const artifacts = files.get(member);
              expect(artifacts).toHaveLength(50);
              references.set(
                member,
                artifacts!.map(({ id }) => id),
              );
            }
            const returnRequestId = dEntryTeamReturnRequestId(runId);
            await sealedTask(
              randomUUID(),
              1001 + offset,
              'delegation',
              returnRequestId,
              {
                teamReturnToLead: true,
                teamReturnDisclosedMemberIds: members,
                teamReturnAuthorization: authorization,
                delegation: {
                  runId,
                  nativeSessionId: root.nativeSessionId,
                  callId: returnRequestId,
                },
              },
            );
          }
          return { references, objectId: affected[0]!.objectId };
        });
      }

      const loadNext = createRequire(
        new URL('../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      type Publisher = typeof publishDEntryAccountOutput;
      const [{ handleDEntryBrowserHttp }, { controlAccountWorkbench }] =
        await Promise.all([
          vi.importActual<{
            handleDEntryBrowserHttp(
              request: IncomingMessage,
              response: ServerResponse,
              run: () => Promise<void>,
              publish: Publisher,
            ): Promise<void>;
          }>('../../web/server.mjs'),
          vi.importActual<{
            controlAccountWorkbench(
              request: Request,
              operation: string,
            ): Promise<Response>;
          }>('../../web/lib/d-entry/account-workbench-http.ts'),
        ]);
      const stop = new AbortController();
      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      type Side = 'worker' | 'web' | 'legacy';
      const stage = new AsyncLocalStorage<Side>();
      const statements: { connection: string; query: string }[] = [];
      function trace(side: Side) {
        return database.createDedicatedDatabase(
          {
            options: {
              ...db.options,
              debug(connection, query) {
                statements.push({ connection: side + ':' + connection, query });
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1500 },
        );
      }
      const pools = {
        worker: trace('worker'),
        web: trace('web'),
        legacy: trace('legacy'),
      };
      const released = new Set<Server>();
      async function listen(server: Server) {
        released.add(server);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      }
      const guestResult = 'Verified native delegation result';
      const guestReads = vi.fn(async () => guestResult);
      let batchGuestCalls = 0;
      let legacyGuestCalls = 0;
      let simulateLegacyGuest = false;
      let unavailableNativeId: string | undefined;
      f.entry.owner = { revoked: stop.signal } as NonNullable<Entry['owner']>;
      const native: typeof f.native = {
        ...f.native,
        assertCarrier: async (_entry, _owner, active) => {
          await withDEntryAccountReadPublication(
            database.getDatabase(),
            active,
            (tx, read) =>
              assertDEntryAccountHostReader(tx, host, jobId, read.signal),
          );
        },
        async call(_entry, command, args, signal, _owner, check) {
          await check?.(signal);
          if (command === 'read-delegation-results') {
            if (simulateLegacyGuest) return undefined;
            batchGuestCalls++;
            const items = (args as { items: { id: string }[] }).items;
            return {
              results: items.map((item) =>
                item.id === unavailableNativeId
                  ? { ok: false, error: 'unavailable' }
                  : { ok: true, result: guestResult },
              ),
            };
          }
          expect(command).toBe('read-delegation-result');
          legacyGuestCalls++;
          if ('id' in args && args.id === unavailableNativeId)
            throw Error('Fixture recipient result unavailable');
          return guestReads();
        },
      };
      const openDocument = createAccountHostDocument(
        {} as AccountHostInput,
        { entries: f.entries, uploads: new Map() },
        native,
        {
          taskRuntime: (() => ({})) as unknown as Parameters<
            typeof createAccountHostDocument
          >[3]['taskRuntime'],
        },
        { attached: () => ({ revoked: stop.signal }) } as unknown as Parameters<
          typeof createAccountHostDocument
        >[4],
      );
      const readSeal = vi
        .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
        .mockResolvedValue({ directory: 'delegation-fixture' } as Awaited<
          ReturnType<typeof releasedProfile.readWorkerEmployeeWebSeal>
        >);
      const holdSeal = vi
        .spyOn(releasedProfile, 'holdReleasedProfile')
        .mockResolvedValue({ injections: [] } as unknown as Awaited<
          ReturnType<typeof releasedProfile.holdReleasedProfile>
        >);
      let carrier:
        | Awaited<ReturnType<ReturnType<typeof createProductionAccountCarrier>>>
        | undefined;
      let handlers:
        ReturnType<typeof createDEntryAccountWorkbenchHandlers> | undefined;
      try {
        carrier = await createProductionAccountCarrier(openDocument)({
          context: f.context,
          host,
          jobId,
          workspaceId,
          signal: stop.signal,
          initial: root,
        });
        const accountId = randomUUID();
        const document: DEntryAccountDocument = {
          ...carrier,
          scope: { accountId, organizationId, workspaceId },
          personId,
          vmId: host.vmId,
          loginSessionId: f.context.sessionId!,
          directory: async () => {
            throw Error('Unexpected directory read');
          },
          select: async () => {
            throw Error('Unexpected selection');
          },
        };
        let workerRequests = 0;
        let workerStatus: number | undefined;
        let workerReceiptHeader: unknown;
        let browserProof: Parameters<Publisher>[0] | undefined;
        let workerWrites = 0;
        let webWrites = 0;
        const webErrors: unknown[] = [];
        let beforeBrowserWrite: (() => Promise<void>) | undefined;
        const installed = {
          lookup: (id: string) => (id === accountId ? document : undefined),
          bootstrap: async () => {
            throw Error('Unexpected bootstrap');
          },
        };
        handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
          owner: () => installed,
          authenticate: authenticateSession,
          assertOpen: () => assertDEntryCutoverOpen('account'),
          publishAccount: (scope, token, active, write) =>
            publishDEntryAccountOutput(scope, token, active, () => {
              workerWrites++;
              write();
            }),
        });
        const worker = await listen(
          createServer((request, response) => {
            workerRequests++;
            response.once('finish', () => {
              workerStatus = response.statusCode;
              workerReceiptHeader = response.getHeader(
                accountPublicationHeader,
              );
            });
            void stage.run('worker', () => handlers!.handle(request, response));
          }),
        );
        process.env.ALLRICE_WORKER_INTERNAL_URL = worker;
        const web = await listen(
          createServer((request, response) => {
            const url = new URL(request.url!, 'http://' + request.headers.host);
            const headers = new Headers();
            for (const [key, value] of Object.entries(request.headers))
              if (typeof value === 'string') headers.set(key, value);
            void stage
              .run('web', () =>
                handleDEntryBrowserHttp(
                  request,
                  response,
                  async () => {
                    const chunks: Buffer[] = [];
                    for await (const chunk of request)
                      chunks.push(Buffer.from(chunk));
                    const result = await workAsyncStorage.run(
                      { route: url.pathname },
                      () =>
                        workUnitAsyncStorage.run(
                          createRequestStoreForAPI(request, url),
                          () =>
                            controlAccountWorkbench(
                              new Request(url, {
                                method: 'POST',
                                headers,
                                body: Buffer.concat(chunks),
                              }),
                              'delegation',
                            ),
                        ),
                    );
                    response.statusCode = result.status;
                    for (const [key, value] of result.headers)
                      response.setHeader(key, value);
                    if (result.body)
                      await pipeToNodeResponse(result.body, response);
                    else response.end();
                  },
                  async (scope, token, active, write) => {
                    browserProof = scope;
                    await beforeBrowserWrite?.();
                    await publishDEntryAccountOutput(
                      scope,
                      token,
                      active,
                      () => {
                        webWrites++;
                        write();
                      },
                    );
                  },
                ),
              )
              .catch((error: unknown) => {
                webErrors.push(error);
                response.destroy();
              });
          }),
        );
        const path = '/api/v1/d-entry/account/delegation';
        function read(
          fields: { id: string } | { threadId: string; statusIds?: string[] },
          org = organizationId,
          metrics = true,
        ) {
          return fetch(web + path + (metrics ? '?metrics=1' : ''), {
            method: 'POST',
            headers: {
              origin: web,
              cookie: 'allrice_session=' + f.login.token,
              'content-type': 'application/json',
              'x-allrice-organization-id': org,
              'x-allrice-workspace-id': workspaceId,
              'x-allrice-expected-viewer-id': personId,
            },
            body: JSON.stringify({ accountId, workspaceId, ...fields }),
          }).catch((error: unknown) => {
            throw new Error('Delegation loopback disconnected', {
              cause: webErrors.at(-1) ?? error,
            });
          });
        }
        function cost() {
          return {
            sql: statements.length,
            locks: statements.filter(({ query }) =>
              /\bfor\s+(?:no key update|key share|share|update)\b|pg_(?:try_)?advisory/i.test(
                query,
              ),
            ).length,
            connections: new Set(statements.map(({ connection }) => connection))
              .size,
          };
        }
        useDatabase.mockImplementation(() => {
          const side = stage.getStore();
          return side ? pools[side] : db;
        });
        const cards: Awaited<ReturnType<typeof seed>>[] = [];
        const oldCache = new Map<
          string,
          { messageId: string; result: string | null }
        >();
        let firstBudget: ReturnType<typeof cost> | undefined;
        let firstTeamBudget: ReturnType<typeof cost> | undefined;
        for (const count of [1, 8, 20]) {
          while (cards.length < count) cards.push(await seed(cards.length + 1));
          const ids = cards.map(({ id }) => id);
          const oldReads = () =>
            stage.run('legacy', () =>
              Promise.all(
                ids.map((id) =>
                  readAccountDelegationStatus(
                    host,
                    f.context,
                    id,
                    stop.signal,
                    {
                      forTeamReturn: false,
                      assertCurrent: async () => {},
                      cache: oldCache,
                      readResult: guestReads,
                    },
                  ),
                ),
              ),
            );
          await oldReads();
          statements.length = 0;
          const previous = await oldReads();
          const before = cost();
          f.entry.delegationResults?.clear();
          const batchBeforeCold = batchGuestCalls;
          const legacyBeforeCold = legacyGuestCalls;
          statements.length = 0;
          const cold = await read({ threadId: root.threadId, statusIds: ids });
          expect(cold.status).toBe(200);
          await cold.arrayBuffer();
          const coldCost = cost();
          const batchDelta = batchGuestCalls - batchBeforeCold;
          const legacyDelta = legacyGuestCalls - legacyBeforeCold;
          expect(batchDelta).toBe(1);
          expect(legacyDelta).toBe(0);
          const calls = workerRequests;
          statements.length = 0;
          const response = await read({
            threadId: root.threadId,
            statusIds: ids,
          });
          expect(
            response.status,
            response.ok
              ? undefined
              : JSON.stringify({
                  workerRequests,
                  workerStatus,
                  workerWrites,
                  webWrites,
                  problem: await response.clone().text(),
                  statements: statements.slice(-12),
                }),
          ).toBe(200);
          const { statuses } = await response.json();
          const batch = cost();
          expect(
            statements.filter(({ query }) =>
              query.includes(
                "native_message_id,input->'delegation' as delegation",
              ),
            ),
          ).toHaveLength(1);
          expect(
            statements.some(({ query }) =>
              query.includes('select q.id,q.state,q.native_session_id'),
            ),
          ).toBe(false);
          expect(workerRequests - calls).toBe(1);
          expect(batchGuestCalls).toBe(batchBeforeCold + 1);
          expect(legacyGuestCalls).toBe(legacyBeforeCold);
          expect(
            statuses.sort((a: { id: string }, b: { id: string }) =>
              a.id.localeCompare(b.id),
            ),
          ).toEqual(previous.sort((a, b) => a.id.localeCompare(b.id)));
          expect(
            statuses.every(
              ({ result, state }: { result: string; state: string }) =>
                result === guestResult && state === 'succeeded',
            ),
          ).toBe(true);
          firstBudget ??= batch;
          expect(batch.sql).toBeLessThanOrEqual(firstBudget.sql + 1);
          expect(batch.locks).toBeLessThanOrEqual(firstBudget.locks + 1);
          expect(batch.connections).toBeLessThanOrEqual(2);
          statements.length = 0;
          const team = await read({ threadId: root.threadId });
          expect(team.status).toBe(200);
          const board = await team.json();
          expect(board.tasks).toHaveLength(count);
          expect(board.tasks).toEqual(
            [...ids].reverse().map((id) =>
              expect.objectContaining({
                id,
                tokenUsage: 61_800,
                durationMs: 109_000,
              }),
            ),
          );
          expect(
            statements.filter(({ query }) =>
              query.includes("a.receipt#>'{usage,totalTokens}'"),
            ),
          ).toHaveLength(1);
          const teamCost = cost();
          firstTeamBudget ??= teamCost;
          expect(teamCost.sql).toBeLessThanOrEqual(firstTeamBudget.sql + 1);
          expect(teamCost.locks).toBeLessThanOrEqual(firstTeamBudget.locks + 1);
          expect(teamCost.connections).toBeLessThanOrEqual(2);
          console.info(
            'T3_DELEGATION_COST',
            JSON.stringify({
              count,
              oldStatus: before,
              coldBatch: coldCost,
              batch,
              team: teamCost,
              batchHttp: 1,
              hotGuestReads: 0,
              coldGuestReads: batchDelta,
              legacyFallbackReads: legacyDelta,
            }),
          );
        }
        expect(workerWrites).toBe(9);
        expect(webWrites).toBe(9);
        const original = await read(
          { threadId: root.threadId },
          organizationId,
          false,
        );
        expect(original.status).toBe(200);
        const legacyBoard = await original.json();
        expect(legacyBoard.tasks[0]).toMatchObject({ id: cards.at(-1)?.id });
        expect(legacyBoard.tasks[0]).not.toHaveProperty('tokenUsage');
        expect(legacyBoard.tasks[0]).not.toHaveProperty('durationMs');
        expect(workerWrites).toBe(10);
        expect(webWrites).toBe(10);
        expect((await read({ id: cards[0]!.id.toUpperCase() })).status).toBe(
          200,
        );
        expect((await read({ id: cards[0]!.id }, randomUUID())).ok).toBe(false);
        const changed = cards[0]!;
        const sibling = cards[1]!;
        carrier.setSelection?.(sibling.binding);
        expect((await read({ id: changed.id })).status).toBe(404);
        carrier.setSelection?.(root);

        f.entry.delegationResults?.delete(changed.id);
        unavailableNativeId = changed.binding.nativeSessionId;
        const partial = await read({
          threadId: root.threadId,
          statusIds: [changed.id, sibling.id],
        });
        expect(partial.status).toBe(200);
        expect(await partial.json()).toMatchObject({
          statuses: [{ id: sibling.id, result: guestResult }],
          retryableIds: [changed.id],
        });
        // Retained older Guest returning 404 (undefined) for read-delegation-results
        // transparently falls back to legacy read-delegation-result.
        unavailableNativeId = undefined;
        f.entry.delegationResults?.delete(changed.id);
        f.entry.delegationResults?.delete(sibling.id);
        simulateLegacyGuest = true;
        const legacyBefore = legacyGuestCalls;
        const fallbackReply = await read({
          threadId: root.threadId,
          statusIds: [changed.id, sibling.id],
        });
        simulateLegacyGuest = false;
        expect(fallbackReply.status).toBe(200);
        expect(legacyGuestCalls - legacyBefore).toBe(2);
        expect((await fallbackReply.json()).statuses).toHaveLength(2);
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_memberships set active=false where id=${foreignMembership}`;
        };
        const revoked = await read({
          threadId: root.threadId,
          statusIds: [changed.id, sibling.id],
        });
        expect(revoked.status).toBe(403);
        expect(await revoked.text()).not.toContain(guestResult);
        unavailableNativeId = undefined;
        expect((await read({ id: changed.id })).ok).toBe(false);
        expect(
          (await read({ threadId: root.threadId, statusIds: [changed.id] }))
            .status,
        ).toBe(404);
        const remaining = await read({
          threadId: root.threadId,
          statusIds: [changed.id, cards[1]!.id],
        });
        expect(remaining.status).toBe(200);
        expect((await remaining.json()).statuses).toMatchObject([
          { id: cards[1]!.id, result: guestResult },
        ]);
        await db`update allrice_memberships set active=true where id=${foreignMembership}`;

        const deploymentId = randomUUID();
        const platformId = randomUUID();
        const platformRevision = randomUUID();
        const [assignment] = await db<
          { employee_id: string; employee_version_id: string }[]
        >`
          select a.employee_id,a.employee_version_id from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
          where i.id=${sibling.employeeInstanceId}`;
        if (!assignment)
          throw Error('Missing delegated assignment for the freeze fixture');
        await db.begin(async (tx) => {
          await tx`insert into allrice_platform_employees(id,employee_key,name,description)
            values(${platformId},${'delegation-fixture-' + platformId},'Delegation fixture','Fixture only')`;
          await tx`insert into allrice_platform_employee_revisions(id,employee_id,revision,definition,checksum)
            values(${platformRevision},${platformId},1,'{}',${'sha256:' + '0'.repeat(64)})`;
          await tx`insert into allrice_platform_employee_tenant_assignments(
              id,employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id)
            values(${deploymentId},${platformId},${platformRevision},${organizationId},${workspaceId},
              ${assignment.employee_id},${assignment.employee_version_id})`;
        });
        for (const freeze of [
          { kind: 'instance', subjectId: sibling.employeeInstanceId },
          { kind: 'assignment', subjectId: assignment.employee_id },
        ]) {
          const freezeLocked = deferred<number>();
          const releaseFreeze = deferred<void>();
          let freezing: Promise<void> | undefined;
          beforeBrowserWrite = async () => {
            beforeBrowserWrite = undefined;
            freezing = db.begin(async (tx) => {
              if (freeze.kind === 'instance')
                await tx`select id from allrice_employee_instances where id=${freeze.subjectId} for update`;
              else
                await tx`select id from allrice_platform_employee_tenant_assignments where id=${deploymentId} for update`;
              const [backend] = await tx<
                { pid: number }[]
              >`select pg_backend_pid() as pid`;
              freezeLocked.resolve(backend!.pid);
              await releaseFreeze.promise;
              await tx`insert into allrice_d_entry_a2_revocation_freezes(
                  organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
                values(${organizationId},${freeze.kind},${sibling.workspaceId},${freeze.subjectId},
                  1,clock_timestamp()+interval '1 minute')`;
            });
            void freezing.catch(freezeLocked.reject);
            await freezeLocked.promise;
          };
          const frozenRead = read({ id: sibling.id });
          try {
            const writerPid = await Promise.race([
              freezeLocked.promise,
              frozenRead.then(() => {
                throw Error(
                  'Delegation settled before the freeze writer could lock',
                );
              }),
            ]);
            await vi.waitFor(
              async () => {
                const waiting = await db`select pid from pg_stat_activity
                where ${writerPid}=any(pg_blocking_pids(pid)) and query like '%with deployed as materialized%'`;
                expect(waiting, freeze.kind).toHaveLength(1);
              },
              { interval: 5, timeout: 400 },
            );
          } finally {
            releaseFreeze.resolve();
            await freezing;
          }
          const frozenReply = await frozenRead;
          expect(frozenReply.status).toBe(403);
          expect(await frozenReply.text()).not.toContain(guestResult);
          await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${freeze.subjectId}`;
        }
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${changed.threadId}`;
        };
        expect((await read({ threadId: root.threadId })).status).toBe(403);
        // Give the batch 20 disclosed cross-workspace members with 50
        // immutable deliveries each. Both HTTP hops use their real PG fences.
        await db`update allrice_chat_sessions set archived_at=null where id=${changed.threadId}`;
        const crossIds = cards.flatMap(({ id, workspaceId }) =>
          workspaceId === otherWorkspace ? [id] : [],
        );
        const more = await db<{ id: string }[]>`
          insert into allrice_d_entry_task_queue(position,dispatch_position,person_id,organization_id,
            workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
            login_session_id,input,state,native_message_id,native_cursor)
          select q.position+100,q.position+100,q.person_id,q.organization_id,q.workspace_id,
            q.employee_instance_id,q.thread_id,q.vm_id,q.native_session_id,q.source,gen_random_uuid()::text,
            q.login_session_id,q.input,'succeeded',gen_random_uuid()::text,1
          from allrice_d_entry_task_queue q where q.id=any(${crossIds}::uuid[])
          order by q.position returning id`;
        const bulkRequest = {
          threadId: root.threadId,
          statusIds: [...crossIds, ...more.map(({ id }) => id)],
        };
        const bulk = await publishBulkDeliveries(bulkRequest.statusIds);
        statements.length = 0;
        const bulkResponse = await read(bulkRequest);
        expect(
          bulkResponse.status,
          bulkResponse.ok
            ? undefined
            : JSON.stringify({
                workerStatus,
                workerReceiptHeader,
                problem: await bulkResponse.clone().text(),
                queries: statements.map(({ connection, query }) => [
                  connection,
                  query.trimStart().slice(0, 150),
                ]),
              }),
        ).toBe(200);
        expect(workerReceiptHeader).toBe('delegation');
        expect(bulkResponse.headers.get(accountPublicationHeader)).toBeNull();
        const body = await bulkResponse.json();
        expect(body).not.toHaveProperty('publication');
        const { statuses } = DEntryDelegationStatusesSchema.parse(body);
        expect(statuses).toHaveLength(20);
        for (const status of statuses) {
          expect(status.delegatedArtifacts?.map(({ id }) => id).sort()).toEqual(
            [...(bulk.references.get(status.id) ?? [])].sort(),
          );
          expect(status.delegatedArtifacts).toHaveLength(50);
        }
        const exactIds = [...bulk.references.values()].flat().sort();
        expect(
          browserProof?.sources
            .flatMap(({ delegatedArtifactIds }) => delegatedArtifactIds ?? [])
            .sort(),
        ).toEqual(exactIds);
        const previousHeaderBytes = Buffer.from(
          JSON.stringify(browserProof),
        ).toString('base64url').length;
        expect(previousHeaderBytes).toBeGreaterThan(52_000);
        console.info(
          'T3_DELEGATED_ARTIFACT_BODY',
          JSON.stringify({
            statuses: statuses.length,
            references: exactIds.length,
            previousHeaderBytes,
            publicationHeader: workerReceiptHeader,
            ...cost(),
          }),
        );

        const textOnly = cards.find(
          (card) =>
            card.workspaceId === workspaceId &&
            card.id !== changed.id &&
            card.id !== cards[1]?.id,
        )!;
        const proofId = randomUUID();
        await db.begin(async (tx) => {
          const [file] = await tx<
            { id: string; run_id: string; payload: Record<string, string> }[]
          >`
            select id,run_id,payload from allrice_run_events
            where id=any(${exactIds}::uuid[]) and payload->>'objectId'=${bulk.objectId}`;
          if (!file)
            throw Error('Missing source for the protected text receipt');
          await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            select ${proofId},${organizationId},${workspaceId},${file.run_id},coalesce(max(sequence)+1,0),'harness.native',${tx.json(
              {
                source: 'dsh-native-tool-operation-v1',
                kind: 'return-document',
                ownerId: personId,
                threadId: root.threadId,
                nativeSessionId: root.nativeSessionId,
                fileThreadId: file.payload.sourceThreadId!,
                sourceWorkspaceId: file.payload.sourceWorkspaceId!,
                objectId: file.payload.objectId!,
                checksum: file.payload.checksum!,
                versionId: file.payload.versionId!,
                artifactRunId: file.payload.artifactRunId!,
                referenceId: file.id,
                delegated: file.payload,
              },
            )} from allrice_run_events where run_id=${file.run_id}`;
          await tx`update allrice_d_entry_task_queue set input=input || ${tx.json({ returnFileProofIds: [proofId] })} where id=${textOnly.id}`;
        });
        const textRequest = {
          threadId: root.threadId,
          statusIds: [textOnly.id],
        };
        const textResponse = await read(textRequest);
        expect(textResponse.status).toBe(200);
        expect(workerReceiptHeader).toBe('delegation');
        expect(textResponse.headers.get(accountPublicationHeader)).toBeNull();
        const { statuses: textStatuses } = DEntryDelegationStatusesSchema.parse(
          await textResponse.json(),
        );
        expect(textStatuses).toEqual([
          expect.objectContaining({
            id: textOnly.id,
            state: 'succeeded',
            result: guestResult,
          }),
        ]);
        expect(textStatuses[0]?.delegatedArtifacts ?? []).toHaveLength(0);

        const writesBeforeRevocation = webWrites;
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_storage_objects set retention_until=clock_timestamp()
            where id=${bulk.objectId}`;
        };
        statements.length = 0;
        const revokedBulk = await read(bulkRequest);
        expect(
          workerStatus,
          workerStatus === 200
            ? undefined
            : JSON.stringify({
                problem: await revokedBulk.clone().text(),
                queries: statements.map(({ connection, query }) => [
                  connection,
                  query.trimStart().slice(0, 150),
                ]),
              }),
        ).toBe(200);
        expect(workerReceiptHeader).toBe('delegation');
        expect(revokedBulk.status).toBe(403);
        const deniedBody = await revokedBulk.text();
        expect(deniedBody).not.toContain(guestResult);
        expect(deniedBody).not.toContain('team-delivery-');
        expect(webWrites).toBe(writesBeforeRevocation);
        expect(await (await read(textRequest)).text()).not.toContain(
          guestResult,
        );

        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_sessions set expires_at=clock_timestamp()
            where id=${f.context.sessionId!}`;
        };
        expect((await read({ id: cards[1]!.id })).status).toBe(401);
      } finally {
        stop.abort();
        readSeal.mockRestore();
        holdSeal.mockRestore();
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        useDatabase.mockReturnValue(db);
        await handlers?.close();
        await carrier?.close();
        for (const server of released) {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        await Promise.all(Object.values(pools).map((pool) => pool.end()));
      }
    }, 30_000);

    type Writer = Parameters<
      Parameters<Fixture['hostStore']['withWriter']>[1]
    >[0];
    async function holdHost(
      f: Fixture,
      beforeCommit?: (writer: Writer) => Promise<void>,
      touch = true,
    ) {
      const ready = deferred<number>();
      const unblock = deferred<void>();
      const writer = f.hostStore
        .withWriter(f.host, async (locked) => {
          const [row] = await locked.tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          ready.resolve(row!.pid);
          await unblock.promise;
          if (touch) locked.touch();
          await beforeCommit?.(locked);
        })
        .catch((error: unknown) => {
          ready.reject(error);
          throw error;
        });
      void writer.catch(() => {});
      const pid = await ready.promise;
      return {
        async waiting() {
          await vi.waitFor(
            async () => {
              const rows = await f.db`select pid from pg_stat_activity
              where query like '%select phase from allrice_d_entry_account_hosts%'
                and ${pid}=any(pg_blocking_pids(pid))`;
              expect(rows).toHaveLength(1);
            },
            { timeout: 1_200, interval: 10 },
          );
        },
        release() {
          unblock.resolve();
          return writer;
        },
      };
    }

    const paths = ['catalog', 'board', 'grant', 'renewal'] as const;
    type Path = (typeof paths)[number];
    async function publication(f: Fixture, path: Path, signal: AbortSignal) {
      const writes: unknown[] = [];
      const record = (value: unknown, assertLive: () => void) => {
        assertLive();
        writes.push(value);
      };
      if (path === 'catalog')
        return {
          writes,
          run: () =>
            publishDEntryAccountHistoryCatalog(
              f.context,
              f.host,
              [f.root],
              signal,
              record,
            ),
        };
      if (path === 'board')
        return {
          writes,
          run: () =>
            readDEntryDelegationTeam(
              f.context,
              f.host,
              f.root.threadId,
              signal,
              {
                write: (board, _roots, assertLive) => record(board, assertLive),
              },
            ),
        };
      const reverse = await f.reverse(
        path === 'grant' ? 'read-ant-collab-grant' : 'watch-tool-grants',
        signal,
      );
      if (path === 'grant')
        return {
          writes,
          async run() {
            await reverse.run();
            expect(reverse.end).toHaveBeenCalledOnce();
            const [head] = reverse.end.mock.calls;
            if (head) writes.push(JSON.parse(String(head[0])));
          },
          end: reverse.end,
        };
      const stream = reverse.run();
      void stream.catch(() => {});
      await vi.waitFor(() => expect(reverse.frames).toHaveLength(1));
      return {
        writes: reverse.frames,
        async run() {
          touchAccountToolGrants(f.entry, f.root.nativeSessionId, randomUUID());
          await Promise.race([
            stream,
            vi.waitFor(() => expect(reverse.frames.length).toBeGreaterThan(1), {
              timeout: 2_000,
              interval: 10,
            }),
          ]);
        },
        stream,
      };
    }

    it.each(['release-before-timeout', '55P03', '40001'] as const)(
      'publishes one current result per path after %s',
      async (mode) => {
        const f = await setup(false, true);
        const readDb = database.createDedicatedDatabase(
          {
            options: {
              ...f.db.options,
              connection: {
                ...f.db.options.connection,
                // Directory reads retain RR and exact reads opt into RC.
                default_transaction_isolation: 'repeatable read',
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1_500 },
        );
        useDatabase.mockReturnValue(readDb);
        const failures: string[] = [];
        let onConflict: (() => Promise<void>) | undefined;
        let injectSerializationFailure = false;
        const begin = readDb.begin;
        type Read = Parameters<typeof begin>[1];
        const transactions = vi.spyOn(readDb, 'begin').mockImplementation(((
          ...args: unknown[]
        ) => {
          const read = args.pop() as Read;
          const throughHost = (tx: Parameters<Read>[0]) =>
            read(
              new Proxy(tx, {
                apply(target, receiver, queryArgs) {
                  const query = Reflect.apply(target, receiver, queryArgs);
                  if (
                    !injectSerializationFailure ||
                    !String(queryArgs[0]?.[0]).startsWith(
                      'select phase from allrice_d_entry_account_hosts',
                    )
                  )
                    return query;
                  // RC naturally sees the new row version after the writer
                  // commits. Inject the SQLSTATE on the same barrier to test
                  // the exact-job path's whole-transaction restart too.
                  return Promise.resolve(query).then(async () => {
                    injectSerializationFailure = false;
                    await tx`do $$ begin raise serialization_failure; end $$`;
                  });
                },
              }),
            );
          return (
            Reflect.apply(begin, readDb, [
              ...args,
              throughHost,
            ]) as Promise<unknown>
          ).catch(async (error: { code?: string }) => {
            if (error.code) failures.push(error.code);
            if (error.code === '55P03') await onConflict?.();
            throw error;
          });
        }) as typeof begin);
        try {
          for (const path of paths) {
            failures.length = 0;
            const active = new AbortController();
            const read = await publication(f, path, active.signal);
            const start = read.writes.length;
            const lock = await holdHost(
              f,
              undefined,
              mode !== 'release-before-timeout',
            );
            const before = transactions.mock.calls.length;
            injectSerializationFailure =
              mode === '40001' && (path === 'grant' || path === 'renewal');
            const save = read.run();
            void save.catch(() => {});
            if (mode === '55P03')
              onConflict = async () => {
                await lock.release();
              };
            try {
              await lock.waiting();
              if (mode !== '55P03') await lock.release();
              await save;
              expect(read.writes).toHaveLength(start + 1);
              if (path === 'catalog')
                expect(read.writes.at(-1)).toEqual(new Set([f.root.threadId]));
              if (path === 'board')
                expect(read.writes.at(-1)).toMatchObject({
                  lead: { threadId: f.root.threadId },
                  tasks: [],
                });
              if (path === 'grant')
                expect(read.writes.at(-1)).toEqual({ epoch: f.epoch });
              if (path === 'renewal')
                expect(read.writes.at(-1)).toMatchObject({
                  type: 'snapshot',
                  team: f.epoch,
                });
              expect(failures).toEqual(
                mode === 'release-before-timeout' ? [] : [mode],
              );
              expect(transactions.mock.calls.length - before).toBe(
                mode === 'release-before-timeout' ? 1 : 2,
              );
            } finally {
              onConflict = undefined;
              active.abort();
              await lock.release();
              await Promise.allSettled([save, read.stream]);
            }
          }
        } finally {
          useDatabase.mockReturnValue(isolated.db);
          await readDb.end({ timeout: 2 });
        }
      },
      25_000,
    );

    it.each([
      ['catalog', 'login'],
      ['board', 'membership'],
      ['catalog', 'generation'],
      ['grant', 'job'],
      ['grant', 'membership'],
      ['grant', 'archive'],
      ['renewal', 'job'],
      ['renewal', 'membership'],
      ['renewal', 'archive'],
    ] as const)(
      'publishes no %s bytes when %s changes first',
      async (path, revocation) => {
        const f = await setup();
        const active = new AbortController();
        const read = await publication(f, path, active.signal);
        const start = read.writes.length;
        const lock = await holdHost(f, async ({ tx }) => {
          if (revocation === 'login')
            await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.context.sessionId}`;
          else if (revocation === 'membership')
            await tx`update allrice_memberships set active=false where id=${f.fixture.membership}`;
          else if (revocation === 'generation')
            await tx`update allrice_d_entry_account_hosts set generation=${randomUUID()}
            where person_id=${f.host.personId}`;
          else if (revocation === 'archive')
            await tx`update allrice_chat_sessions set archived_at=clock_timestamp()
            where id=${f.root.threadId}`;
          else
            await tx`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
            where person_id=${f.host.personId}`;
        });
        const attempted = read.run();
        void attempted.catch(() => {});
        try {
          await lock.waiting();
          await lock.release();
          if (path === 'grant')
            await expect(attempted).rejects.toMatchObject({ code: 'DENIED' });
          else if (revocation === 'job' || revocation === 'generation')
            await expect(attempted).rejects.toBeInstanceOf(
              DEntryAccountHostFenceError,
            );
          else
            await expect(attempted).rejects.toMatchObject({
              code: 'authorization_denied',
            });
          expect(read.writes).toHaveLength(start);
          if (path === 'grant') expect(read.end).not.toHaveBeenCalled();
        } finally {
          active.abort();
          await lock.release();
          await Promise.allSettled([attempted, read.stream]);
        }
      },
      15_000,
    );

    it.each(['grant', 'renewal'] as const)(
      'waits for a short membership writer before publishing %s',
      async (path) => {
        const f = await setup();
        const active = new AbortController();
        const read = await publication(f, path, active.signal);
        const count = read.writes.length;
        const locked = deferred<number>();
        const release = deferred<void>();
        const writer = f.db.begin(async (tx) => {
          await tx`select id from allrice_memberships
            where id=${f.fixture.membership} for no key update`;
          const [row] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          locked.resolve(row!.pid);
          await release.promise;
        });
        const pid = await locked.promise;
        const reading = read.run();
        void reading.catch(() => {});
        try {
          await vi.waitFor(
            async () => {
              await expect(f.db`select 1 as waiting from pg_stat_activity
              where query like '%for share of m%' and ${pid}=any(pg_blocking_pids(pid))`).resolves.toEqual(
                [{ waiting: 1 }],
              );
            },
            { interval: 10, timeout: 700 },
          );
          expect(read.writes).toHaveLength(count);
          release.resolve();
          await writer;
          await reading;
          expect(read.writes).toHaveLength(count + 1);
        } finally {
          active.abort();
          release.resolve();
          await Promise.allSettled([writer, reading, read.stream]);
        }
      },
    );

    it.each([
      ['grant', 'archive'],
      ['renewal', 'archive'],
      ['grant', 'cancel'],
      ['renewal', 'cancel'],
    ] as const)('orders %s against a root lock with %s', async (path, mode) => {
      const f = await setup();
      const active = new AbortController();
      const read = await publication(f, path, active.signal);
      const count = read.writes.length;
      const locked = deferred<number>();
      const finish = deferred<void>();
      const archive = f.db.begin(async (tx) => {
        if (mode === 'archive')
          await tx`update allrice_chat_sessions set archived_at=clock_timestamp()
              where id=${f.root.threadId}`;
        else
          await tx`select id from allrice_chat_sessions
              where id=${f.root.threadId} for no key update`;
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        locked.resolve(row!.pid);
        await finish.promise;
      });
      const pid = await locked.promise;
      const roster = vi.spyOn(wakeRoster, 'readCurrentPersonVmWakeEmployee');
      const transactions = vi.spyOn(f.db, 'begin');
      const reading = read.run();
      void reading.catch(() => {});
      try {
        await expect
          .poll(
            async () =>
              (
                await f.db`select pid from pg_stat_activity
              where query like '%select a.employee_id from allrice_chat_sessions%'
                and ${pid}=any(pg_blocking_pids(pid))`
              ).length,
          )
          .toBe(1);
        expect(read.writes).toHaveLength(count);
        const priorReads = roster.mock.calls.length;
        const disconnected = Error('Caller left while the root was locked');
        if (mode === 'cancel') active.abort(disconnected);
        finish.resolve();
        await archive;
        if (mode === 'cancel') {
          await expect(reading).rejects.toBe(disconnected);
          expect(transactions).toHaveBeenCalledOnce();
          await Promise.allSettled([transactions.mock.results[0]!.value]);
          expect(roster).toHaveBeenCalledTimes(priorReads);
        } else {
          await expect(reading).rejects.toMatchObject({
            code: path === 'grant' ? 'DENIED' : 'authorization_denied',
          });
        }
        expect(read.writes).toHaveLength(count);
        if (path === 'grant') expect(read.end).not.toHaveBeenCalled();
      } finally {
        active.abort();
        finish.resolve();
        await Promise.allSettled([archive, reading, read.stream]);
        roster.mockRestore();
        transactions.mockRestore();
      }
    });

    it('sees the first Subagent uninstall even when the pool defaults to RR', async () => {
      const f = await setup();
      const active = new AbortController();
      const probe = await f.reverse('read-subagent-grant', active.signal);
      await probe.run();
      expect(JSON.parse(String(probe.end.mock.calls[0]![0]))).toEqual({
        epoch: '00000000-0000-4000-8000-000000000001',
      });
      const readDb = database.createDedicatedDatabase({
        options: {
          ...f.db.options,
          connection: {
            ...f.db.options.connection,
            default_transaction_isolation: 'repeatable read',
          },
        },
      });
      const reverse = await f.reverse('read-subagent-grant', active.signal);
      const lock = await holdHost(f, undefined, false);
      useDatabase.mockReturnValue(readDb);
      const reading = reverse.run();
      void reading.catch(() => {});
      try {
        await lock.waiting();
        await changeSubagentPlugin(
          f.context,
          {
            ...f.root,
            threadId: null,
            employeeRevision: f.root.preset.employeeRevision,
            employeeVersionId: f.root.preset.employeeVersionId,
          },
          { operation: 'uninstall', revision: 0 },
          active.signal,
          f.db,
        );
        await lock.release();
        await reading;
        expect(reverse.end).toHaveBeenCalledOnce();
        expect(JSON.parse(String(reverse.end.mock.calls[0]![0]))).toEqual({
          epoch: null,
        });
      } finally {
        active.abort();
        await lock.release();
        await Promise.allSettled([reading]);
        useDatabase.mockReturnValue(f.db);
        await readDb.end({ timeout: 2 });
      }
    });

    it('drains the witness outside PG and rejects a lost business connection before send', async () => {
      const f = await setup();
      const active = new AbortController();
      const applicationName = 'authority-liveness-' + randomUUID();
      const readDb = database.createDedicatedDatabase({
        options: {
          ...f.db.options,
          connection: {
            ...f.db.options.connection,
            application_name: applicationName,
          },
        },
      });
      const finalProbe = vi.fn();
      const reachedProbe = deferred<void>();
      const resumeProbe = deferred<void>();
      const callbackFinished = deferred<void>();
      const originalBegin = readDb.begin.bind(readDb);
      vi.spyOn(readDb, 'begin').mockImplementation(((
        read: Parameters<typeof originalBegin>[1],
      ) =>
        originalBegin(async (tx) => {
          try {
            return await read(
              new Proxy(tx, {
                apply(target, receiver, args) {
                  if (args[0]?.[0] !== 'select 1')
                    return Reflect.apply(target, receiver, args);
                  finalProbe();
                  reachedProbe.resolve();
                  return resumeProbe.promise.then(() =>
                    Reflect.apply(target, receiver, args),
                  );
                },
              }),
            );
          } finally {
            callbackFinished.resolve();
          }
        }).catch(async (error: unknown) => {
          // The socket may die before the driver reports the failed begin.
          // Let the callback reach its own before-send liveness check first.
          await callbackFinished.promise;
          throw error;
        })) as typeof originalBegin);
      const reachedMarker = deferred<void>();
      const confirmMarker = deferred<void>();
      const subscribe = authority.subscribeDEntryScopedChanges;
      const observe = vi
        .spyOn(authority, 'subscribeDEntryScopedChanges')
        .mockImplementation(async (...args) => {
          const feed = await subscribe(...args);
          return {
            ...feed,
            async throughCommit(signal) {
              await feed.throughCommit(signal);
              reachedMarker.resolve();
              await confirmMarker.promise;
            },
          };
        });
      const reverse = await f.reverse('watch-tool-grants', active.signal);
      useDatabase.mockReturnValue(readDb);
      const watch = reverse.run();
      void watch.catch(() => {});
      try {
        const transactions = () => f.db<{ pid: number }[]>`
          select pid from pg_stat_activity where application_name=${applicationName}
            and state='idle in transaction' and datname=current_database()`;
        await Promise.race([reachedMarker.promise, watch]);
        expect(await transactions()).toEqual([]);
        confirmMarker.resolve();
        await Promise.race([reachedProbe.promise, watch]);
        const [backend] = await transactions();
        expect(backend).toBeDefined();
        await expect(
          f.db`select pg_terminate_backend(${backend!.pid},1000) as ended`,
        ).resolves.toEqual([{ ended: true }]);
        resumeProbe.resolve();
        await expect(watch).rejects.toMatchObject({
          code: expect.stringMatching(/^(CONNECTION_CLOSED|57P01)$/),
        });
        expect(finalProbe).toHaveBeenCalledOnce();
        expect(reverse.frames).toEqual([]);
      } finally {
        active.abort();
        confirmMarker.resolve();
        resumeProbe.resolve();
        await Promise.allSettled([watch]);
        observe.mockRestore();
        useDatabase.mockReturnValue(f.db);
        await readDb.end({ timeout: 2 });
      }
    });

    it('bounds pool checkout and fences the late transaction callback', async () => {
      const f = await setup();
      const readDb = database.createDedicatedDatabase(f.db, {
        max: 1,
        lockTimeoutMs: 500,
        statementTimeoutMs: 1_500,
      });
      const held = deferred<void>();
      const release = deferred<void>();
      const occupation = readDb.begin(async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      useDatabase.mockReturnValue(readDb);
      const active = AbortSignal.timeout(80);
      const read = await publication(f, 'catalog', active);
      const transactions = vi.spyOn(readDb, 'begin');
      const result = read.run();
      void result.catch(() => {});
      try {
        let rejected: unknown;
        void result.catch((error: unknown) => {
          rejected = error;
        });
        await vi.waitFor(
          () => {
            expect(active.aborted).toBe(true);
            expect(rejected).toBe(active.reason);
          },
          { timeout: 700 },
        );
        expect(transactions).toHaveBeenCalledOnce();
        release.resolve();
        await occupation;
        // The driver's late checkout and rollback must leave the slot reusable.
        await expect(readDb`select 1 as ready`).resolves.toEqual([
          { ready: 1 },
        ]);
        expect(read.writes).toEqual([]);
      } finally {
        release.resolve();
        await Promise.allSettled([occupation, result]);
        useDatabase.mockReturnValue(f.db);
        await readDb.end({ timeout: 2 });
      }
    });

    it('ends a reverse grant while its root lookup still awaits a short-read slot', async () => {
      const f = await setup();
      const readDb = database.createDedicatedDatabase(f.db, {
        max: 1,
        lockTimeoutMs: 500,
        statementTimeoutMs: 1_500,
      });
      const held = deferred<void>();
      const release = deferred<void>();
      const occupation = database.withDatabaseShortRead(
        AbortSignal.timeout(5_000),
        async () => {
          held.resolve();
          await release.promise;
        },
        readDb,
      );
      await held.promise;
      useDatabase.mockReturnValue(readDb);
      const active = AbortSignal.timeout(80);
      const transactions = vi.spyOn(readDb, 'begin');
      const result = f.reverse('read-ant-collab-grant', active);
      let rejected: unknown;
      void result.catch((error: unknown) => {
        rejected = error;
      });
      try {
        await vi.waitFor(
          () => {
            expect(active.aborted).toBe(true);
            expect(rejected).toBe(active.reason);
          },
          { timeout: 700 },
        );
        release.resolve();
        await occupation;
        await expect(readDb`select 1 as ready`).resolves.toEqual([
          { ready: 1 },
        ]);
        expect(transactions).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await Promise.allSettled([occupation, result]);
        useDatabase.mockReturnValue(f.db);
        await readDb.end({ timeout: 2 });
      }
    });

    async function openAccountEgress(f: Fixture, service = f.service) {
      const active = new AbortController();
      const egress = createProductionEgressAuthority({
        lifetime: active.signal,
        accountHost: true,
        modelRoute: { provider: 'fixture', model: 'fixture' },
        startup: { catalog: vi.fn() },
        modelAuthority: { assertCall: vi.fn() },
      });
      let access!: GuestEgressAccess;
      const gateway = createEgressGateway({
        lifetime: active.signal,
        authority: egress.authority,
        vm: {
          async assertAdmissionBinding(_context, _binding, signal) {
            signal.throwIfAborted();
          },
        },
        admission: admissionFixture(),
        transport: {
          read: vi.fn().mockRejectedValue(Error('Unexpected upstream')),
        },
        revokeModel: async () => {},
        policy: { routes: [] },
        services: [
          bindProductionAccountControl(
            service,
            {
              registerModelRead: () => () => {},
            },
            egress,
          ),
        ],
        provisioner: {
          endpoint: async () => ({
            host: '127.0.0.1',
            port: 0,
            guestOrigin: 'http://127.0.0.1:0',
          }),
          async install(_binding, _mount, value) {
            access = value;
          },
          remove: async () => {},
        },
      });
      try {
        const receipt = await gateway.prepare(
          f.host,
          { mount: '/fixture', gatewayPorts: [] },
          active.signal,
        );
        return {
          config: {
            host: f.host,
            reverseOrigin: access.origin,
            egressCapability: access.capability,
            secret: f.entry.secret,
          },
          async close() {
            try {
              await gateway.revoke(receipt, 'stop', active.signal);
            } finally {
              active.abort();
            }
          },
        };
      } catch (error) {
        active.abort();
        throw error;
      }
    }

    it('publishes exact Team and Subagent grants through real HTTP and the one-use production policy', async () => {
      const f = await setup(false, true);
      const reverse = await openAccountEgress(f);
      try {
        for (const [command, epoch] of [
          ['read-ant-collab-grant', f.epoch],
          ['read-subagent-grant', '00000000-0000-4000-8000-000000000001'],
        ] as const) {
          const response = await postAccountGuestControl(
            reverse.config,
            command,
            { id: f.root.nativeSessionId },
            AbortSignal.timeout(3_000),
          );
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toEqual({ epoch });
        }
      } finally {
        await reverse.close();
      }
    });

    it('delivers a known delegation rollback through Host, Egress and Guest while keeping an earlier lost receipt uncertain', async () => {
      const f = await setup(false, true);
      const active = AbortSignal.timeout(12_000);
      const employeeInstanceId = f.colleague!.id;
      const request = {
        operation: 'delegate' as const,
        employeeInstanceId,
        instructions: 'Prepare a short briefing',
      };
      const address = f.root.nativeSessionId as SessionId;
      const requestId = randomUUID();
      const human = createUserMessage({
        source: { kind: 'user', rpcId: requestId as SessionRequestId },
        content: [{ type: 'text', text: 'Ask a colleague for a briefing' }],
      });
      const queue = createDEntryTaskQueue(f.db, f.hostStore);
      await queue.configureAccount(f.host.personId, 2);
      const lead = await queue.enqueuePrompt(
        f.context,
        f.root,
        {
          requestId,
          input: { text: 'Ask a colleague for a briefing' },
        },
        active,
      );
      const claims = (await queue.reserve(f.host))!;
      const armed = (await queue.arm(f.host, claims, 'dispatch'))!;
      expect(
        await queue.accepted(f.host, armed, {
          receiptId: randomUUID(),
          messageId: human.id,
          cursor: 7,
        }),
      ).toBe(true);
      await f.db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${lead.id},${f.host.organizationId},${f.root.workspaceId},${f.host.personId},'running','{}')`;
      await f.db`insert into allrice_d_entry_business_run_origins (run_id,origin)
        values (${lead.id},${f.db.json({
          employee: { session: f.root, rootNativeSessionId: address },
          source: { kind: 'human', loginSessionId: f.context.sessionId },
        })})`;
      await f.db`update allrice_d_entry_task_queue set input=input || ${f.db.json(
        {
          [dEntryAdmittedTeamIntentKey]: {
            rootSessionId: address,
            enabled: true,
            preferenceRevision: 1,
            grantEpoch: f.epoch,
          },
        },
      )} where id=${lead.id}`;

      const enrollEmployee = vi
        .fn()
        .mockRejectedValue(Error('Unexpected native creation'));
      const enqueue = vi
        .fn()
        .mockRejectedValue(Error('Unexpected delegation enqueue'));
      type Ports = Parameters<typeof runAccountTeamDelegation>[2];
      const receiver: NonNullable<Ports['receiver']> = {
        enrollEmployee,
        sessions: {} as NonNullable<Ports['receiver']>['sessions'],
        opening: new Set(),
      };
      let commitWithoutReceipt: (() => Promise<unknown>) | undefined;
      let issuerLocked = false;
      let delegateAttempts = 0;
      const input = {
        store: f.hostStore,
        configuration: {},
      } as AccountHostInput;
      const handler = createAccountHostCapabilityHandler(
        input,
        { entries: f.entries, uploads: new Map() },
        f.native,
        async (
          _entry,
          id,
          callId,
          messageId,
          grantEpoch,
          preferenceRevision,
          args,
          signal,
        ) => {
          delegateAttempts++;
          if (commitWithoutReceipt) {
            const commit = commitWithoutReceipt;
            commitWithoutReceipt = undefined;
            await commit();
            throw Error('Fixture unavailable receipt');
          }
          const run = () =>
            runAccountTeamDelegation(
              {
                host: f.host,
                id,
                callId,
                messageId,
                grantEpoch,
                preferenceRevision,
                request: args,
              },
              signal,
              { receiver, enqueue, jobId: f.jobId },
            );
          if (issuerLocked) return run();
          const begin = f.db.begin.bind(f.db);
          const writerLocked = deferred<void>();
          const releaseWriter = deferred<void>();
          let writer: Promise<unknown> | undefined;
          const pause = vi.spyOn(f.db, 'begin').mockImplementationOnce((async (
            run: (tx: EmployeeInboxTransaction) => Promise<unknown>,
          ) => {
            const admitted = await begin(run);
            writer = begin(async (tx) => {
              await tx`select pg_advisory_xact_lock(hashtextextended(${dEntryReleasePolicyKey},0))`;
              writerLocked.resolve();
              await releaseWriter.promise;
            });
            await Promise.race([
              writerLocked.promise,
              writer.then(() => {
                throw Error('Policy writer ended before acquiring its lock');
              }),
            ]);
            return admitted;
          }) as typeof f.db.begin);
          const attempt = run();
          pause.mockRestore();
          try {
            return await attempt;
          } finally {
            releaseWriter.resolve();
            await writer;
          }
        },
      );
      const reverse = await openAccountEgress(
        f,
        createAccountHostReverseService(f.entries, f.native, handler),
      );
      const ctx = new Context();
      try {
        await ctx.plugin(SessionStore).await();
        const session = await createFixtureSession(ctx, address);
        provideFixtureSessionQuery(ctx);
        const callId = ToolCallId(randomUUID());
        session.append('turn/start', { turn: 1 });
        session.append('step/start', { turn: 1, step: 1 });
        session.append('user/message', human, { surfaceOp: 'append' });
        session.append('tool/call', {
          turn: 1,
          step: 1,
          callId,
          name: 'delegate_to_colleague',
          arguments: JSON.stringify(request),
        });
        const agent = { id: address, session } as Agent;
        const tool = createAccountGuestDelegationTool(
          ctx,
          reverse.config,
          active,
          z,
          {
            readOrigin: (id) =>
              id === address
                ? {
                    signal: active,
                    rootSessionId: address,
                    requestId,
                    messageId: human.id,
                    cursor: session.seq - 1,
                  }
                : null,
            assertAgent(current, binding) {
              expect(current).toBe(agent);
              expect(binding.nativeSessionId).toBe(address);
            },
          },
        )(f.epoch, 1);
        const invocation = { agent, callId, signal: active } as Parameters<
          typeof tool.execute
        >[1];
        await expect(tool.execute(request, invocation)).rejects.toThrow(
          'D_ENTRY_DELEGATION_RETRYABLE',
        );
        expect(delegateAttempts).toBe(1);
        const queueLocked = deferred<void>();
        const releaseQueue = deferred<void>();
        const queueWriter = f.db.begin(async (tx) => {
          await tx`select id from allrice_d_entry_task_queue where id=${lead.id} for update`;
          queueLocked.resolve();
          await releaseQueue.promise;
        });
        try {
          await Promise.race([
            queueLocked.promise,
            queueWriter.then(() => {
              throw Error('Issuer writer ended before acquiring its lock');
            }),
          ]);
          issuerLocked = true;
          await expect(tool.execute(request, invocation)).rejects.toThrow(
            'D_ENTRY_DELEGATION_RETRYABLE',
          );
          expect(delegateAttempts).toBe(2);
        } finally {
          releaseQueue.resolve();
          issuerLocked = false;
          await queueWriter;
        }
        const { requestId: member, operationId: thread } =
          dEntryDelegationDeliveryIds(
            lead.id,
            employeeInstanceId,
            request.instructions,
          );
        expect(
          await f.db`select
          exists(select from allrice_chat_sessions where id=${thread}) as thread,
          exists(select from allrice_d_entry_task_queue where person_id=${f.host.personId} and request_id=${member}) as queued`,
        ).toEqual([{ thread: false, queued: false }]);

        const colleague = f.colleague!;
        const target = {
          personId: f.host.personId,
          organizationId: f.host.organizationId,
          workspaceId: f.root.workspaceId,
          vmId: f.host.vmId,
          employeeInstanceId,
          threadId: thread,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + employeeInstanceId,
        };
        await createChatSession(
          f.context,
          {
            workspaceId: target.workspaceId,
            employeeInstanceId,
            title: 'Delegated briefing',
          },
          { executionGeneration: '4.0', sessionId: thread },
        );
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            employeeInstanceId,
            colleague.revision,
            colleague.source.employeeVersionId,
          ),
          employeeRevision: colleague.revision,
          employeeVersionId: colleague.source.employeeVersionId,
        };
        const memberRoot = await f.db.begin(async (tx) => {
          await claimDEntryEmployeeSessionRoot(tx, target, {
            ...preset,
            instructions: 'fixture',
          });
          return pinDEntryEmployeeSession(tx, {
            ...target,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
            preset,
          });
        });
        commitWithoutReceipt = () =>
          queue.enqueueDelegation(
            f.host,
            memberRoot,
            {
              requestId: member,
              input: {
                delegation: {
                  runId: lead.id,
                  nativeSessionId: address,
                  callId,
                },
                teamReturnAuthorization: {
                  grantEpoch: f.epoch,
                  preferenceRevision: 1,
                },
                request: {
                  sessionId: memberRoot.nativeSessionId,
                  requestId: member,
                  mode: 'queue',
                  content: [{ type: 'text', text: request.instructions }],
                },
              },
            },
            active,
          );
        await expect(tool.execute(request, invocation)).resolves.toMatchObject({
          state: 'uncertain',
        });
        expect(delegateAttempts).toBe(4);
        expect(enrollEmployee).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(
          await f.db`select count(*)::int as n from allrice_d_entry_task_queue
          where person_id=${f.host.personId} and request_id=${member}`,
        ).toEqual([{ n: 1 }]);
      } finally {
        await Promise.all([ctx.fiber.dispose(), reverse.close()]);
      }
    });

    it('preserves real Goal login denial through Host, Egress, Guest and DSH without spending the failure budget', async () => {
      const f = await setup(true);
      const reverse = await openAccountEgress(f);
      let nativeGuest:
        Awaited<ReturnType<typeof createAccountGoalGuestFixture>> | undefined;
      async function control(
        command: string,
        args: object,
        signal: AbortSignal,
      ) {
        const response = await postAccountGuestControl(
          reverse.config,
          command,
          args,
          signal,
        );
        expect(response.status).toBe(204);
      }
      // Bridge the native mutate command into the real DSH Goal fixture. All
      // Guest-to-Host authority calls go through the production HTTP path.
      const owner = {
        revoked: f.entry.stop.signal,
        readAccountControl: async (
          _secret: string,
          envelope: string,
          _verify: unknown,
          signal: AbortSignal,
        ) => {
          const { args, command } = JSON.parse(envelope);
          expect(command).toBe('goal-mutate');
          const scope = DEntryGoalScopeSchema.parse(args.scope);
          nativeGuest = await createAccountGoalGuestFixture(
            {
              authorize: (args, signal) =>
                control('authorize-goal', args, signal),
              authorizeRound: (scope, signal) =>
                authorizeAccountGuestGoalRound(
                  reverse.config,
                  scope,
                  signal,
                  HarnessError,
                ),
              recordMutation: (receipt, signal) =>
                control(
                  'record-goal-mutation',
                  { scope: receipt.scope, receipt },
                  signal,
                ),
            },
            true,
            { scope, binding: f.root },
          );
          const value = await nativeGuest.guest.mutate(
            {
              scope,
              mutation: DEntryGoalMutationSchema.parse(args.mutation),
            },
            signal,
          );
          return { value };
        },
      } satisfies Pick<
        NonNullable<Entry['owner']>,
        'revoked' | 'readAccountControl'
      >;
      f.entry.owner = owner as NonNullable<Entry['owner']>;
      f.entry.goalAvailable = true;
      try {
        const signal = AbortSignal.timeout(20_000);
        await f.native
          .goalRuntime(f.entry, f.entry.owner)
          .mutate(
            f.context,
            f.root,
            randomUUID(),
            { operation: 'create', objective: 'Check Goal login withdrawal' },
            signal,
          );
        if (!nativeGuest) throw Error('Goal Guest was not started');
        const { ctx, agent, native, lifecycle, session } = nativeGuest;
        const goal = ctx.goals.get(agent)!;
        lifecycle.status = 'running';
        session.append('turn/start', { turn: 1 });
        const message = createUserMessage({
          content: [{ type: 'text', text: goal.objective }],
          source: {
            kind: 'goal',
            goalId: goal.id,
            revision: goal.revision,
            round: 1,
          },
        });
        native.emit('agent/inbox/claimed', { message, turn: 1 });
        await ctx.agents.withInitiator(agent, () =>
          ctx.systemPrompt.assemble(assembleContextFor(agent, signal)),
        );
        await expect(
          native.waterfall(
            'agent/pre-step',
            {
              messages: [message],
              turn: 1,
              step: 1,
              signal,
              modelSelection: { provider: 'fixture', model: 'fixture' },
            },
            async () => ({ kind: 'enter', messages: [message] }),
          ),
        ).resolves.toMatchObject({ kind: 'enter' });
        session.append('user/message', message, { surfaceOp: 'append' });
        const execute = (name: 'get_goal' | 'update_goal', args: object) =>
          ctx.agents.withInitiator(agent, () =>
            executeNativeTool(ctx.tools, {
              agent,
              name,
              callId: ToolCallId(randomUUID()),
              arguments: args,
              signal,
            }),
          );
        await expect(execute('get_goal', {})).resolves.toMatchObject({
          isError: false,
        });
        const before = session
          .snapshotEvents()
          .filter(({ type }) => type === 'goal/change');
        const finish = () =>
          execute('update_goal', {
            goal_id: goal.id,
            revision: goal.revision,
            action: 'complete',
          });
        const lease = randomUUID();
        await f.db`update person_virtual_machines set lease_owner=${lease},
          lease_expires_at=clock_timestamp()+interval '1 minute'
          where person_id=${f.host.personId}`;
        try {
          await expect(finish()).resolves.toMatchObject({
            isError: true,
            error: { info: { code: 'UNAVAILABLE' } },
          });
        } finally {
          await f.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
            where person_id=${f.host.personId} and lease_owner=${lease}`;
        }
        await revokeSession(f.login.token);
        for (let attempt = 0; attempt < 4; attempt++) {
          await expect(finish()).resolves.toMatchObject({
            isError: true,
            error: { info: { code: 'DENIED' } },
          });
        }
        expect(agent.cancel).not.toHaveBeenCalled();
        expect(ctx.goals.get(agent)).toMatchObject({
          id: goal.id,
          revision: goal.revision,
          phase: 'active',
        });
        expect(
          session.snapshotEvents().filter(({ type }) => type === 'goal/change'),
        ).toEqual(before);
      } finally {
        try {
          await nativeGuest?.ctx.fiber.dispose();
        } finally {
          await reverse.close();
        }
      }
    });

    it('refuses exact-job grant bytes when the cutover gate closes', async () => {
      const f = await setup();
      const signal = new AbortController().signal;
      const reverse = await f.reverse('read-ant-collab-grant', signal);
      const [open] = await f.db<
        { value: Parameters<typeof f.db.json>[0] }[]
      >`delete from allrice_settings
        where scope_type='system' and key='d_entry_account_cutover' returning value`;
      try {
        await expect(reverse.run()).rejects.toMatchObject({ code: 'DENIED' });
        expect(reverse.end).not.toHaveBeenCalled();
      } finally {
        await f.db`insert into allrice_settings(scope_type,key,value) values
          ('system','d_entry_account_cutover',${f.db.json(open!.value)})`;
      }
    });

    it('does not reopen after the caller deadline', async () => {
      const f = await setup();
      const active = new AbortController();
      const read = await publication(f, 'catalog', active.signal);
      const timeout = new DOMException('Caller deadline', 'TimeoutError');
      const lock = await holdHost(f);
      const transactions = vi.spyOn(f.db, 'begin');
      const attempted = read.run();
      void attempted.catch(() => {});
      try {
        await lock.waiting();
        active.abort(timeout);
        await lock.release();
        await expect(attempted).rejects.toBe(timeout);
        expect(read.writes).toEqual([]);
        expect(transactions).toHaveBeenCalledOnce();
      } finally {
        active.abort(timeout);
        await lock.release();
        await Promise.allSettled([attempted]);
        transactions.mockRestore();
      }
    });

    it('does not replay a catalog callback that has already been invoked', async () => {
      const f = await setup();
      const conflict =
        await f.db`do $$ begin raise serialization_failure; end $$`.catch(
          (error: unknown) => error,
        );
      expect(conflict).toMatchObject({ code: '40001' });
      const deliver = vi.fn(
        (_roots: ReadonlySet<string>, assertLive: () => void) => {
          assertLive();
          throw conflict;
        },
      );
      await expect(
        publishDEntryAccountHistoryCatalog(
          f.context,
          f.host,
          [f.root],
          new AbortController().signal,
          deliver,
        ),
      ).rejects.toBe(conflict);
      expect(deliver).toHaveBeenCalledOnce();
    });

    it('ends the response wait after publication when COMMIT acknowledgement is delayed', async () => {
      const f = await setup();
      const active = new AbortController();
      const read = await publication(f, 'catalog', active.signal);
      const committed = deferred<void>();
      const acknowledge = deferred<void>();
      const begin = f.db.begin;
      const transactions = vi.spyOn(f.db, 'begin').mockImplementationOnce(((
        ...args: unknown[]
      ) =>
        (Reflect.apply(begin, f.db, args) as Promise<unknown>).then(
          async (result) => {
            committed.resolve();
            await acknowledge.promise;
            return result;
          },
        )) as typeof begin);
      const result = read.run();
      void result.catch(() => {});
      try {
        await committed.promise;
        expect(read.writes).toEqual([new Set([f.root.threadId])]);
        const timeout = new DOMException('Caller deadline', 'TimeoutError');
        active.abort(timeout);
        let rejected: unknown;
        void result.catch((error: unknown) => {
          rejected = error;
        });
        await vi.waitFor(() => expect(rejected).toBe(timeout), {
          timeout: 500,
        });
        expect(transactions).toHaveBeenCalledOnce();
        expect(read.writes).toHaveLength(1);
      } finally {
        active.abort();
        acknowledge.resolve();
        await Promise.allSettled([result]);
        transactions.mockRestore();
      }
    });

    it('quantifies real reverse read-sessions and ancestor-chain O(1) SQL across 0/1/8/13/50 entries with real Guest->Host loopback, before/after comparison, and mixed isolation', async () => {
      const f = await setup();
      const { db, host, root } = f;
      const { organizationId, personId } = host;
      const workspaceId = root.workspaceId;
      const statements: { connection: number | string; query: string }[] = [];
      const traced = database.createDedicatedDatabase(
        {
          options: {
            ...db.options,
            debug(connection, query) {
              statements.push({ connection, query });
            },
          },
        },
        { max: 4, lockTimeoutMs: 1_000, statementTimeoutMs: 5_000 },
      );
      const countCost = () => ({
        sql: statements.length,
        locks: statements.filter(({ query }) =>
          /\bfor\s+(?:no key update|key share|share|update)\b|pg_(?:try_)?advisory/i.test(
            query,
          ),
        ).length,
        connections: new Set(statements.map(({ connection }) => connection))
          .size,
      });

      const colleagueIds: string[] = [];
      const colleagueThreads: string[] = [];
      const colleagueEmployees: string[] = [];
      const childIds: string[] = [];
      const taskIds: string[] = [];
      const sessionLogs = new Map<string, SessionEvent[]>();
      await db`update person_virtual_machines set verified_web_slot_capacity=64 where person_id=${personId}`;
      await db`insert into allrice_d_entry_task_quotas(person_id) values(${personId}) on conflict do nothing`;
      for (let i = 0; i < 50; i++) {
        const emp = await createEmployeeInstance(f.context, {
          expectedOwnerId: personId,
          workspaceId,
          requestId: randomUUID(),
          profile: { name: `Scale Colleague ${i}` },
        });
        const thread = await createChatSession(
          f.context,
          { workspaceId, employeeInstanceId: emp.id, title: `Scale ${i}` },
          { executionGeneration: '4.0' },
        );
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            emp.id,
            emp.revision,
            emp.source.employeeVersionId,
          ),
          employeeRevision: emp.revision,
          employeeVersionId: emp.source.employeeVersionId,
        };
        const target = {
          organizationId,
          personId,
          workspaceId,
          vmId: host.vmId,
          employeeInstanceId: emp.id,
          threadId: thread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + emp.id,
        };
        const taskId = randomUUID();
        const requestId = `scale-req-${i}`;
        const userMsg = createUserMessage({
          content: [{ type: 'text', text: `Task ${i}` }],
          source: {
            kind: 'user',
            rpcId: requestId as SessionRequestId,
            principal: { kind: 'allrice-d-entry', scopeId: 'fixture-scope' },
          },
        });
        const seeded = await db.begin(async (tx) => {
          await claimDEntryEmployeeSessionRoot(tx, target, {
            ...preset,
            instructions: 'fixture',
          });
          const s = await pinDEntryEmployeeSession(tx, {
            ...target,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
            preset,
          });
          await tx`insert into allrice_d_entry_task_queue(id,position,dispatch_position,person_id,
              organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
              source,request_id,login_session_id,input,state,native_message_id,native_cursor)
            values(${taskId},${i + 1},${i + 1},${personId},${organizationId},${workspaceId},
              ${emp.id},${thread.id},${host.vmId},${s.nativeSessionId},'delegation',
              ${requestId},${f.context.sessionId!},${tx.json({
                delegation: {
                  runId: randomUUID(),
                  nativeSessionId: root.nativeSessionId,
                  callId: randomUUID(),
                },
                request: { content: [{ type: 'text', text: `Task ${i}` }] },
              })},'succeeded',${userMsg.id},1)`;
          return s;
        });
        sessionLogs.set(seeded.nativeSessionId, [
          {
            type: 'agent/inbox/spliced',
            seq: SessionSeq(0),
            time: 0,
            data: { target: 'next-turn', start: 0, inserted: [userMsg] },
          },
          {
            type: 'turn/start',
            seq: SessionSeq(1),
            time: 1,
            data: { turn: 1 },
          },
          {
            type: 'user/message',
            surfaceOp: 'append',
            seq: SessionSeq(2),
            time: 2,
            data: userMsg,
          },
          {
            type: 'assistant/message',
            surfaceOp: 'append',
            seq: SessionSeq(3),
            time: 3,
            data: {
              turn: 1,
              step: 1,
              message: createAssistantMessage({
                content: [{ type: 'text', text: `Reply ${i}` }],
                source: { provider: 'fixture', model: 'fixture' },
              }),
              stream: [],
            },
          },
          {
            type: 'turn/end',
            seq: SessionSeq(4),
            time: 4,
            data: { turn: 1, reason: { kind: 'completed' } },
          },
        ]);
        colleagueIds.push(seeded.nativeSessionId);
        colleagueThreads.push(thread.id);
        colleagueEmployees.push(emp.id);
        taskIds.push(taskId);
        // Also seed 50 direct child subagents under root for batch origin SQL proof.
        const childSession = await db.begin((tx) =>
          pinDEntryEmployeeSession(tx, {
            ...root,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: root.nativeSessionId,
            preset: root.preset,
          }),
        );
        childIds.push(childSession.nativeSessionId);
      }
      // Seed a multi-hop depth-3 descendant to prove single-SQL recursive ancestor resolution.
      const depth2 = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: childIds[0]!,
          preset: root.preset,
        }),
      );
      const depth3 = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: depth2.nativeSessionId,
          preset: root.preset,
        }),
      );
      // Seed a REAL second tenant in PostgreSQL for true cross-tenant denial proof.
      const otherTenant = await setup();

      // Seed negative isolation fixtures: archived root, A2-frozen employee.
      const archivedEmp = colleagueEmployees[48]!;
      const archivedThread = colleagueThreads[48]!;
      const archivedNativeId = colleagueIds[48]!;
      const frozenEmp = colleagueEmployees[49]!;
      const frozenNativeId = colleagueIds[49]!;
      const activePool = colleagueIds.slice(0, 48);

      // Spin up a REAL loopback reverse HTTP server backed by f.service -> traced PG,
      // and a REAL account-guest-control Cordis plugin talking to it!
      const reverseStop = new AbortController();
      const reverseServer = createServer((req, res) => {
        void (async () => {
          try {
            const resolved = await f.service.resolve(
              req,
              host,
              reverseStop.signal,
            );
            await resolved.assertCurrent(reverseStop.signal);
            await resolved.dispatch(res, reverseStop.signal);
          } catch (error) {
            if (!res.headersSent) {
              const unavailable =
                error instanceof Error &&
                /UNAVAILABLE|BUSY|TIMEOUT/i.test(error.message);
              res.writeHead(unavailable ? 503 : 403).end();
            }
          }
        })();
      });
      reverseServer.listen(0, '127.0.0.1');
      await once(reverseServer, 'listening');
      const reversePort = (reverseServer.address() as AddressInfo).port;
      const guestDir = await mkdtemp(
        join(tmpdir(), 'allrice-w22-guest-loopback-'),
      );
      const stagedFiles = await readStageAAccountGuestFiles(guestDir);
      await Promise.all(
        stagedFiles.map(async ({ path, contents, mode }) => {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, contents, { mode });
        }),
      );
      const requireStaged = createRequire(import.meta.url);
      const accountTerminal = requireStaged(
        join(guestDir, 'account-terminal-provider.js'),
      ) as typeof AccountTerminalModule;
      const guestControl = requireStaged(
        join(guestDir, 'account-guest-control.js'),
      ) as typeof GuestControlModule;
      const guestCtx = new Context();
      const guestRoutes = new Map<
        string,
        (req: Request) => Promise<Response>
      >();
      await guestCtx.plugin(SystemPrompt, {});
      await guestCtx.plugin(SessionData).await();
      await guestCtx.plugin(SessionProjectionRegistry).await();
      await guestCtx.plugin(SkillRegistry, {});
      await guestCtx.plugin(ToolRuntime, {}).await();
      await guestCtx.plugin(NativeTools).await();
      const guestServices = {
        workspaceRegistry: { list: () => [] },
        agentPresets: { composedPreset: () => 'fixture' },
        agents: { get: () => undefined },
        attachments: { publish() {} },
        connection: {
          fetch: {
            register(route: {
              path: string;
              fetch: (req: Request) => Promise<Response>;
            }) {
              guestRoutes.set(route.path, route.fetch);
            },
          },
        },
        sessionQuery: {
          async observeSession(id: SessionId) {
            const events = sessionLogs.get(id);
            if (!events) {
              const err = Error('Missing session');
              err.name = 'ApiSessionNotFound';
              throw err;
            }
            return {
              header: { id },
              events,
              inheritedEventCount: SessionLogOffset(0),
              [Symbol.dispose]() {},
            };
          },
        },
        shellEnv: { collect: () => ({}) },
        workingDirectory: { ensure: async () => '/tmp' },
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
        storageDomain: {
          async open() {
            return { table: () => new Map(), async close() {} };
          },
        },
        subagents: {
          getProvider: () => ({
            name: 'spawn',
            capabilities: { depthLimit: true },
          }),
          resolveMaxDepth: () => 1,
        },
      };
      for (const name of guestControl.inject) {
        if (name !== 'subprocess' && !guestCtx.get(name))
          guestCtx.provide(
            name,
            guestServices[name as keyof typeof guestServices] ?? {},
          );
      }
      await guestCtx.plugin(accountTerminal, { cliPath: import.meta.filename });
      await guestCtx.plugin(guestControl, {
        host,
        seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
        employees: [],
        presets: [],
        plugins: [
          { name: '@deepseek-ai/dsh-tool-bash' },
          { name: '@deepseek-ai/dsh-tool-ask-user' },
          {
            name: '@deepseek-ai/dsh-tool-todo',
            config: { allowParallelInProgress: true },
          },
          { name: '@deepseek-ai/dsh-tool-skill' },
        ],
        cliPath: import.meta.filename,
        reverseOrigin: `http://127.0.0.1:${reversePort}`,
        secret: f.entry.secret,
        egressCapability: 'fixture',
        attachmentUploadMaxBytes: 1024,
        previewMaxBytes: 1024,
      });
      const guestControlFetch = guestRoutes.get(
        '/api/allrice-account/control',
      )!;
      const callRealGuest = async (command: string, args: unknown) => {
        const res = await guestControlFetch(
          new Request('http://127.0.0.1/api/allrice-account/control', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-allrice-account-control': f.entry.secret,
            },
            body: JSON.stringify({
              generation: host.generation,
              command,
              args,
            }),
          }),
        );
        if (!res.ok) throw Error(`Guest control failed: ${res.status}`);
        return ((await res.json()) as { value: unknown }).value;
      };

      const callReverseReadSessions = async (ids: string[]) => {
        const req = new IncomingMessage(new Socket());
        req.headers = { 'x-allrice-account-control': f.entry.secret };
        req.push(
          JSON.stringify({
            command: 'read-sessions',
            generation: host.generation,
            args: { ids },
          }),
        );
        req.push(null);
        const signal = new AbortController().signal;
        const resolved = await f.service.resolve(req, host, signal);
        await resolved.assertCurrent(signal);
        const res = new ServerResponse(req);
        let body = '';
        vi.spyOn(res, 'end').mockImplementation(((chunk?: unknown) => {
          if (chunk) body += String(chunk);
          return res;
        }) as typeof res.end);
        await resolved.dispatch(res, signal);
        expect(res.statusCode).toBe(200);
        return JSON.parse(body) as {
          allowedIds: string[];
          frozenIds: string[];
        };
      };

      try {
        // Refresh planner stats for the freshly seeded isolated DB so
        // readDEntryDelegationRoots' 10-table join stays deterministic under
        // the 1500ms statement_timeout; run on `db` before `traced` to keep
        // ANALYZE out of traced SQL counts.
        await db`analyze allrice_d_entry_employee_sessions, allrice_chat_sessions,
          allrice_employee_instances, allrice_employee_assignments, allrice_employees,
          allrice_workspaces, allrice_employee_versions, allrice_memberships,
          allrice_platform_employee_tenant_assignments,
          allrice_d_entry_a2_revocation_freezes, allrice_d_entry_a2_write_operations,
          allrice_d_entry_task_queue`;
        useDatabase.mockReturnValue(traced);
        const metrics: Record<string, unknown>[] = [];
        let firstReverseSql: number | undefined;
        let firstBatchOriginSql: number | undefined;
        let firstStatusBatchSql: number | undefined;

        for (const n of [0, 1, 8, 13, 50]) {
          // 1. Reverse read-sessions O(1) SQL (single short-read tx!), 0 locks, fixed upper bound <= 6!
          statements.length = 0;
          const tRev = performance.now();
          const targetIds = colleagueIds.slice(0, n);
          if (n === 0) {
            await expect(callReverseReadSessions([])).rejects.toThrow();
            const emptyDirect = await traced.begin(
              'isolation level repeatable read read only',
              (tx) => readDEntryActiveDelegationSessions(tx, host, []),
            );
            expect(emptyDirect).toEqual({ allowedIds: [], frozenIds: [] });
          } else {
            const reply = await callReverseReadSessions(targetIds);
            expect(reply.allowedIds).toHaveLength(n);
            expect(reply.frozenIds).toEqual([]);
          }
          const revElapsedMs = Number((performance.now() - tRev).toFixed(2));
          const revCost = countCost();
          expect(revCost.locks).toBe(0);
          expect(revCost.connections).toBeLessThanOrEqual(2);
          if (n > 0) {
            expect(revCost.sql).toBeLessThanOrEqual(6);
            firstReverseSql ??= revCost.sql;
            expect(revCost.sql).toBe(firstReverseSql);
          }

          // 2. Sidebar batch child-origin resolution O(1) SQL & 0 locks.
          statements.length = 0;
          const tOrigin = performance.now();
          const origins = await readDEntryEmployeeSessionOriginsWithRoots(
            { organizationId, personId, vmId: host.vmId },
            childIds.slice(0, n),
            traced,
          );
          const originElapsedMs = Number(
            (performance.now() - tOrigin).toFixed(2),
          );
          const originCost = countCost();
          expect(origins.size).toBe(n);
          expect(originCost.locks).toBe(0);
          if (n === 0) expect(originCost.sql).toBe(0);
          else {
            firstBatchOriginSql ??= originCost.sql;
            expect(originCost.sql).toBe(1);
            expect(originCost.sql).toBe(firstBatchOriginSql);
          }

          // 3. Real Guest -> Host -> PG cold readAccountDelegationStatuses (AFTER batch vs BEFORE legacy N×).
          if (n > 0) {
            let batchCallCount = 0;
            let singleCallCount = 0;
            statements.length = 0;
            const tAfter = performance.now();
            const batchResult = await readAccountDelegationStatuses(
              host,
              f.context,
              { threadId: root.threadId, statusIds: taskIds.slice(0, n) },
              new AbortController().signal,
              {
                readResult: async (args) => {
                  singleCallCount++;
                  return (await callRealGuest(
                    'read-delegation-result',
                    args,
                  )) as string | null;
                },
                readResults: async (args) => {
                  batchCallCount++;
                  return (await callRealGuest(
                    'read-delegation-results',
                    args,
                  )) as {
                    results: (
                      | { ok: true; result: string | null }
                      | { ok: false; error: string }
                    )[];
                  };
                },
              },
            );
            const afterElapsedMs = Number(
              (performance.now() - tAfter).toFixed(2),
            );
            const afterCost = countCost();
            expect(batchResult.statuses).toHaveLength(n);
            expect(
              batchResult.statuses.find((s) => s.id === taskIds[0])?.result,
            ).toBe('Reply 0');
            expect(batchCallCount).toBe(1);
            expect(singleCallCount).toBe(0);
            expect(afterCost.locks).toBe(0);
            expect(afterCost.connections).toBeLessThanOrEqual(2);
            expect(afterCost.sql).toBeLessThanOrEqual(14);
            firstStatusBatchSql ??= afterCost.sql;
            expect(afterCost.sql).toBe(firstStatusBatchSql);

            // Same-load BEFORE legacy N× path (real Guest read-delegation-result -> real Host read-session).
            let legacyCalls = 0;
            statements.length = 0;
            const tBefore = performance.now();
            const legacyResult = await readAccountDelegationStatuses(
              host,
              f.context,
              { threadId: root.threadId, statusIds: taskIds.slice(0, n) },
              new AbortController().signal,
              {
                readResult: async (args) => {
                  legacyCalls++;
                  return (await callRealGuest(
                    'read-delegation-result',
                    args,
                  )) as string | null;
                },
              },
            );
            const beforeElapsedMs = Number(
              (performance.now() - tBefore).toFixed(2),
            );
            const beforeCost = countCost();
            expect(legacyResult.statuses).toHaveLength(n);
            expect(legacyCalls).toBe(n);
            if (n === 50)
              expect(afterCost.sql * 5).toBeLessThan(beforeCost.sql);

            metrics.push({
              n,
              reverseReadSessions: { ...revCost, elapsedMs: revElapsedMs },
              sidebarBatchOrigins: {
                ...originCost,
                elapsedMs: originElapsedMs,
              },
              coldStatusAfterBatch: { ...afterCost, elapsedMs: afterElapsedMs },
              coldStatusBeforeLegacy: {
                ...beforeCost,
                elapsedMs: beforeElapsedMs,
              },
              guestBatchCalls: batchCallCount,
              guestLegacyFallbacks: singleCallCount,
            });
          } else {
            metrics.push({
              n,
              reverseReadSessions: { ...revCost, elapsedMs: revElapsedMs },
              sidebarBatchOrigins: {
                ...originCost,
                elapsedMs: originElapsedMs,
              },
            });
          }
        }
        console.info('W2_2_O1_SQL_PROOF', JSON.stringify(metrics));

        // 4. Depth-1, depth-2, depth-3 ancestor walk all take exactly 1 SQL and 0 locks!
        for (const id of [
          childIds[0]!,
          depth2.nativeSessionId,
          depth3.nativeSessionId,
        ]) {
          statements.length = 0;
          const resolved = await readDEntryEmployeeSessionOriginWithRoot(
            { organizationId, personId, vmId: host.vmId, nativeSessionId: id },
            traced,
          );
          const walkCost = countCost();
          expect(resolved?.rootNativeSessionId).toBe(root.nativeSessionId);
          expect(walkCost.sql).toBe(1);
          expect(walkCost.locks).toBe(0);
        }

        // 5. Mixed batch denial isolation in read-sessions (with REAL second tenant row!):
        //    archive 1 colleague + freeze 1 colleague + include 1 child + REAL foreign tenant root.
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${archivedThread}`;
        await db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${organizationId},'instance',${workspaceId},${frozenEmp},1,clock_timestamp()+interval '1 minute')`;
        const validThree = activePool.slice(0, 3);
        const mixed = await callReverseReadSessions([
          ...validThree,
          archivedNativeId,
          frozenNativeId,
          childIds[0]!,
          otherTenant.root.nativeSessionId,
        ]);
        expect(new Set(mixed.allowedIds)).toEqual(new Set(validThree));
        expect(mixed.frozenIds).toEqual([frozenNativeId]);
        // Also verify direct DB helper returns same exact allowedIds + frozenIds with 0 locks.
        statements.length = 0;
        const direct = await traced.begin(
          'isolation level repeatable read read only',
          (tx) =>
            readDEntryActiveDelegationSessions(tx, host, [
              ...validThree,
              archivedNativeId,
              frozenNativeId,
              childIds[0]!,
              otherTenant.root.nativeSessionId,
            ]),
        );
        expect(new Set(direct.allowedIds)).toEqual(new Set(validThree));
        expect(direct.frozenIds).toEqual([frozenNativeId]);
        expect(countCost().locks).toBe(0);

        // 6. P1-3 end-to-end proof: concurrent A2 freeze between PG snapshot and Guest batch
        //    preserves retryableIds (NEVER silently drops frozen task), while mid-flight
        //    archived session is silently dropped!
        await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${frozenEmp}`;
        await db`update allrice_chat_sessions set archived_at=null where id=${archivedThread}`;
        const e2eFrozen = await readAccountDelegationStatuses(
          host,
          f.context,
          {
            threadId: root.threadId,
            statusIds: [...taskIds.slice(0, 3), taskIds[48]!, taskIds[49]!],
          },
          new AbortController().signal,
          {
            readResult: async () => {
              throw Error('Unexpected legacy fallback');
            },
            readResults: async (args) => {
              // Concurrent A2 freeze + archive commit right before Guest reads reverse read-sessions!
              await db`insert into allrice_d_entry_a2_revocation_freezes(
                  organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
                values(${organizationId},'instance',${workspaceId},${frozenEmp},1,clock_timestamp()+interval '1 minute')`;
              await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${archivedThread}`;
              return (await callRealGuest('read-delegation-results', args)) as {
                results: (
                  | { ok: true; result: string | null }
                  | { ok: false; error: string }
                )[];
              };
            },
          },
        );
        expect(e2eFrozen.statuses.map((s) => s.id)).toEqual(
          expect.arrayContaining(taskIds.slice(0, 3)),
        );
        expect(e2eFrozen.statuses).toHaveLength(3);
        expect(e2eFrozen.retryableIds).toEqual([taskIds[49]!]);
        // Clean up freeze so afterAll stays tidy.
        await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${frozenEmp}`;
        expect(archivedEmp).toBeTruthy();
      } finally {
        reverseStop.abort();
        useDatabase.mockReturnValue(db);
        await guestCtx.fiber.dispose();
        reverseServer.closeAllConnections();
        await new Promise<void>((resolve) =>
          reverseServer.close(() => resolve()),
        );
        await rm(guestDir, { recursive: true, force: true });
        await traced.end({ timeout: 2 });
      }
    }, 90_000);

    it('publishes read-only child subagent HTTP and mux history under root proof and rejects unauthorized, write, and revoked access', async () => {
      const f = await setup();
      const { db, host, root, jobId } = f;
      const { organizationId, personId } = host;
      const workspaceId = root.workspaceId;
      const otherWorkspace = randomUUID();
      const otherEmployee = randomUUID();
      const otherVersion = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set verified_web_slot_capacity=64 where person_id=${personId}`;
        await tx`insert into allrice_workspaces(id,organization_id,slug,name)
          values(${otherWorkspace},${organizationId},'child-foreign-ws','Child foreign')`;
        await tx`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role)
          values(${randomUUID()},${organizationId},${otherWorkspace},${personId},'member')`;
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          select ${otherEmployee},organization_id,${otherWorkspace},employee_key,name
          from allrice_employees where id=${f.fixture.employee}`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
          select ${otherVersion},organization_id,${otherWorkspace},${otherEmployee},
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
          from allrice_employee_versions where id=${f.fixture.version}`;
        await tx`insert into allrice_employee_assignments(organization_id,workspace_id,
            employee_id,employee_version_id,user_id,is_default)
          values(${organizationId},${otherWorkspace},${otherEmployee},${otherVersion},${personId},false)`;
      });
      const foreignCtx = await authenticateSession(f.login.token, {
        organizationId,
        workspaceId: otherWorkspace,
      });
      if (!foreignCtx) throw Error('Missing foreign context');
      const otherWsEmp = await createEmployeeInstance(foreignCtx, {
        expectedOwnerId: personId,
        workspaceId: otherWorkspace,
        requestId: randomUUID(),
        profile: { name: 'Foreign WS Root' },
      });
      const otherWsThread = await createChatSession(
        foreignCtx,
        {
          workspaceId: otherWorkspace,
          employeeInstanceId: otherWsEmp.id,
          title: 'Foreign root',
        },
        { executionGeneration: '4.0' },
      );
      const otherWsPreset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          otherWsEmp.id,
          otherWsEmp.revision,
          otherWsEmp.source.employeeVersionId,
        ),
        employeeRevision: otherWsEmp.revision,
        employeeVersionId: otherWsEmp.source.employeeVersionId,
      };
      const otherWsRoot = await db.begin(async (tx) => {
        const target = {
          organizationId,
          personId,
          workspaceId: otherWorkspace,
          vmId: host.vmId,
          employeeInstanceId: otherWsEmp.id,
          threadId: otherWsThread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + otherWsEmp.id,
        };
        await claimDEntryEmployeeSessionRoot(tx, target, {
          ...otherWsPreset,
          instructions: 'fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...target,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset: otherWsPreset,
        });
      });

      const directChild = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: root.nativeSessionId,
          preset: root.preset,
        }),
      );
      const grandChild = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: directChild.nativeSessionId,
          preset: root.preset,
        }),
      );
      const foreignWsChild = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...otherWsRoot,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: otherWsRoot.nativeSessionId,
          preset: otherWsPreset,
        }),
      );

      const otherAccount = await setup();
      const otherAccountChild = await db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...otherAccount.root,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: otherAccount.root.nativeSessionId,
          preset: otherAccount.root.preset,
        }),
      );
      const historyLogin = await createSession(personId);
      const disclosure = {
        sourceNativeSessionId: directChild.nativeSessionId,
        proofs: [{ liveLoginIds: [historyLogin.id] }],
      };
      const historyRecord = (seq: number, secret: string) => ({
        type: 'event',
        event: { seq, time: 1, type: 'assistant/message', data: { secret } },
      });
      const protectedPage = {
        records: [historyRecord(1, 'CHILD_SECRET_HISTORY')],
        hasMore: false,
      };
      const followFrames = new Map<string, object>();
      const revokeFollow = deferred<void>();
      const stop = new AbortController();
      const guestInvocations: { endpoint: string; args: unknown }[] = [];
      const guestStreams: { endpoint: string; args: unknown }[] = [];
      const readSeal = vi
        .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
        .mockResolvedValue({ directory: 'child-fixture' } as Awaited<
          ReturnType<typeof releasedProfile.readWorkerEmployeeWebSeal>
        >);
      const holdSeal = vi
        .spyOn(releasedProfile, 'holdReleasedProfile')
        .mockResolvedValue({ injections: [] } as unknown as Awaited<
          ReturnType<typeof releasedProfile.holdReleasedProfile>
        >);
      const childPagePayload = {
        events: [{ seq: 1, type: 'text', text: 'CHILD_SECRET_HISTORY' }],
        hasMore: false,
      };
      const childAttachment: ImageAttachmentRef = {
        attachmentId: AttachmentId('att-child-1'),
        mediaType: 'image/png',
        bytes: Buffer.byteLength('CHILD_ATTACHMENT'),
        width: 1,
        height: 1,
      };
      const fakeOwner = {
        revoked: stop.signal,
        acquirePrincipal(
          issue: DEntryScopeIssue,
          caller: AbortSignal,
          login: RequestContext,
        ) {
          const skills = fixtureSkillPageAuthority(
            db,
            issue.identity,
            login.sessionId,
            AbortSignal.any([caller, stop.signal]),
          );
          return {
            async run() {
              return {
                opened: { followWithdrawals: true },
                revoked: stop.signal,
                pinSkillPublication: skills.pinSkillPublication,
                async invoke(call: { endpoint: string; args: unknown }) {
                  guestInvocations.push(call);
                  return {
                    endpoint: call.endpoint,
                    value: {
                      attachment: childAttachment,
                      data: Buffer.from('CHILD_ATTACHMENT').toString('base64'),
                    },
                  };
                },
                async invokePage(
                  call: { endpoint: string; args: unknown },
                  active: AbortSignal,
                ) {
                  guestInvocations.push(call);
                  const args = call.args as {
                    frameId?: string;
                    request?: {
                      sessionId?: string;
                      address?: { childSessionId?: string };
                    };
                  };
                  const requestSession =
                    args.request?.address?.childSessionId ??
                    args.request?.sessionId;
                  const protectedChild =
                    requestSession === directChild.nativeSessionId;
                  if (call.endpoint === 'allrice/follow-publication') {
                    const frame = followFrames.get(args.frameId!);
                    if (!frame) throw Error('Unrecognized fixture frame');
                    followFrames.delete(args.frameId!);
                    return {
                      endpoint: call.endpoint,
                      value: { validForMs: 1000, ...frame },
                      attachments: [],
                    };
                  }
                  if (call.endpoint === 'session/projections') {
                    return {
                      endpoint: call.endpoint,
                      value: {
                        kind: 'sequenced',
                        asOfSeq: 1,
                        values: {
                          title: 'Child Title',
                          todos: ['CHILD_SECRET_PROJECTION'],
                        },
                      },
                      ...(protectedChild && {
                        modelDisclosure: {
                          ...disclosure,
                          projections: [[['todos'], 0]],
                        },
                      }),
                      attachments: [],
                    };
                  }
                  if (call.endpoint === 'skills/list') {
                    return skills.seal(active, async () => ({
                      endpoint: call.endpoint,
                      value: {
                        skills: [
                          { name: 'child-skill', description: 'Fixture skill' },
                        ],
                      },
                      attachments: [],
                    }));
                  }
                  return {
                    endpoint: call.endpoint,
                    value: protectedChild ? protectedPage : childPagePayload,
                    ...(protectedChild && {
                      modelDisclosure: { ...disclosure, records: [[1, 0]] },
                    }),
                    attachments: [],
                  };
                },
                async *streamPage(call: {
                  endpoint: string;
                  args: unknown;
                  scopeId: string;
                }) {
                  guestStreams.push(call);
                  const { request } = call.args as {
                    request: { address: { childSessionId: string } };
                  };
                  const frame = (value: unknown, history?: object) => {
                    const id = randomUUID();
                    followFrames.set(id, { value, history });
                    return {
                      scopeId: call.scopeId,
                      value: { allriceFollowFrame: id },
                    };
                  };
                  if (
                    request.address.childSessionId !==
                    directChild.nativeSessionId
                  ) {
                    yield frame({
                      type: 'snapshot',
                      events: ['CHILD_FOLLOW_FRAME'],
                    });
                    return;
                  }
                  yield frame(
                    {
                      type: 'snapshot',
                      records: [historyRecord(1, 'CHILD_FOLLOW_SNAPSHOT')],
                    },
                    { ...disclosure, records: [[1, 0]] },
                  );
                  yield frame(historyRecord(2, 'CHILD_FOLLOW_INCREMENT'), {
                    ...disclosure,
                    frame: 0,
                  });
                  await revokeFollow.promise;
                  yield frame(historyRecord(3, 'CHILD_FOLLOW_REVOKED'), {
                    ...disclosure,
                    frame: 0,
                  });
                },
                async *stream() {},
              };
            },
            async close() {
              skills.close();
            },
          };
        },
      };
      const loadNext = createRequire(
        new URL('../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new (
            listener?: (
              request: IncomingMessage,
              response: ServerResponse,
            ) => void,
          ) => Server & { dEntryNativeGateway: unknown };
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            run: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(input: {
            port: number;
            probe: () => Promise<Response>;
            publishAccount: typeof publishDEntryAccountOutput;
          }): {
            matches(req: IncomingMessage): boolean;
            upgrade(req: IncomingMessage, sock: Socket, head: Buffer): void;
            close(): Promise<void>;
          };
        }>('../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
      ]);

      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      const stage = new AsyncLocalStorage<'worker' | 'web'>();
      const statements: { side: 'worker' | 'web'; query: string }[] = [];
      const tracePool = (side: 'worker' | 'web') =>
        database.createDedicatedDatabase(
          {
            options: {
              ...db.options,
              debug(_connection, query) {
                statements.push({ side, query });
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1_500 },
        );
      const pools = { worker: tracePool('worker'), web: tracePool('web') };
      const openNative = async () =>
        ({
          host,
          jobId,
          revoked: stop.signal,
          assertCurrent: async (_ctx: unknown, active: AbortSignal) => {
            await withDEntryAccountReadPublication(
              database.getDatabase(),
              active,
              (tx, read) =>
                assertDEntryAccountHostReader(tx, host, jobId, read.signal),
            );
          },
          owner: fakeOwner,
        }) as unknown as Awaited<
          ReturnType<Parameters<typeof createProductionAccountCarrier>[0]>
        >;

      const carrier = await createProductionAccountCarrier(openNative)({
        context: f.context,
        host,
        jobId,
        workspaceId,
        signal: stop.signal,
        initial: root,
      });
      const accountId = randomUUID();
      const doc: DEntryAccountDocument = {
        ...carrier,
        scope: { accountId, organizationId, workspaceId },
        personId,
        vmId: host.vmId,
        loginSessionId: f.context.sessionId!,
        directory: async (ctx, active) => ({
          revision: 1,
          ...(await readDEntryAccountDirectory(
            ctx,
            {
              workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
            },
            host.vmId,
            active,
          )),
        }),
        select: async () => {
          throw Error('Unexpected select');
        },
      };
      const installed = {
        lookup: (id: string) => (id === accountId ? doc : undefined),
        bootstrap: async () => {
          throw Error('Unexpected bootstrap');
        },
      };
      const handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => installed,
        authenticate: authenticateSession,
        assertOpen: () => assertDEntryCutoverOpen('account'),
        publishAccount: publishDEntryAccountOutput,
      });
      const server = createServer((req, res) => {
        void stage.run('worker', () => handlers.handle(req, res));
      });
      server.on('upgrade', (req, sock, head) => {
        void stage.run('worker', () => handlers.upgrade(req, sock, head));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      process.env.ALLRICE_WORKER_INTERNAL_URL = origin;

      let beforeBrowserWrite: (() => Promise<void>) | undefined;
      let beforeFollowWrite: (() => Promise<void>) | undefined;
      let webWrites = 0;
      const webServer = new AllRiceHttpServer((request, response) => {
        const url = new URL(request.url!, 'http://' + request.headers.host);
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (typeof value === 'string') headers.set(key, value);
        void stage
          .run('web', () =>
            handleDEntryBrowserHttp(
              request,
              response,
              async () => {
                const chunks: Buffer[] = [];
                for await (const chunk of request)
                  chunks.push(Buffer.from(chunk));
                const result = await workAsyncStorage.run(
                  { route: url.pathname },
                  () =>
                    workUnitAsyncStorage.run(
                      createRequestStoreForAPI(request, url),
                      () =>
                        controlAccountWorkbench(
                          new Request(url, {
                            method: 'POST',
                            headers,
                            body: Buffer.concat(chunks),
                          }),
                          'rpc',
                        ),
                    ),
                );
                response.statusCode = result.status;
                for (const [key, value] of result.headers)
                  response.setHeader(key, value);
                if (result.body)
                  await pipeToNodeResponse(result.body, response);
                else response.end();
              },
              async (scope, token, active, write) => {
                active.throwIfAborted();
                await beforeBrowserWrite?.();
                await publishDEntryAccountOutput(
                  scope,
                  token,
                  active,
                  (visibility) => {
                    webWrites++;
                    write(visibility);
                  },
                );
              },
            ),
          )
          .catch(() => {
            response.destroy();
          });
      });
      webServer.listen(0, '127.0.0.1');
      await once(webServer, 'listening');
      const webPort = (webServer.address() as AddressInfo).port;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      const webGateway = createDEntryNativeGateway({
        port: webPort,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: async (scope, token, active, write) =>
          stage.run('web', async () => {
            if (scope.modelDisclosure) await beforeFollowWrite?.();
            return publishDEntryAccountOutput(
              scope,
              token,
              active,
              (visibility) => {
                webWrites++;
                write(visibility);
              },
            );
          }),
      });
      webServer.dEntryNativeGateway = webGateway;
      webServer.on('upgrade', (_req, sock) => sock.destroy());

      const webRpcPost = (method: string, args: Record<string, unknown>) =>
        fetch(`${webOrigin}/api/v1/d-entry/account/rpc`, {
          method: 'POST',
          headers: {
            origin: webOrigin,
            cookie: `allrice_session=${f.login.token}`,
            'content-type': 'application/json',
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            'x-allrice-expected-viewer-id': personId,
          },
          body: JSON.stringify({
            accountId,
            endpoint: method,
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method,
              payload: { args },
            }),
          }),
        });
      const workerRpcPost = async (
        method: string,
        args: Record<string, unknown>,
      ) => {
        const res = await fetch(`${origin}/internal/d-entry/account/rpc`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${f.login.token}`,
            'content-type': 'application/json',
            [accountPublicationHeader]: '1',
          },
          body: JSON.stringify({
            organizationId,
            accountId,
            endpoint: method,
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method,
              payload: { args },
            }),
          }),
        });
        const header = res.headers.get(accountPublicationHeader);
        const proof = DEntryAccountPublicationSchema.parse(
          header === 'history'
            ? (await res.clone().json()).publication
            : JSON.parse(
                Buffer.from(header ?? '', 'base64url').toString('utf8'),
              ),
        );
        return { res, proof };
      };

      try {
        useDatabase.mockImplementation(() => {
          const side = stage.getStore();
          return side ? pools[side] : db;
        });

        // 1. Direct child & multi-hop grandchild HTTP session/events through REAL Web gateway
        //    with ROOT publication proof and 0 FOR UPDATE locks!
        for (const [child, parent] of [
          [directChild.nativeSessionId, root.nativeSessionId],
          [grandChild.nativeSessionId, directChild.nativeSessionId],
        ] as const) {
          statements.length = 0;
          const writesBefore = webWrites;
          const webRes = await webRpcPost('session/events', {
            request: {
              address: {
                kind: 'subagent',
                childSessionId: child,
                parentSessionId: parent,
                mode: 'one-shot',
              },
              throughSeq: 10,
            },
          });
          expect(webRes.status, await webRes.clone().text()).toBe(200);
          expect(webWrites).toBeGreaterThan(writesBefore);
          expect(await webRes.json()).toMatchObject({
            result: {
              ok: true,
              value:
                child === directChild.nativeSessionId
                  ? protectedPage
                  : childPagePayload,
            },
          });
          expect(
            statements.filter(({ query }) =>
              /\bfor\s+(?:no key update|update)\b/i.test(query),
            ),
          ).toHaveLength(0);
          // Inspect exact Worker publication header -> must pin ROOT (never childSessionId!).
          const { res: directRes, proof } = await workerRpcPost(
            'session/events',
            {
              request: {
                address: {
                  kind: 'subagent',
                  childSessionId: child,
                  parentSessionId: parent,
                  mode: 'one-shot',
                },
                throughSeq: 10,
              },
            },
          );
          expect(directRes.status).toBe(200);
          expect(proof?.sources).toHaveLength(1);
          expect(proof?.sources[0]!.nativeSessionId).toBe(root.nativeSessionId);
          expect(proof.sources[0]!.threadId).toBe(root.threadId);
          if (child === directChild.nativeSessionId) {
            expect(proof.sources[0]!.directSubagentIds).toEqual([child]);
            expect(proof.modelDisclosure).toMatchObject(disclosure);
          } else {
            expect(proof.sources[0]!.directSubagentIds).toBeUndefined();
            expect(proof.modelDisclosure).toBeUndefined();
          }
        }

        // 2. Remaining child HTTP read endpoints through REAL Web gateway:
        //    session/attachment, session/projections, skills/list -> all 200 with ROOT proof!
        const attRes = await webRpcPost('session/attachment', {
          request: {
            sessionId: directChild.nativeSessionId,
            attachment: childAttachment,
          },
        });
        expect(attRes.status, await attRes.clone().text()).toBe(200);
        expect(await attRes.text()).toContain(
          Buffer.from('CHILD_ATTACHMENT').toString('base64'),
        );
        const projRes = await webRpcPost('session/projections', {
          request: { sessionId: directChild.nativeSessionId },
        });
        expect(projRes.status, await projRes.clone().text()).toBe(200);
        expect(await projRes.json()).toMatchObject({
          result: {
            ok: true,
            value: {
              values: {
                title: 'Child Title',
                todos: ['CHILD_SECRET_PROJECTION'],
              },
            },
          },
        });
        const skillsRes = await webRpcPost('skills/list', {
          request: { sessionId: directChild.nativeSessionId },
        });
        expect(skillsRes.status, await skillsRes.clone().text()).toBe(200);
        expect(await skillsRes.json()).toMatchObject({
          result: {
            ok: true,
            value: {
              skills: [{ name: 'child-skill', description: 'Fixture skill' }],
            },
          },
        });

        // 3. Direct child AND multi-hop grandchild Mux session/follow through REAL Web
        //    AllRiceHttpServer + createDEntryNativeGateway (/api/v1/d-entry/account-mux)!
        const browserWs = new WebSocket(
          `ws://127.0.0.1:${webPort}/api/v1/d-entry/account-mux?` +
            new URLSearchParams({ accountId, organizationId, workspaceId }),
          {
            headers: {
              cookie: `allrice_session=${f.login.token}`,
              origin: webOrigin,
            },
          },
        );
        const browserFrames: Record<string, unknown>[] = [];
        browserWs.on('message', (data) => {
          const text = String(data);
          if (text.startsWith('allrice-account-v1 ')) return;
          browserFrames.push(JSON.parse(text) as Record<string, unknown>);
        });
        await once(browserWs, 'open');
        const writesBeforeMux = webWrites;
        for (const [streamId, child, parent] of [
          [
            'child-follow-direct',
            directChild.nativeSessionId,
            root.nativeSessionId,
          ],
          [
            'child-follow-grand',
            grandChild.nativeSessionId,
            directChild.nativeSessionId,
          ],
        ] as const) {
          browserWs.send(
            JSON.stringify({
              type: 'open',
              streamId,
              endpoint: 'session/follow',
              payload: {
                args: {
                  request: {
                    address: {
                      kind: 'subagent',
                      childSessionId: child,
                      parentSessionId: parent,
                      mode: 'one-shot',
                    },
                  },
                },
              },
            }),
          );
          await vi.waitFor(
            () =>
              expect(
                browserFrames.some(
                  (frame) =>
                    frame.type === 'item' &&
                    frame.streamId === streamId &&
                    JSON.stringify(frame).includes(
                      child === directChild.nativeSessionId
                        ? 'CHILD_FOLLOW_SNAPSHOT'
                        : 'CHILD_FOLLOW_FRAME',
                    ),
                ),
              ).toBe(true),
            { timeout: 5_000 },
          );
          expect(guestStreams.at(-1)?.args).toMatchObject({
            allriceFollowPublication: true,
          });
        }
        const directFollowItems = () =>
          browserFrames.filter(
            (frame) =>
              frame.type === 'item' && frame.streamId === 'child-follow-direct',
          );
        await vi.waitFor(() =>
          expect(JSON.stringify(directFollowItems())).toContain(
            'CHILD_FOLLOW_INCREMENT',
          ),
        );
        beforeFollowWrite = async () => {
          beforeFollowWrite = undefined;
          await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${historyLogin.id}`;
        };
        revokeFollow.resolve();
        await vi.waitFor(() => expect(directFollowItems()).toHaveLength(3));
        expect(directFollowItems().at(-1)).toMatchObject({
          value: {
            event: { seq: 3, type: 'plugin:allrice/history-unavailable' },
          },
        });
        expect(JSON.stringify(browserFrames)).not.toContain(
          'CHILD_FOLLOW_REVOKED',
        );
        expect(webWrites).toBeGreaterThanOrEqual(writesBeforeMux + 4);
        const browserWsClosed = once(browserWs, 'close');
        browserWs.close();
        await browserWsClosed;

        // The disclosure login is independent of the viewer login. Check the
        // same revoked proof on the projection path under the final Web lock.
        const hiddenProjection = await webRpcPost('session/projections', {
          request: { sessionId: directChild.nativeSessionId },
        });
        expect(hiddenProjection.status).toBe(200);
        expect(await hiddenProjection.json()).toMatchObject({
          result: {
            ok: true,
            value: { values: { title: 'Child Title', todos: null } },
          },
        });
        await db`update allrice_sessions set revoked_at=null where id=${historyLogin.id}`;

        // 4. Negative cases: wrong parent, cross-workspace child, ALL 5 write methods
        //    rejected BEFORE touching Guest!
        const callsBeforeNeg = guestInvocations.length;
        expect(
          (
            await webRpcPost('session/events', {
              request: {
                address: {
                  kind: 'subagent',
                  childSessionId: directChild.nativeSessionId,
                  parentSessionId: otherWsRoot.nativeSessionId,
                  mode: 'one-shot',
                },
                throughSeq: 10,
              },
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await webRpcPost('session/events', {
              request: {
                address: {
                  kind: 'subagent',
                  childSessionId: foreignWsChild.nativeSessionId,
                  parentSessionId: otherWsRoot.nativeSessionId,
                  mode: 'one-shot',
                },
                throughSeq: 10,
              },
            })
          ).status,
        ).toBe(404);
        const foreignAccount = await webRpcPost('session/events', {
          request: {
            address: {
              kind: 'subagent',
              childSessionId: otherAccountChild.nativeSessionId,
              parentSessionId: otherAccount.root.nativeSessionId,
              mode: 'one-shot',
            },
          },
        });
        expect(foreignAccount.status).toBe(404);
        expect(await foreignAccount.text()).not.toContain(
          'CHILD_SECRET_HISTORY',
        );
        for (const [writeMethod, writeReq] of [
          [
            'session/prompt',
            {
              requestId: 'child-write-prompt',
              sessionId: directChild.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: 'forbidden write' }],
            },
          ],
          ['session/cancel', { sessionId: directChild.nativeSessionId }],
          [
            'session/updateQueue',
            {
              sessionId: directChild.nativeSessionId,
              itemId: 'msg-1',
              action: { kind: 'steer' },
            },
          ],
          [
            'session/selectModel',
            {
              sessionId: directChild.nativeSessionId,
              provider: 'openai',
              model: 'gpt-5',
            },
          ],
          [
            'session/rename',
            { sessionId: directChild.nativeSessionId, title: 'Should Fail' },
          ],
        ] as const) {
          const writeReply = await webRpcPost(writeMethod, {
            request: writeReq,
          });
          if (writeReply.status === 200) {
            expect(await writeReply.json(), writeMethod).toMatchObject({
              result: { ok: false },
            });
          } else {
            expect(writeReply.status, writeMethod).toBeGreaterThanOrEqual(400);
            expect(writeReply.status, writeMethod).toBeLessThan(500);
          }
        }
        expect(guestInvocations.length).toBe(callsBeforeNeg);

        // 5. Real-time revocations at Web publication edge -> 0 leaked bytes:
        //    (a) Root archived mid-flight -> blocked with 0 leaked bytes
        const childPageReq = {
          request: {
            address: {
              kind: 'subagent',
              childSessionId: directChild.nativeSessionId,
              parentSessionId: root.nativeSessionId,
              mode: 'one-shot',
            },
            throughSeq: 10,
          },
        };
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${root.threadId}`;
        };
        const archivedWeb = await webRpcPost('session/events', childPageReq);
        expect(archivedWeb.status).toBe(403);
        expect(await archivedWeb.text()).not.toContain('CHILD_SECRET_HISTORY');
        await db`update allrice_chat_sessions set archived_at=null where id=${root.threadId}`;

        //    (b) Workspace membership revoked mid-flight -> 403 & 0 leaked bytes
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_memberships set active=false where organization_id=${organizationId} and workspace_id=${workspaceId} and user_id=${personId}`;
        };
        const revokedWsWeb = await webRpcPost('session/events', childPageReq);
        expect([403, 410]).toContain(revokedWsWeb.status);
        expect(await revokedWsWeb.text()).not.toContain('CHILD_SECRET_HISTORY');
        await db`update allrice_memberships set active=true where organization_id=${organizationId} and workspace_id=${workspaceId} and user_id=${personId}`;

        //    (c) Login expired mid-flight -> 401 & 0 leaked bytes
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_sessions set expires_at=clock_timestamp() where id=${f.context.sessionId!}`;
        };
        const expiredWeb = await webRpcPost('session/events', childPageReq);
        expect(expiredWeb.status).toBe(401);
        expect(await expiredWeb.text()).not.toContain('CHILD_SECRET_HISTORY');
        await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 hour' where id=${f.context.sessionId!}`;

        //    (d) Login revoked mid-flight -> 401 & 0 leaked bytes
        beforeBrowserWrite = async () => {
          beforeBrowserWrite = undefined;
          await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.context.sessionId!}`;
        };
        const revokedLoginWeb = await webRpcPost(
          'session/events',
          childPageReq,
        );
        expect(revokedLoginWeb.status).toBe(401);
        expect(await revokedLoginWeb.text()).not.toContain(
          'CHILD_SECRET_HISTORY',
        );
      } finally {
        revokeFollow.resolve();
        stop.abort();
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        useDatabase.mockReturnValue(db);
        readSeal.mockRestore();
        holdSeal.mockRestore();
        await webGateway.close();
        webServer.closeAllConnections();
        await new Promise<void>((resolve) => webServer.close(() => resolve()));
        await handlers.close();
        await carrier.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.all([
          pools.worker.end({ timeout: 2 }),
          pools.web.end({ timeout: 2 }),
        ]);
      }
    }, 60_000);

    it('publishes Team read-only downstream history over HTTP and mux with O(1) SQL across 1/8/50 members and cuts off on revocation or A2 freeze', async () => {
      const f = await setup();
      const { db, host, root, jobId } = f;
      const { organizationId, personId } = host;
      const workspaceId = root.workspaceId;
      const otherWorkspace = randomUUID();
      const foreignMembership = randomUUID();
      const foreignEmployee = randomUUID();
      const foreignVersion = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set verified_web_slot_capacity=64 where person_id=${personId}`;
        await tx`insert into allrice_workspaces(id,organization_id,slug,name)
          values(${otherWorkspace},${organizationId},'team-history-ws','Team history ws')`;
        await tx`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role)
          values(${foreignMembership},${organizationId},${otherWorkspace},${personId},'member')`;
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          select ${foreignEmployee},organization_id,${otherWorkspace},employee_key,name
          from allrice_employees where id=${f.fixture.employee}`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
          select ${foreignVersion},organization_id,${otherWorkspace},${foreignEmployee},
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
          from allrice_employee_versions where id=${f.fixture.version}`;
        await tx`insert into allrice_employee_assignments(organization_id,workspace_id,
            employee_id,employee_version_id,user_id,is_default)
          values(${organizationId},${otherWorkspace},${foreignEmployee},${foreignVersion},${personId},false)`;
        await tx`insert into allrice_d_entry_task_quotas(person_id) values(${personId}) on conflict do nothing`;
      });
      const foreignCtx = await authenticateSession(f.login.token, {
        organizationId,
        workspaceId: otherWorkspace,
      });
      if (!foreignCtx) throw Error('Missing foreign workspace context');

      async function seedMember(position: number, crossWs: boolean) {
        const ctx = crossWs ? foreignCtx! : f.context;
        const wsId = ctx.workspaceId!;
        const emp = await createEmployeeInstance(ctx, {
          expectedOwnerId: personId,
          workspaceId: wsId,
          requestId: randomUUID(),
          profile: { name: `Team Member ${position}` },
        });
        const thread = await createChatSession(
          ctx,
          {
            workspaceId: wsId,
            employeeInstanceId: emp.id,
            title: `Member ${position}`,
          },
          { executionGeneration: '4.0' },
        );
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            emp.id,
            emp.revision,
            emp.source.employeeVersionId,
          ),
          employeeRevision: emp.revision,
          employeeVersionId: emp.source.employeeVersionId,
        };
        const target = {
          organizationId,
          personId,
          workspaceId: wsId,
          vmId: host.vmId,
          employeeInstanceId: emp.id,
          threadId: thread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + emp.id,
        };
        const binding = await db.begin(async (tx) => {
          await claimDEntryEmployeeSessionRoot(tx, target, {
            ...preset,
            instructions: 'fixture',
          });
          const pinned = await pinDEntryEmployeeSession(tx, {
            ...target,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
            preset,
          });
          await tx`insert into allrice_d_entry_task_queue(id,position,dispatch_position,person_id,
              organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
              source,request_id,login_session_id,input,state,native_message_id,native_cursor)
            values(${randomUUID()},${position},${position},${personId},${organizationId},${wsId},
              ${emp.id},${thread.id},${host.vmId},${pinned.nativeSessionId},'delegation',
              ${randomUUID()},${f.context.sessionId!},${tx.json({
                delegation: {
                  runId: randomUUID(),
                  nativeSessionId: root.nativeSessionId,
                  callId: randomUUID(),
                },
                request: {
                  content: [{ type: 'text', text: `Delegated ${position}` }],
                },
              })},'succeeded',${randomUUID()},1)`;
          return pinned;
        });
        return {
          binding,
          employeeInstanceId: emp.id,
          threadId: thread.id,
          workspaceId: wsId,
        };
      }

      // Seed an UNDELEGATED colleague in the same workspace for negative rejection proof.
      const undelegatedEmp = await createEmployeeInstance(f.context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Undelegated Stranger' },
      });
      const undelegatedThread = await createChatSession(
        f.context,
        {
          workspaceId,
          employeeInstanceId: undelegatedEmp.id,
          title: 'Undelegated',
        },
        { executionGeneration: '4.0' },
      );
      const undelegatedPreset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          undelegatedEmp.id,
          undelegatedEmp.revision,
          undelegatedEmp.source.employeeVersionId,
        ),
        employeeRevision: undelegatedEmp.revision,
        employeeVersionId: undelegatedEmp.source.employeeVersionId,
      };
      const undelegated = await db.begin(async (tx) => {
        const t = {
          organizationId,
          personId,
          workspaceId,
          vmId: host.vmId,
          employeeInstanceId: undelegatedEmp.id,
          threadId: undelegatedThread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + undelegatedEmp.id,
        };
        await claimDEntryEmployeeSessionRoot(tx, t, {
          ...undelegatedPreset,
          instructions: 'fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...t,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset: undelegatedPreset,
        });
      });

      const statements: {
        side: 'worker' | 'web';
        connection: number | string;
        query: string;
      }[] = [];
      const stage = new AsyncLocalStorage<'worker' | 'web'>();
      const tracePool = (side: 'worker' | 'web') =>
        database.createDedicatedDatabase(
          {
            options: {
              ...db.options,
              debug(connection, query) {
                statements.push({ side, connection, query });
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1_500 },
        );
      const pools = { worker: tracePool('worker'), web: tracePool('web') };
      const countSide = (side: 'worker' | 'web') => {
        const rows = statements.filter((s) => s.side === side);
        return {
          sql: rows.length,
          forUpdateLocks: rows.filter(({ query }) =>
            /\bfor\s+(?:no key update|update)\b/i.test(query),
          ).length,
          connections: new Set(rows.map(({ connection }) => connection)).size,
        };
      };

      const stop = new AbortController();
      const guestInvocations: { endpoint: string; args: unknown }[] = [];
      const readSeal = vi
        .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
        .mockResolvedValue({ directory: 'team-fixture' } as Awaited<
          ReturnType<typeof releasedProfile.readWorkerEmployeeWebSeal>
        >);
      const holdSeal = vi
        .spyOn(releasedProfile, 'holdReleasedProfile')
        .mockResolvedValue({ injections: [] } as unknown as Awaited<
          ReturnType<typeof releasedProfile.holdReleasedProfile>
        >);
      const members: Awaited<ReturnType<typeof seedMember>>[] = [];
      const teamAttachment: ImageAttachmentRef = {
        attachmentId: AttachmentId('att-team-1'),
        mediaType: 'image/png',
        bytes: Buffer.byteLength('TEAM_ATTACHMENT_BYTES'),
        width: 1,
        height: 1,
      };
      let secondFollowGate: ReturnType<typeof deferred<void>> | undefined;
      let followFrameSeq = 0;
      const fakeOwner = {
        revoked: stop.signal,
        acquirePrincipal: () => ({
          async run() {
            return {
              opened: { followWithdrawals: true },
              revoked: stop.signal,
              async invoke(call: { endpoint: string; args: unknown }) {
                guestInvocations.push(call);
                return {
                  endpoint: call.endpoint,
                  value: {
                    attachment: teamAttachment,
                    data: Buffer.from('TEAM_ATTACHMENT_BYTES').toString(
                      'base64',
                    ),
                  },
                };
              },
              async invokePage(call: { endpoint: string; args: unknown }) {
                guestInvocations.push(call);
                if (call.endpoint === 'allrice/follow-publication') {
                  const seq = ++followFrameSeq;
                  return {
                    endpoint: call.endpoint,
                    value: {
                      validForMs: 1000,
                      value: {
                        type: 'snapshot',
                        events: [
                          secondFollowGate
                            ? `TEAM_FOLLOW_SECRET_${seq}`
                            : 'TEAM_FOLLOW_SECRET',
                        ],
                      },
                    },
                    attachments: [],
                  };
                }
                if (call.endpoint === 'session/list') {
                  return {
                    endpoint: call.endpoint,
                    value: {
                      items: [
                        {
                          sessionId: root.nativeSessionId,
                          running: false,
                          agentAvailable: true,
                          blank: false,
                          updatedAt: 1,
                        },
                        ...members.slice(0, 2).map((m) => ({
                          sessionId: m.binding.nativeSessionId,
                          running: false,
                          agentAvailable: true,
                          blank: false,
                          updatedAt: 1,
                        })),
                        {
                          sessionId: 'hidden-subagent-item',
                          origin: 'subagent',
                          parentSessionId: root.nativeSessionId,
                          running: true,
                          agentAvailable: true,
                          blank: false,
                          updatedAt: 1,
                        },
                      ],
                    },
                    attachments: [],
                  };
                }
                return {
                  endpoint: call.endpoint,
                  value: {
                    events: [{ seq: 1, text: 'TEAM_COLLEAGUE_HISTORY' }],
                    hasMore: false,
                  },
                  attachments: [],
                };
              },
              async *streamPage(call: {
                endpoint: string;
                args: unknown;
                scopeId: string;
              }) {
                yield {
                  scopeId: call.scopeId,
                  value: { allriceFollowFrame: randomUUID() },
                };
                if (secondFollowGate) {
                  await secondFollowGate.promise;
                  yield {
                    scopeId: call.scopeId,
                    value: { allriceFollowFrame: randomUUID() },
                  };
                }
              },
              async *stream() {},
            };
          },
          async close() {},
        }),
      };
      const loadNext = createRequire(
        new URL('../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new (
            listener?: (
              request: IncomingMessage,
              response: ServerResponse,
            ) => void,
          ) => Server & { dEntryNativeGateway: unknown };
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            run: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(input: {
            port: number;
            probe: () => Promise<Response>;
            publishAccount: typeof publishDEntryAccountOutput;
          }): {
            matches(req: IncomingMessage): boolean;
            upgrade(req: IncomingMessage, sock: Socket, head: Buffer): void;
            close(): Promise<void>;
          };
        }>('../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
      ]);

      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      const openNative = async () =>
        ({
          host,
          jobId,
          revoked: stop.signal,
          assertCurrent: async (_ctx: unknown, active: AbortSignal) => {
            await withDEntryAccountReadPublication(
              database.getDatabase(),
              active,
              (tx, read) =>
                assertDEntryAccountHostReader(tx, host, jobId, read.signal),
            );
          },
          owner: fakeOwner,
        }) as unknown as Awaited<
          ReturnType<Parameters<typeof createProductionAccountCarrier>[0]>
        >;

      const carrier = await createProductionAccountCarrier(openNative)({
        context: f.context,
        host,
        jobId,
        workspaceId,
        signal: stop.signal,
        initial: root,
      });
      const accountId = randomUUID();
      const doc: DEntryAccountDocument = {
        ...carrier,
        scope: { accountId, organizationId, workspaceId },
        personId,
        vmId: host.vmId,
        loginSessionId: f.context.sessionId!,
        directory: async (ctx, active) => ({
          revision: 1,
          ...(await readDEntryAccountDirectory(
            ctx,
            {
              workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
            },
            host.vmId,
            active,
          )),
        }),
        select: async () => {
          throw Error('Unexpected select');
        },
      };
      const docs = new Map<string, DEntryAccountDocument>([[accountId, doc]]);
      const installed = {
        lookup: (id: string) => docs.get(id),
        bootstrap: async () => {
          throw Error('Unexpected bootstrap');
        },
      };
      const handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => installed,
        authenticate: authenticateSession,
        assertOpen: () => assertDEntryCutoverOpen('account'),
        publishAccount: publishDEntryAccountOutput,
      });
      const server = createServer((req, res) => {
        void stage.run('worker', () => handlers.handle(req, res));
      });
      server.on('upgrade', (req, sock, head) => {
        void stage.run('worker', () => handlers.upgrade(req, sock, head));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      process.env.ALLRICE_WORKER_INTERNAL_URL = origin;

      let webWrites = 0;
      const webServer = new AllRiceHttpServer((request, response) => {
        const url = new URL(request.url!, 'http://' + request.headers.host);
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (typeof value === 'string') headers.set(key, value);
        const op = url.pathname.endsWith('/delegation') ? 'delegation' : 'rpc';
        void stage
          .run('web', () =>
            handleDEntryBrowserHttp(
              request,
              response,
              async () => {
                const chunks: Buffer[] = [];
                for await (const chunk of request)
                  chunks.push(Buffer.from(chunk));
                const result = await workAsyncStorage.run(
                  { route: url.pathname },
                  () =>
                    workUnitAsyncStorage.run(
                      createRequestStoreForAPI(request, url),
                      () =>
                        controlAccountWorkbench(
                          new Request(url, {
                            method: 'POST',
                            headers,
                            body: Buffer.concat(chunks),
                          }),
                          op,
                        ),
                    ),
                );
                response.statusCode = result.status;
                for (const [key, value] of result.headers)
                  response.setHeader(key, value);
                if (result.body)
                  await pipeToNodeResponse(result.body, response);
                else response.end();
              },
              async (scope, token, active, write) => {
                await publishDEntryAccountOutput(scope, token, active, () => {
                  webWrites++;
                  write();
                });
              },
            ),
          )
          .catch(() => {
            response.destroy();
          });
      });
      webServer.listen(0, '127.0.0.1');
      await once(webServer, 'listening');
      const webPort = (webServer.address() as AddressInfo).port;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      const webGateway = createDEntryNativeGateway({
        port: webPort,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: async (scope, token, active, write) =>
          stage.run('web', () =>
            publishDEntryAccountOutput(scope, token, active, () => {
              webWrites++;
              write();
            }),
          ),
      });
      webServer.dEntryNativeGateway = webGateway;
      webServer.on('upgrade', (_req, sock) => sock.destroy());

      const webRpcPost = (
        method: string,
        args: Record<string, unknown>,
        teamThreadId?: string,
        targetAccountId = accountId,
        targetWorkspaceId = workspaceId,
      ) =>
        fetch(`${webOrigin}/api/v1/d-entry/account/rpc`, {
          method: 'POST',
          headers: {
            origin: webOrigin,
            cookie: `allrice_session=${f.login.token}`,
            'content-type': 'application/json',
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': targetWorkspaceId,
            'x-allrice-expected-viewer-id': personId,
          },
          body: JSON.stringify({
            accountId: targetAccountId,
            endpoint: method,
            ...(teamThreadId && { teamThreadId }),
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method,
              payload: { args },
            }),
          }),
        });
      const postRpc = async (
        method: string,
        args: Record<string, unknown>,
        teamThreadId?: string,
        targetAccountId = accountId,
      ) => {
        const res = await fetch(`${origin}/internal/d-entry/account/rpc`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${f.login.token}`,
            'content-type': 'application/json',
            [accountPublicationHeader]: '1',
          },
          body: JSON.stringify({
            organizationId,
            accountId: targetAccountId,
            endpoint: method,
            ...(teamThreadId && { teamThreadId }),
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method,
              payload: { args },
            }),
          }),
        });
        const header = res.headers.get(accountPublicationHeader);
        const proof = header
          ? DEntryAccountPublicationSchema.parse(
              JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
            )
          : undefined;
        return { res, proof };
      };
      const primeTeamBoard = async (
        threadId: string,
        targetAccountId = accountId,
        targetWorkspaceId = workspaceId,
      ) => {
        const res = await fetch(
          `${origin}/internal/d-entry/account/delegation`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${f.login.token}`,
              'content-type': 'application/json',
              [accountPublicationHeader]: '1',
            },
            body: JSON.stringify({
              organizationId,
              accountId: targetAccountId,
              workspaceId: targetWorkspaceId,
              threadId,
            }),
          },
        );
        expect(res.status, await res.clone().text()).toBe(200);
        return res.json();
      };

      try {
        useDatabase.mockImplementation(() => {
          const side = stage.getStore();
          return side ? pools[side] : db;
        });
        let firstWebTeamSql: number | undefined;
        let firstWorkerTeamSql: number | undefined;
        const teamMetrics: Record<string, unknown>[] = [];
        for (const count of [1, 8, 50]) {
          // Ensure member[0] is cross-workspace, member[1] is same-workspace, rest alternate.
          while (members.length < count)
            members.push(
              await seedMember(members.length + 1, members.length % 2 === 0),
            );
          await primeTeamBoard(root.threadId);
          const crossPeer = members[0]!;

          // Measure end-to-end REAL Web -> Worker -> PG Team session/events O(1) SQL!
          statements.length = 0;
          const tTeam = performance.now();
          const writesBefore = webWrites;
          const webTeamRes = await webRpcPost(
            'session/events',
            {
              request: {
                address: {
                  kind: 'session',
                  sessionId: crossPeer.binding.nativeSessionId,
                },
                throughSeq: 10,
              },
            },
            root.threadId,
          );
          const elapsedMs = Number((performance.now() - tTeam).toFixed(2));
          const workerCost = countSide('worker');
          const webCost = countSide('web');
          expect(webTeamRes.status, await webTeamRes.clone().text()).toBe(200);
          expect(webWrites).toBeGreaterThan(writesBefore);
          expect(await webTeamRes.text()).toContain('TEAM_COLLEAGUE_HISTORY');
          expect(workerCost.forUpdateLocks).toBe(0);
          expect(webCost.forUpdateLocks).toBe(0);
          expect(workerCost.connections).toBeLessThanOrEqual(2);
          expect(webCost.connections).toBeLessThanOrEqual(2);
          expect(workerCost.sql).toBeLessThanOrEqual(120);
          expect(webCost.sql).toBeLessThanOrEqual(20);
          firstWorkerTeamSql ??= workerCost.sql;
          firstWebTeamSql ??= webCost.sql;
          expect(workerCost.sql).toBeLessThanOrEqual(firstWorkerTeamSql + 2);
          expect(webCost.sql).toBeLessThanOrEqual(firstWebTeamSql + 1);
          teamMetrics.push({ count, workerCost, webCost, elapsedMs });

          // Also inspect compact Worker proof header directly!
          const { res, proof } = await postRpc(
            'session/events',
            {
              request: {
                address: {
                  kind: 'session',
                  sessionId: crossPeer.binding.nativeSessionId,
                },
                throughSeq: 10,
              },
            },
            root.threadId,
          );
          expect(res.status).toBe(200);
          expect(proof?.delegation).toBe('team-with-grant');
          expect(proof?.delegationTeam?.targetThreadId).toBe(
            crossPeer.threadId,
          );
          expect(proof?.sources).toHaveLength(1);
          expect(proof?.sources[0]?.a2WriteOpen).toBe(true);

          // At count === 1: test colleague-selected 1-member cross-workspace session/list
          // where ONLY Lead is cross-workspace and delegationTeam === undefined!
          if (count === 1) {
            const colCarrier = await createProductionAccountCarrier(openNative)(
              {
                context: foreignCtx,
                host,
                jobId,
                workspaceId: otherWorkspace,
                signal: stop.signal,
                initial: crossPeer.binding,
              },
            );
            const colAccountId = randomUUID();
            const colDoc: DEntryAccountDocument = {
              ...colCarrier,
              scope: {
                accountId: colAccountId,
                organizationId,
                workspaceId: otherWorkspace,
              },
              personId,
              vmId: host.vmId,
              loginSessionId: f.context.sessionId!,
              directory: async (ctx, active) => ({
                revision: 1,
                ...(await readDEntryAccountDirectory(
                  ctx,
                  {
                    workspaceId: otherWorkspace,
                    employeeInstanceId: crossPeer.employeeInstanceId,
                    threadId: crossPeer.threadId,
                  },
                  host.vmId,
                  active,
                )),
              }),
              select: async () => {
                throw Error('Unexpected select');
              },
            };
            docs.set(colAccountId, colDoc);
            try {
              await primeTeamBoard(
                crossPeer.threadId,
                colAccountId,
                otherWorkspace,
              );
              const singleColList = await postRpc(
                'session/list',
                {},
                undefined,
                colAccountId,
              );
              expect(
                singleColList.res.status,
                await singleColList.res.clone().text(),
              ).toBe(200);
              expect(singleColList.proof?.delegation).toBe('team');
              expect(singleColList.proof?.delegationTeam).toBeUndefined();
              expect(singleColList.proof?.sources).toHaveLength(2);
              expect(
                singleColList.proof?.sources.every((s) => s.a2WriteOpen),
              ).toBe(true);
              const singleColWeb = await webRpcPost(
                'session/list',
                {},
                undefined,
                colAccountId,
                otherWorkspace,
              );
              expect(
                singleColWeb.status,
                await singleColWeb.clone().text(),
              ).toBe(200);
              expect(await singleColWeb.text()).toContain(root.nativeSessionId);
              // A2 freeze on Lead blocks 1-member colleague cross-workspace session/list (0 bytes)!
              await db`insert into allrice_d_entry_a2_revocation_freezes(
                  organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
                values(${organizationId},'instance',${workspaceId},${root.employeeInstanceId},
                  1,clock_timestamp()+interval '1 minute')`;
              const frozenColWeb = await webRpcPost(
                'session/list',
                {},
                undefined,
                colAccountId,
                otherWorkspace,
              );
              expect(frozenColWeb.status).toBeGreaterThanOrEqual(400);
              expect(await frozenColWeb.text()).not.toContain(
                root.nativeSessionId,
              );
              await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${root.employeeInstanceId}`;
            } finally {
              docs.delete(colAccountId);
              await colCarrier.close();
            }
          }
        }
        console.info('W2_2_TEAM_HISTORY_O1_SQL', JSON.stringify(teamMetrics));

        // 2. Team session/attachment through REAL Web HTTP gateway -> 200!
        const crossPeer = members[0]!;
        const teamAttRes = await webRpcPost(
          'session/attachment',
          {
            request: {
              sessionId: crossPeer.binding.nativeSessionId,
              attachment: teamAttachment,
            },
          },
          root.threadId,
        );
        expect(teamAttRes.status, await teamAttRes.clone().text()).toBe(200);
        expect(await teamAttRes.text()).toContain(
          Buffer.from('TEAM_ATTACHMENT_BYTES').toString('base64'),
        );

        // 3. Cross-workspace session/list through REAL Web HTTP gateway + P1-1 A2 freeze proof!
        const listWebRes = await webRpcPost('session/list', {});
        expect(listWebRes.status, await listWebRes.clone().text()).toBe(200);
        const listJson = await listWebRes.json();
        const listedIds = listJson.result.value.items.map(
          (item: { sessionId: string }) => item.sessionId,
        );
        expect(listedIds).toContain(root.nativeSessionId);
        expect(listedIds).toContain(members[0]!.binding.nativeSessionId);
        expect(listedIds).not.toContain('hidden-subagent-item');

        // P1-1 proof: A2 freeze on cross-workspace peer cuts off session/list on BOTH Worker & Web (0 bytes)!
        const listBeforeFreeze = await postRpc('session/list', {});
        expect(listBeforeFreeze.res.status).toBe(200);
        expect(listBeforeFreeze.proof?.sources[0]?.a2WriteOpen).toBe(true);
        await db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${organizationId},'instance',${crossPeer.workspaceId},${crossPeer.employeeInstanceId},
            1,clock_timestamp()+interval '1 minute')`;
        let frozenListWebLeaked = false;
        await expect(
          publishDEntryAccountOutput(
            listBeforeFreeze.proof!,
            f.login.token,
            stop.signal,
            () => {
              frozenListWebLeaked = true;
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);
        expect(frozenListWebLeaked).toBe(false);
        const frozenListWeb = await webRpcPost('session/list', {});
        expect(frozenListWeb.status).toBeGreaterThanOrEqual(400);
        expect(await frozenListWeb.text()).not.toContain(
          crossPeer.binding.nativeSessionId,
        );
        await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${crossPeer.employeeInstanceId}`;

        // 4. Team Mux session/follow through REAL Web AllRiceHttpServer + createDEntryNativeGateway!
        const webMuxWs = new WebSocket(
          `ws://127.0.0.1:${webPort}/api/v1/d-entry/account-mux?` +
            new URLSearchParams({ accountId, organizationId, workspaceId }),
          {
            headers: {
              cookie: `allrice_session=${f.login.token}`,
              origin: webOrigin,
            },
          },
        );
        const webMuxFrames: Record<string, unknown>[] = [];
        webMuxWs.on('message', (data) => {
          const text = String(data);
          if (text.startsWith('allrice-account-v1 ')) return;
          webMuxFrames.push(JSON.parse(text) as Record<string, unknown>);
        });
        await once(webMuxWs, 'open');
        const writesBeforeTeamMux = webWrites;
        webMuxWs.send(
          JSON.stringify({
            type: 'open',
            streamId: 'team-follow-web',
            endpoint: 'session/follow',
            payload: {
              teamThreadId: root.threadId,
              args: {
                request: {
                  address: {
                    kind: 'session',
                    sessionId: crossPeer.binding.nativeSessionId,
                  },
                },
              },
            },
          }),
        );
        await vi.waitFor(
          () =>
            expect(
              webMuxFrames.some(
                (frame) =>
                  frame.type === 'item' &&
                  frame.streamId === 'team-follow-web' &&
                  JSON.stringify(frame).includes('TEAM_FOLLOW_SECRET'),
              ),
            ).toBe(true),
          { timeout: 5_000 },
        );
        expect(webWrites).toBeGreaterThan(writesBeforeTeamMux);
        const webMuxClosed = once(webMuxWs, 'close');
        webMuxWs.close();
        await webMuxClosed;

        // 5. Team Mux session/follow mid-stream A2 freeze: 0 leaked bytes on frame 2,
        //    single-stream error frame emitted, and Worker shared WS stays OPEN!
        followFrameSeq = 0;
        secondFollowGate = deferred<void>();
        const peer = randomUUID();
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/internal/d-entry/account/mux?` +
            new URLSearchParams({ accountId, organizationId, workspaceId }),
          {
            headers: {
              authorization: `Bearer ${f.login.token}`,
              [accountPublicationPeerHeader]: peer,
            },
          },
        );
        const muxDelivered: {
          frame: Record<string, unknown>;
          proof?: unknown;
          raw: Record<string, unknown>;
        }[] = [];
        ws.on('message', (data) => {
          const parsed = JSON.parse(String(data)) as {
            type?: string;
            id?: string;
            frame?: string;
            proof?: unknown;
          };
          if (parsed.type === 'follow-publication-offer' && parsed.id) {
            ws.ping(accountPublicationClaimPrefix + parsed.id);
            return;
          }
          if (parsed.frame && !parsed.frame.startsWith('allrice-account-v1 '))
            muxDelivered.push({
              frame: JSON.parse(parsed.frame),
              proof: parsed.proof,
              raw: parsed,
            });
        });
        await once(ws, 'open');
        ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'team-follow-live',
            endpoint: 'session/follow',
            payload: {
              teamThreadId: root.threadId,
              args: {
                request: {
                  address: {
                    kind: 'session',
                    sessionId: crossPeer.binding.nativeSessionId,
                  },
                },
              },
            },
          }),
        );
        await vi.waitFor(
          () =>
            expect(
              muxDelivered.some(
                (entry) =>
                  entry.frame.type === 'item' &&
                  entry.frame.streamId === 'team-follow-live',
              ),
            ).toBe(true),
          { timeout: 5_000 },
        );
        const teamMuxItem = muxDelivered.find(
          (entry) =>
            entry.frame.type === 'item' &&
            entry.frame.streamId === 'team-follow-live',
        )!;
        expect(teamMuxItem.raw.streamId).toBeUndefined();
        const teamMuxProof = DEntryAccountPublicationSchema.parse(
          teamMuxItem.proof,
        );
        expect(teamMuxProof.delegation).toBe('team-with-grant');
        expect(teamMuxProof.delegationTeam?.targetThreadId).toBe(
          crossPeer.threadId,
        );
        // Now insert A2 freeze BEFORE releasing frame 2!
        await db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${organizationId},'instance',${crossPeer.workspaceId},${crossPeer.employeeInstanceId},
            1,clock_timestamp()+interval '1 minute')`;
        secondFollowGate.resolve();
        await vi.waitFor(
          () =>
            expect(
              muxDelivered.some(
                (entry) =>
                  entry.frame.type === 'error' &&
                  entry.frame.streamId === 'team-follow-live',
              ),
            ).toBe(true),
          { timeout: 5_000 },
        );
        expect(
          muxDelivered.some((entry) =>
            JSON.stringify(entry.frame).includes('TEAM_FOLLOW_SECRET_2'),
          ),
        ).toBe(false);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        secondFollowGate = undefined;
        const workerMuxClosed = once(ws, 'close');
        ws.close();
        await workerMuxClosed;
        await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${crossPeer.employeeInstanceId}`;

        // 6. Lead team-task plugin grant real-time revocation -> 0 bytes on Worker & Web
        //    for session/events, cross-workspace session/list, AND Mux proof!
        const [savedGrant] = await db<{ value: unknown }[]>`
          select value from allrice_settings
          where scope_type='user' and scope_id=${personId} and key=${teamTaskPluginSettingKey(root)}`;
        await db`update allrice_settings set value=${db.json({
          schemaVersion: 1,
          revision: 2,
          installed: true,
          grants: [],
        })} where scope_type='user' and scope_id=${personId} and key=${teamTaskPluginSettingKey(root)}`;
        let grantRevokedMuxLeaked = false;
        await expect(
          publishDEntryAccountOutput(
            teamMuxProof,
            f.login.token,
            stop.signal,
            () => {
              grantRevokedMuxLeaked = true;
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);
        expect(grantRevokedMuxLeaked).toBe(false);
        const grantRevokedPage = await webRpcPost(
          'session/events',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: crossPeer.binding.nativeSessionId,
              },
              throughSeq: 10,
            },
          },
          root.threadId,
        );
        expect(grantRevokedPage.status).toBeGreaterThanOrEqual(400);
        expect(await grantRevokedPage.text()).not.toContain(
          'TEAM_COLLEAGUE_HISTORY',
        );
        const grantRevokedList = await webRpcPost('session/list', {});
        expect(grantRevokedList.status).toBe(200);
        expect(await grantRevokedList.text()).not.toContain(
          crossPeer.binding.nativeSessionId,
        );
        await db`update allrice_settings set value=${db.json(savedGrant!.value as never)}
          where scope_type='user' and scope_id=${personId} and key=${teamTaskPluginSettingKey(root)}`;

        // 7. P1-5 Employee status disable TOCTOU (zero deadlock!):
        //    Concurrent FOR NO KEY UPDATE on allrice_employees setting status='inactive'
        //    causes lockDEntryDelegationPublicationSources (FOR SHARE OF e NOWAIT) to retry
        //    without deadlock and deny with 0 bytes after commit!
        const preStatusDisable = await postRpc(
          'session/events',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: crossPeer.binding.nativeSessionId,
              },
              throughSeq: 10,
            },
          },
          root.threadId,
        );
        expect(preStatusDisable.res.status).toBe(200);
        const [peerEmpRow] = await db<{ employee_id: string }[]>`
          select a.employee_id from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
          where i.id=${crossPeer.employeeInstanceId}`;
        const empLocked = deferred<void>();
        const releaseEmpUpdate = deferred<void>();
        const disabling = db.begin(async (tx) => {
          await tx`select id from allrice_employees where id=${peerEmpRow!.employee_id} for no key update`;
          empLocked.resolve();
          await releaseEmpUpdate.promise;
          await tx`update allrice_employees set status='archived' where id=${peerEmpRow!.employee_id}`;
        });
        await empLocked.promise;
        let disabledLeaked = false;
        // 7a. While writer holds FOR NO KEY UPDATE on allrice_employees, FOR SHARE OF e NOWAIT
        //     fails fast with 55P03 (0 deadlock, 0 leaked bytes)!
        await expect(
          publishDEntryAccountOutput(
            preStatusDisable.proof!,
            f.login.token,
            stop.signal,
            () => {
              disabledLeaked = true;
            },
          ),
        ).rejects.toMatchObject({ code: '55P03' });
        expect(disabledLeaked).toBe(false);
        // 7b. Once writer commits status='archived', publication denies with 0 leaked bytes!
        releaseEmpUpdate.resolve();
        await disabling;
        await expect(
          publishDEntryAccountOutput(
            preStatusDisable.proof!,
            f.login.token,
            stop.signal,
            () => {
              disabledLeaked = true;
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);
        expect(disabledLeaked).toBe(false);
        await db`update allrice_employees set status='active' where id=${peerEmpRow!.employee_id}`;

        // 8. Colleague -> Lead AND Colleague -> Sibling (same-workspace selected colleague members[1]!).
        const sameWsColleague = members[1]!;
        const siblingPeer = members[0]!;
        carrier.setSelection?.(sameWsColleague.binding);
        await primeTeamBoard(sameWsColleague.threadId);
        for (const target of [
          { label: 'lead', binding: root, threadId: root.threadId },
          {
            label: 'sibling',
            binding: siblingPeer.binding,
            threadId: siblingPeer.threadId,
          },
        ]) {
          const colRead = await postRpc(
            'session/events',
            {
              request: {
                address: {
                  kind: 'session',
                  sessionId: target.binding.nativeSessionId,
                },
                throughSeq: 10,
              },
            },
            sameWsColleague.threadId,
          );
          expect(
            colRead.res.status,
            `${target.label}: ${await colRead.res.clone().text()}`,
          ).toBe(200);
          expect(colRead.proof?.delegation).toBe('team');
          let webColOk = false;
          await publishDEntryAccountOutput(
            colRead.proof!,
            f.login.token,
            stop.signal,
            () => {
              webColOk = true;
            },
          );
          expect(webColOk).toBe(true);
        }

        // 5. Forged delegation: 'team' proof for an undelegated employee MUST be rejected by PG!
        const forgedProof = DEntryAccountPublicationSchema.parse({
          organizationId,
          workspaceId,
          personId,
          loginSessionId: f.context.sessionId!,
          owner: {
            accountId,
            vmId: host.vmId,
            instanceId: host.instanceId,
            generation: host.generation,
            leaseEpoch: host.leaseEpoch,
            jobId,
          },
          delegation: 'team',
          sources: [
            {
              employeeInstanceId: undelegated.employeeInstanceId,
              threadId: undelegated.threadId,
              nativeSessionId: undelegated.nativeSessionId,
              a2WriteOpen: true,
            },
            {
              delegationWorkspaceId: workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
              nativeSessionId: root.nativeSessionId,
              a2WriteOpen: true,
            },
          ],
        });
        await expect(
          publishDEntryAccountOutput(
            forgedProof,
            f.login.token,
            stop.signal,
            () => {
              throw Error('Forged delegation must never publish');
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);

        // 6. Negative & real-time revocation cases (switch back to Lead).
        carrier.setSelection?.(root);
        await primeTeamBoard(root.threadId);
        const callsBeforeNeg = guestInvocations.length;
        // Non-delegated colleague rejected before Guest.
        expect(
          (
            await postRpc(
              'session/events',
              {
                request: {
                  address: {
                    kind: 'session',
                    sessionId: undelegated.nativeSessionId,
                  },
                  throughSeq: 10,
                },
              },
              root.threadId,
            )
          ).res.status,
        ).toBe(404);
        // Write method on Team colleague rejected before Guest (both with and without teamThreadId).
        expect(
          (
            await postRpc(
              'session/rename',
              {
                request: {
                  sessionId: crossPeer.binding.nativeSessionId,
                  title: 'No Writes',
                },
              },
              root.threadId,
            )
          ).res.status,
        ).toBe(400);
        expect(
          (
            await postRpc('session/rename', {
              request: {
                sessionId: crossPeer.binding.nativeSessionId,
                title: 'No Writes',
              },
            })
          ).res.status,
        ).toBe(404);
        expect(guestInvocations.length).toBe(callsBeforeNeg);

        // A2 freeze on target colleague blocks BOTH Worker and Web send (0 bytes!).
        const preFreeze = await postRpc(
          'session/events',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: crossPeer.binding.nativeSessionId,
              },
              throughSeq: 10,
            },
          },
          root.threadId,
        );
        expect(preFreeze.res.status).toBe(200);
        await db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${organizationId},'instance',${crossPeer.workspaceId},${crossPeer.employeeInstanceId},
            1,clock_timestamp()+interval '1 minute')`;
        let frozenLeaked = false;
        await expect(
          publishDEntryAccountOutput(
            preFreeze.proof!,
            f.login.token,
            stop.signal,
            () => {
              frozenLeaked = true;
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);
        expect(frozenLeaked).toBe(false);
        const frozenWorker = await postRpc(
          'session/events',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: crossPeer.binding.nativeSessionId,
              },
              throughSeq: 10,
            },
          },
          root.threadId,
        );
        expect(frozenWorker.res.status).toBe(404);
        expect(await frozenWorker.res.text()).not.toContain(
          'TEAM_COLLEAGUE_HISTORY',
        );
        await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${crossPeer.employeeInstanceId}`;

        // Cross-workspace membership revocation blocks Web & Worker immediately (0 bytes!).
        await db`update allrice_memberships set active=false where id=${foreignMembership}`;
        let revokedWsLeaked = false;
        await expect(
          publishDEntryAccountOutput(
            preFreeze.proof!,
            f.login.token,
            stop.signal,
            () => {
              revokedWsLeaked = true;
            },
          ),
        ).rejects.toBeInstanceOf(DEntryAccountPublicationSourceDenied);
        expect(revokedWsLeaked).toBe(false);
        const revokedWsWorker = await postRpc(
          'session/events',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: crossPeer.binding.nativeSessionId,
              },
              throughSeq: 10,
            },
          },
          root.threadId,
        );
        expect(revokedWsWorker.res.status).toBe(404);
        await db`update allrice_memberships set active=true where id=${foreignMembership}`;
      } finally {
        stop.abort();
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        useDatabase.mockReturnValue(db);
        readSeal.mockRestore();
        holdSeal.mockRestore();
        await webGateway.close();
        webServer.closeAllConnections();
        await new Promise<void>((resolve) => webServer.close(() => resolve()));
        await handlers.close();
        await carrier.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.all([
          pools.worker.end({ timeout: 2 }),
          pools.web.end({ timeout: 2 }),
        ]);
      }
    }, 90_000);
  },
);
