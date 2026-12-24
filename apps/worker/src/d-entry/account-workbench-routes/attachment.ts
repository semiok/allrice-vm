import {
  accountAttachmentBinary,
  accountAttachmentQuerySchema,
  accountSocketQuerySchema,
  type RequestContext,
  UuidSchema,
} from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import type { z } from 'zod';
import { type AccountAttachmentBody } from '../../native-web/attachment-diagnostics.js';

import { prepareReply } from './prepared-reply.js';

import type { DEntryAccountDocument } from '../account-workbench-http.js';

const denied = () => new DataAccessError('authorization_denied');

export function parseAttachmentRoute(
  pathname: string,
  path: string,
  contentType: string | undefined,
) {
  if (contentType !== accountAttachmentBinary) throw denied();
  const url = new URL(pathname, 'http://worker.invalid');
  if (url.pathname !== path) throw denied();
  const params = Object.fromEntries(url.searchParams);
  if (url.searchParams.size !== Object.keys(params).length) throw denied();
  return accountAttachmentQuerySchema
    .extend({
      organizationId: UuidSchema,
      accountId: accountSocketQuerySchema.shape.accountId,
    })
    .parse(params);
}

export async function prepareAttachmentReply(
  upload: NonNullable<DEntryAccountDocument['uploadAttachment']>,
  context: RequestContext,
  fields: z.infer<typeof accountAttachmentQuerySchema>,
  body: AccountAttachmentBody,
  active: AbortSignal,
) {
  const receipt = await upload(context, fields, body, active);
  return prepareReply(receipt, { nativeSessionId: fields.sessionId }, () =>
    active.throwIfAborted(),
  );
}
