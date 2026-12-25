import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryAccountHostKey,
  type DEntryGoalCloseReceipt,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import * as databaseClient from '../../../../../packages/database/src/core/client.ts';
import {
  acknowledgeMcpRuntimeReceipt,
  claimMcpRuntimeOperation,
  lockMcpRuntimeConnections,
  mcpDisclosureKey,
  mcpServiceScope,
  readMcpRuntimeDisclosure,
  readMcpRuntimeReceipt,
  setMcpServiceEmployees,
  seal,
  settleMcpRuntimeOperation,
} from '@allrice/database/mcp-services';
import { createRunAuthorityFixture } from '../../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../d-entry/native-entry.fixture.js';
import { createAccountHostReverseService } from '../../native-web/account-host/reverse-envelope.js';
import type { Entry } from '../../native-web/account-host/state.js';
import {
  accountMcpCallKey,
  accountMcpOperationId,
  mcpArgumentsDigest,
  accountMcpPath,
  accountMcpResultKey,
  accountMcpScopeHeader,
  accountMcpUnknownOutcomeMessage,
  encodeMcpHeader,
  type AccountMcpCall,
  type AccountMcpScope,
} from '../../native-web/account-capabilities/mcp/wire.js';
import {
  encryptFeishuCredentials,
  organizationFeishuSecretAAD,
} from '../credentials.js';
import { feishuRuntimeScopes } from '../providers/feishu-scopes.js';
import { createAccountMcpGateway, decodeAccountMcpRequest } from './gateway.js';

