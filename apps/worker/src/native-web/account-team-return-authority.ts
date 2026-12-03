import {
  DEntryDelegationOriginSchema,
  DEntryTeamReturnAuthorizationSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryTeamReturnDisclosures,
  DataAccessError,
  readDEntryTeamReturns,
  type DEntryTaskClaim,
} from '@allrice/database';
import {
  lockTeamTaskSession,
  readTeamTaskPluginGrant,
} from '@allrice/database/team-task-plugin';
import { z } from 'zod';
import {
  NativePromptReprepare,
  type EmployeeInboxTransaction,
} from './employee-session-authority.js';

export type ReadTeamReturnPreference = (
  nativeSessionId: string,
  grantEpoch: string,
  signal: AbortSignal,
) => Promise<unknown>;

export function teamReturnPreferenceMatches(raw: unknown, revision: number) {
  const state = z
    .strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() })
    .parse(raw);
  return state.enabled && state.revision === revision;
}

/** Check the original preference under the caller's existing Host fence.
 * The same proof governs inbox delivery, native resume and the first model write. */
export async function assertAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  readPreference?: ReadTeamReturnPreference,
) {
  if (task.input.teamReturnToLead !== true) return;
  const denied = () => new DataAccessError('authorization_denied');
  if (!readPreference) throw denied();
  const proof = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  if (!(await lockTeamTaskSession(tx, binding, binding.nativeSessionId)))
    throw new NativePromptReprepare();
  if (
    (await readTeamTaskPluginGrant(tx, binding, true)) !== proof.grantEpoch ||
    !teamReturnPreferenceMatches(
      await readPreference(
        binding.nativeSessionId,
        proof.grantEpoch,
        AbortSignal.any([signal, AbortSignal.timeout(500)]),
      ),
      proof.preferenceRevision,
    )
  )
    throw denied();

  const issuer = DEntryDelegationOriginSchema.parse(task.input.delegation);
  const [delivery] = await readDEntryTeamReturns(tx, host, issuer.runId);
  if (
    !delivery ||
    delivery.nativeSessionId !== task.nativeSessionId ||
    delivery.loginSessionId !== task.loginSessionId ||
    delivery.authorization.grantEpoch !== proof.grantEpoch ||
    delivery.authorization.preferenceRevision !== proof.preferenceRevision
  )
    throw denied();
  await assertDEntryTeamReturnDisclosures(
    tx,
    host,
    delivery,
    z.array(z.uuid()).parse(task.input.teamReturnMemberIds),
  );
  signal.throwIfAborted();
}
