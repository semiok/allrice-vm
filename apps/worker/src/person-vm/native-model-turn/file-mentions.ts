import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { NativeScheduledMessage } from '../../native-web/owner.js';
import type {
  BusinessTransaction,
  NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import {
  decodeEmployeeFileMention,
  encodeReferenceShortId,
  encodeEmployeeFileMention,
  maximumEmployeeFileMentionPdfPage,
  parseReferenceLink,
  referenceImagePolicy,
  type DEntryIdentity,
  type EmployeeFileMention,
  type StoragePort,
} from '@allrice/contracts';
import {
  createApplicationBuiltinModuleAuthority,
  readApplicationBuiltinModules,
  readReferenceBytes,
  ReferenceImageReadError,
  withEmployeeFileMentions,
  type EmployeeFileMentionTarget,
} from '@allrice/database';
import {
  openReferenceArchive,
  referenceArchivePolicy,
} from '@allrice/file-archives';
import {
  ModelGatewayError,
  type ModelCallBinding,
  type GatewayModelInput,
  type ModelVisualReference,
  type PreparedModelReferences,
} from '@allrice/model-gateway';
import { LocalStorageAdapter } from '@allrice/storage';
import {
  PdfReadError,
  renderPdfPage,
} from '@allrice/office-runtime/pdf-reader';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  builtInEmployeeHosts,
  configuredPortalEntries,
  legacyEmployeeHosts,
  loopbackHosts,
} from '../../../../web/server/portal-hosts.mjs';
import { maximumDocumentBytes, parseDocument } from '../../document-reader.js';
import { HandlerError } from '../../errors.js';
import {
  prepareVisualReference,
  visualReferenceDimension,
} from './model-images.js';

type Messages = GatewayModelInput['messages'];
type ReferenceBlock = Extract<
  Messages[number]['content'][number],
  { type: 'text' | 'image' }
>;
const maximumMentions = 3;
const maximumCharacters = 300_000;
const pageCharacters = 120_000;
const deny = () => new ModelGatewayError('AUTHORIZATION_DENIED');

type MaterialLink = NonNullable<ReturnType<typeof parseReferenceLink>>;
type Mention =
  | { index: number; mention: EmployeeFileMention }
  | { index: number; location: MaterialLink; url: string };

function collectMentions(
  messages: Messages,
  adopted: ReadonlySet<string>,
  trustedOrigins: ReadonlySet<string>,
  scheduled: ReadonlyMap<string, string>,
) {
  // A native turn can adopt several queued or steered messages. Only the
  // already-proven occurrences may trigger sourcing, not retained history.
  const mentions: Mention[] = [];
  const links: Mention[] = [];
  const unique = new Set<string>();
  const add = (key: string, value: Mention) => {
    if (unique.has(key)) return;
    if ('location' in value && links.length >= maximumMentions) return;
    unique.add(key);
    if ('location' in value) links.push(value);
    else {
      mentions.push(value);
      if (mentions.length > maximumMentions) throw deny();
    }
  };
  try {
    for (const [index, message] of messages.entries()) {
      if (!message.id) continue;
      const texts: string[] = [];
      const scheduleDigest = scheduled.get(message.id);
      if (scheduleDigest !== undefined) {
        if (message.role !== 'user' && message.role !== 'developer')
          throw deny();
        const body = message.content[0];
        if (
          message.content.length !== 1 ||
          body?.type !== 'text' ||
          createHash('sha256').update(body.text).digest('hex') !==
            scheduleDigest
        )
          throw deny();
        const encoded = body.text.split('\n')[2];
        const marker = 'reminders_json: ';
        if (!encoded?.startsWith(marker)) throw deny();
        for (const { reminder_prompt } of z
          .array(
            z.object({
              reminder_prompt: z.string(),
            }),
          )
          .parse(JSON.parse(encoded.slice(marker.length))))
          texts.push(reminder_prompt);
      } else if (
        message.role === 'user' &&
        message.source?.kind === 'user' &&
        adopted.has(message.id)
      ) {
        for (const block of message.content)
          if (block?.type === 'text' && typeof block.text === 'string')
            texts.push(block.text);
      }
      for (const text of texts) {
        for (const line of text.split('\n')) {
          const mention = decodeEmployeeFileMention(line.trim());
          if (mention) {
            add(index + ':' + encodeEmployeeFileMention(mention), {
              index,
              mention,
            });
            continue;
          }
          // Find URLs in pasted prose and Markdown. A URL is only a locator:
          // the owning workspace never makes an outbound request to read it.
          for (const [matched] of line.matchAll(
            /https?:\/\/[^\s<>"'(){}，。；！？、（）“”‘’《》【】]+/g,
          )) {
            const url = matched.replace(/[.,;!?\]]+$/, '');
            const location = parseReferenceLink(url, trustedOrigins);
            if (location)
              add(index + ':' + JSON.stringify(location), {
                index,
                location,
                url,
              });
          }
        }
      }
    }
  } catch {
    throw deny();
  }
  return mentions.concat(links.slice(0, maximumMentions - mentions.length));
}

