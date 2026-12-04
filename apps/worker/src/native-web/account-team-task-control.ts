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
} from '@allrice/database/team-task-plugin';
import type { z } from 'zod';
import {
  accountControlDiagnostic,
  accountWorkbenchClientDisconnected,
} from './startup-diagnostic.js';

type AccountTeamTaskState = z.infer<typeof accountAntCollabStateSchema>;

export async function runAccountTeamTaskControl(input: {
  host: DEntryAccountHostKey;
  store: Pick<DEntryAccountHostStore, 'withWriter'>;
  context: RequestContext;
  rootSessionId: string;
  state: AccountTeamTaskState | undefined;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  invoke(
    command: 'read-ant-collab' | 'set-ant-collab',
    args: {
      id: string;
      grantEpoch: string;
      state?: Omit<AccountTeamTaskState, 'grantEpoch'>;
    },
  ): Promise<unknown>;
}) {
  const { host, store, context, rootSessionId, state, signal } = input;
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
        if (state && (await isAccountBrandMediaAiRoot(tx, origin.session)))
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
    if (state && state.grantEpoch !== epoch) throw denied();
    const invoke = () =>
      input.invoke(state ? 'set-ant-collab' : 'read-ant-collab', {
        id: rootSessionId,
        grantEpoch: epoch,
        ...(state && {
          state: { enabled: state.enabled, revision: state.revision },
        }),
      });
    phase = 'guest-control';
    const reply = state
      ? await withTeamTaskEmployeeMutation(employee, signal, invoke)
      : await invoke();
    phase = 'authority-after';
    if ((await verify()).epoch !== epoch) throw denied();
    await input.assertCurrent();
    return accountAntCollabStateSchema.parse({
      ...(reply as object),
      grantEpoch: epoch,
    });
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
