import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { NativeScheduledMessage } from '../../native-web/owner.js';
import type {
  BusinessTransaction,
  NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import {
  decodeEmployeeFileMention,
  encodeEmployeeFileMention,
  parseReferenceLink,
  type DEntryIdentity,
  type EmployeeFileMention,
  type StoragePort,
} from '@allrice/contracts';
import {
  createApplicationBuiltinModuleAuthority,
  readReferenceBytes,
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
  type PreparedModelReferences,
} from '@allrice/model-gateway';
import { LocalStorageAdapter } from '@allrice/storage';
import {
  builtInEmployeeHosts,
  configuredPortalEntries,
  legacyEmployeeHosts,
  loopbackHosts,
} from '../../../../web/server/portal-hosts.mjs';
import { maximumDocumentBytes, parseDocument } from '../../document-reader.js';

type Messages = GatewayModelInput['messages'];
const maximumMentions = 3;
const maximumCharacters = 300_000;
const pageCharacters = 120_000;
const deny = () => new ModelGatewayError('AUTHORIZATION_DENIED');

type MaterialLink = NonNullable<ReturnType<typeof parseReferenceLink>>;
type Mention =
  | { index: number; mention: EmployeeFileMention }
  | { index: number; location: MaterialLink };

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
          for (const [url] of line.matchAll(
            /https?:\/\/[^\s<>"'(){}，。；！？、（）“”‘’《》【】]+/g,
          )) {
            const location = parseReferenceLink(
              url.replace(/[.,;!?\]]+$/, ''),
              trustedOrigins,
            );
            if (location)
              add(index + ':' + JSON.stringify(location), { index, location });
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
    const additions = new Map<number, { type: 'text'; text: string }[]>();
    function append(index: number, text: string) {
      const content = additions.get(index) ?? [];
      content.push({ type: 'text', text });
      additions.set(index, content);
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
              pdfPage: undefined,
              offset: undefined,
            };
      signal.throwIfAborted();
      let text: string;
      let parserLimit = false;
      let nextPage: number | undefined;
      try {
        const bytes = await readReferenceBytes(
          storage,
          file.object,
          file.archive
            ? referenceArchivePolicy.maximumBytes
            : maximumDocumentBytes,
          file.archive ? 'archive_bytes' : 'operation_budget',
          signal,
        );
        if (file.archive) {
          if (mention.pdfPage !== undefined) throw deny();
          const zip = await openReferenceArchive(bytes, { signal });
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
          const pdf =
            file.object.mediaType === 'application/pdf' ||
            file.fileName.toLowerCase().endsWith('.pdf');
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
        // A link is optional context. Preserve explicit quote failure semantics.
        if (!('location' in item)) throw error;
        append(index, unavailable);
        continue;
      }
      signal.throwIfAborted();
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
              file.object.id !== earlier.object.id ||
              file.object.checksum !== earlier.object.checksum ||
              file.object.mediaType !== earlier.object.mediaType ||
              file.object.sizeBytes !== earlier.object.sizeBytes ||
              file.fileName !== earlier.fileName ||
              file.archive !== earlier.archive
            )
              throw deny();
          }
          if (referenceSignal) await dispatch(tx, referenceSignal);
          else await dispatch(tx);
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
