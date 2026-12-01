export class AccountAttachmentFailure extends Error {
  constructor(
    readonly type:
      'guest-http' | 'transport' | 'invalid-receipt' | 'byte-limit',
    readonly status?: number,
  ) {
    super(type);
  }
}

export function attachmentErrorType(error: unknown): string {
  if (error instanceof AccountAttachmentFailure) return error.type;
  if (!(error instanceof Error)) return 'unknown';
  // Never log error messages or arbitrary codes. rc.2 storage errors may
  // contain the filename, internal path or serialized request details.
  const code = 'code' in error ? error.code : undefined;
  if (
    code === 'session/attachment-invalid' &&
    'details' in error &&
    error.details &&
    typeof error.details === 'object' &&
    'reason' in error.details &&
    (error.details.reason === 'ATTACHMENT_CORRUPT' ||
      error.details.reason === 'ATTACHMENT_WRITE_FAILED' ||
      error.details.reason === 'ATTACHMENT_FILES_UNSUPPORTED')
  )
    return error.details.reason;
  switch (code) {
    case 'EACCES':
    case 'ECONNREFUSED':
    case 'ECONNRESET':
    case 'EIO':
    case 'ENOENT':
    case 'ENOSPC':
    case 'EPERM':
    case 'EROFS':
    case 'EXDEV':
    case 'ERR_STREAM_PREMATURE_CLOSE':
    case 'ATTACHMENT_CORRUPT':
    case 'ATTACHMENT_WRITE_FAILED':
    case 'gateway/internal':
    case 'session/attachment-invalid':
    case 'session/not-found':
    case 'authorization_denied':
    case 'authentication_required':
      return code;
  }
  if (error.name === 'AbortError') return 'aborted';
  if (error.name === 'TimeoutError') return 'timeout';
  if (error instanceof TypeError) return 'type-error';
  if (error instanceof SyntaxError) return 'syntax-error';
  return 'unknown';
}

export function logAccountAttachment(
  requestId: string,
  stage: string,
  status: number | undefined,
  errorType?: string,
) {
  const fields = {
    requestId,
    stage,
    ...(status === undefined ? {} : { status }),
    ...(errorType === undefined ? {} : { errorType }),
  };
  if (errorType) console.warn('[d-entry-account-attachment]', fields);
  else console.info('[d-entry-account-attachment]', fields);
}
export type AccountAttachmentBody = (
  signal: AbortSignal,
) => AsyncIterable<Uint8Array>;
