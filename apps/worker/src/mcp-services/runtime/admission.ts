import type {
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import {
  assertDEntryAccountHostReader,
  assertDEntryAccountHostWriter,
  assertDEntryA2WriteOpen,
  lockDEntryA2AttachmentOperation,
  type getDatabase,
  readContentPrincipal,
  readDEntryEmployeeSessionRoot,
  readLockedDEntryTaskModelAdmission,
} from '@allrice/database';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import {
  lockMcpRuntimeConnections,
  mcpDisclosureKey,
  pinMcpGoalModelAttempt,
  readMcpRuntimeDisclosure,
  McpServiceError,
  mcpServiceScope,
  readMcpRuntimeConnections,
  withMcpServiceTransaction,
  type McpRuntimePrincipal,
} from '@allrice/database/mcp-services';
import type { AccountHostReverseCall } from '../../native-web/account-host/reverse-envelope.js';
import type {
  AccountMcpCall,
  AccountMcpPin,
} from '../../native-web/account-capabilities/mcp/wire.js';
import { decryptFeishuCredentials } from '../credentials.js';
import { feishuToolGrants } from '../providers/feishu-scopes.js';
import { hostedAccountId } from '../oauth/composio.js';
import { resolveOrganizationFeishuApp } from '../organization-feishu.js';
import type { mcpServicesConfiguration } from '../oauth/callback.js';

export type RuntimeConfiguration = ReturnType<typeof mcpServicesConfiguration>;
type Db = ReturnType<typeof getDatabase>;
type Tx = Parameters<Parameters<Db['begin']>[1]>[0];
type Binding = DEntryEmployeeSessionBinding;
type Task = {
  id: string;
  claim_id: string;
  login_session_id: string;
  source: 'prompt' | 'delegation' | 'goal';
  goal: unknown;
  team_return: boolean;
  request_id: string;
  native_attempt_id: string | null;
  native_message_id: string | null;
  native_cursor: number | string | null;
};

const denied = () => new McpServiceError('MCP_AUTHORIZATION_DENIED');

export function createMcpRuntimeAdmission(
  db: Db,
  config: RuntimeConfiguration,
) {
  type Available = {
    pin: AccountMcpPin;
    connection: Awaited<
      ReturnType<typeof readMcpRuntimeConnections>
    >[number]['connection'];
  } & (
    | {
        app: NonNullable<ReturnType<typeof resolveOrganizationFeishuApp>>;
        tools: string[];
      }
    | {
        hosted: { apiKey: string; entitySecret: string; authConfigId: string };
        accountId: string;
      }
  );

  function hostedConfig(app: Exclude<McpServiceAppKey, 'feishu'>) {
    const apiKey = config.hosted.apiKey?.trim();
    const entitySecret = config.hosted.entitySecret?.trim();
    const authConfigId = config.hosted.apps[app]?.trim();
    return apiKey && entitySecret && authConfigId
      ? { apiKey, entitySecret, authConfigId }
      : null;
  }

  async function available(
    tx: Tx,
    scope: McpRuntimePrincipal,
    apps: readonly McpServiceAppKey[],
  ) {
    const rows = await readMcpRuntimeConnections(tx, scope, apps);
    return rows.flatMap<Available>(({ connection, settings }) => {
      const appKey = connection.app_key;
      const pin: AccountMcpPin = {
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.employeeInstanceId,
        appKey,
        generation: connection.connection_generation,
      };
      if (appKey === 'feishu') {
        const app = resolveOrganizationFeishuApp(settings, config.feishu);
        if (
          !app ||
          !connection.encrypted_credentials ||
          connection.oauth_app_id !== app.appId ||
          connection.oauth_app_revision !== app.revision ||
          (connection.refresh_unconfirmed && !connection.refresh_lease_live)
        )
          return [];
        let tools: string[];
        try {
          const credential = decryptFeishuCredentials(
            connection.encrypted_credentials,
            app.key,
            scope,
            {
              generation: connection.connection_generation,
              credentialRevision: connection.credential_revision,
              binding: app,
            },
          );
          tools = feishuToolGrants(credential.scope);
        } catch {
          return [];
        }
        if (!tools.length) return [];
        return [
          {
            pin: {
              ...pin,
              feishuAppId: app.appId,
              feishuRevision: app.revision,
            },
            connection,
            app,
            tools,
          },
        ];
      }
      const hosted = hostedConfig(appKey);
      const id = hostedAccountId.safeParse(
        connection.composio_connected_account_id,
      );
      if (
        !hosted ||
        !id.success ||
        connection.oauth_app_id !== hosted.authConfigId ||
        connection.oauth_app_revision !== 0
      )
        return [];
      return [{ pin, connection, hosted, accountId: id.data }];
    });
  }

  async function task(
    tx: Tx,
    request: AccountHostReverseCall,
    binding: Binding,
    proof?: AccountMcpCall,
  ): Promise<(Task & { root: Binding }) | undefined> {
    const { host } = request.entry;
    const root =
      binding.parentNativeSessionId === null
        ? binding
        : (await readDEntryEmployeeSessionRoot(tx, binding))?.binding;
    if (!root) return;
    const [current] = await tx<Task[]>`
      select q.id, q.claim_id, q.login_session_id, q.source, q.native_attempt_id,
        q.native_message_id, q.native_cursor, q.input->'goal' as goal,
        q.request_id, coalesce(q.input->>'teamReturnToLead'='true', false) as team_return
      from allrice_d_entry_task_queue q
      where q.person_id=${root.personId} and q.organization_id=${root.organizationId}
        and q.workspace_id=${root.workspaceId} and q.employee_instance_id=${root.employeeInstanceId}
        and q.thread_id=${root.threadId} and q.vm_id=${host.vmId}
        and q.native_session_id=${root.nativeSessionId}
        and q.claim_generation=${host.generation} and q.claim_instance_id=${host.instanceId}
        and q.claim_epoch=${host.leaseEpoch} and q.claim_id is not null and q.login_session_id is not null
        and q.state in ('dispatching','running') and q.source in ('prompt','delegation','goal')
        and not (q.input ? 'brandMediaAi') and coalesce(q.input->>'kind','') <> 'brand-media'
        ${proof ? tx`and q.state='running' and q.id=${proof.taskId} and q.claim_id=${proof.claimId}` : tx``}`;
    if (!current) return;
    if (proof) {
      if (
        current.team_return ||
        proof.nativeSessionId !== binding.nativeSessionId ||
        !current.native_attempt_id ||
        proof.nativeAttemptId !== current.native_attempt_id ||
        current.native_attempt_id !== current.claim_id ||
        (proof.parentNativeSessionId ?? null) !==
          binding.parentNativeSessionId ||
        proof.depth !== (binding.parentNativeSessionId === null ? 0 : 1) ||
        proof.stepSequence > proof.modelCursor ||
        proof.modelCursor >= proof.assistantSequence ||
        proof.assistantSequence >= proof.sequence ||
        !current.native_message_id ||
        current.native_cursor === null ||
        (binding.parentNativeSessionId === null &&
          proof.assistantSequence <= Number(current.native_cursor))
      )
        return;
    }
    return { ...current, root };
  }

  async function pinAttempt(
    tx: Tx,
    request: AccountHostReverseCall,
    current: Task & { root: Binding },
    binding: Binding,
    proof: AccountMcpCall,
  ) {
    const { host } = request.entry;
    const { root } = current;
    let exactRun: string | undefined;
    if (current.source === 'goal') {
      if (binding.parentNativeSessionId !== null) return false;
      const goal = await pinMcpGoalModelAttempt(
        tx,
        host,
        root,
        current.goal,
        proof,
      );
      if (goal?.taskId !== current.id) return false;
      exactRun = goal.runId;
    } else {
      const accepted = await readLockedDEntryTaskModelAdmission(
        tx,
        host,
        root,
        current.source,
        current.native_message_id!,
        Number(current.native_cursor),
      );
      if (
        accepted?.id !== current.id ||
        accepted.claim_id !== current.claim_id ||
        accepted.native_attempt_id !== proof.nativeAttemptId
      )
        return false;
      if (binding.parentNativeSessionId === null) exactRun = current.id;
    }
    // A5 commits an exact model-attempt event before issuing the native
    // reference. Pin the event by primary key, including the actual member
    // or child session. The private guest binds it to the native call ID.
    const [model] = await tx<{ run_id: string }[]>`
      select e.run_id from allrice_run_events e join allrice_runs r on r.id=e.run_id
      where e.id=${proof.modelExecutionId}
        and e.organization_id=${binding.organizationId} and e.workspace_id=${binding.workspaceId}
        and e.event_type='step.started' and r.state='running' and r.owner_id=${binding.personId}
        and r.execution_spec->>'rootSessionId'=${root.nativeSessionId}
        and r.execution_spec->>'employeeInstanceId'=${binding.employeeInstanceId}
        and r.execution_spec->>'vmId'=${host.vmId}
        and e.payload @> ${tx.json({
          source: 'dsh-native-attempt',
          kind: 'assistant',
          sessionId: binding.nativeSessionId,
          parentSessionId: binding.parentNativeSessionId,
          vmInstanceId: host.instanceId,
          nativeInstanceId: request.job.jobId,
          leaseEpoch: host.leaseEpoch,
          turn: proof.turn,
          cursor: proof.modelCursor,
          attemptId: proof.modelAttemptId,
        })}`;
    if (!model || (exactRun && model.run_id !== exactRun)) return false;
    if (binding.parentNativeSessionId === null) return true;
    // The child model witness must descend from the Run of this accepted
    // task. Follow the same immutable parent origin that A5 pinned.
    const [lineage] = await tx`
      with recursive ancestry(run_id, origin, depth) as (
        select o.run_id, o.origin, 0 from allrice_d_entry_business_run_origins o
        where o.run_id=${model.run_id} and o.origin#>>'{source,kind}'='child'
          and o.origin#>>'{source,parentSessionId}'=${binding.parentNativeSessionId}
          and o.origin#>'{source,inheritedRequestIds}' ? ${current.request_id}
        union all
        select parent.run_id, parent.origin, child.depth+1
        from ancestry child
        join allrice_d_entry_business_run_origins parent
          on parent.run_id=(child.origin#>>'{source,parentRunId}')::uuid
        where child.depth < 16 and child.origin#>>'{source,kind}'='child'
          and parent.origin#>>'{employee,rootNativeSessionId}'=${root.nativeSessionId}
          and parent.origin#>>'{employee,session,personId}'=${binding.personId}
          and parent.origin#>>'{employee,session,organizationId}'=${binding.organizationId}
          and parent.origin#>>'{employee,session,workspaceId}'=${binding.workspaceId}
      )
      select run_id from ancestry where run_id=${current.id} limit 1`;
    if (!lineage) return false;
    return (
      Boolean(proof.subagentEpoch) &&
      proof.subagentEpoch ===
        (await readSubagentPluginGrant(tx, root, 'bounded'))
    );
  }

  function contextFor(
    base: RequestContext,
    binding: Binding,
    loginSessionId: string,
  ): RequestContext {
    return {
      ...base,
      sessionId: loginSessionId,
      actor: { type: 'user', id: binding.personId },
      workspaceId: binding.workspaceId,
      organizationId: binding.organizationId,
    };
  }

  return {
    available,
    async catalog(
      request: AccountHostReverseCall,
      apps: readonly McpServiceAppKey[],
      signal: AbortSignal,
      candidates: readonly AccountMcpPin[] = [],
    ) {
      const binding = request.origin?.binding;
      if (!binding) throw denied();
      return withMcpServiceTransaction(db, async (tx) => {
        signal.throwIfAborted();
        const current = await task(tx, request, binding);
        if (!current) return { task: null, services: [] };
        const scope = {
          ...mcpServiceScope(
            contextFor(request.context, binding, current.login_session_id),
          ),
          employeeInstanceId: binding.employeeInstanceId,
        };
        const services = current.team_return
          ? []
          : await available(tx, scope, apps);
        const allowed = await readMcpRuntimeDisclosure(tx, scope, candidates);
        signal.throwIfAborted();
        return {
          task: current.team_return
            ? null
            : {
                taskId: current.id,
                claimId: current.claim_id,
                nativeAttemptId: current.native_attempt_id,
              },
          history: candidates.filter((pin) =>
            allowed.has(mcpDisclosureKey(pin)),
          ),
          services: services.map((service) => ({
            ...service.pin,
            ...('tools' in service && { tools: service.tools }),
          })),
        };
      });
    },
    async withCall<T>(
      input: {
        request: AccountHostReverseCall;
        pin: { appKey: McpServiceAppKey; generation: number };
        proof: AccountMcpCall;
        signal: AbortSignal;
        write?: boolean;
        requireWriteAuthority?: boolean;
        operationId?: string;
        lock?: boolean;
      },
      use: (
        scope: McpRuntimePrincipal,
        context: RequestContext,
        authority: NonNullable<Awaited<ReturnType<typeof available>>[number]>,
        tx: Tx,
      ) => Promise<T> | T,
    ) {
      const { request, pin, proof, signal } = input;
      const binding = request.origin?.binding;
      if (!binding) throw denied();
      return withMcpServiceTransaction(db, async (tx) => {
        signal.throwIfAborted();
        const host = request.entry.host;
        if (input.write || input.operationId)
          await assertDEntryAccountHostWriter(
            tx,
            host,
            true,
            true,
            request.job.jobId,
          );
        else if (input.lock)
          await assertDEntryAccountHostReader(
            tx,
            host,
            request.job.jobId,
            signal,
          );
        const current = await task(tx, request, binding, proof);
        if (
          !current ||
          proof.sources.some(
            (source) =>
              source.workspaceId !== binding.workspaceId ||
              source.employeeInstanceId !== binding.employeeInstanceId,
          )
        )
          throw denied();
        const context = contextFor(
          request.context,
          binding,
          current.login_session_id,
        );
        const scope = {
          ...mcpServiceScope(context),
          employeeInstanceId: binding.employeeInstanceId,
        };
        if (input.lock) {
          const person = await readContentPrincipal(context, tx, true);
          if (
            !person ||
            ((input.write ||
              input.requireWriteAuthority ||
              input.operationId) &&
              !person.writable)
          )
            throw denied();
          if (!(await pinAttempt(tx, request, current, binding, proof)))
            throw denied();
          await assertDEntryA2WriteOpen(tx, binding, {
            pinRoot: true,
            publication: input.write || input.operationId ? 'dispatch' : true,
            signal,
          });
          if (input.operationId)
            await lockDEntryA2AttachmentOperation(tx, input.operationId);
          await lockMcpRuntimeConnections(
            tx,
            scope,
            [binding.employeeInstanceId],
            [
              ...new Set([
                pin.appKey,
                ...proof.sources.map((source) => source.appKey),
              ]),
            ],
            input.write,
          );
          if (proof.sources.length) {
            const allowed = await readMcpRuntimeDisclosure(
              tx,
              scope,
              proof.sources,
            );
            if (
              !proof.sources.every((source) =>
                allowed.has(mcpDisclosureKey(source)),
              )
            )
              throw denied();
          }
        }
        const [authority] = await available(tx, scope, [pin.appKey]);
        if (!authority || authority.pin.generation !== pin.generation)
          throw denied();
        signal.throwIfAborted();
        request.entry.stop.signal.throwIfAborted();
        return use(scope, context, authority, tx);
      });
    },
  };
}
