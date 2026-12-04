import { createHash, randomUUID } from 'node:crypto';
import {
  resolveImageModel,
  type BrandMediaAiOutput,
  type BrandMediaAiTicket,
} from '@allrice/contracts';
import {
  BrandMediaError,
  brandMediaAiScope,
  brandMediaAiThread,
  DataAccessError,
  getDatabase,
  prepareBrandMediaAiInput,
  publishBrandMediaAiFile,
  readBrandMediaAiReceipt,
  requireEnabledCodexSubscription,
  readPlatformModelSettings,
  recordBrandMediaAiUnknown,
  settleBrandMediaAi,
} from '@allrice/database';
import {
  CodexImageGenerationFailedError,
  requestCodexImage,
} from '../codex-image-broker.js';
import { accountBrandMediaStorage } from '../d-entry/account-brand-media-start.js';
import { decodeGeneratedPng } from '../tool-broker/handlers/image.js';
import type { RequestContext } from '@allrice/contracts';

type Authority = <T>(
  tx: Parameters<typeof settleBrandMediaAi>[0],
  operation: (
    context: RequestContext,
    ticket: BrandMediaAiTicket,
    runId: string,
  ) => Promise<T>,
) => Promise<T>;

const invalid = () => new BrandMediaError('source_reference_invalid');
const imageFailureCodes = new Set([
  'IMAGE_AUTH_REQUIRED',
  'IMAGE_SEND_AUTHORITY_DENIED',
  'IMAGE_RATE_LIMITED',
  'IMAGE_MODEL_UNAVAILABLE',
  'IMAGE_GENERATION_FAILED',
]);

/** The caller holds the current account Guest and A5 proof for the native
 * message. No model argument can choose a scope, destination or credential. */
export async function deliverAccountBrandMedia(
  current: Authority,
  output: BrandMediaAiOutput,
  signal: AbortSignal,
  generateImage = requestCodexImage,
) {
  const db = getDatabase();
  const initial = await db.begin((tx) =>
    current(tx, async (context, ticket, runId) => {
      const scope = brandMediaAiScope(ticket);
      const receipt = await readBrandMediaAiReceipt(tx, scope, runId);
      return { context, ticket, runId, scope, receipt };
    }),
  );
  if (initial.receipt) return { state: initial.receipt.state };
  const { ticket, runId, scope } = initial;
  signal.throwIfAborted();
  if (ticket.input.operation === 'topics') {
    if (!output.candidates) throw invalid();
    const receipt = await db.begin((tx) =>
      current(tx, () => settleBrandMediaAi(tx, ticket, runId, output)),
    );
    return { state: receipt.state };
  }
  const write = (bytes: Uint8Array, format: 'text' | 'png') =>
    publishBrandMediaAiFile(
      ticket,
      runId,
      { bytes, format },
      accountBrandMediaStorage(),
      (tx) => current(tx, async () => signal.throwIfAborted()),
      signal,
    );
  if (ticket.input.operation !== 'image') {
    if (!output.draft) throw invalid();
    const file = await write(Buffer.from(output.draft.text), 'text');
    const receipt = await db.begin((tx) =>
      current(tx, () => settleBrandMediaAi(tx, ticket, runId, output, file)),
    );
    return { state: receipt.state };
  }

  if (!output.image) throw invalid();
  const description = ticket.input.description;
  const claim = await db.begin((tx) =>
    current(tx, async (context) => {
      await prepareBrandMediaAiInput(tx, context, ticket, signal);
      const { configuration, revision } = await readPlatformModelSettings(tx);
      if (!configuration.imagesEnabled)
        throw new DataAccessError('authorization_denied');
      const subscriptionSlot = await requireEnabledCodexSubscription(tx);
      // At most one outbound effect for this native Run, including when a Guest
      // retries a tool call after the reply or Worker was lost.
      await tx`select pg_advisory_xact_lock(hashtextextended(${'image:' + runId},0))`;
      const [prior] =
        await tx`select status from allrice_image_operations where run_id=${runId}`;
      if (prior) return null;
      const id = randomUUID();
      const imageModel = resolveImageModel(configuration, {});
      await tx`insert into allrice_image_operations
      (id,organization_id,workspace_id,owner_id,run_id,session_id,call_id,input_digest,operation,work_model,image_model,status)
      values (${id},${scope.organizationId},${scope.workspaceId},${scope.ownerId},${runId},
        ${brandMediaAiThread(ticket)},'brand-media:ai-image',${'sha256:' + createHash('sha256').update(description).digest('hex')},
        'generate',${configuration.workModel},${imageModel},'running')`;
      return {
        id,
        configuration: { ...configuration, imageModel },
        revision,
        subscriptionSlot,
      };
    }),
  );
  if (!claim) return { state: 'uncertain' };

  async function recordProvider(receipt: {
    usage: {
      inputTokens: number;
      cachedInputTokens: number | null;
      outputTokens: number;
    } | null;
    requestId: string | null;
  }) {
    // Accounting evidence belongs to the provider effect already incurred,
    // even if access was withdrawn before results could be attached.
    await db`update allrice_image_operations set usage=${receipt.usage ? db.json(receipt.usage) : null},
      provider_request_id=${receipt.requestId}
      where id=${claim!.id} and run_id=${runId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} and status='running'`;
  }

  try {
    const result = await generateImage({
      configuration: claim.configuration,
      prompt: description,
      subscriptionSlot: claim.subscriptionSlot,
      signal,
      dispatchBrandMedia: (send) =>
        db.begin((tx) =>
          current(tx, async (context) => {
            await prepareBrandMediaAiInput(tx, context, ticket, signal);
            if (
              (await readPlatformModelSettings(tx)).revision !==
                claim.revision ||
              (await requireEnabledCodexSubscription(tx)) !==
                claim.subscriptionSlot
            )
              throw new DataAccessError('authorization_denied');
            signal.throwIfAborted();
            await send();
          }),
        ),
    });
    await recordProvider(result);
    const file = await write(
      decodeGeneratedPng(result.imageBase64).bytes,
      'png',
    );
    const receipt = await db.begin((tx) =>
      current(tx, async () => {
        await tx`update allrice_image_operations set status='succeeded',completed_at=now(),
        result=${tx.json({ modelContent: JSON.stringify(file), summary: '已生成配图' })}
        where id=${claim.id} and run_id=${runId} and status='running'`;
        return settleBrandMediaAi(tx, ticket, runId, output, file, claim.id);
      }),
    );
    return { state: receipt.state };
  } catch (error) {
    if (error instanceof CodexImageGenerationFailedError)
      await recordProvider(error.receipt);
    const code =
      error instanceof Error && 'code' in error ? String(error.code) : '';
    const known = imageFailureCodes.has(code);
    await db`update allrice_image_operations set status=${known ? 'failed' : 'unknown'},
      completed_at=now(),error_code=${known ? code : 'IMAGE_RESULT_UNKNOWN'}
      where id=${claim.id} and run_id=${runId} and status='running'`;
    if (!known)
      await db.begin((tx) => recordBrandMediaAiUnknown(tx, ticket, runId));
    throw error;
  }
}
