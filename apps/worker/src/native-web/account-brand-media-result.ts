import { createHash, randomUUID } from 'node:crypto';
import {
  resolveImageModel,
  PlatformModelConfigurationSchema,
  type BrandMediaAiOutput,
  type BrandMediaAiTicket,
  type CodexImageReceipt,
} from '@allrice/contracts';
import {
  brandMediaAiScope,
  brandMediaAiThread,
  DataAccessError,
  getDatabase,
  lockBrandMediaAiSettlement,
  lockDEntryAccountModelSelection,
  prepareBrandMediaAiInput,
  publishBrandMediaAiFile,
  readBrandMediaAiReceipt,
  readBrandMediaAiSourceDeadline,
  readDEntryAccountModelSelection,
  readPlatformModelSettings,
  recordBrandMediaAiUnknown,
  settleBrandMediaAi,
  withDEntryAccountFirstModelDispatch,
  withDEntryAccountModelPoolDispatch,
} from '@allrice/database';
import {
  CodexImageGenerationFailedError,
  CodexImageOutcomeUnknownError,
  requestCodexImage,
} from '../codex-image-broker.js';
import { accountBrandMediaStorage } from '../d-entry/account-brand-media-start.js';
import { decodeGeneratedPng } from '../tool-broker/handlers/image.js';
import {
  openBrandMediaImageMeter,
  readBrandMediaImageModel,
  brandMediaImageBeforeSend,
} from './account-brand-media-image-meter.js';
import type { RequestContext } from '@allrice/contracts';

type Authority = <T>(
  tx: Parameters<typeof settleBrandMediaAi>[0],
  operation: (
    context: RequestContext,
    ticket: BrandMediaAiTicket,
    runId: string,
  ) => Promise<T>,
) => Promise<T>;

