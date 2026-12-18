import type postgres from 'postgres';
import type { EmployeeExecutionSnapshot } from '@allrice/contracts';
import {
  installedDshCompatibleBirths,
  installedDshContinues,
} from './conversation/current-execution-binding.ts';
import { readChatNativeRootOrigin } from './conversation/native-session-binding.ts';
import { nativeRootDigest } from './conversation/native-root-origin.ts';
type DeliveryAdmissionSnapshot = Omit<
  Extract<EmployeeExecutionSnapshot, { schemaVersion: 2 }>,
  'tenantContext' | 'createdAt'
>;

/** Admission supplies the ordinary employee business scope. Assistant
 * preferences and tools do not authorize or suppress final-delivery checks. */
export async function freezeDeliveryPolicy(
  tx: postgres.TransactionSql,
  input: {
    snapshot: DeliveryAdmissionSnapshot;
    eligible: boolean;
    scope: Parameters<typeof selectCheckedFinalDeliveryArtifact>[1];
  },
) {
  const artifactId = input.eligible
    ? await selectCheckedFinalDeliveryArtifact(tx, input.scope)
    : undefined;
  return freezeOfficeFirstDeliverySnapshot(
    input.snapshot,
    input.eligible,
    artifactId,
  );
}

/** @internal New-Run server projection. An employee/browser snapshot cannot
 * opt in, opt out or copy this policy from another Run. */
export function freezeOfficeFirstDeliverySnapshot(
  snapshot: DeliveryAdmissionSnapshot,
  eligible: boolean,
  artifactId?: string,
) {
  const frozen = { ...snapshot };
  delete frozen.officeFirstDeliveryPolicy;
  delete frozen.finalDeliveryPolicy;
  if (eligible && artifactId) {
    frozen.officeFirstDeliveryPolicy = 'xlsx_formula_cache_v1';
    frozen.finalDeliveryPolicy = {
      version: 1,
      mode: 'checked_native_v1',
      artifactId,
    };
  }
  return frozen;
}

/** Called inside the existing conversation admission transaction, before the
 * new Run snapshot is inserted. Checked final delivery is the protocol of every
 * release on the restricted profile, so an eligible chat with a business origin
 * always gets it. The frozen artifactId is the origin's, provenance only: any
 * same-generation primary executes it (MET-221). No live process inventory,
 * version heuristic, added root/Job lock, historical rewrite, or fallback after
 * execution failure. */
export async function selectCheckedFinalDeliveryArtifact(
  tx: postgres.TransactionSql,
  input: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    sessionId: string;
  },
): Promise<string | undefined> {
  await tx`select id from allrice_chat_sessions where id=${input.sessionId} and organization_id=${input.organizationId} and workspace_id=${input.workspaceId} and owner_id=${input.ownerId} for share`;
  const origin = await readChatNativeRootOrigin(tx, input);
  if (!origin) return; // Explicit old business birth, never current primary.
  if (!installedDshContinues(origin.distributionGeneration, 'restricted'))
    throw Error('FINAL_DELIVERY_NATIVE_ORIGIN_CONFLICT');
  // A pin's artifact is its first writer, which may be a later release than
  // the origin's; only scope, generation, profile and origin must agree.
  const [conflict] = await tx`select 1 from allrice_native_session_bindings
    where context_kind='chat' and context_id=${input.sessionId} and (
      organization_id<>${input.organizationId} or workspace_id<>${input.workspaceId}
      or owner_id<>${input.ownerId} or storage_context_key<>${input.sessionId}
      or not (distribution_generation=any(${tx.array(installedDshCompatibleBirths('restricted'))}::text[]))
      or profile_id<>'restricted'
      or binding_basis<>'business_root_origin'
      or root_origin_digest is distinct from ${nativeRootDigest(origin)}) limit 1`;
  if (conflict) throw Error('FINAL_DELIVERY_NATIVE_ORIGIN_CONFLICT');
  return origin.artifactId;
}
