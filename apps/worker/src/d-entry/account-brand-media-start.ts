import {
  brandMediaPluginPublished,
  brandMediaAiDraftLimit,
  type BrandMediaAiTicket,
  type KnowledgeRetrievalResult,
  type RequestContext,
} from '@allrice/contracts';
import {
  EmployeeModuleError,
  BrandMediaAiAlreadyAdmitted,
  BrandMediaError,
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
import { readKnowledgeText } from '../knowledge.js';
import {
  extractReferenceDocumentBytes,
  verifiedDocumentBytes,
} from '../reference-processing.js';

type AccountRuntime = ReturnType<typeof createStageAAccountPersonVm>;
type BrandMediaHost = Pick<AccountRuntime, 'openWorkbenchRoot' | 'store'> & {
  service: Pick<AccountRuntime['service'], 'resolve' | 'assertCurrentBinding'>;
  runningControl(
    ...args: Parameters<AccountRuntime['runningControl']>
  ): Promise<
    Pick<
      Awaited<ReturnType<AccountRuntime['runningControl']>>,
      'host' | 'revoked'
    >
  >;
};

export function accountBrandMediaStorage() {
  return new LocalStorageAdapter(
    process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
  );
}

export async function startAccountBrandMedia(
  runtime: BrandMediaHost,
  context: RequestContext,
  ticket: BrandMediaAiTicket,
  signal: AbortSignal,
) {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const db = getDatabase();
  const initial = await db.begin(async (tx) => {
    await assertBrandMediaAiTicket(tx, context, ticket, signal);
    const existing = await findBrandMediaAiRun(tx, ticket);
    return existing
      ? { existing }
      : { prompt: await prepareBrandMediaAiInput(tx, context, ticket, signal) };
  });
  if (initial.existing) return initial.existing;
  const { brief } = initial.prompt;
  const material =
    'material' in initial.prompt ? initial.prompt.material : undefined;
  const sources = material?.sources ?? initial.prompt.sources;
  const frozen: BrandMediaAiTicket = {
    identity: ticket.identity,
    bindingRevision: ticket.bindingRevision,
    input: ticket.input,
    ...(sources && { sources }),
  };
  const storage = accountBrandMediaStorage();
  let previousText: string | undefined;
  if (material?.body) {
    if (material.body.sizeBytes > 4 * brandMediaAiDraftLimit)
      throw new BrandMediaError('source_too_long');
    previousText = await readKnowledgeText(storage, material.body, true, {
      preserveText: true,
    });
    if (previousText.length > brandMediaAiDraftLimit)
      throw new BrandMediaError('source_too_long');
  }
  const excerpts = material?.excerpts ?? [];
  const references = excerpts.map(({ content, citation }) => ({
    label: citation.label,
    content,
  }));
  let referenceCharacters = references.reduce(
    (size, { content }) => size + content.length,
    0,
  );
  for (const [index, file] of (material?.files ?? []).entries()) {
    signal.throwIfAborted();
    const textFile =
      file.object.mediaType.startsWith('text/') ||
      file.object.mediaType === 'application/json';
    const label = file.fileName ?? '参考资料 ' + (index + 1);
    let content: string;
    try {
      content = textFile
        ? await readKnowledgeText(storage, file.object, true, {
            preserveText: true,
          })
        : (
            await extractReferenceDocumentBytes(
              await verifiedDocumentBytes(storage, file.object, signal),
              file.object.mediaType,
              label,
              signal,
            )
          ).text;
    } catch {
      signal.throwIfAborted();
      throw new BrandMediaError('source_text_unavailable');
    }
    if (!content.trim()) throw new BrandMediaError('source_text_unavailable');
    referenceCharacters += content.length;
    references.push({ label, content });
  }
  if (referenceCharacters > brandMediaAiDraftLimit)
    throw new BrandMediaError('source_too_long');
  const prompt = brandMediaAiPrompt(frozen, {
    ...brief,
    ...(previousText !== undefined && { previousText }),
    ...(references.length > 0 && { references }),
  });
  return admitBrandMediaPrompt(
    runtime,
    context,
    frozen,
    prompt,
    excerpts,
    signal,
  );
}

/** Use the hidden root only for durable A4 admission. Opening the workspace
 * can reuse its visible selection without provisioning this execution root. */
async function admitBrandMediaPrompt(
  runtime: BrandMediaHost,
  context: RequestContext,
  ticket: BrandMediaAiTicket,
  prompt: string,
  excerpts: KnowledgeRetrievalResult[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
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
        input: brandMediaAiQueueInput(
          ticket,
          root.nativeSessionId,
          prompt,
          excerpts,
        ),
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