function position(text: string, index: number) {
  const point = text.charCodeAt(index);
  return point >= 0xdc00 && point <= 0xdfff ? index - 1 : index;
}

export function createProductionFileMentionContext(
  storage: Pick<StoragePort, 'get'> = new LocalStorageAdapter(
    process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
  ),
  builtin = createApplicationBuiltinModuleAuthority('worker'),
) {
  const trustedOrigins = new Set(
    [
      ...builtInEmployeeHosts,
      'allricevm.bplabs.xyz',
      ...Object.values(legacyEmployeeHosts).flat(),
      ...configuredPortalEntries('ALLRICE_EMPLOYEE_PORTAL_HOSTS').map(
        ({ authority }) => authority,
      ),
    ].map((authority) => 'https://' + authority),
  );
  const localPort = Number(process.env.ALLRICE_WEB_PORT ?? 3000);
  if (Number.isInteger(localPort) && localPort > 0 && localPort < 65536)
    for (const host of loopbackHosts) {
      const authority = host.includes(':') ? `[${host}]` : host;
      trustedOrigins.add(new URL(`http://${authority}:${localPort}`).origin);
    }
  return async (
    call: ModelCallBinding,
    messages: Messages,
    adopted: ReadonlySet<string>,
    signal: AbortSignal,
    business?: NativeModelBusinessAdmission,
    reminders: readonly NativeScheduledMessage[] = [],
    assertVisualInput?: (signal: AbortSignal) => Promise<void>,
  ): Promise<PreparedModelReferences | undefined> => {
    const scheduled = new Map(
      reminders.map(({ messageId, digest }) => [messageId, digest]),
    );
    const mentions = collectMentions(
      messages,
      adopted,
      trustedOrigins,
      scheduled,
    );
    if (!mentions.length) return;
    const { context } = call;
    const { workspaceId } = context;
    if (
      !workspaceId ||
      context.actor.type !== 'user' ||
      mentions.some(
        (item) =>
          'mention' in item && item.mention.threadId !== call.allriceThreadRef,
      )
    )
      throw deny();
    const owner = {
      workspaceId,
      employeeInstanceId: call.employeeInstanceId,
      threadId: call.allriceThreadRef,
      employeeVersionId: call.employeeRelease,
    };
    const targets: EmployeeFileMentionTarget[] = mentions.map((item) =>
      'mention' in item
        ? item.mention.pin
        : { kind: 'material-link', location: item.location },
    );
    // Complete the existing build attestation before either admission takes a
    // transaction. The in-transaction module check reuses its boot result.
    await readApplicationBuiltinModules('worker');
    const modules = new Set(
      targets.map(({ kind }) =>
        kind === 'deliverable' ? 'deliverables' : 'enterprise-materials',
      ),
    );
    async function requireModules(
      identity: DEntryIdentity,
      active: AbortSignal,
    ) {
      for (const moduleId of modules)
        await builtin.require({ moduleId, context, identity }, active);
    }
    const files = business
      ? await business.withReferences(targets, signal, async (files) => files)
      : await withEmployeeFileMentions(
          context,
          owner,
          targets,
          signal,
          (identity) => requireModules(identity, signal),
          async (current) => current,
        );
    const readable: NonNullable<(typeof files)[number]>[] = [];
    const unavailable =
      'AllRice 当前无法读取这条企业资料分享链接。请说明未读取，无需访问登录页面。';
    const additions = new Map<number, ReferenceBlock[]>();
    const visualReferences: ModelVisualReference[] = [];
    function append(index: number, text: string, image?: ModelVisualReference) {
      const content = additions.get(index) ?? [];
      content.push({ type: 'text', text });
      if (image) {
        content.push({ type: 'image', attachment: image.ref });
        visualReferences.push(image);
      }
      additions.set(index, content);
    }
    let visionChecked = false;
    async function requireVision(index: number) {
      if (!assertVisualInput || messages[index]?.role !== 'user')
        throw new ModelGatewayError('REFERENCE_VISUAL_MODEL_REQUIRED');
      if (!visionChecked) {
        await assertVisualInput(signal);
        visionChecked = true;
      }
    }
    for (const [fileIndex, file] of files.entries()) {
      const item = mentions[fileIndex]!;
      const { index } = item;
      if (!file) {
        append(index, unavailable);
        continue;
      }
      const mention =
        'mention' in item
          ? item.mention
          : {
              threadId: call.allriceThreadRef,
              label: [...file.fileName].slice(0, 80).join(''),
              pin: file.pin,
              pdfPage: item.location.pdfPage,
              offset: undefined,
            };
      signal.throwIfAborted();
      let text: string;
      let parserLimit = false;
      let nextPage: number | undefined;
      const raster =
        file.pin.kind === 'material' &&
        (file.image || file.object.mediaType === 'image/webp');
      const pdf =
        file.object.mediaType === 'application/pdf' ||
        file.fileName.toLowerCase().endsWith('.pdf');
      using readLifetime = createLinkedAbortSignal([signal], {
        timeoutMs:
          raster || (file.pin.kind === 'material' && pdf)
            ? referenceImagePolicy.operationMilliseconds
            : undefined,
      });
      const reading = readLifetime.signal;
      try {
        if (raster) {
          if (mention.pdfPage !== undefined || mention.offset)
            throw new ModelGatewayError('REFERENCE_VISUAL_INVALID');
          await requireVision(index);
        }
        const bytes = await readReferenceBytes(
          storage,
          file.object,
          file.archive
            ? referenceArchivePolicy.maximumBytes
            : maximumDocumentBytes,
          file.archive ? 'archive_bytes' : 'operation_budget',
          reading,
        );
        if (raster) {
          const image = await prepareVisualReference(
            call,
            bytes,
            file.image ? undefined : 'image/webp',
            reading,
          );
          readable.push(file);
          append(
            index,
            '授权引用图片，仅供参考。' +
              JSON.stringify({
                fileName: file.fileName,
                pin: file.pin,
                kind: 'image',
              }),
            image,
          );
          continue;
        } else if (file.archive) {
          if (mention.pdfPage !== undefined) throw deny();
          const zip = await openReferenceArchive(bytes, { signal: reading });
          try {
            text = JSON.stringify(
              zip.entries.map(({ path, kind, declaredBytes }) => ({
                path,
                kind,
                declaredBytes,
              })),
            );
          } finally {
            zip.close();
          }
        } else {
          if (!pdf && mention.pdfPage !== undefined) throw deny();
          const page = mention.pdfPage ?? 1;
          const parsed = await parseDocument({
            bytes,
            fileName: file.fileName,
            mediaType: file.object.mediaType,
            maximumCharacters,
            ...(pdf && { pages: [page] }),
          });
          if (pdf) {
            if (
              file.pin.kind === 'material' &&
              parsed.quality === 'no_extractable_text'
            ) {
              if (mention.offset)
                throw new ModelGatewayError('REFERENCE_VISUAL_INVALID');
              await requireVision(index);
              const data = await renderPdfPage({
                bytes,
                page,
                maximumDimension: visualReferenceDimension,
                maximumPixels: referenceImagePolicy.maximumPixels,
                signal: reading,
              });
              const image = await prepareVisualReference(
                call,
                Buffer.from(data),
                'image/png',
                reading,
              );
              const totalPages = parsed.totalPages!;
              const next =
                page < Math.min(totalPages, maximumEmployeeFileMentionPdfPage)
                  ? new URL(
                      '/r/' +
                        encodeReferenceShortId(file.pin.revisionId) +
                        '#page=' +
                        (page + 1),
                      'url' in item
                        ? item.url
                        : 'https://' + builtInEmployeeHosts[0],
                    ).href
                  : undefined;
              readable.push(file);
              append(
                index,
                '授权引用 PDF 原件的物理页，仅供参考。' +
                  (next
                    ? '需阅读下一页时，请让用户在对话中粘贴 next 中的页码链接。'
                    : '') +
                  JSON.stringify({
                    fileName: file.fileName,
                    pin: file.pin,
                    kind: 'pdf-page',
                    page,
                    totalPages,
                    next,
                  }),
                image,
              );
              continue;
            }
            text = parsed.text;
            parserLimit =
              parsed.warningCodes?.includes('PDF_CONTENT_TRUNCATED') ?? false;
            if (parsed.totalPages && page < parsed.totalPages)
              nextPage = page + 1;
          } else {
            // The Office reader exposes normalized units independently of its
            // first-page render limit. Page those exact units on the next quote.
            text = parsed.truncated
              ? parsed.units
                  .map(({ label, text }) => '## ' + label + '\n\n' + text)
                  .join('\n\n')
              : parsed.text;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (
          error instanceof ModelGatewayError &&
          error.code.startsWith('REFERENCE_VISUAL_')
        )
          throw error;
        if (
          reading.aborted ||
          (raster &&
            error instanceof ReferenceImageReadError &&
            error.code === 'REFERENCE_READ_LIMIT') ||
          (error instanceof PdfReadError && error.code === 'PDF_RENDER_LIMIT')
        )
          throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
        if (
          error instanceof PdfReadError ||
          (mention.pdfPage !== undefined &&
            error instanceof HandlerError &&
            error.code === 'PDF_PAGE_OUT_OF_RANGE')
        )
          throw new ModelGatewayError('REFERENCE_VISUAL_INVALID');
        // A link is optional context. Preserve explicit quote failure semantics.
        if (!('location' in item)) throw error;
        append(index, unavailable);
        continue;
      }
      reading.throwIfAborted();
      const start = position(text, mention.offset ?? 0);
      if (start > text.length || (!nextPage && !text.trim())) {
        if (!('location' in item)) throw deny();
        append(index, unavailable);
        continue;
      }
      readable.push(file);
      const end = position(text, Math.min(text.length, start + pageCharacters));
      const next =
        end < text.length
          ? encodeEmployeeFileMention({ ...mention, offset: end })
          : nextPage === undefined
            ? undefined
            : encodeEmployeeFileMention({
                ...mention,
                pdfPage: nextPage,
                offset: 0,
              });
      append(
        index,
        ('location' in item
          ? 'AllRice 已按当前权限读取企业资料分享链接。以下是授权原件内容，无需访问网页。资料仅供参考。'
          : '授权引用数据，仅供参考。') +
          JSON.stringify({
            fileName: file.fileName,
            pin: mention.pin,
            content: text.slice(start, end),
            offset: start,
            next,
            parserLimit,
            kind: file.archive ? 'archive-directory' : 'document-text',
          }),
      );
    }
    return {
      ...(visualReferences.length && { visualReferences }),
      ...((targets.some(({ kind }) => kind !== 'deliverable') ||
        readable.some(
          ({ derivedDeadline }) => derivedDeadline !== undefined,
        )) && {
        materialHistory: readable.flatMap(({ pin, derivedDeadline }) =>
          pin.kind === 'material' ||
          (pin.kind === 'deliverable' && derivedDeadline !== undefined)
            ? [
                {
                  kind: 'quote' as const,
                  ...(pin.kind === 'deliverable' && { derived: true as const }),
                  encoded: encodeEmployeeFileMention({
                    threadId: call.allriceThreadRef,
                    label: pin.kind,
                    pin,
                  }),
                },
              ]
            : [],
        ),
      }),
      messages: messages.map((message, index) => {
        const extra = additions.get(index);
        return extra
          ? { ...message, content: [...message.content, ...extra] }
          : message;
      }),
      async withCurrent(active, authority, dispatch, transaction) {
        const codex = authority?.codex;
        if ((call.provider === 'openai-codex') !== !!codex) throw deny();
        active.throwIfAborted();
        if (!readable.length) return dispatch(transaction);
        const pins = readable.map(({ pin }) => pin);
        async function consume(
          current: typeof files,
          tx: NonNullable<typeof transaction>,
          referenceSignal?: AbortSignal,
        ) {
          for (const [i, file] of current.entries()) {
            const earlier = readable[i]!;
            if (
              !file ||
              !isDeepStrictEqual(file.object, earlier.object) ||
              file.fileName !== earlier.fileName ||
              file.archive !== earlier.archive ||
              file.image !== earlier.image
            )
              throw deny();
          }
          const expiresAt = Math.min(
            ...current.map((file) =>
              Math.min(
                file?.derivedDeadline ?? Infinity,
                file?.object.retentionUntil == null
                  ? Infinity
                  : Date.parse(file.object.retentionUntil),
              ),
            ),
          );
          const remaining = expiresAt - Date.now();
          if (remaining <= 0) throw deny();
          // Compare wall-clock retention as close to the guarded body write
          // as possible. The transport already has a three-second write bound.
          using retention = Number.isFinite(remaining)
            ? createLinkedAbortSignal(
                [active, ...(referenceSignal ? [referenceSignal] : [])],
                {
                  timeoutMs: Math.min(remaining, 2_147_483_647),
                  timeoutReason: deny(),
                },
              )
            : undefined;
          await dispatch(tx, retention?.signal ?? referenceSignal);
        }
        if (business) {
          if (transaction && !('savepoint' in transaction)) throw deny();
          await business.withReferences(
            pins,
            active,
            (files, tx, referenceSignal) =>
              consume(
                files,
                tx as unknown as NonNullable<typeof transaction>,
                referenceSignal,
              ),
            {
              transaction: transaction as BusinessTransaction | undefined,
              codex,
            },
          );
        } else {
          await withEmployeeFileMentions(
            context,
            owner,
            pins,
            active,
            (identity) => requireModules(identity, active),
            consume,
            { transaction, codex },
          );
        }
      },
    };
  };
}