export class BrandMediaAiOutputMismatch extends Error {
  constructor() {
    super('BrandMedia output does not match the admitted operation');
  }
}
const imageRefusalCodes = new Set([
  'IMAGE_AUTH_REQUIRED',
  'IMAGE_SEND_AUTHORITY_DENIED',
  'IMAGE_RATE_LIMITED',
  'IMAGE_MODEL_UNAVAILABLE',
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
      const receipt =
        ticket.input.operation === 'topics' && output.candidates
          ? await settleBrandMediaAi(tx, ticket, runId, output)
          : await readBrandMediaAiReceipt(tx, scope, runId);
      return { context, ticket, runId, scope, receipt };
    }),
  );
  if (initial.receipt) return { state: initial.receipt.state };
  const { ticket, runId, scope } = initial;
  signal.throwIfAborted();
  if (ticket.input.operation === 'topics')
    throw new BrandMediaAiOutputMismatch();
  type Tx = Parameters<typeof settleBrandMediaAi>[0];
  const write = (
    bytes: Uint8Array,
    format: 'text' | 'png',
    apply: (
      tx: Tx,
      file: NonNullable<Parameters<typeof settleBrandMediaAi>[4]>,
    ) => ReturnType<typeof settleBrandMediaAi>,
  ) =>
    publishBrandMediaAiFile(
      ticket,
      runId,
      { bytes, format },
      accountBrandMediaStorage(),
      (tx) => current(tx, async () => signal.throwIfAborted()),
      apply,
      signal,
    );
  if (ticket.input.operation !== 'image') {
    if (!output.draft) throw new BrandMediaAiOutputMismatch();
    const receipt = await write(
      Buffer.from(output.draft.text),
      'text',
      (tx, file) => settleBrandMediaAi(tx, ticket, runId, output, file),
    );
    return { state: receipt.state };
  }

  if (!output.image) throw new BrandMediaAiOutputMismatch();
  const description = ticket.input.description;
  const claim = await db.begin((tx) =>
    current(tx, async (context) => {
      await prepareBrandMediaAiInput(tx, context, ticket, signal);
      const { configuration, revision } = await readPlatformModelSettings(tx);
      if (!configuration.imagesEnabled)
        throw new DataAccessError('authorization_denied');
      const model = await readBrandMediaImageModel(
        tx,
        ticket,
        runId,
        configuration.connectionId,
      );
      const [subscription] = await tx<{ slot: 1 | 2; revision: string }[]>`
        select slot,extract(epoch from updated_at)::text as revision
        from allrice_codex_subscriptions where enabled`;
      if (!subscription) throw new DataAccessError('authorization_denied');
      await lockBrandMediaAiSettlement(tx, runId);
      if (await readBrandMediaAiReceipt(tx, scope, runId)) return null;
      // At most one outbound effect for this native Run, including when a Guest
      // retries a tool call after the reply or Worker was lost.
      await tx`select pg_advisory_xact_lock(hashtextextended(${'image:' + runId},0))`;
      const [prior] =
        await tx`select status from allrice_image_operations where run_id=${runId}`;
      if (prior)
        return {
          kind: 'existing' as const,
          state: prior.status === 'failed' ? 'failed' : 'uncertain',
        };
      const id = randomUUID();
      const imageModel = resolveImageModel(configuration, {});
      await tx`insert into allrice_image_operations
      (id,organization_id,workspace_id,owner_id,run_id,session_id,call_id,input_digest,operation,work_model,image_model,status,error_code)
      values (${id},${scope.organizationId},${scope.workspaceId},${scope.ownerId},${runId},
        ${brandMediaAiThread(ticket)},'brand-media:ai-image',${'sha256:' + createHash('sha256').update(description).digest('hex')},
        'generate',${model.model},${imageModel},'running',${brandMediaImageBeforeSend})`;
      return {
        kind: 'reserved' as const,
        id,
        meter: await openBrandMediaImageMeter(
          model,
          id,
          imageModel,
          description,
          signal,
          tx,
        ),
        configuration: PlatformModelConfigurationSchema.parse({
          ...configuration,
          workModel: model.model,
          imageModel,
        }),
        revision,
        codex: { ...subscription, connectionId: configuration.connectionId },
        model,
      };
    }),
  );
  if (!claim) return { state: 'uncertain' };
  if (claim.kind === 'existing') return { state: claim.state };
  const { id: operationId } = claim;
  let settleMeter: typeof claim.meter | undefined = claim.meter;
  let dispatchObserved: boolean | null = false;
  let providerTransportJoined = false;
  type ProviderReceipt = Pick<CodexImageReceipt, 'usage' | 'requestId'>;
  let providerResult: ProviderReceipt | undefined;

  async function recordProvider(tx: Tx, receipt: ProviderReceipt) {
    // Accounting evidence belongs to the provider effect already incurred,
    // even if access was withdrawn before results could be attached.
    await tx`update allrice_image_operations set usage=${receipt.usage ? tx.json(receipt.usage) : null},
      provider_request_id=${receipt.requestId}
      where id=${operationId} and run_id=${runId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} and status in ('running','unknown')`;
  }

  try {
    const result = await generateImage({
      configuration: claim.configuration,
      prompt: description,
      subscriptionSlot: claim.codex.slot,
      signal,
      dispatchBrandMedia: async (send) => {
        // This marker is committed before dispatch. It cannot roll back after
        // an upstream write if the Worker loses its database connection.
        await db.begin((tx) =>
          current(tx, async () => {
            const [reserved] =
              await tx`update allrice_image_operations set error_code=null
              where id=${operationId} and run_id=${runId} and status='running'
                and error_code=${brandMediaImageBeforeSend} returning id`;
            if (!reserved) throw new DataAccessError('authorization_denied');
          }),
        );
        await db.begin((tx) =>
          current(tx, async (context) => {
            await prepareBrandMediaAiInput(tx, context, ticket, signal);
            const assertSourcesCurrent = await readBrandMediaAiSourceDeadline(
              tx,
              ticket,
            );
            await lockDEntryAccountModelSelection(tx, ticket.identity);
            const saved = await readDEntryAccountModelSelection(
              ticket.identity,
              tx,
              true,
            );
            if (
              saved &&
              (saved.connectionId !== claim.codex.connectionId ||
                saved.selected.model !== claim.model.model ||
                saved.selected.reasoningEffort !==
                  claim.model.accountModelSelection?.reasoningEffort)
            )
              throw new DataAccessError('authorization_denied');
            if (
              (await readPlatformModelSettings(tx, true)).revision !==
              claim.revision
            )
              throw new DataAccessError('authorization_denied');
            await withDEntryAccountModelPoolDispatch(
              ticket.identity,
              {
                ...claim.model.accountModelSelection!,
                model: claim.model.model,
              },
              signal,
              (locked) =>
                withDEntryAccountFirstModelDispatch(
                  context,
                  { ...ticket.identity, codex: claim.codex },
                  signal,
                  async (assertLoginCurrent) => {
                    await send(() => {
                      assertLoginCurrent?.();
                      assertSourcesCurrent?.();
                      dispatchObserved = null;
                    });
                    dispatchObserved = true;
                  },
                  locked,
                ),
              tx,
            );
          }),
        );
      },
    });
    providerResult = result;
    providerTransportJoined = result.transportJoined !== false;
    await db.begin(async (tx) => {
      await lockBrandMediaAiSettlement(tx, runId);
      await claim.meter(
        {
          usage: result.usage,
          dispatchObserved,
          terminal: 'completed',
          outcome: providerTransportJoined ? 'closed' : 'unknown',
          relayJoined: providerTransportJoined,
        },
        tx,
      );
      await recordProvider(tx, result);
    });
    settleMeter = undefined;
    const receipt = await write(
      decodeGeneratedPng(result.imageBase64).bytes,
      'png',
      async (tx, file) => {
        await tx`update allrice_image_operations set status='succeeded',completed_at=now(),
        result=${tx.json({ modelContent: JSON.stringify(file), summary: '已生成配图' })}
        where id=${operationId} and run_id=${runId} and status='running'`;
        return settleBrandMediaAi(tx, ticket, runId, output, file, operationId);
      },
    );
    return { state: receipt.state };
  } catch (error) {
    const failure =
      error instanceof CodexImageGenerationFailedError ? error.receipt : null;
    const receipt =
      providerResult ??
      failure ??
      (error instanceof CodexImageOutcomeUnknownError ? error.receipt : null);
    const code =
      error instanceof Error && 'code' in error ? String(error.code) : '';
    const joined = providerResult
      ? providerTransportJoined
      : error instanceof CodexImageOutcomeUnknownError ||
          error instanceof CodexImageGenerationFailedError
        ? error.transportJoined
        : receipt !== null ||
          imageRefusalCodes.has(code) ||
          code === 'IMAGE_RESULT_UNKNOWN' ||
          code === 'IMAGE_CANCELED' ||
          code === 'IMAGE_RESULT_INVALID';
    const known =
      providerResult !== undefined ||
      dispatchObserved === false ||
      failure !== null ||
      imageRefusalCodes.has(code);
    await db.begin(async (tx) => {
      await lockBrandMediaAiSettlement(tx, runId);
      await settleMeter?.(
        {
          usage: receipt?.usage ?? null,
          dispatchObserved,
          httpStatus:
            receipt &&
            'httpStatus' in receipt &&
            typeof receipt.httpStatus === 'number'
              ? receipt.httpStatus
              : undefined,
          terminal: providerResult ? 'completed' : failure ? 'failed' : null,
          outcome:
            providerResult && joined
              ? 'closed'
              : known && (joined || dispatchObserved === false)
                ? 'failed'
                : 'unknown',
          relayJoined: joined,
        },
        tx,
      );
      if (receipt) await recordProvider(tx, receipt);
      await tx`update allrice_image_operations set status=${known ? 'failed' : 'unknown'},
        completed_at=now(),error_code=${providerResult ? 'IMAGE_DELIVERY_FAILED' : known ? code : 'IMAGE_RESULT_UNKNOWN'}
        where id=${operationId} and run_id=${runId} and status in ('running','unknown')`;
      if (!known) await recordBrandMediaAiUnknown(tx, ticket, runId);
    });
    throw error;
  }
}
