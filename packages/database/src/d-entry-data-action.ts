import { RuntimeTaskRefSchema } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import {
  lockDEntryToolHost,
  type CurrentNativeToolCall,
  type LockDEntryTeamReturnToolAuthority,
} from './d-entry-tool-operation.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';

export type DEntryDataAction = {
  runId: string;
  requestId: string;
  claim: Omit<DEntryToolOperationClaim, 'operationId' | 'operationDigest'>;
  arguments: unknown;
  signal: AbortSignal;
  lockTeamReturn?: LockDEntryTeamReturnToolAuthority;
};
export type DEntryDataTool =
  | 'workspace.project'
  | 'workspace.export.create'
  | 'browser.workspace'
  | 'browser.run'
  | 'workspace.document.read'
  | 'workspace.skill.read'
  | 'wechat.article.search'
  | 'wechat.article.read'
  | 'market.quote'
  | 'market.history';

/** A data-only effect belongs to the authenticated native call and its
 * canonical argument bytes. Writers also hold the Run event/CAS fence. */
export async function withDEntryDataAction<T>(
  tx: TransactionSql,
  input: DEntryDataAction,
  tool: DEntryDataTool,
  execute: (
    task: ReturnType<typeof RuntimeTaskRefSchema.parse>,
    source: Pick<CurrentNativeToolCall, 'skills' | 'readSkillAsset'>,
  ) => Promise<T>,
  runLock: boolean | 'read' = false,
) {
  const { runId, claim, signal } = input;
  const { organizationId, workspaceId, personId, threadId } = claim.session;
  const denied = () =>
    new RuntimePolicyError('d_entry_tool_authority_unavailable');
  signal.throwIfAborted();
  if (
    claim.tool !== tool ||
    claim.argumentsDigest !== runtimePolicyDigest(input.arguments)
  )
    throw denied();
  if (runLock === 'read') await tx`set local lock_timeout = '500ms'`;
  const authorize = await lockDEntryToolHost(
    tx,
    claim,
    input.lockTeamReturn,
    signal,
  );
  const [run] = await tx<{ execution_spec: unknown }[]>`
    select execution_spec from allrice_runs where id=${runId}
      and organization_id=${organizationId} and workspace_id=${workspaceId}
      and owner_id=${personId} and state='running' and visibility='private'
      and execution_spec->>'generation'='4.0'
      and ${claim.expiresAt}::timestamptz>clock_timestamp()
    ${runLock === 'read' ? tx`for share` : tx`for no key update ${runLock ? tx`` : tx`nowait`}`}`;
  if (!run) throw denied();
  const task = RuntimeTaskRefSchema.parse({
    scope: { organizationId, workspaceId, projectId: null },
    chatSessionId: threadId,
    runId,
    rootRunId: runId,
    parentRunId: null,
    frozenConfiguration: {
      employeeVersionId: claim.session.preset.employeeVersionId,
      digest: runtimePolicyDigest(run.execution_spec),
    },
  });
  const result = await authorize(
    task,
    input.requestId,
    async ({ signal: authority, skills, readSkillAsset }) => {
      const result = await execute(task, {
        skills,
        readSkillAsset,
      });
      authority.throwIfAborted();
      signal.throwIfAborted();
      return result;
    },
  );
  signal.throwIfAborted();
  return result;
}
