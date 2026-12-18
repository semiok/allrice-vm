import { z } from 'zod';
import { getDatabase } from '../core/client.ts';
import { checkDshGenerationCompatibility } from './current-execution-binding.ts';
import {
  NativeRootOriginSchema,
  nativeRootDigest,
} from './native-root-origin.ts';
import {
  inspectDEntryNativeSessions,
  inspectDEntryLegacyRoots,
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
  input: { generation: string; storageRoots: readonly string[] },
  sql = getDatabase(),
) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    const [schema] = await tx<
      {
        d_entry: boolean;
        legacy_root: boolean;
        account: boolean;
        execution_fences: boolean;
      }[]
    >`
      select exists (
        select 1 from pg_attribute where attrelid='allrice_chat_sessions'::regclass
          and attname='execution_generation' and not attisdropped
      ) as d_entry,
      exists (select 1 from pg_attribute where attrelid='allrice_chat_sessions'::regclass
        and attname='d_entry_native_root' and not attisdropped) as legacy_root,
      to_regclass('allrice_d_entry_employee_sessions') is not null as account,
      to_regclass('allrice_d_entry_account_execution_fences') is not null as execution_fences`;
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
        package_generation: string | null;
        has_origin: boolean;
        n: number;
      }[]
    >`
      select c.native_root_origin->>'distributionGeneration' as generation,
        (case when c.native_root_origin->>'schemaVersion'='2' then null
          when allrice_native_session_version_compatible(c.native_root_origin,latest.manifest)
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
      group by 1,2,3`;
    const live = () => tx`not exists (select 1 from allrice_chat_sessions c
      where b.context_kind='chat' and c.id=b.context_id and c.archived_at is not null)
      and not exists (select 1 from allrice_native_context_retirements r
        where r.context_kind=b.context_kind and r.context_id=b.context_id)`;
    const pins = await tx<
      {
        generation: string;
        origin: unknown;
        profile_id: 'restricted' | 'technical';
        basis: string;
        origin_digest: string | null;
        context_kind: string;
        context_id: string;
        storage_key: string;
        artifact_matches: boolean;
      }[]
    >`
      select b.distribution_generation as generation, b.profile_id,
        coalesce(c.native_root_origin, t.native_root_origin, p.native_root_origin) as origin,
        b.binding_basis as basis,b.root_origin_digest as origin_digest,b.context_kind,b.context_id,
        b.storage_context_key as storage_key,b.artifact_id=b.artifact_manifest_digest as artifact_matches
      from allrice_native_session_bindings b
      left join allrice_chat_sessions c on b.context_kind='chat' and c.id=b.context_id
        and c.organization_id=b.organization_id and c.workspace_id=b.workspace_id and c.owner_id=b.owner_id
      left join allrice_platform_technical_tasks t on b.context_kind='platform_technical' and t.id=b.context_id
        and t.organization_id=b.organization_id and t.workspace_id=b.workspace_id and t.owner_id=b.owner_id
      left join allrice_platform_employee_test_runs p on b.context_kind='platform_employee_test' and p.id=b.context_id
        and (p.native_root_origin->>'schemaVersion' is distinct from '2'
          or p.native_root_origin->'scope' = jsonb_build_object(
            'organizationId',b.organization_id,'workspaceId',b.workspace_id,'ownerId',b.owner_id))
      where ${live()}`;
    const dEntrySessions = schema?.account
      ? await inspectDEntryNativeSessions(tx, !!schema.execution_fences)
      : [];
    const dEntryLegacyRoots = schema?.legacy_root
      ? await inspectDEntryLegacyRoots(tx)
      : [];
    const dEntryUnconfirmed = await inspectUnconfirmedDEntryRoots(
      tx,
      !!schema?.account,
      !!schema?.legacy_root,
    );
    const roots = input.storageRoots.map(
      (root) => root.replace(/\/+$/, '') + '/',
    );
    const [moved] = await tx<{ n: number }[]>`
      select count(*)::int as n from allrice_native_session_bindings b
      where not exists (select 1 from unnest(${tx.array(roots)}::text[]) r(root)
        where starts_with(b.storage_namespace, r.root)) and ${live()}`;
    const rows = await tx<{ partition_id: string; reference: unknown }[]>`
      select partition_id,reference from allrice_native_once_partitions order by partition_id`;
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
        controls: controls.map((c) => ({
          controlSessionId: c.control_session_id,
          sessionState: SessionStateSchema.parse(c.session_state),
        })),
      });
    }
    const incompatible = chats.filter(
      (chat) =>
        !compatible(chat.generation, 'restricted') ||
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
        if (pin.basis === 'approved_compatibility_reader') return false;
        const origin = NativeRootOriginSchema.safeParse(pin.origin);
        return (
          pin.basis !== 'business_root_origin' ||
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
    };
  });
}
