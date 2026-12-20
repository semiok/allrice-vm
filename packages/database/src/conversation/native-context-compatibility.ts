import { posix } from 'node:path';
import { z } from 'zod';
import { getDatabase } from '../core/client.ts';
import {
  checkDshGenerationCompatibility,
  nativeSessionStorageNamespace,
  nativeSessionVersionCompatible,
} from './current-execution-binding.ts';
import {
  NativeRootOriginSchema,
  nativeRootDigest,
} from './native-root-origin.ts';
import {
  inspectDEntryNativeSessions,
  inspectDEntryLegacyRoots,
  inspectOrphanedDEntryReceipts,
  inspectUnconfirmedDEntryRoots,
} from '../d-entry-native-root.ts';

const PARTITIONS = {
  'allrice-once-control-v1': {
    partitionId: 'allrice-once-v1',
    controls: 'allrice_native_once_controls',
  },
  'allrice-recurring-control-v1': {
    partitionId: 'allrice-recurring-v1',
    controls: 'allrice_native_recurring_controls',
  },
} as const;
const SessionStateSchema = z.enum(['reserved', 'initializing', 'ready']);

/** Read one release inventory snapshot. D-entry origins are inventoried
 * independently of the older chat-origin/pin columns. */
export async function inspectNativeContextCompatibility(
  input: {
    generation: string;
    storageRoots: readonly string[];
    employeePreviewRoot?: string;
  },
  sql = getDatabase(),
) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    const [schema] = await tx<
      {
        d_entry: boolean;
        legacy_root: boolean;
        account: boolean;
        execution_fences: boolean;
        task_queue: boolean;
      }[]
    >`
      select exists (
        select 1 from pg_attribute where attrelid='allrice_chat_sessions'::regclass
          and attname='execution_generation' and not attisdropped
      ) as d_entry,
      exists (select 1 from pg_attribute where attrelid='allrice_chat_sessions'::regclass
        and attname='d_entry_native_root' and not attisdropped) as legacy_root,
      to_regclass('allrice_d_entry_employee_sessions') is not null as account,
      to_regclass('allrice_d_entry_account_execution_fences') is not null as execution_fences,
      to_regclass('allrice_d_entry_task_queue') is not null as task_queue`;
    const compatible = (
      birthGeneration: string | null,
      profileId: 'restricted' | 'technical',
    ) =>
      checkDshGenerationCompatibility({
        birthGeneration,
        runtimeGeneration: input.generation,
        profileId,
      }) === 'compatible';
    const chats = await tx<
      {
        generation: string | null;
        birth_package_generation: string | null;
        package_generation: string | null;
        has_origin: boolean;
        n: number;
      }[]
    >`
      select c.native_root_origin->>'distributionGeneration' as generation,
        c.native_root_origin#>>'{birthSource,declaredGeneration}' as birth_package_generation,
        (case when ${nativeSessionVersionCompatible(tx, tx`c.native_root_origin`, tx`latest.manifest`)}
          then latest.manifest else frozen.manifest end)
          #>>'{runtimePackage,runtimeManifest,distributionGeneration}' as package_generation,
        c.native_root_origin is not null as has_origin,
        count(*)::int as n
      from allrice_chat_sessions c
      left join allrice_employee_assignments a on a.id=c.employee_assignment_id
        and a.organization_id=c.organization_id and a.workspace_id=c.workspace_id and a.user_id=c.owner_id
      left join allrice_employee_versions latest on latest.id=a.employee_version_id
        and latest.organization_id=c.organization_id and latest.workspace_id=c.workspace_id and latest.employee_id=a.employee_id
      left join allrice_employee_versions frozen on frozen.id=c.employee_version_id
        and frozen.organization_id=c.organization_id and frozen.workspace_id=c.workspace_id and frozen.employee_id=a.employee_id
      where c.archived_at is null
      ${schema?.d_entry ? tx`and c.execution_generation is distinct from '4.0'` : tx``}
      and not exists (select 1 from allrice_native_context_retirements r
        where r.context_kind='chat' and r.context_id=c.id)
      group by 1,2,3,4`;
    const live = () => tx`not exists (select 1 from allrice_chat_sessions c
      where b.context_kind='chat' and c.id=b.context_id and c.archived_at is not null)
      and not exists (select 1 from allrice_native_context_retirements r
        where r.context_kind=b.context_kind and r.context_id=b.context_id)`;
    const pins = await tx<
      {
        generation: string;
        origin: unknown;
        origin_scope_matches: boolean;
        profile_id: 'restricted' | 'technical';
        basis: string;
        origin_digest: string | null;
        context_kind: string;
        context_id: string;
        storage_key: string;
        storage_namespace: string;
        scope: Parameters<typeof nativeSessionStorageNamespace>[1];
        artifact_matches: boolean;
      }[]
    >`
      select b.distribution_generation as generation, b.profile_id,
        coalesce(c.native_root_origin, t.native_root_origin, p.native_root_origin) as origin,
        coalesce(case b.context_kind
          when 'chat' then c.organization_id=b.organization_id and c.workspace_id=b.workspace_id and c.owner_id=b.owner_id
          when 'platform_technical' then t.organization_id=b.organization_id
            and t.workspace_id=b.workspace_id and t.owner_id=b.owner_id
          when 'platform_employee_test' then p.native_root_origin->>'schemaVersion' is distinct from '2'
            or p.native_root_origin->'scope'=jsonb_build_object(
              'organizationId',b.organization_id,'workspaceId',b.workspace_id,'ownerId',b.owner_id)
          end, false) as origin_scope_matches,
        b.binding_basis as basis,b.root_origin_digest as origin_digest,b.context_kind,b.context_id,
        b.storage_context_key as storage_key,b.storage_namespace,
        jsonb_build_object('organizationId',b.organization_id,'workspaceId',b.workspace_id,
          'ownerId',b.owner_id,'storageContextKey',b.storage_context_key) as scope,
        b.artifact_id=b.artifact_manifest_digest as artifact_matches
      from allrice_native_session_bindings b
      left join allrice_chat_sessions c on b.context_kind='chat' and c.id=b.context_id
      left join allrice_platform_technical_tasks t on b.context_kind='platform_technical' and t.id=b.context_id
      left join allrice_platform_employee_test_runs p on b.context_kind='platform_employee_test' and p.id=b.context_id
      where ${live()}`;
    const dEntrySessions = schema?.account
      ? await inspectDEntryNativeSessions(
          tx,
          schema.execution_fences,
          schema.task_queue,
        )
      : [];
    const dEntryLegacyRoots = schema?.legacy_root
      ? await inspectDEntryLegacyRoots(tx)
      : [];
    const dEntryUnconfirmed = await inspectUnconfirmedDEntryRoots(
      tx,
      !!schema?.account,
      !!schema?.legacy_root,
    );
    const dEntryOrphanedReceipts =
      schema?.account && schema.task_queue
        ? await inspectOrphanedDEntryReceipts(tx, schema.execution_fences)
        : [];
    const roots = [
      ...input.storageRoots,
      ...(input.employeePreviewRoot ? [input.employeePreviewRoot] : []),
    ].map((root) => root.replace(/\/+$/, '') + '/');
    const [moved] = await tx<{ n: number }[]>`
      select count(*)::int as n from allrice_native_session_bindings b
      where not exists (select 1 from unnest(${tx.array(roots)}::text[]) r(root)
        where starts_with(b.storage_namespace, r.root)) and ${live()}`;
    const rows = await tx<
      {
        partition_id: string;
        reference: unknown;
        writer_closed: boolean;
      }[]
    >`
      select p.partition_id,p.reference,
        p.closed and coalesce(case when p.epoch=0 then p.close_proof->>'kind'='never_acquired'
          else p.close_proof->>'kind' in ('public_host_backend_drained','verified_process_exit')
            and p.close_proof @> jsonb_build_object('partitionId',p.partition_id,
              'ownerId',p.owner_id,'epoch',p.epoch,'tokenDigest',p.token_digest)
            and jsonb_typeof(p.close_proof->'evidence')='object' and p.close_proof->'evidence'<>'{}'::jsonb
            and e.proof_id=p.close_proof->>'proofId'
            and e.proof=p.close_proof end,false) as writer_closed
      from allrice_native_once_partitions p
      left join allrice_native_once_close_proofs e on e.partition_id=p.partition_id and e.epoch=p.epoch
      order by p.partition_id`;
    const controlPartitions = [];
    for (const row of rows) {
      const profileId = (row.reference as { profileId?: unknown } | null)
        ?.profileId;
      const known =
        typeof profileId === 'string' && Object.hasOwn(PARTITIONS, profileId)
          ? PARTITIONS[profileId as keyof typeof PARTITIONS]
          : undefined;
      if (!known || known.partitionId !== row.partition_id)
        throw Error(
          `DSH_NATIVE_CONTEXT_INCOMPATIBLE control partition ${row.partition_id}`,
        );
      const controls = await tx<
        { control_session_id: string; session_state: unknown }[]
      >`select control_session_id,snapshot->'control'->>'sessionState' session_state
        from ${tx(known.controls)} where partition_id=${row.partition_id}
        order by control_session_id`;
      controlPartitions.push({
        partitionId: row.partition_id,
        reference: row.reference,
        writerClosed: row.writer_closed,
        controls: controls.map((c) => ({
          controlSessionId: c.control_session_id,
          sessionState: SessionStateSchema.parse(c.session_state),
        })),
      });
    }
    const incompatible = chats.filter(
      (chat) =>
        !compatible(chat.generation, 'restricted') ||
        (chat.birth_package_generation != null &&
          !compatible(chat.birth_package_generation, 'restricted')) ||
        (chat.package_generation != null &&
          !compatible(chat.package_generation, 'restricted')),
    );
    return {
      incompatibleChats: incompatible.reduce((sum, chat) => sum + chat.n, 0),
      incompatibleRetainedChats: incompatible.reduce(
        (sum, chat) => sum + (chat.has_origin ? chat.n : 0),
        0,
      ),
      incompatiblePins: pins.filter((pin) => {
        if (
          !pin.artifact_matches ||
          !compatible(pin.generation, pin.profile_id)
        )
          return true;
        if (pin.basis === 'approved_compatibility_reader')
          return pin.origin !== null;
        const origin = NativeRootOriginSchema.safeParse(pin.origin);
        const expectedNamespace = (root: string) =>
          nativeSessionStorageNamespace(root, pin.scope);
        const inRuntime = input.storageRoots.some(
          (root) => expectedNamespace(root) === pin.storage_namespace,
        );
        const inPreview =
          input.employeePreviewRoot &&
          pin.context_kind === 'platform_employee_test' &&
          pin.context_id === pin.storage_key &&
          expectedNamespace(
            posix.resolve(input.employeePreviewRoot, pin.context_id),
          ) === pin.storage_namespace;
        return (
          pin.basis !== 'business_root_origin' ||
          !pin.origin_scope_matches ||
          (!inRuntime && !inPreview) ||
          !origin.success ||
          origin.data.contextKind !== pin.context_kind ||
          origin.data.contextId !== pin.context_id ||
          origin.data.rootSeed !== pin.storage_key ||
          origin.data.profileId !== pin.profile_id ||
          nativeRootDigest(origin.data) !== pin.origin_digest ||
          !compatible(origin.data.distributionGeneration, pin.profile_id)
        );
      }).length,
      pinsOutsideStorageRoots: moved!.n,
      controlPartitions,
      dEntrySessions,
      dEntryLegacyRoots,
      dEntryUnconfirmed,
      dEntryOrphanedReceipts,
    };
  });
}
