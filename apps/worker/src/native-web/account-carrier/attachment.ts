import { createLinkedAbortSignal } from '@allrice/person-vm';
import { type DEntryAccountDocument } from '../../d-entry/account-workbench-http.js';

import { denied, type NativeDocument } from './types.js';

import type { AccountSessionReads } from './session-reads.js';

import type { OwnAccountOperation } from './lifecycle.js';

export function createAccountAttachmentUpload(
  native: Pick<NativeDocument, 'assertAttachmentAccess' | 'uploadAttachment'>,
  authorize: AccountSessionReads['authorize'],
  revoked: AbortSignal,
  own: OwnAccountOperation,
) {
  const uploadAttachment: NonNullable<
    DEntryAccountDocument['uploadAttachment']
  > = (context, request, body, caller) =>
    own(
      (async () => {
        using signalLink = createLinkedAbortSignal([caller, revoked], {
          timeoutMs: 120_000,
        });
        const signal = signalLink.signal;
        const target = await authorize(context, request.sessionId, signal, {
          a2WriteOpen: true,
        });
        if (target.nativeSessionId !== target.rootNativeSessionId)
          throw denied();
        await native.assertAttachmentAccess(
          context,
          target.rootNativeSessionId,
          signal,
        );
        const receipt = await native.uploadAttachment(
          context,
          request,
          body,
          signal,
        );
        await native.assertAttachmentAccess(
          context,
          target.rootNativeSessionId,
          signal,
        );
        return receipt;
      })(),
    );
  return uploadAttachment;
}