const configuration = {
  callbackOrigin: undefined,
  feishu: {
    appId: undefined,
    secret: undefined,
    credentialsKey: '41'.repeat(32),
  },
  hosted: {
    apiKey: 'fixture-composio-key',
    entitySecret: 'fixture-entity-secret',
    apps: {
      notion: undefined,
      github: undefined,
      linear: undefined,
      gmail: 'fixture-gmail-config',
    },
  },
};
const key = 'a'.repeat(64);
const hold = () => AbortSignal.timeout(15_000);

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'Account MCP Streamable HTTP with real PostgreSQL authority and receipts',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({
        ownDatabase: true,
        ownSchemaOnly: true,
      });
      vi.spyOn(databaseClient, 'getDatabase').mockReturnValue(fixture.db);
      const gate = database.createDEntryCutoverGateStore(fixture.db);
      const opening = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await gate.freeze(opening);
      await gate.openOnce(opening, key, async () => key);
    }, 90_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      if (fixture)
        expect(await fixture.close()).toMatchObject({
          isolatedDatabaseRemoved: true,
          schemaRemoved: true,
          databaseClosed: true,
        });
    }, 30_000);

    async function setup(
      fetchProvider: typeof fetch,
      source: 'prompt' | 'delegation' | 'goal' = 'prompt',
      loseResultFor?: string,
    ) {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await database.createSession(f.user);
      const context = await database.authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('fixture login failed');
      const person = mcpServiceScope(context);
      const host: DEntryAccountHostKey = {
        personId: f.user,
        organizationId: f.org,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = 'fixture-' + host.generation;
      const nativeSessionId = randomUUID();
      const nativeWorkspaceId = randomUUID();
      const taskId = randomUUID();
      const claimId = randomUUID();
      const messageId = randomUUID();
      const modelExecutionId = randomUUID();
      const modelAttemptId = randomUUID();
      await db`delete from allrice_settings where scope_type='system' and key=${database.dEntryReleasePolicyKey}`;
      await db`insert into allrice_settings (scope_type,key,value)
        values ('system',${database.dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: f.org, personId: f.user }],
        })})`;
      const employee = await database.createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: '执行员工' },
      });
      const other = await database.createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: '其他员工' },
      });
      const thread = await database.createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'MCP fixture',
        },
        { executionGeneration: '4.0' },
      );
      const preset = dEntryEmployeeAgentPresetId(
        employee.id,
        employee.revision,
        employee.source.employeeVersionId,
      );
      const cwd = '/work/employees/' + employee.id;
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},clock_timestamp())`;
      await db`insert into allrice_d_entry_employee_presets
        (id,organization_id,workspace_id,person_id,employee_instance_id,employee_revision,employee_version_id,instructions)
        values (${preset},${f.org},${f.workspace},${f.user},${employee.id},${employee.revision},${employee.source.employeeVersionId},'fixture')`;
      await db`insert into allrice_d_entry_employee_root_claims
        (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
        values (${thread.id},${randomUUID()},${host.vmId},${nativeWorkspaceId},${preset})`;
      await db`insert into allrice_d_entry_employee_sessions
        (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,native_workspace_id,cwd,preset_id)
        values (${host.vmId},${nativeSessionId},${f.org},${f.workspace},${f.user},${employee.id},${thread.id},${nativeWorkspaceId},${cwd},${preset})`;
      await db`insert into allrice_user_mcp_connections
        (organization_id,workspace_id,person_id,app_key,provider,status,connection_generation,credential_revision,
          external_account_label,oauth_app_id,oauth_app_revision,composio_connected_account_id)
        values (${f.org},${f.workspace},${f.user},'gmail','composio','active',1,1,
          'fixture mailbox','fixture-gmail-config',0,'ca_fixture_account')`;
      const goalScope = {
        host,
        nativeSessionId,
        employeeInstanceId: employee.id,
        executionId: taskId,
        attemptId: claimId,
        loginSessionId: login.id,
      };
      const goalRound = {
        scope: goalScope,
        goalId: 'fixture-goal',
        revision: 1,
        round: 1,
        receiptId: messageId,
        messageId,
        cursor: 5,
        nativeTurn: 1,
        nativeTurnStartSequence: 4,
        runId: database.dEntryGoalRunId(goalScope, {
          goalId: 'fixture-goal',
          revision: 1,
          round: 1,
        }),
      };
      const goal = {
        request: { operation: 'create', objective: 'Inspect the fixture' },
        mutation: {
          scope: goalScope,
          operation: 'create' as const,
          goalId: goalRound.goalId,
          revision: goalRound.revision,
          maxRounds: 3,
          nextRound: 1,
          receiptId: randomUUID(),
          mutationCursor: 3,
        },
        rounds: [goalRound],
        close: null,
        modelAttempts: [
          {
            round: 1,
            nativeAttemptId: modelAttemptId,
            nativeAttemptCursor: 7,
            nativeInstanceId: jobId,
          },
        ],
      };
      const runId = source === 'goal' ? goalRound.runId : taskId;
      await db`insert into allrice_d_entry_task_quotas(person_id,next_position) values (${f.user},1)`;
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,
          vm_id,native_session_id,source,request_id,login_session_id,input,state,claim_id,claim_instance_id,claim_epoch,
          claim_generation,native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
          native_receipt_id,native_message_id,native_cursor)
        values (${taskId},1,1,${f.user},${f.org},${f.workspace},${employee.id},${thread.id},
          ${host.vmId},${nativeSessionId},${source},${taskId},${login.id},${db.json(source === 'goal' ? { goal } : {})},'running',${claimId},${host.instanceId},
          1,${host.generation},${claimId},'dispatch',${host.instanceId},1,${host.generation},${messageId},${messageId},5)`;
      await db`insert into allrice_d_entry_account_execution_fences
        (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
        values (${f.user},${f.org},${taskId},${host.generation},${host.vmId},${nativeSessionId},'streaming',${messageId},5)`;
      async function recordModelAttempt(
        id: string,
        attempt: Pick<
          AccountMcpCall,
          'modelExecutionId' | 'modelAttemptId' | 'modelCursor' | 'turn'
        >,
      ) {
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${id},${f.org},${f.workspace},${f.user},'running',${db.json({
          rootSessionId: nativeSessionId,
          employeeInstanceId: employee.id,
          vmId: host.vmId,
        })})`;
        await db`insert into allrice_run_events (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values (${attempt.modelExecutionId},${f.org},${f.workspace},${id},1,'step.started',${db.json(
          {
            source: 'dsh-native-attempt',
            kind: 'assistant',
            sessionId: nativeSessionId,
            parentSessionId: null,
            vmInstanceId: host.instanceId,
            nativeInstanceId: jobId,
            leaseEpoch: host.leaseEpoch,
            turn: attempt.turn,
            cursor: attempt.modelCursor,
            attemptId: attempt.modelAttemptId,
          },
        )})`;
      }
      await recordModelAttempt(runId, {
        modelExecutionId,
        modelAttemptId,
        modelCursor: 7,
        turn: 1,
      });
      const stop = new AbortController();
      const entry = { host, secret: key, stop, job: { jobId } } as Entry;
      const gateway = createAccountMcpGateway({
        db,
        lifetime: stop.signal,
        configuration,
        fetchProvider,
      });
      const lost = new WeakSet<object>();
      const reverse = createAccountHostReverseService(
        new Map([[f.user, entry]]),
        {
          async assertExact(_entry, active) {
            await db.begin((tx) =>
              database.assertDEntryAccountHostReader(tx, host, jobId, active),
            );
          },
        },
        gateway,
        {
          path: accountMcpPath,
          timeoutMs: 45_000,
          decode(request, body) {
            const decoded = decodeAccountMcpRequest(request, body);
            if (
              loseResultFor &&
              decoded.args.rpc.method === 'tools/call' &&
              decoded.args.call?.callId === loseResultFor
            )
              lost.add(request);
            return decoded;
          },
        },
      );
      const server = createServer(async (request, response) => {
        try {
          const admitted = await reverse.resolve(request, host, hold());
          await admitted.assertCurrent(hold());
          if (lost.has(request)) {
            response.end = (() => response.destroy()) as typeof response.end;
          }
          await admitted.dispatch(response, hold());
        } catch {
          response.writeHead(403).end();
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url =
        'http://127.0.0.1:' +
        (server.address() as AddressInfo).port +
        accountMcpPath;
      const scope = { id: nativeSessionId, hostGeneration: host.generation };
      const mount = {
        ...scope,
        mount: { appKey: 'gmail' as const, generation: 1 },
      };
      const proof = (
        name: string,
        callId: string,
        app = 'gmail',
      ): AccountMcpCall => ({
        taskId,
        claimId,
        nativeAttemptId: claimId,
        nativeSessionId,
        assistantId: 'fixture-assistant',
        assistantSequence: 8,
        sequence: 10,
        callId,
        name: `mcp__${app}__${name}`,
        depth: 0,
        turn: 1,
        stepSequence: 7,
        modelExecutionId,
        modelAttemptId,
        modelCursor: 7,
        argumentsDigest: mcpArgumentsDigest({}),
        sources: [],
      });
      async function rpc(
        method: string,
        params: object = {},
        call?: AccountMcpCall,
        origin: AccountMcpScope = method === 'allrice/catalog' ? scope : mount,
      ) {
        const response = await fetch(url, {
          method: 'POST',
          signal: hold(),
          headers: {
            'content-type': 'application/json',
            'x-allrice-account-control': key,
            [accountMcpScopeHeader]: encodeMcpHeader(origin),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method,
            params: {
              ...params,
              ...(call && {
                _meta: {
                  [accountMcpCallKey]: {
                    ...call,
                    ...(method === 'tools/call' && {
                      argumentsDigest: mcpArgumentsDigest(
                        'arguments' in params ? params.arguments : {},
                      ),
                    }),
                  },
                },
              }),
            },
          }),
        });
        if (!response.ok) return { rejected: response.status };
        return response.json();
      }
      return {
        db,
        context,
        host,
        membershipId: f.membership,
        taskId,
        jobId,
        goal,
        person,
        root: {
          ...person,
          vmId: host.vmId,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId,
          cwd,
          nativeSessionId,
        },
        employee,
        other,
        rpc,
        proof,
        mount,
        recordModelAttempt,
        invoke(name: string, callId: string, args: object) {
          return rpc(
            'tools/call',
            { name, arguments: args },
            proof(name, callId),
          );
        },
        async close() {
          stop.abort();
          server.close();
          server.closeAllConnections();
          await once(server, 'close');
        },
      };
    }

    it.each(['prompt', 'delegation'] as const)(
      '%s projects only the actual executing employee, rejects an unproved call and validates parameters before sending',
      async (source) => {
        const provider = vi.fn<typeof fetch>();
        const f = await setup(provider, source);
        try {
          const pins = {
            workspaceId: f.person.workspaceId,
            employeeInstanceId: f.employee.id,
            appKey: 'gmail',
            generation: 1,
          };
          await expect(f.rpc('allrice/catalog')).resolves.toMatchObject({
            result: { services: [pins] },
          });
          await expect(f.rpc('tools/list')).resolves.toMatchObject({
            result: {
              tools: expect.arrayContaining([
                expect.objectContaining({ name: 'send_email' }),
              ]),
            },
          });
          await expect(
            f.rpc('tools/call', { name: 'send_email' }),
          ).resolves.toEqual({ rejected: 403 });
          await expect(
            f.rpc(
              'tools/call',
              { name: 'send_email' },
              {
                ...f.proof('send_email', 'wrong-claim'),
                claimId: randomUUID(),
              },
            ),
          ).resolves.toMatchObject({ error: { code: -32001 } });
          await expect(
            f.invoke('send_email', 'bad', {
              to: 'bad-address',
              subject: 'x',
              body: 'test',
            }),
          ).resolves.toMatchObject({
            result: {
              isError: true,
              content: [
                expect.objectContaining({
                  text: expect.stringContaining('to'),
                }),
              ],
            },
          });
          expect(provider).not.toHaveBeenCalled();

          await setMcpServiceEmployees(
            f.context,
            'gmail',
            {
              enabled: false,
              scope: 'selected',
              employeeInstanceIds: [f.other.id],
            },
            null,
            f.db,
          );
          await expect(f.rpc('allrice/catalog')).resolves.toMatchObject({
            result: { services: [pins] },
          });
          await setMcpServiceEmployees(
            f.context,
            'gmail',
            {
              enabled: false,
              scope: 'selected',
              employeeInstanceIds: [f.employee.id],
            },
            null,
            f.db,
          );
          await expect(f.rpc('allrice/catalog')).resolves.toMatchObject({
            result: { services: [] },
          });
          await expect(
            f.invoke('send_email', 'after-revoke', {
              to: 'foo@example.test',
              subject: 'x',
              body: 'y',
            }),
          ).resolves.toMatchObject({ error: { code: -32001 } });
          expect(provider).not.toHaveBeenCalled();
          if (source === 'delegation') {
            await setMcpServiceEmployees(
              f.context,
              'gmail',
              {
                enabled: true,
                scope: 'selected',
                employeeInstanceIds: [f.employee.id],
              },
              null,
              f.db,
            );
            await f.db`update allrice_d_entry_task_queue set input=jsonb_build_object('teamReturnToLead',true)
            where id=${f.proof('send_email', 'fixture-return').taskId}`;
            await expect(
              f.rpc('allrice/catalog', { history: [pins] }),
            ).resolves.toMatchObject({
              result: { services: [], history: [pins] },
            });
            await expect(
              f.invoke('send_email', 'return', {
                to: 'foo@example.test',
                subject: 'x',
                body: 'y',
              }),
            ).resolves.toMatchObject({ error: { code: -32001 } });
          }
          expect(provider).not.toHaveBeenCalled();
          expect(
            await f.db`select id from allrice_user_mcp_operation_receipts where person_id=${f.person.personId}`,
          ).toHaveLength(0);
        } finally {
          await f.close();
        }
      },
      20_000,
    );

    it('commits a single receipt, blocks a concurrent duplicate and withholds a result after revocation', async () => {
      const entered = deferred<void>();
      const revoked = deferred<void>();
      const release = deferred<void>();
      const provider = vi.fn<typeof fetch>(async (_url, init) => {
        init?.signal?.addEventListener('abort', () => revoked.resolve(), {
          once: true,
        });
        entered.resolve();
        await release.promise;
        return Response.json({
          successful: true,
          log_id: 'log_fixture',
          data: { secretContent: 'not-for-revoked-employee' },
        });
      });
      const f = await setup(provider);
      let first: ReturnType<typeof f.invoke> | undefined;
      try {
        const args = {
          to: 'foo@example.test',
          subject: 'status',
          body: 'fixed message',
        };
        first = f.invoke('send_email', 'same-native-call', args);
        await Promise.race([
          entered.promise,
          first.then((result) => {
            throw Error(JSON.stringify(result));
          }),
        ]);
        const [target, options] = provider.mock.calls[0]!;
        expect(target).toBe(
          'https://backend.composio.dev/api/v3/tools/execute/GMAIL_SEND_EMAIL',
        );
        expect(JSON.parse(String(options?.body))).toMatchObject({
          user_id:
            'ar_' +
            createHmac('sha256', configuration.hosted.entitySecret)
              .update(
                `${f.person.organizationId}:${f.person.workspaceId}:${f.person.personId}`,
              )
              .digest('hex'),
          connected_account_id: 'ca_fixture_account',
          version: '20261216_01',
        });
        const duplicate = await f.invoke(
          'send_email',
          'same-native-call',
          args,
        );
        const receiptId = accountMcpOperationId(
          f.proof('send_email', 'same-native-call'),
        );
        expect(duplicate.result?._meta?.[accountMcpResultKey]).toEqual({
          notDispatched: true,
        });
        expect(duplicate.result).toMatchObject({
          isError: true,
          content: [
            { type: 'text', text: '对应应用正在处理上一项操作，请等待结果。' },
          ],
        });
        expect(JSON.stringify(duplicate)).not.toContain(receiptId);
        const [inFlight] =
          await f.db`select finished_at from allrice_d_entry_a2_write_operations
          where operation_id=${receiptId}`;
        expect(inFlight).toEqual({ finished_at: null });
        const early = await acknowledgeMcpRuntimeReceipt(
          f.context,
          'gmail',
          receiptId,
          f.db,
        );
        expect(early?.outcome).toBe('dispatching');
        await setMcpServiceEmployees(
          f.context,
          'gmail',
          {
            enabled: false,
            scope: 'selected',
            employeeInstanceIds: [f.employee.id],
          },
          null,
          f.db,
        );
        await Promise.race([
          revoked.promise,
          first.then(() => {
            throw Error(
              'Provider returned before the grant change reached its signal',
            );
          }),
        ]);
        release.resolve();
        const returned = await first;
        expect(returned).toMatchObject({ error: { code: -32001 } });
        expect(JSON.stringify(returned)).not.toContain(
          'not-for-revoked-employee',
        );
        expect(provider).toHaveBeenCalledOnce();
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', receiptId, f.db),
        ).resolves.toMatchObject({
          outcome: 'succeeded',
          provider_reference: 'log_fixture',
        });
        const history = await readMcpRuntimeDisclosure(f.db, f.person, [
          {
            workspaceId: f.person.workspaceId,
            employeeInstanceId: f.employee.id,
            appKey: 'gmail',
            generation: 1,
          },
        ]);
        expect(history.size).toBe(0);
      } finally {
        release.resolve();
        await Promise.allSettled([first]);
        await f.close();
      }
    }, 20_000);

    it('applies Feishu scope rotation and the company gate to result, history and cross-app dispatch', async () => {
      const received = deferred<void>();
      const release = deferred<void>();
      const provider = vi.fn<typeof fetch>(async () => {
        received.resolve();
        await release.promise;
        return Response.json({
          code: 0,
          data: { content: 'fixture-private-doc-body' },
        });
      });
      const f = await setup(provider);
      let running: ReturnType<typeof f.rpc> | undefined;
      try {
        const app = { appId: 'cli_fixture_company', revision: 1 };
        const encryption = Buffer.from(
          configuration.feishu.credentialsKey,
          'hex',
        );
        const company = seal(
          'fixture-company-secret',
          encryption,
          organizationFeishuSecretAAD(
            f.person.organizationId,
            app.appId,
            app.revision,
          ),
          true,
        );
        const credentials = encryptFeishuCredentials(
          {
            accessToken: 'fixture-feishu-token',
            refreshToken: 'fixture-rotating-token',
            accessExpiresAt: Date.now() + 60_000,
            refreshExpiresAt: Date.now() + 120_000,
            scope: feishuRuntimeScopes.join(' '),
          },
          encryption,
          f.person,
          { generation: 1, credentialRevision: 1, binding: app },
        );
        await f.db`insert into allrice_organization_oauth_apps
          (organization_id,provider,enabled,app_id,revision,encrypted_app_secret)
          values (${f.person.organizationId},'feishu',true,${app.appId},1,${f.db.json(company)})`;
        await f.db`insert into allrice_user_mcp_connections
          (organization_id,workspace_id,person_id,app_key,provider,status,connection_generation,credential_revision,
            external_account_label,oauth_app_id,oauth_app_revision,encrypted_credentials,feishu_tool_grants)
          values (${f.person.organizationId},${f.person.workspaceId},${f.person.personId},'feishu','feishu','active',
            1,1,'fixture feishu user',${app.appId},1,${f.db.json(credentials)},'{}')`;
        const pin = {
          workspaceId: f.person.workspaceId,
          employeeInstanceId: f.employee.id,
          appKey: 'feishu' as const,
          generation: 1,
          feishuAppId: app.appId,
          feishuRevision: 1,
        };
        const documentSource = { ...pin, feishuTool: 'read_document' };
        expect((await f.rpc('allrice/catalog')).result.services).toEqual([
          expect.objectContaining({ appKey: 'gmail' }),
        ]);
        expect(
          (await readMcpRuntimeDisclosure(f.db, f.person, [documentSource]))
            .size,
        ).toBe(0);
        await f.db`update allrice_user_mcp_connections set feishu_tool_grants=array['read_document']
          where person_id=${f.person.personId} and app_key='feishu'`;
        const gmailSource = {
          workspaceId: f.person.workspaceId,
          employeeInstanceId: f.employee.id,
          appKey: 'gmail' as const,
          generation: 1,
        };
        const sources = [gmailSource, documentSource];
        expect(await readMcpRuntimeDisclosure(f.db, f.person, sources)).toEqual(
          new Set(sources.map(mcpDisclosureKey)),
        );

        vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
        vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
        vi.stubEnv(
          'ALLRICE_INSTALLATION_CAPABILITIES',
          'cloudMcp,feishu,composio',
        );
        vi.stubEnv('ALLRICE_COMPOSIO_API_KEY', configuration.hosted.apiKey);
        vi.stubEnv(
          'ALLRICE_COMPOSIO_ENTITY_SECRET',
          configuration.hosted.entitySecret,
        );
        vi.stubEnv(
          'ALLRICE_COMPOSIO_AUTH_CONFIG_GMAIL',
          configuration.hosted.apps.gmail,
        );
        vi.stubEnv(
          'ALLRICE_MCP_CREDENTIALS_KEY',
          configuration.feishu.credentialsKey,
        );
        try {
          expect(
            await readMcpRuntimeDisclosure(f.db, f.person, sources),
          ).toEqual(new Set(sources.map(mcpDisclosureKey)));
          vi.stubEnv(
            'ALLRICE_COMPOSIO_AUTH_CONFIG_GMAIL',
            'fixture-gmail-rotated',
          );
          expect(
            await readMcpRuntimeDisclosure(f.db, f.person, sources),
          ).toEqual(new Set([mcpDisclosureKey(documentSource)]));
          vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp,feishu');
          expect(
            await readMcpRuntimeDisclosure(f.db, f.person, sources),
          ).toEqual(new Set([mcpDisclosureKey(documentSource)]));
        } finally {
          vi.unstubAllEnvs();
        }
        const catalogue = await f.rpc('allrice/catalog');
        expect(catalogue.result.services).toEqual(
          expect.arrayContaining([expect.objectContaining(pin)]),
        );
        expect(JSON.stringify(catalogue)).not.toContain('fixture-feishu-token');
        expect(
          (await readMcpRuntimeDisclosure(f.db, f.person, [documentSource]))
            .size,
        ).toBe(1);
        const mount = {
          ...f.mount,
          mount: { appKey: 'feishu', generation: 1 },
        } satisfies AccountMcpScope;
        const tools = await f.rpc('tools/list', {}, undefined, mount);
        expect(
          tools.result.tools.map(({ name }: { name: string }) => name),
        ).toEqual(['read_document']);
        running = f.rpc(
          'tools/call',
          { name: 'read_document', arguments: { document_id: 'fixture_doc' } },
          f.proof('read_document', 'read-after-company-gate', 'feishu'),
          mount,
        );
        await Promise.race([
          received.promise,
          running.then((result) => {
            throw Error(JSON.stringify(result));
          }),
        ]);
        expect(provider.mock.calls[0]).toEqual([
          'https://open.feishu.cn/open-apis/docx/v1/documents/fixture_doc/raw_content',
          expect.objectContaining({
            headers: { authorization: 'Bearer fixture-feishu-token' },
            redirect: 'error',
          }),
        ]);
        const reduced = encryptFeishuCredentials(
          {
            accessToken: 'fixture-calendar-token',
            refreshToken: 'fixture-calendar-refresh',
            accessExpiresAt: Date.now() + 60_000,
            refreshExpiresAt: Date.now() + 120_000,
            scope: 'calendar:calendar',
          },
          encryption,
          f.person,
          { generation: 1, credentialRevision: 2, binding: app },
        );
        await f.db`update allrice_user_mcp_connections
          set encrypted_credentials=${f.db.json(reduced)}, credential_revision=2,
            feishu_tool_grants=array['get_primary_calendar']
          where person_id=${f.person.personId} and app_key='feishu'`;
        release.resolve();
        await expect(running).resolves.toMatchObject({
          error: { code: -32001 },
        });
        expect(
          (await readMcpRuntimeDisclosure(f.db, f.person, [documentSource]))
            .size,
        ).toBe(0);
        expect(
          (
            await readMcpRuntimeDisclosure(f.db, f.person, [
              { ...pin, feishuTool: 'get_primary_calendar' },
            ])
          ).size,
        ).toBe(1);
        await f.db`update allrice_organization_oauth_apps set enabled=false
          where organization_id=${f.person.organizationId} and provider='feishu'`;
        expect(
          (await f.rpc('allrice/catalog')).result.services.map(
            (row: { appKey: string }) => row.appKey,
          ),
        ).toEqual(['gmail']);
        await expect(
          f.rpc(
            'tools/call',
            {
              name: 'send_email',
              arguments: {
                to: 'foo@example.test',
                subject: 'doc',
                body: 'derived text',
              },
            },
            {
              ...f.proof('send_email', 'stale-source'),
              sources: [documentSource],
            },
          ),
        ).resolves.toMatchObject({ error: { code: -32001 } });
        expect(provider).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await Promise.allSettled([running]);
        await f.close();
      }
    }, 20_000);

    it('binds a native Goal tool occurrence to the current recorded round', async () => {
      const provider = vi.fn<typeof fetch>(async () =>
        Response.json({ successful: true, data: { sent: true } }),
      );
      const f = await setup(provider, 'goal');
      try {
        const args = {
          to: 'foo@example.test',
          subject: 'goal',
          body: 'fixture',
        };
        const proof = f.proof('send_email', 'goal-before-pause');
        await expect(
          f.rpc('tools/call', { name: 'send_email', arguments: args }, proof),
        ).resolves.toMatchObject({ result: { content: expect.any(Array) } });
        await f.db`update allrice_d_entry_task_queue
          set input=${f.db.json({
            goal: {
              ...f.goal,
              pause: {
                scope: f.goal.rounds[0]!.scope,
                expected: { id: 'fixture-goal', revision: 1 },
              },
            },
          })} where id=${proof.taskId}`;
        await expect(
          f.invoke('send_email', 'goal-after-pause', args),
        ).resolves.toMatchObject({ error: { code: -32001 } });
        expect(provider).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    }, 20_000);

    it('uses the adopted parent Run and exact permission epoch for a subagent', async () => {
      const provider = vi.fn<typeof fetch>(async () =>
        Response.json({ successful: true, data: { messages: [] } }),
      );
      const f = await setup(provider);
      const childId = randomUUID();
      const childRun = randomUUID();
      const modelExecutionId = randomUUID();
      const modelAttemptId = randomUUID();
      try {
        const proof = f.proof('search_messages', 'subagent-call');
        const { organizationId, workspaceId, personId } = f.person;
        const employeeInstanceId = f.employee.id;
        const parent = proof.nativeSessionId;
        await f.db`insert into allrice_d_entry_employee_sessions
          (vm_id, native_session_id, organization_id, workspace_id, person_id,
            employee_instance_id, thread_id, native_workspace_id, cwd, preset_id,
            parent_native_session_id)
          select vm_id, ${childId}, organization_id, workspace_id, person_id,
            employee_instance_id, thread_id, native_workspace_id, cwd, preset_id, native_session_id
          from allrice_d_entry_employee_sessions where vm_id=${f.host.vmId} and native_session_id=${parent}`;
        await f.db`insert into allrice_runs (id, organization_id, workspace_id, owner_id, state, execution_spec)
          values (${childRun}, ${organizationId}, ${workspaceId}, ${personId}, 'running',
            ${f.db.json({ rootSessionId: parent, employeeInstanceId, vmId: f.host.vmId })})`;
        const employee = {
          session: { ...f.root, employeeInstanceId },
          rootNativeSessionId: parent,
        };
        await f.db`insert into allrice_d_entry_business_run_origins (run_id, origin)
          values (${proof.taskId}, ${f.db.json({ employee, source: { kind: 'human' } })}),
            (${childRun}, ${f.db.json({
              employee: {
                ...employee,
                session: { ...employee.session, nativeSessionId: childId },
              },
              source: {
                kind: 'child',
                parentSessionId: parent,
                parentRunId: proof.taskId,
                inheritedRequestIds: [proof.taskId],
              },
            })})`;
        await f.db`insert into allrice_run_events
          (id, organization_id, workspace_id, run_id, sequence, event_type, payload)
          values (${modelExecutionId}, ${organizationId}, ${workspaceId}, ${childRun}, 1, 'step.started',
            ${f.db.json({
              source: 'dsh-native-attempt',
              kind: 'assistant',
              sessionId: childId,
              parentSessionId: parent,
              vmInstanceId: f.host.instanceId,
              nativeInstanceId: f.jobId,
              leaseEpoch: f.host.leaseEpoch,
              turn: 1,
              cursor: 7,
              attemptId: modelAttemptId,
            })})`;
        const epoch = await f.db.begin((tx) =>
          readSubagentPluginGrant(tx, { ...f.person, employeeInstanceId }),
        );
        if (!epoch) throw Error('Fixture subagent grant missing');
        const child = {
          ...proof,
          nativeSessionId: childId,
          parentNativeSessionId: parent,
          depth: 1,
          modelExecutionId,
          modelAttemptId,
          subagentEpoch: epoch,
        };
        const mount = { ...f.mount, id: childId };
        const args = {
          name: 'search_messages',
          arguments: { query: 'fixture' },
        };
        await expect(
          f.rpc(
            'tools/call',
            args,
            { ...child, subagentEpoch: randomUUID() },
            mount,
          ),
        ).resolves.toMatchObject({ error: { code: -32001 } });
        await expect(
          f.rpc('tools/call', args, child, mount),
        ).resolves.toMatchObject({ result: { content: expect.any(Array) } });
        expect(provider).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    }, 20_000);

    it('rejects an exact tool occurrence when an A2 freeze commits before dispatch', async () => {
      const provider = vi.fn<typeof fetch>();
      const f = await setup(provider);
      try {
        const proof = f.proof('send_email', 'frozen-call');
        await f.db`insert into allrice_d_entry_a2_revocation_freezes
          (organization_id, scope_kind, workspace_id, subject_id, cutoff, retry_until)
          values (${f.person.organizationId},'instance',${f.person.workspaceId},
            ${f.employee.id},1,clock_timestamp() + interval '1 minute')`;
        await expect(
          f.invoke('send_email', proof.callId, {
            to: 'foo@example.test',
            subject: 'status',
            body: 'fixture',
          }),
        ).resolves.toMatchObject({ error: { data: { notDispatched: true } } });
        expect(provider).not.toHaveBeenCalled();
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toBeNull();
      } finally {
        await f.close();
      }
    }, 20_000);

    it('fails the MCP lock attempt with NOWAIT while employee archival holds its row', async () => {
      const provider = vi.fn<typeof fetch>();
      const f = await setup(provider);
      const locked = deferred<void>();
      const release = deferred<void>();
      const archive = f.db.begin(async (tx) => {
        await tx`update allrice_employee_instances set archived_at=clock_timestamp()
          where id=${f.employee.id}`;
        locked.resolve();
        await release.promise;
      });
      try {
        await Promise.race([
          locked.promise,
          archive.then(() => {
            throw Error('Fixture archival finished before the write gate');
          }),
        ]);
        // A blocking lock would hit statement_timeout (57014) before archival can release.
        await expect(
          f.db.begin(async (tx) => {
            await tx`set local lock_timeout='0';`;
            await tx`set local statement_timeout='1500ms';`;
            await lockMcpRuntimeConnections(
              tx,
              f.person,
              [f.employee.id],
              ['gmail'],
              true,
            );
          }),
        ).rejects.toMatchObject({ code: '55P03' });
        release.resolve();
        await archive;
        await expect(
          f.invoke('send_email', 'archived', {
            to: 'foo@example.test',
            subject: 'status',
            body: 'fixture',
          }),
        ).resolves.toEqual({ rejected: 403 });
        expect(provider).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await Promise.allSettled([archive]);
        await f.close();
      }
    }, 20_000);

    async function registerOrphanedDispatch(
      f: Awaited<ReturnType<typeof setup>>,
      proof: AccountMcpCall,
      args: object,
      separateWrite?: string,
    ) {
      const id = accountMcpOperationId(proof);
      const hostStore = database.createDEntryAccountHostStore(f.db);
      await expect(
        hostStore.withWriter(f.host, async ({ tx }) => {
          const root = await database.readDEntryEmployeeSessionRoot(tx, f.root);
          if (!root) throw Error('Missing fixture root');
          await lockMcpRuntimeConnections(
            tx,
            f.person,
            [f.employee.id],
            ['gmail'],
            true,
          );
          const claim = await claimMcpRuntimeOperation(
            tx,
            { ...f.person, appKey: 'gmail' },
            {
              id,
              employeeInstanceId: f.employee.id,
              nativeSessionId: proof.nativeSessionId,
              taskId: proof.taskId,
              tool: proof.name,
              generation: 1,
              argumentsDigest: mcpArgumentsDigest(args),
            },
          );
          await database.recordDEntryA2Write(
            tx,
            f.host,
            f.jobId,
            root.binding,
            id,
          );
          if (separateWrite)
            await database.recordDEntryA2Write(
              tx,
              f.host,
              f.jobId,
              root.binding,
              separateWrite,
            );
          return claim;
        }),
      ).resolves.toEqual({ claimed: true, id });
      return id;
    }

    it('lets an orphaned MCP dispatch age out of the queue while a separate A2 write still blocks terminal', async () => {
      const provider = vi.fn<typeof fetch>(async () =>
        Response.json({ successful: true, data: { sent: true } }),
      );
      const f = await setup(provider);
      try {
        const args = {
          to: 'foo@example.test',
          subject: 'status',
          body: 'fixture',
        };
        const proof = f.proof('send_email', 'lost-worker');
        const otherWrite = randomUUID();
        const hostStore = database.createDEntryAccountHostStore(f.db);
        const queue = database.createDEntryTaskQueue(f.db, hostStore, {
          requireCutover: true,
        });
        const id = await registerOrphanedDispatch(f, proof, args, otherWrite);
        const unsettled = () =>
          f.db.begin('read only', (tx) =>
            database.hasUnsettledDEntryRootEffects(tx, f.root),
          );
        await expect(unsettled()).resolves.toBe(true);
        await expect(hostStore.hasUnfinishedWrites(f.host)).resolves.toBe(true);
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toBeNull();
        await expect(
          acknowledgeMcpRuntimeReceipt(f.context, 'gmail', id, f.db),
        ).resolves.toMatchObject({ outcome: 'dispatching' });

        await f.db`update allrice_user_mcp_operation_receipts
          set created_at=clock_timestamp()-interval '61 seconds' where id=${id}`;
        await expect(unsettled()).resolves.toBe(false);
        await f.db.begin('read only', async (tx) => {
          for (const lookup of [null, id])
            await expect(
              readMcpRuntimeReceipt(f.context, 'gmail', lookup, tx),
            ).resolves.toMatchObject({ id, outcome: 'unknown' });
        });
        const blocked = await f.invoke('send_email', 'blocked', args);
        expect(blocked.result?._meta?.[accountMcpResultKey]?.unknown).toBe(id);
        expect(provider).not.toHaveBeenCalled();
        const [original] =
          await f.db`select outcome from allrice_user_mcp_operation_receipts where id=${id}`;
        expect(original?.outcome).toBe('dispatching');
        const locked = deferred<void>();
        const release = deferred<void>();
        const holdConnection = f.db.begin(async (tx) => {
          await tx`select app_key from allrice_user_mcp_connections
            where organization_id=${f.person.organizationId} and workspace_id=${f.person.workspaceId}
              and person_id=${f.person.personId} and app_key='gmail' for no key update`;
          locked.resolve();
          await release.promise;
        });
        let expiredPortal: Promise<unknown> | undefined;
        try {
          await Promise.race([
            locked.promise,
            holdConnection.then(() => {
              throw Error(
                'Fixture released the connection before acknowledgement started',
              );
            }),
          ]);
          expiredPortal = expect(
            acknowledgeMcpRuntimeReceipt(f.context, 'gmail', id, f.db, {
              portalExpiresAt: Date.now() + 200,
            }),
          ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
          await f.db`select pg_sleep(0.23)`;
        } finally {
          release.resolve();
          await holdConnection;
          await expiredPortal;
        }
        await expect(unsettled()).resolves.toBe(false);
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toMatchObject({ id, outcome: 'unknown' });
        const [running] = await queue.readActiveAttempts(f.host);
        expect(running?.id).toBe(f.taskId);
        const terminal = () =>
          queue.terminal(f.host, running!, 'succeeded', 'native-terminal');
        await expect(terminal()).resolves.toBe(false);
        await expect(hostStore.hasUnfinishedWrites(f.host)).resolves.toBe(true);
        await f.db.begin((tx) =>
          database.finishDEntryA2Write(
            tx,
            f.host,
            f.jobId,
            proof.nativeSessionId,
            otherWrite,
          ),
        );
        await expect(terminal()).resolves.toBe(true);
        await expect(
          database.hasUnfinishedDEntryA2Writes(f.host, f.db),
        ).resolves.toBe(false);
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', id, f.db),
        ).resolves.toMatchObject({
          outcome: 'unknown',
          acknowledged_at: null,
        });
        await registerOrphanedDispatch(
          f,
          {
            ...f.proof('send_email', 'after-expired-dispatch'),
            taskId: randomUUID(),
          },
          args,
        );
        await expect(
          acknowledgeMcpRuntimeReceipt(f.context, 'gmail', id, f.db),
        ).resolves.toMatchObject({ outcome: 'user_checked' });
        await expect(unsettled()).resolves.toBe(false);
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toBeNull();
        expect(provider).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    }, 20_000);

    it.each([
      ['member', 'expired dispatch'],
      ['instance', 'settled unknown'],
    ] as const)(
      'releases %s revocation and VM write gates after an MCP %s without a physical close',
      async (kind, outcome) => {
        const f = await setup(vi.fn<typeof fetch>());
        const { db } = f;
        try {
          const id = await registerOrphanedDispatch(
            f,
            f.proof('send_email', 'lost-revocation-write'),
            { to: 'foo@example.test', subject: 'fixture', body: 'test' },
          );
          const store = database.createDEntryAccountHostStore(db);
          const scope: database.DEntryA2RevocationScope =
            kind === 'member'
              ? { kind, ...f.person }
              : { kind, ...f.person, employeeInstanceId: f.employee.id };
          const predecessor = () =>
            store.withWriter(f.host, ({ tx }) =>
              database.readDEntryUpgradePredecessor(tx, f.host, {
                generation: f.host.generation,
                jobId: f.jobId,
              }),
            );
          await expect(store.hasUnfinishedWrites(f.host)).resolves.toBe(true);
          await expect(predecessor()).resolves.toMatchObject({
            writeBlocker: 'active',
          });

          const mutation = database.withDEntryA2RevocationDrain(
            (run) => db.begin(run),
            async (tx) => {
              await database.requireDEntryA2RevocationDrain(tx, scope);
              if (kind === 'member')
                await tx`update allrice_memberships set active=false where id=${f.membershipId}`;
              else
                await tx`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.employee.id}`;
            },
          );
          try {
            await vi.waitFor(async () => {
              expect(
                await db`select cutoff from allrice_d_entry_a2_revocation_freezes
                where organization_id=${f.person.organizationId} and scope_kind=${kind}`,
              ).toHaveLength(1);
            });
            // An abandoned freeze cannot fall through while dispatch is live.
            await db`update allrice_d_entry_a2_revocation_freezes set retry_until=statement_timestamp()-interval '1 second'
              where organization_id=${f.person.organizationId} and scope_kind=${kind}`;
            await expect(
              database.hasDEntryAccountSourcesA2Freeze(db, f.person, [
                f.employee.id,
              ]),
            ).resolves.toBe(true);

            if (outcome === 'expired dispatch')
              await db`update allrice_user_mcp_operation_receipts
                set created_at=statement_timestamp()-interval '61 seconds' where id=${id}`;
            else
              await settleMcpRuntimeOperation(
                db,
                { ...f.person, appKey: 'gmail' },
                id,
                'unknown',
                null,
              );

            await expect(mutation).resolves.toBeUndefined();
          } finally {
            await Promise.allSettled([mutation]);
          }
          if (kind === 'member')
            expect(
              await db`select active from allrice_memberships where id=${f.membershipId}`,
            ).toEqual([{ active: false }]);
          else
            expect(
              await db`select archived_at is not null as archived from allrice_employee_instances where id=${f.employee.id}`,
            ).toEqual([{ archived: true }]);
          await expect(store.hasUnfinishedWrites(f.host)).resolves.toBe(false);
          await expect(predecessor()).resolves.toMatchObject({
            writeBlocker: null,
          });
          await expect(
            database.hasDEntryAccountSourcesA2Freeze(db, f.person, [
              f.employee.id,
            ]),
          ).resolves.toBe(false);
          expect(
            await db`select finished_at from allrice_d_entry_a2_write_operations where operation_id=${id}`,
          ).toEqual([{ finished_at: null }]);
        } finally {
          await f.close();
        }
      },
      20_000,
    );

    it.each(['succeeded', 'rejected'] as const)(
      'settles a native terminal after an MCP %s receipt commits before A2 close',
      async (outcome) => {
        const provider = vi.fn<typeof fetch>();
        const f = await setup(provider);
        try {
          const id = await registerOrphanedDispatch(
            f,
            f.proof('send_email', 'lost-a2-close'),
            { to: 'foo@example.test', subject: 'fixture', body: 'test' },
          );
          const queue = database.createDEntryTaskQueue(
            f.db,
            database.createDEntryAccountHostStore(f.db),
            { requireCutover: true },
          );
          const [running] = await queue.readActiveAttempts(f.host);
          expect(running?.id).toBe(f.taskId);
          const terminal = () =>
            queue.terminal(f.host, running!, 'succeeded', 'native-terminal');
          await expect(terminal()).resolves.toBe(false);
          await settleMcpRuntimeOperation(
            f.db,
            { ...f.person, appKey: 'gmail' },
            id,
            outcome,
            null,
          );
          await f.db`update allrice_user_mcp_operation_receipts
            set native_session_id=${randomUUID()} where id=${id}`;
          await expect(terminal()).resolves.toBe(false);
          await f.db`update allrice_user_mcp_operation_receipts
            set native_session_id=${f.root.nativeSessionId} where id=${id}`;
          await expect(terminal()).resolves.toBe(true);
          await expect(
            database.hasUnfinishedDEntryA2Writes(f.host, f.db),
          ).resolves.toBe(false);
          expect(provider).not.toHaveBeenCalled();
        } finally {
          await f.close();
        }
      },
      20_000,
    );

    it.each(['natural', 'pause'] as const)(
      'settles a %s Goal with an unknown MCP receipt and keeps unrelated A2 writes fenced',
      async (disposition) => {
        const provider = vi.fn<typeof fetch>();
        const f = await setup(provider, 'goal');
        try {
          const otherWrite = randomUUID();
          const proof = f.proof('send_email', 'lost-goal-write');
          const id = await registerOrphanedDispatch(
            f,
            proof,
            { to: 'foo@example.test', subject: 'fixture', body: 'test' },
            otherWrite,
          );
          const queue = database.createDEntryTaskQueue(
            f.db,
            database.createDEntryAccountHostStore(f.db),
            { requireCutover: true },
          );
          const [activation] = await queue.listGoalActivations(f.host);
          if (!activation) throw Error('Missing fixture Goal activation');
          const first = f.goal.rounds[0]!;
          const pause =
            disposition === 'pause'
              ? { expected: { id: first.goalId, revision: first.revision } }
              : undefined;
          await expect(
            queue.fenceGoalClose(f.host, activation, pause),
          ).resolves.toBe(true);
          const close: DEntryGoalCloseReceipt = {
            scope: activation.scope,
            mutation: f.goal.mutation,
            acceptance: { kind: 'accepted', receipts: [first] },
            join: { receiptId: randomUUID(), joined: true },
            ...(disposition === 'natural' && {
              completion: {
                goalId: first.goalId,
                revision: first.revision + 1,
                nativeTurn: first.nativeTurn,
              },
            }),
          };
          await expect(
            queue.settleGoal(f.host, activation, close, disposition),
          ).resolves.toBe('pending');
          await settleMcpRuntimeOperation(
            f.db,
            { ...f.person, appKey: 'gmail' },
            id,
            'unknown',
            null,
          );
          await expect(queue.settleRetiredGoals(f.host, hold())).resolves.toBe(
            0,
          );
          await f.db.begin((tx) =>
            database.finishDEntryA2Write(
              tx,
              f.host,
              f.jobId,
              proof.nativeSessionId,
              otherWrite,
            ),
          );
          if (disposition === 'natural') {
            await expect(
              queue.settleGoal(f.host, activation, close, disposition),
            ).resolves.toBe('settled');
          } else {
            await expect(
              queue.settleRetiredGoals(f.host, hold()),
            ).resolves.toBe(1);
          }
          await expect(queue.readHostActivity(f.host)).resolves.toEqual({
            active: 0,
            queued: 0,
            uncertain: 0,
          });
          await expect(
            readMcpRuntimeReceipt(f.context, 'gmail', id, f.db),
          ).resolves.toMatchObject({
            outcome: 'unknown',
            acknowledged_at: null,
          });
          await expect(
            database.hasUnfinishedDEntryA2Writes(f.host, f.db),
          ).resolves.toBe(false);
          expect(provider).not.toHaveBeenCalled();
        } finally {
          await f.close();
        }
      },
      20_000,
    );

    it('admits another write after a lost success and confirms the original receipt after task terminal', async () => {
      const provider = vi.fn<typeof fetch>(async () =>
        Response.json({ successful: true, data: { sent: true } }),
      );
      const f = await setup(provider, 'prompt', 'lost-return');
      try {
        const args = {
          to: 'foo@example.test',
          subject: 'status',
          body: 'fixture',
        };
        const exact = {
          ...f.proof('send_email', 'lost-return'),
          argumentsDigest: mcpArgumentsDigest(args),
        };
        const receipt = accountMcpOperationId(exact);
        await expect(
          f.invoke('send_email', 'lost-return', args),
        ).rejects.toThrow();
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toBeNull();
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', receipt, f.db),
        ).resolves.toMatchObject({ id: receipt, outcome: 'succeeded' });
        const next = await f.invoke('send_email', 'new-call', args);
        const nextReceipt = accountMcpOperationId(
          f.proof('send_email', 'new-call'),
        );
        expect(next.result).toMatchObject({
          _meta: { [accountMcpResultKey]: { acknowledgement: nextReceipt } },
        });
        const text = JSON.stringify(next.result?.content);
        expect(text).toContain('sent');
        expect(text).not.toContain(nextReceipt);
        expect(text).not.toContain('/receipts/');
        expect(provider).toHaveBeenCalledTimes(2);
        await f.db`update allrice_d_entry_task_queue set state='succeeded',
          claim_id=null, claim_instance_id=null, claim_epoch=null, claim_generation=null
          where id=${exact.taskId}`;
        await f.db`update allrice_runs set state='succeeded' where id=${exact.taskId}`;
        for (let repeat = 0; repeat < 2; repeat++)
          await expect(
            f.rpc('allrice/ack', { name: 'send_email' }, exact),
          ).resolves.toMatchObject({ result: {} });
        const [row] =
          await f.db`select acknowledged_at from allrice_user_mcp_operation_receipts
          where id=${receipt}`;
        expect(row?.acknowledged_at).toBeInstanceOf(Date);
      } finally {
        await f.close();
      }
    }, 20_000);

    it('keeps the successful result when the A2 close fails after publication', async () => {
      const provider = vi.fn<typeof fetch>(async () =>
        Response.json({ successful: true, error: '', data: { sent: true } }),
      );
      const f = await setup(provider);
      const close = vi
        .spyOn(database, 'finishDEntryA2Write')
        .mockRejectedValue(
          Object.assign(new Error('fixture lock timeout'), { code: '55P03' }),
        );
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const callId = 'failed-a2-close';
        const proof = f.proof('send_email', callId);
        const id = accountMcpOperationId(proof);
        const response = await f.invoke('send_email', callId, {
          to: 'foo@example.test',
          subject: 'fixture',
          body: 'test',
        });
        expect(response.result).toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('sent') }],
          _meta: { [accountMcpResultKey]: { acknowledgement: id } },
        });
        await vi.waitFor(() => {
          expect(warning).toHaveBeenCalledWith(
            '[mcp-services] write registration close failed',
          );
        });
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', id, f.db),
        ).resolves.toMatchObject({ outcome: 'succeeded' });
        expect(
          await f.db`select finished_at from allrice_d_entry_a2_write_operations where operation_id=${id}`,
        ).toEqual([{ finished_at: null }]);
        await expect(
          database.hasUnfinishedDEntryA2Writes(f.host, f.db),
        ).resolves.toBe(false);
        expect(provider).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalled();
      } finally {
        close.mockRestore();
        warning.mockRestore();
        await f.close();
      }
    }, 20_000);

    it('blocks other writes to the same app while a provider dispatch is in flight', async () => {
      const entered = deferred<void>();
      const release = deferred<void>();
      const provider = vi.fn<typeof fetch>(async () => {
        entered.resolve();
        await release.promise;
        return Response.json({ successful: true, data: { sent: true } });
      });
      const f = await setup(provider);
      const args = {
        to: 'foo@example.test',
        subject: 'status',
        body: 'fixture',
      };
      const first = f.invoke('send_email', 'concurrent-a', args);
      try {
        await Promise.race([
          entered.promise,
          first.then((reply) => {
            throw Error(JSON.stringify(reply));
          }),
        ]);
        const second = await f.invoke('send_email', 'concurrent-b', args);
        expect(second.result).toMatchObject({
          isError: true,
          content: [
            { type: 'text', text: '对应应用正在处理上一项操作，请等待结果。' },
          ],
          _meta: { [accountMcpResultKey]: { notDispatched: true } },
        });
        const secondTask = randomUUID();
        const wouldDispatch = randomUUID();
        const claimFromOtherTask = () =>
          f.db.begin(async (tx) => {
            await lockMcpRuntimeConnections(
              tx,
              f.person,
              [f.employee.id],
              ['gmail'],
              true,
            );
            return claimMcpRuntimeOperation(
              tx,
              { ...f.person, appKey: 'gmail' },
              {
                id: wouldDispatch,
                taskId: secondTask,
                nativeSessionId: f.root.nativeSessionId,
                employeeInstanceId: f.employee.id,
                generation: 1,
                tool: 'mcp__gmail__send_email',
                argumentsDigest: mcpArgumentsDigest(args),
              },
            );
          });
        await expect(claimFromOtherTask()).resolves.toMatchObject({
          claimed: false,
          receipt: { outcome: 'dispatching' },
        });
        const otherUnknown = randomUUID();
        await f.db`insert into allrice_user_mcp_operation_receipts
          (id,organization_id,workspace_id,person_id,app_key,employee_instance_id,native_session_id,
           task_id,tool,connection_generation,arguments_digest,outcome,created_at)
          select ${otherUnknown},organization_id,workspace_id,person_id,app_key,employee_instance_id,native_session_id,
            ${secondTask},tool,connection_generation,arguments_digest,'unknown',statement_timestamp()-interval '61 seconds'
          from allrice_user_mcp_operation_receipts where id=${accountMcpOperationId(f.proof('send_email', 'concurrent-a'))}`;
        await expect(claimFromOtherTask()).resolves.toMatchObject({
          claimed: false,
          receipt: { id: otherUnknown, outcome: 'unknown' },
        });
        expect(provider).toHaveBeenCalledOnce();
        release.resolve();
        await expect(first).resolves.toMatchObject({
          result: { content: expect.any(Array) },
        });
        await expect(
          f.invoke('send_email', 'concurrent-b', args),
        ).resolves.toMatchObject({
          result: { content: expect.any(Array) },
        });
        expect(provider).toHaveBeenCalledTimes(2);
        for (const callId of ['concurrent-a', 'concurrent-b'])
          await expect(
            readMcpRuntimeReceipt(
              f.context,
              'gmail',
              accountMcpOperationId(f.proof('send_email', callId)),
              f.db,
            ),
          ).resolves.toMatchObject({ outcome: 'succeeded' });
        await expect(
          readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
        ).resolves.toMatchObject({
          id: otherUnknown,
          outcome: 'unknown',
          acknowledged_at: null,
        });
      } finally {
        release.resolve();
        await Promise.allSettled([first]);
        await f.close();
      }
    }, 20_000);

    async function seedHistoricalMcpReceipts(
      f: Awaited<ReturnType<typeof setup>>,
      count: number,
    ) {
      await f.db`insert into allrice_user_mcp_operation_receipts
        (id,organization_id,workspace_id,person_id,app_key,employee_instance_id,
          native_session_id,task_id,tool,connection_generation,arguments_digest,outcome,created_at)
        select gen_random_uuid(),${f.person.organizationId},${f.person.workspaceId},${f.person.personId},
          'gmail',${f.employee.id},${f.root.nativeSessionId},gen_random_uuid(),
          'mcp__gmail__send_email',1,${mcpArgumentsDigest({})},'unknown',
          statement_timestamp()-interval '10 minutes'
        from generate_series(1,${count}::integer)`;
    }

    function claimGmailProbe(
      f: Awaited<ReturnType<typeof setup>>,
      id: string,
      taskId: string,
    ) {
      return f.db.begin(async (tx) => {
        await lockMcpRuntimeConnections(
          tx,
          f.person,
          [f.employee.id],
          ['gmail'],
          true,
        );
        return claimMcpRuntimeOperation(
          tx,
          { ...f.person, appKey: 'gmail' },
          {
            id,
            taskId,
            nativeSessionId: f.root.nativeSessionId,
            employeeInstanceId: f.employee.id,
            generation: 1,
            tool: 'mcp__gmail__send_email',
            argumentsDigest: mcpArgumentsDigest({}),
          },
        );
      });
    }

    it('uses one connection and three receipt statements independent of older unknown receipts', async () => {
      const f = await setup(vi.fn<typeof fetch>());
      const { db } = f;
      const originalDebug = db.options.debug;
      const scope = { ...f.person, appKey: 'gmail' as const };
      try {
        let previous = 0;
        const samples = [];
        for (const size of [0, 1, 8, 50, 600]) {
          await seedHistoricalMcpReceipts(f, size - previous);
          previous = size;
          const connections = new Set<number>();
          let queries = 0;
          db.options.debug = (connection, query) => {
            connections.add(connection);
            if (/allrice_user_mcp_operation_receipts/i.test(query)) queries++;
          };
          const id = randomUUID();
          const start = performance.now();
          try {
            await expect(claimGmailProbe(f, id, f.taskId)).resolves.toEqual({
              claimed: true,
              id,
            });
          } finally {
            db.options.debug = originalDebug;
          }
          expect(connections.size).toBe(1);
          expect(queries).toBe(3);
          samples.push({ size, queries, elapsedMs: performance.now() - start });
          await settleMcpRuntimeOperation(db, scope, id, 'rejected', null);
        }
        console.info('[mcp-services] PostgreSQL receipt claim budget', samples);
      } finally {
        await f.close();
      }
    }, 20_000);

    it('bounds recent dispatch index work with 600 older unknown receipts', async () => {
      // A separate subject keeps dead index entries from the write-count
      // workload out of this fixture's single-recent-dispatch sample.
      const f = await setup(vi.fn<typeof fetch>());
      const { db } = f;
      const originalDebug = db.options.debug;
      type Statement = {
        query: string;
        parameters: NonNullable<Parameters<typeof db.unsafe>[1]>;
      };
      type PlanNode = {
        'Node Type': string;
        'Index Name'?: string;
        'Index Cond'?: string;
        'Relation Name'?: string;
        'Actual Rows': number;
        'Actual Loops': number;
        'Rows Removed by Filter'?: number;
        'Heap Fetches'?: number;
        'Exact Heap Blocks'?: number;
        'Lossy Heap Blocks'?: number;
        Plans?: PlanNode[];
      };
      function planNodes(node: PlanNode): PlanNode[] {
        return [node, ...(node.Plans ?? []).flatMap(planNodes)];
      }
      async function explain(statement: Statement) {
        const [row] = await db.unsafe<{ 'QUERY PLAN': [{ Plan: PlanNode }] }[]>(
          'explain (analyze, buffers, format json) ' + statement.query,
          statement.parameters,
        );
        return planNodes(row!['QUERY PLAN'][0].Plan).filter(
          (node) =>
            node['Relation Name'] === 'allrice_user_mcp_operation_receipts' ||
            node['Index Name']?.startsWith('allrice_user_mcp_receipts_'),
        );
      }
      function assertRecentDispatchIndex(nodes: PlanNode[]) {
        const range = nodes.find(
          (node) =>
            node['Index Name'] === 'allrice_user_mcp_receipts_unresolved',
        );
        expect(range?.['Index Cond']).toMatch(
          /created_at[^\n]*statement_timestamp/,
        );
        expect(range!['Actual Rows'] * range!['Actual Loops']).toBe(1);
        expect(nodes.some((node) => node['Node Type'] === 'Seq Scan')).toBe(
          false,
        );
        for (const node of nodes) {
          expect(node['Lossy Heap Blocks'] ?? 0).toBe(0);
          expect(node['Exact Heap Blocks'] ?? 0).toBeLessThanOrEqual(1);
          expect(node['Heap Fetches'] ?? 0).toBeLessThanOrEqual(1);
          expect(node['Rows Removed by Filter'] ?? 0).toBeLessThanOrEqual(1);
        }
      }
      try {
        await seedHistoricalMcpReceipts(f, 600);
        const inFlight = await registerOrphanedDispatch(
          f,
          f.proof('send_email', 'plan-recent'),
          {},
        );
        await db`analyze allrice_user_mcp_operation_receipts`;
        let claimStatement: Statement | undefined;
        let rootStatement: Statement | undefined;
        db.options.debug = (_connection, query, parameters) => {
          if (query.includes('pending order by priority'))
            claimStatement = { query, parameters };
          if (query.includes('with recent_mcp_dispatches'))
            rootStatement = { query, parameters };
        };
        try {
          await expect(
            claimGmailProbe(f, randomUUID(), randomUUID()),
          ).resolves.toMatchObject({
            claimed: false,
            receipt: { id: inFlight, outcome: 'dispatching' },
          });
          await expect(
            db.begin('read only', (tx) =>
              database.hasUnsettledDEntryRootEffects(tx, f.root),
            ),
          ).resolves.toBe(true);
        } finally {
          db.options.debug = originalDebug;
        }
        if (!claimStatement) throw Error('Missing receipt admission statement');
        if (!rootStatement) throw Error('Missing root effects statement');
        const claimPlan = await explain(claimStatement);
        console.info(
          '[mcp-services] receipt admission against 600 historical rows',
          JSON.stringify(claimPlan),
        );
        assertRecentDispatchIndex(claimPlan);
        expect(claimPlan.map((node) => node['Index Name'])).toContain(
          'allrice_user_mcp_receipts_task_pending',
        );

        const rootPlan = await explain(rootStatement);
        console.info(
          '[mcp-services] root effects against 600 historical receipts',
          JSON.stringify(rootPlan),
        );
        assertRecentDispatchIndex(rootPlan);
      } finally {
        await f.close();
      }
    }, 20_000);

    it('settles explicit provider refusals without leaking details or blocking subsequent writes', async () => {
      const provider = vi.fn<typeof fetch>();
      provider
        .mockResolvedValueOnce(
          Response.json(
            {
              error: {
                message: 'private supplier validation',
                code: 3702,
                status: 400,
                errors: [{ field: 'fixture_private_field' }],
              },
            },
            { status: 400 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json(
            {
              error: {
                message: 'private supplier account',
                code: 1800,
                slug: 'fixture_tool_not_found',
                status: 404,
              },
            },
            { status: 404 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json({ successful: true, error: '', data: { sent: true } }),
        );
      const f = await setup(provider);
      try {
        const args = {
          to: 'foo@example.test',
          subject: 'status',
          body: 'fixed message',
        };
        for (const callId of ['invalid-parameters', 'missing-tool']) {
          const result = await f.invoke('send_email', callId, args);
          expect(result.result).toMatchObject({ isError: true });
          expect(
            result.result?._meta?.[accountMcpResultKey]?.notDispatched,
          ).toBe(true);
          expect(JSON.stringify(result)).not.toContain('private supplier');
          await expect(
            readMcpRuntimeReceipt(
              f.context,
              'gmail',
              accountMcpOperationId(f.proof('send_email', callId)),
              f.db,
            ),
          ).resolves.toMatchObject({ outcome: 'rejected' });
          await expect(
            f.invoke('send_email', callId, args),
          ).resolves.toMatchObject({
            result: {
              isError: true,
              _meta: { [accountMcpResultKey]: { notDispatched: true } },
            },
          });
        }
        await expect(
          f.invoke('send_email', 'corrected', args),
        ).resolves.toMatchObject({
          result: { content: expect.any(Array) },
        });
        await expect(
          readMcpRuntimeReceipt(
            f.context,
            'gmail',
            accountMcpOperationId(f.proof('send_email', 'corrected')),
            f.db,
          ),
        ).resolves.toMatchObject({ outcome: 'succeeded' });
        expect(provider).toHaveBeenCalledTimes(3);
      } finally {
        await f.close();
      }
    }, 20_000);

    it.each([
      'transport',
      'execution',
      'contradictory rejection',
      'contradictory success',
    ] as const)(
      'blocks same-turn replay after %s failure and dispatches the next user turn with the original receipt still unknown',
      async (failure) => {
        const provider = vi.fn<typeof fetch>(async () =>
          Response.json({ successful: true, data: { sent: true } }),
        );
        provider.mockImplementationOnce(async () => {
          if (failure === 'contradictory success')
            return Response.json({
              successful: true,
              data: { sent: true },
              error: { code: 'fixture_downstream_failed' },
            });
          if (failure === 'execution')
            return Response.json({
              successful: false,
              error: 'private supplier validation',
              log_id: null,
            });
          if (failure === 'contradictory rejection')
            return Response.json(
              {
                error: {
                  message: 'private supplier validation',
                  code: 3702,
                  slug: 'ValidationError',
                  status: 400,
                },
                log_id: 'fixture-dispatched',
                data: { sent: true },
              },
              { status: 400 },
            );
          throw Error('fixture downstream connection lost after sending');
        });
        const f = await setup(provider);
        try {
          const args = {
            to: 'foo@example.test',
            subject: 'status',
            body: 'fixed message',
          };
          const returned = await f.invoke('send_email', 'initial', args);
          const receiptId = accountMcpOperationId(
            f.proof('send_email', 'initial'),
          );
          expect(returned.result?._meta?.[accountMcpResultKey]).toEqual({
            unknown: receiptId,
          });
          expect(returned.result?.content).toEqual([
            { type: 'text', text: accountMcpUnknownOutcomeMessage },
          ]);
          for (const callId of ['initial', 'new-call']) {
            const repeat = await f.invoke('send_email', callId, args);
            expect(repeat.result?._meta?.[accountMcpResultKey]).toEqual({
              unknown: receiptId,
            });
          }
          expect(provider).toHaveBeenCalledOnce();
          await expect(
            readMcpRuntimeReceipt(f.context, 'gmail', null, f.db),
          ).resolves.toMatchObject({ id: receiptId, outcome: 'unknown' });
          const original = () =>
            readMcpRuntimeReceipt(f.context, 'gmail', receiptId, f.db);
          await expect(original()).resolves.toMatchObject({
            outcome: 'unknown',
            acknowledged_at: null,
          });
          const other = {
            ...f.context,
            actor: { type: 'user' as const, id: randomUUID() },
          };
          expect(
            await readMcpRuntimeReceipt(other, 'gmail', receiptId, f.db),
          ).toBeNull();
          const queue = database.createDEntryTaskQueue(
            f.db,
            database.createDEntryAccountHostStore(f.db),
            { requireCutover: true },
          );
          const requestId = randomUUID();
          const next = await queue.enqueuePrompt(
            f.context,
            f.root,
            {
              requestId,
              input: {
                request: {
                  requestId,
                  sessionId: f.root.nativeSessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: '后续任务' }],
                  clientTimeZone: 'Asia/Shanghai',
                },
              },
            },
            hold(),
          );
          const [active] = await queue.readActiveAttempts(f.host);
          expect(active?.id).toBe(f.taskId);
          await expect(queue.reserve(f.host)).resolves.toBeNull();

          await expect(
            queue.terminal(f.host, active!, 'succeeded', 'native-terminal'),
          ).resolves.toBe(true);
          const reserved = await queue.reserve(f.host);
          expect(reserved).toMatchObject({ id: next.id, state: 'reserved' });
          const armed = await queue.arm(f.host, reserved!, 'dispatch');
          const messageId = randomUUID();
          await expect(
            queue.accepted(f.host, armed!, {
              messageId,
              receiptId: messageId,
              cursor: 15,
            }),
          ).resolves.toBe(true);
          const proof = {
            ...f.proof('send_email', 'next-user-turn'),
            taskId: next.id,
            claimId: reserved!.claimId,
            nativeAttemptId: armed!.attempt!.attemptId,
            modelExecutionId: randomUUID(),
            modelAttemptId: randomUUID(),
            turn: 2,
            stepSequence: 17,
            modelCursor: 17,
            assistantSequence: 18,
            sequence: 20,
          };
          await f.recordModelAttempt(next.id, proof);
          const newArguments = { ...args, subject: 'next user action' };
          const sent = await f.rpc(
            'tools/call',
            { name: 'send_email', arguments: newArguments },
            proof,
          );
          const nextReceipt = accountMcpOperationId(proof);
          expect(
            sent.result?._meta?.[accountMcpResultKey]?.acknowledgement,
          ).toBe(nextReceipt);
          await expect(
            readMcpRuntimeReceipt(f.context, 'gmail', nextReceipt, f.db),
          ).resolves.toMatchObject({ outcome: 'succeeded' });
          expect(provider).toHaveBeenCalledTimes(2);
          await expect(original()).resolves.toMatchObject({
            outcome: 'unknown',
            acknowledged_at: null,
          });

          // The existing manual endpoint can still settle a fresh receipt.
          await expect(
            acknowledgeMcpRuntimeReceipt(f.context, 'gmail', receiptId, f.db),
          ).resolves.toMatchObject({ outcome: 'user_checked' });
          const [timing] = await f.db`select acknowledged_at,
          acknowledged_at < created_at + interval '60 seconds' as immediate
          from allrice_user_mcp_operation_receipts where id=${receiptId}`;
          expect(timing?.immediate).toBe(true);
          await expect(
            acknowledgeMcpRuntimeReceipt(f.context, 'gmail', receiptId, f.db),
          ).resolves.toMatchObject({
            outcome: 'user_checked',
            acknowledged_at: timing?.acknowledged_at,
          });
        } finally {
          await f.close();
        }
      },
      20_000,
    );
  },
);
