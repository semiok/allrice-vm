import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryCutoverAdmission,
  DataAccessError,
  DEntryA2WriteFrozenError,
  isAccountBrandMediaAiRoot,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  readTeamTaskPluginGrant,
  withTeamTaskRootPreference,
} from '@allrice/database/team-task-plugin';
import { z } from 'zod';
import {
  accountControlDiagnostic,
  accountWorkbenchClientDisconnected,
} from '../src/native-web/startup-diagnostic.js';

const accountAntCollabStateSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  grantEpoch: z.uuid(),
});
type AccountTeamTaskState = z.infer<typeof accountAntCollabStateSchema>;
const storedPreference = accountAntCollabStateSchema
  .pick({ enabled: true, revision: true })
  .strip();

export async function runAccountTeamTaskControl(input: {
  host: DEntryAccountHostKey;
  context: RequestContext;
  rootSessionId: string;
  state: AccountTeamTaskState | undefined;
  signal: AbortSignal;
  readbackGrantEpoch?: string;
  assertCurrent(): Promise<void>;
  invoke(
    command:
      'read-ant-collab' | 'set-ant-collab' | 'read-ant-collab-preference',
    args: {
      id: string;
      grantEpoch: string;
      storedOnly?: true;
      state?: Omit<AccountTeamTaskState, 'grantEpoch'>;
    },
  ): Promise<unknown>;
}) {
  const { host, context, rootSessionId, state, signal, readbackGrantEpoch } =
    input;
  const expectedGrant = state?.grantEpoch ?? readbackGrantEpoch;
  const denied = () => new DataAccessError('authorization_denied');
  let check = 'carrier';
  const verify = () => {
    check = 'business-authority';
    return withDEntryBusinessAuthority(
      {
        address: {
          organizationId: host.organizationId,
          personId: host.personId,
          vmId: host.vmId,
          nativeSessionId: rootSessionId,
        },
        host,
        source: { kind: 'human', context },
      },
      signal,
      async ({ origin }, tx) => {
        check = 'cutover-admission';
        if (!state) await assertDEntryCutoverAdmission(tx, 'account');
        check = 'root-session';
        if (origin.session.parentNativeSessionId !== null) throw denied();
        check = 'root-kind';
        if (
          expectedGrant &&
          (await isAccountBrandMediaAiRoot(tx, origin.session))
        )
          throw denied();
        check = 'a2-write-open';
        await assertDEntryA2WriteOpen(tx, origin.session);
        check = 'plugin-grant';
        const grant = await readTeamTaskPluginGrant(
          tx,
          origin.session,
          !!state,
        );
        if (!grant) throw denied();
        return { epoch: grant, employee: origin.session };
      },
      // Preference control never competes with a provider's Host writer.
      // The exact carrier and grant are checked on both sides of Guest I/O.
    );
  };
  const began = performance.now();
  let phase = 'authority-before';
  try {
    await input.assertCurrent();
    const { epoch, employee } = await verify();
    check = 'grant-epoch';
    if (expectedGrant && expectedGrant !== epoch) throw denied();
    const command = state
      ? 'set-ant-collab'
      : readbackGrantEpoch
        ? 'read-ant-collab-preference'
        : 'read-ant-collab';
    const invoke = () =>
      input.invoke(command, {
        id: rootSessionId,
        grantEpoch: epoch,
        ...(readbackGrantEpoch && { storedOnly: true }),
        ...(state && {
          state: { enabled: state.enabled, revision: state.revision },
        }),
      });
    phase = 'guest-control';
    const reply =
      state || readbackGrantEpoch
        ? await withTeamTaskRootPreference(
            employee,
            state ? 'mutation' : 'readback',
            signal,
            invoke,
          )
        : await invoke();
    phase = 'authority-after';
    if ((await verify()).epoch !== epoch) throw denied();
    await input.assertCurrent();
    const result = readbackGrantEpoch
      ? storedPreference.parse(reply)
      : (reply as object);
    return accountAntCollabStateSchema.parse({ ...result, grantEpoch: epoch });
  } catch (error) {
    if (!state) {
      const elapsedMs = Math.round(performance.now() - began);
      if (
        signal.reason === accountWorkbenchClientDisconnected &&
        (error === signal.reason ||
          (error instanceof Error && error.cause === signal.reason))
      )
        console.info('[person-vm] account Team read cancelled', {
          phase,
          elapsedMs,
          reason: 'CLIENT_DISCONNECTED',
        });
      else
        console.warn('[person-vm] account Team read failed', {
          phase,
          ...(phase === 'authority-before' && { check }),
          elapsedMs,
          ...accountControlDiagnostic(error, signal),
          ...(error instanceof DEntryA2WriteFrozenError && {
            errorCode: 'A2_WRITE_FROZEN',
          }),
        });
    }
    throw error;
  }
}
