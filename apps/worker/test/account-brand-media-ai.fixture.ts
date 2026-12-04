import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  dEntryEmployeeAgentPresetId,
  type BrandMediaAiTicket,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  claimDEntryEmployeeSessionRoot,
  getDatabase,
  pinDEntryEmployeeSession,
  readDEntryEmployeeSessionOrigin,
  readLockedPersonVmEmployeeInstructions,
  recordDEntryBusinessRunOrigin,
  withDEntryBusinessAuthority,
  type DEntryAccountHostStore,
  type DEntryTaskQueue,
} from '@allrice/database';
import { renderEmployeeInstructions } from '../src/native-web/employee-instructions.js';
import { startAccountBrandMedia } from '../src/d-entry/account-brand-media-start.js';

export const brandMediaFixturePng =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPRmAKABf2A/38FIMyAAAAAElFTkSuQmCC';

export async function enqueueBrandMediaFixture(input: {
  context: RequestContext;
  ticket: BrandMediaAiTicket;
  host: DEntryAccountHostKey;
  store: DEntryAccountHostStore;
  nativeWorkspaceId: string;
  queue: DEntryTaskQueue;
  signal: AbortSignal;
}) {
  const { context, ticket, host, store, nativeWorkspaceId, queue, signal } =
    input;
  const db = getDatabase();
  const nativeSessionId = randomUUID();
  // Substitute physical VM/session creation. Admission, frozen source bytes
  // and the A4 ticket are produced by the real Worker entrypoint.
  const task = await startAccountBrandMedia(
    {
      store,
      service: {
        async resolve() {
          return host;
        },
        async assertCurrentBinding() {
          await db.begin((tx) => assertDEntryAccountHostWriter(tx, host, true));
        },
      },
      async runningControl() {
        return { host, revoked: signal };
      },
      async openWorkbenchRoot(_context, _host, identity) {
        if (!identity.threadId) throw Error('Missing BrandMedia thread');
        const target = {
          organizationId: identity.organizationId,
          personId: identity.personId,
          workspaceId: identity.workspaceId,
          employeeInstanceId: identity.employeeInstanceId,
          threadId: identity.threadId,
          vmId: host.vmId,
          nativeWorkspaceId,
          cwd: '/work/employees/' + identity.employeeInstanceId,
        };
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            identity.employeeInstanceId,
            identity.employeeRevision,
            identity.employeeVersionId,
          ),
          employeeRevision: identity.employeeRevision,
          employeeVersionId: identity.employeeVersionId,
        };
        await db.begin(async (tx) => {
          await assertDEntryAccountHostWriter(tx, host, true);
          const profile = await readLockedPersonVmEmployeeInstructions(
            tx,
            identity,
          );
          await claimDEntryEmployeeSessionRoot(tx, target, {
            ...preset,
            instructions: renderEmployeeInstructions(profile),
          });
          await pinDEntryEmployeeSession(tx, {
            ...target,
            nativeSessionId,
            parentNativeSessionId: null,
            preset,
          });
        });
        return { ...target, nativeSessionId };
      },
    },
    context,
    ticket,
    signal,
  );
  const [row] = await db<{ native_session_id: string; input: unknown }[]>`
    select native_session_id,input from allrice_d_entry_task_queue where id=${task.id}`;
  if (!row) throw Error('Missing admitted BrandMedia A4 task');
  const origin = await readDEntryEmployeeSessionOrigin(
    {
      ...host,
      nativeSessionId: row.native_session_id,
    },
    db,
  );
  if (!origin) throw Error('Missing BrandMedia A1 root');
  const { binding } = origin;
  const {
    request: {
      content: [{ text }],
    },
  } = z
    .object({
      request: z.object({
        content: z.tuple([
          z.object({ type: z.literal('text'), text: z.string() }),
        ]),
      }),
    })
    .parse(row.input);
  let seeded = false;
  return {
    task,
    binding,
    text,
    async finish() {
      // The model fixture supplies the A5 Run start above. Close it only
      // after the native terminal, then let the real A4 guard check it.
      if (seeded)
        await db`update allrice_runs set state='succeeded'
          where id=${task.id} and state='running'`;
      const active = (await queue.readActiveAttempts(host)).find(
        ({ id }) => id === task.id,
      );
      if (
        !active ||
        !(await queue.terminal(host, active, 'succeeded', randomUUID()))
      )
        throw Error('Could not settle BrandMedia A4 fixture Run');
    },
    async reserve() {
      const reserved = await queue.reserve(host);
      if (reserved?.id !== task.id)
        throw Error('Fixture did not reserve the BrandMedia A4 task');
      const armed = await queue.arm(host, reserved, 'dispatch');
      if (!armed?.attempt)
        throw Error('Fixture did not arm the BrandMedia A4 task');
      return {
        async accept(
          messageId: string,
          cursor: number,
          seedBusinessRun = true,
        ) {
          const receipt = await queue.accepted(host, armed, {
            receiptId: randomUUID(),
            messageId,
            cursor,
          });
          if (!receipt)
            throw Error('Fixture did not accept the BrandMedia A4 task');
          if (!seedBusinessRun) return;
          const source = { kind: 'human', context } as const;
          await withDEntryBusinessAuthority(
            { address: binding, host, source },
            signal,
            async (scope, tx) => {
              await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
              values (${task.id},${binding.organizationId},${binding.workspaceId},${binding.personId},'running',
              ${tx.json({
                generation: '4.0',
                threadId: binding.threadId,
                employeeInstanceId: binding.employeeInstanceId,
                vmId: binding.vmId,
                rootSessionId: binding.nativeSessionId,
              })},'{}')`;
              await recordDEntryBusinessRunOrigin(tx, scope, task.id, source);
            },
          );
          seeded = true;
        },
      };
    },
  };
}
