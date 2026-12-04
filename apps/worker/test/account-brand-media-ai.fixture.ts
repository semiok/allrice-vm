import { randomUUID } from 'node:crypto';
import {
  dEntryEmployeeAgentPresetId,
  type BrandMediaAiTicket,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertBrandMediaAiTicket,
  brandMediaAiPrompt,
  brandMediaAiQueueInput,
  brandMediaAiThread,
  claimDEntryEmployeeSessionRoot,
  getDatabase,
  guardBrandMediaAiEnqueue,
  openDEntryAccountThread,
  pinDEntryEmployeeSession,
  prepareBrandMediaAiInput,
  readLockedPersonVmEmployeeInstructions,
  recordDEntryBusinessRunOrigin,
  withDEntryBusinessAuthority,
  type DEntryTaskQueue,
} from '@allrice/database';
import { renderEmployeeInstructions } from '../src/native-web/employee-instructions.js';

export const brandMediaFixturePng =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPRmAKABf2A/38FIMyAAAAAElFTkSuQmCC';

export async function enqueueBrandMediaFixture(input: {
  context: RequestContext;
  ticket: BrandMediaAiTicket;
  host: DEntryAccountHostKey;
  nativeWorkspaceId: string;
  queue: DEntryTaskQueue;
  signal: AbortSignal;
}) {
  const { context, ticket, host, nativeWorkspaceId, queue, signal } = input;
  const db = getDatabase();
  const { identity } = ticket;
  const selection = await openDEntryAccountThread(
    context,
    {
      workspaceId: identity.workspaceId,
      employeeInstanceId: identity.employeeInstanceId,
    },
    brandMediaAiThread(ticket),
    signal,
    async (tx) => {
      await assertBrandMediaAiTicket(tx, context, ticket, signal);
    },
    'brand-media',
  );
  const target = {
    ...selection,
    organizationId: identity.organizationId,
    personId: identity.personId,
    vmId: host.vmId,
    nativeWorkspaceId,
    cwd: '/work/employees/' + selection.employeeInstanceId,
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
  const nativeSessionId = randomUUID();
  const brief = await db.begin(async (tx) => {
    const brief = await prepareBrandMediaAiInput(tx, context, ticket, signal);
    const profile = await readLockedPersonVmEmployeeInstructions(tx, identity);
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
    return brief;
  });
  const text = brandMediaAiPrompt(ticket, brief.brief);
  const address = { ...target, nativeSessionId };
  const task = await queue.enqueuePrompt(
    context,
    address,
    {
      requestId: ticket.input.requestId,
      input: brandMediaAiQueueInput(ticket, nativeSessionId, text),
    },
    signal,
    (tx, binding) =>
      guardBrandMediaAiEnqueue(tx, context, ticket, binding, signal),
  );
  const binding = {
    ...address,
    parentNativeSessionId: null,
    preset,
  } satisfies DEntryEmployeeSessionBinding;
  return {
    task,
    binding,
    text,
    async finish() {
      // The model fixture supplies the A5 Run start above. Close it only
      // after the native terminal, then let the real A4 guard check it.
      const [run] = await db`update allrice_runs set state='succeeded'
        where id=${task.id} and state='running' returning id`;
      if (!run) throw Error('Missing running BrandMedia A5 fixture Run');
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
        async accept(messageId: string, cursor: number) {
          const receipt = await queue.accepted(host, armed, {
            receiptId: randomUUID(),
            messageId,
            cursor,
          });
          if (!receipt)
            throw Error('Fixture did not accept the BrandMedia A4 task');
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
        },
      };
    },
  };
}
