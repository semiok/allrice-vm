import {
  accountAntCollabStateSchema,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryCutoverAdmission,
  DataAccessError,
  DEntryA2WriteFrozenError,
  isAccountBrandMediaAiRoot,
  type DEntryAccountHostStore,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  readTeamTaskPluginGrant,
  withTeamTaskEmployeeMutation,
  withTeamTaskEmployeeReadback,
} from '@allrice/database/team-task-plugin';
import type { z } from 'zod';
import {
  accountControlDiagnostic,
  accountWorkbenchClientDisconnected,
} from './startup-diagnostic.js';

type AccountTeamTaskState = z.infer<typeof accountAntCollabStateSchema>;
const storedPreference = accountAntCollabStateSchema
  .pick({ enabled: true, revision: true })
  .strip();

export async function runAccountTeamTaskControl(input: {
  host: DEntryAccountHostKey;
  store: Pick<DEntryAccountHostStore, 'withWriter'>;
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
  const {
    host,
    store,
    context,
    rootSessionId,
    state,
    signal,
    readbackGrantEpoch,
  } = input;
  const expectedGrant = state?.grantEpoch ?? readbackGrantEpoch;
  const denied = () => new DataAccessError('authorization_denied');
  const verify = () =>
    withDEntryBusinessAuthority(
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
        if (!state) await assertDEntryCutoverAdmission(tx, 'account');
        if (origin.session.parentNativeSessionId !== null) throw denied();
        if (
          expectedGrant &&
          (await isAccountBrandMediaAiRoot(tx, origin.session))
        )
          throw denied();
        await assertDEntryA2WriteOpen(tx, origin.session);
        const grant = await readTeamTaskPluginGrant(
          tx,
          origin.session,
          !!state,
        );
        if (!grant) throw denied();
        return { epoch: grant, employee: origin.session };
      },
      // The model holds a shared Host pin through its first provider write.
      // A status read needs the current carrier and grant on both sides of the
      // Guest call. Only a toggle needs the exclusive Host writer.
      state ? (run) => store.withWriter(host, ({ tx }) => run(tx)) : undefined,
    );
  const began = performance.now();
  let phase = 'authority-before';
  try {
    await input.assertCurrent();
    const { epoch, employee } = await verify();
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
    const reply = state
      ? await withTeamTaskEmployeeMutation(employee, signal, invoke)
      : readbackGrantEpoch
        ? await withTeamTaskEmployeeReadback(employee, signal, invoke)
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
