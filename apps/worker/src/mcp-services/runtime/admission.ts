import type {
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import {
  assertDEntryAccountHostReader,
  assertDEntryAccountHostWriter,
  type getDatabase,
  readContentPrincipal,
  readDEntryEmployeeSessionRoot,
  readLockedDEntryTaskModelAdmission,
} from '@allrice/database';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import {
  lockMcpRuntimeConnections,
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
import { feishuAllowsTool } from '../providers/feishu-scopes.js';
import { feishuTools } from '../providers/feishu-tools.js';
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
        const tools = feishuTools
          .filter(({ name }) => feishuAllowsTool(name, credential.scope))
          .map(({ name }) => name);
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
    fence = false,
  ): Promise<Task | undefined> {
    const { host } = request.entry;
    const root =
      binding.parentNativeSessionId === null
        ? binding
        : (await readDEntryEmployeeSessionRoot(tx, binding))?.binding;
    if (!root) return;
    const [current] = await tx<Task[]>`
      select q.id, q.claim_id, q.login_session_id, q.source, q.native_message_id, q.native_cursor
      from allrice_d_entry_task_queue q
      where q.person_id=${root.personId} and q.organization_id=${root.organizationId}
        and q.workspace_id=${root.workspaceId} and q.employee_instance_id=${root.employeeInstanceId}
        and q.thread_id=${root.threadId} and q.vm_id=${host.vmId}
        and q.native_session_id=${root.nativeSessionId}
        and q.claim_generation=${host.generation} and q.claim_instance_id=${host.instanceId}
        and q.claim_epoch=${host.leaseEpoch} and q.claim_id is not null and q.login_session_id is not null
        and q.state in ('dispatching','running') and q.source in ('prompt','delegation','goal')
        and q.input->>'teamReturnToLead' is distinct from 'true'
        and not (q.input ? 'brandMediaAi') and coalesce(q.input->>'kind','') <> 'brand-media'
        ${proof ? tx`and q.state='running' and q.id=${proof.taskId} and q.claim_id=${proof.claimId}` : tx``}`;
    if (!current) return;
    if (proof) {
      if (
        proof.nativeSessionId !== binding.nativeSessionId ||
        proof.depth !== (binding.parentNativeSessionId === null ? 0 : 1) ||
        proof.assistantSequence >= proof.sequence ||
        !current.native_message_id ||
        current.native_cursor === null ||
        (binding.parentNativeSessionId === null &&
          proof.assistantSequence <= Number(current.native_cursor))
      )
        return;
      if (!fence) return current;
      if (current.source === 'goal') {
        const [fence] = await tx<{ execution_id: string }[]>`
          select f.execution_id from allrice_d_entry_account_execution_fences f
          join allrice_d_entry_task_queue q on q.id=f.execution_id
            and q.claim_generation=f.generation and q.claim_id=${proof.claimId} and q.state='running'
          where f.organization_id=${root.organizationId} and f.person_id=${root.personId}
            and f.execution_id=${current.id} and f.generation=${host.generation}
            and f.vm_id=${host.vmId} and f.native_session_id=${root.nativeSessionId}
            and f.stage in ('accepted','streaming') and f.superseded_by is null for share of q,f`;
        if (!fence) return;
      } else {
        const accepted = await readLockedDEntryTaskModelAdmission(
          tx,
          host,
          root,
          current.source,
          current.native_message_id,
          Number(current.native_cursor),
        );
        if (
          !accepted ||
          accepted.id !== current.id ||
          accepted.claim_id !== current.claim_id
        )
          return;
      }
      if (
        binding.parentNativeSessionId !== null &&
        !(await readSubagentPluginGrant(tx, root, 'bounded'))
      )
        return;
    }
    return current;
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
        const services = await available(tx, scope, apps);
        signal.throwIfAborted();
        return {
          task: { taskId: current.id, claimId: current.claim_id },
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
        if (input.write)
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
        if (!current) throw denied();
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
          if (!person || (input.write && !person.writable)) throw denied();
          if (!(await task(tx, request, binding, proof, true))) throw denied();
          await lockMcpRuntimeConnections(
            tx,
            scope,
            [binding.employeeInstanceId],
            [pin.appKey],
            input.write,
          );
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
