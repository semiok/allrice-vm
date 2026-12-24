import {
  McpServiceOAuthPopupMessageSchema,
  type McpServiceConnectResponse,
} from '@allrice/contracts/mcp-services';

type PopupResult =
  'completed' | 'cancelled' | 'pending' | 'failed' | 'closed' | 'expired';

export function finishMcpAuthorization(
  popup: Window,
  { authorizationUrl, expiresAt }: McpServiceConnectResponse,
  signal: AbortSignal,
): Promise<PopupResult> {
  const url = new URL(authorizationUrl);
  if (url.protocol !== 'https:' || url.username || url.password)
    return Promise.reject(new Error('Invalid MCP authorization URL'));
  signal.throwIfAborted();
  if (popup.closed) return Promise.resolve('closed');
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0)
    return Promise.resolve('expired');

  return new Promise((resolve, reject) => {
    // The opener carries no credentials. A message can only request a refresh.
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup)
        return;
      const message = McpServiceOAuthPopupMessageSchema.safeParse(event.data);
      if (message.success) finish(message.data.result);
    };
    const cleanup = () => {
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', abort);
      window.clearInterval(checkClosed);
      window.clearTimeout(expiry);
    };
    const finish = (result: PopupResult) => {
      cleanup();
      resolve(result);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const checkClosed = window.setInterval(() => {
      if (popup.closed) finish('closed');
    }, 500);
    const expiry = window.setTimeout(
      () => finish('expired'),
      Math.min(remaining, 2_147_483_647),
    );
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, { once: true });
    try {
      popup.location.replace(url.href);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
