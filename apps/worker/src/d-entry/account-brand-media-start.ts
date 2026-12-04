import type { BrandMediaAiTicket, RequestContext } from '@allrice/contracts';
import {
  BrandMediaAiAlreadyAdmitted,
  assertBrandMediaAiTicket,
  assertDEntryAccountHostWriter,
  brandMediaAiPrompt,
  brandMediaAiQueueInput,
  brandMediaAiThread,
  createDEntryTaskQueue,
  findBrandMediaAiRun,
  getDatabase,
  guardBrandMediaAiEnqueue,
  openDEntryAccountThread,
  prepareBrandMediaAiInput,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { LocalStorageAdapter } from '@allrice/storage';
import type { createStageAAccountPersonVm } from '../native-web/account-runtime.js';

export function accountBrandMediaStorage() {
  return new LocalStorageAdapter(
    process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
  );
}

export async function startAccountBrandMedia(
  runtime: ReturnType<typeof createStageAAccountPersonVm>,
  context: RequestContext,
  ticket: BrandMediaAiTicket,
  signal: AbortSignal,
) {
  const db = getDatabase();
  const initial = await db.begin(async (tx) => {
    await assertBrandMediaAiTicket(tx, context, ticket, signal);
    const existing = await findBrandMediaAiRun(tx, ticket);
    return existing
      ? { existing }
      : { prompt: await prepareBrandMediaAiInput(tx, context, ticket, signal) };
  });
  if (initial.existing) return initial.existing;
  const { organizationId, personId, workspaceId, employeeInstanceId } =
    ticket.identity;
  const binding = await runtime.service.resolve(context, signal);
  await runtime.service.assertCurrentBinding(context, binding, signal);
  const control = await runtime.runningControl(binding, signal);
  const active = control.revoked
    ? AbortSignal.any([signal, control.revoked])
    : signal;
  const { host } = control;
  const selection = await openDEntryAccountThread(
    context,
    { workspaceId, employeeInstanceId },
    brandMediaAiThread(ticket),
    active,
    async (tx) => {
      await assertBrandMediaAiTicket(tx, context, ticket, active);
      await assertDEntryAccountHostWriter(tx, host, true);
    },
    'brand-media',
  );
  const identity = await requireDEntryNativeIdentity(context, selection);
  const root = await runtime.openWorkbenchRoot(
    context,
    binding,
    identity,
    active,
  );
  const { brief } = initial.prompt;
  const document =
    'document' in initial.prompt ? initial.prompt.document : undefined;
  let previousText: string | undefined;
  if (document) {
    const reader = (await accountBrandMediaStorage().get(document)).getReader();
    try {
      // Consume only the original bounded, immutable text deliverable.
      const decoder = new TextDecoder();
      previousText = '';
      while (previousText.length < 50_000) {
        active.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        previousText += decoder.decode(value, { stream: true });
      }
      previousText = previousText.slice(0, 50_000) + decoder.decode();
    } finally {
      await reader.cancel();
    }
  }
  const prompt = brandMediaAiPrompt(ticket, {
    ...brief,
    ...(previousText && { previousText }),
  });
  const queue = createDEntryTaskQueue(undefined, runtime.store, {
    requireCutover: true,
  });
  let admitted;
  try {
    admitted = await queue.enqueuePrompt(
      context,
      {
        organizationId,
        personId,
        vmId: root.vmId,
        nativeSessionId: root.nativeSessionId,
      },
      {
        requestId: ticket.input.requestId,
        input: brandMediaAiQueueInput(ticket, root.nativeSessionId, prompt),
      },
      active,
      async (tx, source) => {
        await guardBrandMediaAiEnqueue(tx, context, ticket, source, active);
        await assertDEntryAccountHostWriter(tx, host, true);
      },
    );
  } catch (error) {
    if (error instanceof BrandMediaAiAlreadyAdmitted) return error.run;
    throw error;
  }
  return { id: admitted.id, input: ticket.input, state: 'queued' as const };
}
