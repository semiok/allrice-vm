import { UuidSchema } from '@allrice/contracts';

/**
 * Cross-window zero-secret authentication epoch broadcast (CARBON-REVIEW P0-1).
 *
 * Broadcasts an opaque epoch and the non-credential ID of any revoked login via
 * BroadcastChannel and localStorage `storage` events so sibling windows on the
 * same origin immediately cancel active sessions and wipe in-memory QueryClient
 * caches in <50ms, even when `document.visibilityState === 'visible'`.
 */

export const AUTH_AUTHORITY_CHANNEL = 'allrice:auth-authority';
const authorityStoragePrefix = AUTH_AUTHORITY_CHANNEL + ':';
export const AUTH_AUTHORITY_STORAGE_KEY = authorityStoragePrefix + 'epoch';

export interface AuthEpochMessage {
  readonly epoch: string;
  readonly kind: 'login' | 'logout';
  readonly sourceId: string;
  readonly at: number;
  readonly revokedLoginSessionId?: string;
}

export function authEpochRetiresDocument(
  message: AuthEpochMessage,
  loginSessionId?: string,
) {
  // A login writes the browser cookie even when the previous login was
  // already revoked by another response. A logout names only its own login.
  return (
    message.kind === 'login' ||
    !message.revokedLoginSessionId ||
    !loginSessionId ||
    message.revokedLoginSessionId === loginSessionId
  );
}

function generateId() {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    )
      return crypto.randomUUID();
  } catch {
    // Fallback below when crypto.randomUUID is unavailable.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function createAuthAuthoritySourceId() {
  return generateId();
}

function parseAuthEpochMessage(raw: unknown): AuthEpochMessage | null {
  try {
    const value =
      typeof raw === 'string'
        ? (JSON.parse(raw) as Record<string, unknown>)
        : raw && typeof raw === 'object'
          ? (raw as Record<string, unknown>)
          : null;
    if (!value) return null;
    if (
      typeof value.epoch !== 'string' ||
      !value.epoch ||
      (value.kind !== 'login' && value.kind !== 'logout') ||
      typeof value.sourceId !== 'string' ||
      !value.sourceId
    )
      return null;
    return {
      epoch: value.epoch,
      kind: value.kind,
      sourceId: value.sourceId,
      at:
        typeof value.at === 'number' && Number.isFinite(value.at)
          ? value.at
          : 0,
      revokedLoginSessionId: UuidSchema.safeParse(value.revoked).data,
    };
  } catch {
    return null;
  }
}

/** A fallback login can finish before any account application is running. */
export async function finishFallbackLoginDraftCleanup(
  clear: (loginSessionId: string) => Promise<boolean>,
) {
  try {
    const pending: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(authorityStoragePrefix)) continue;
      const login = UuidSchema.safeParse(
        key.slice(authorityStoragePrefix.length),
      );
      if (!login.success) continue;
      const message = parseAuthEpochMessage(localStorage.getItem(key));
      if (
        message?.kind === 'login' &&
        message.revokedLoginSessionId === login.data
      )
        pending.push(login.data);
    }
    await Promise.all(
      pending.map(async (id) => {
        if (await clear(id))
          localStorage.removeItem(authorityStoragePrefix + id);
      }),
    );
  } catch {
    // A subsequent account entry keeps the cleanup pending when storage fails.
  }
}

export function broadcastAuthEpoch(
  kind: 'login' | 'logout',
  sourceId = createAuthAuthoritySourceId(),
  revokedLoginSessionId?: string,
): string {
  const epoch = generateId();
  const message = {
    epoch,
    kind,
    sourceId,
    at: Date.now(),
    revoked: revokedLoginSessionId,
  };
  const serialized = JSON.stringify(message);
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(AUTH_AUTHORITY_CHANNEL);
      channel.postMessage(serialized);
      channel.close();
    }
  } catch {
    // BroadcastChannel may be blocked in restricted contexts; localStorage below backs it up.
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(AUTH_AUTHORITY_STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage quota / private-browsing exceptions.
  }
  return epoch;
}

export function subscribeAuthEpoch(options: {
  sourceId: string;
  signal: AbortSignal;
  onAuthEpochChanged: (message: AuthEpochMessage) => void;
}): () => void {
  const { sourceId, signal, onAuthEpochChanged } = options;
  if (signal.aborted) return () => undefined;

  const seenEpochs = new Set<string>();
  const handle = (raw: unknown) => {
    if (signal.aborted) return;
    const message = parseAuthEpochMessage(raw);
    if (!message || message.sourceId === sourceId) return;
    if (seenEpochs.has(message.epoch)) return;
    seenEpochs.add(message.epoch);
    if (seenEpochs.size > 32) {
      const oldest = seenEpochs.values().next().value;
      if (oldest !== undefined) seenEpochs.delete(oldest);
    }
    onAuthEpochChanged(message);
  };

  let channel: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(AUTH_AUTHORITY_CHANNEL);
      channel.addEventListener('message', (event) => handle(event.data));
    }
  } catch {
    channel = undefined;
  }

  const onStorage = (event: StorageEvent) => {
    if (
      !event.key?.startsWith(authorityStoragePrefix) ||
      event.newValue === null
    )
      return;
    handle(event.newValue);
  };
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('storage', onStorage);
  }

  const cleanup = () => {
    try {
      channel?.close();
    } catch {
      // Ignore already closed channel.
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', onStorage);
    }
  };

  signal.addEventListener('abort', cleanup, { once: true });
  return () => {
    signal.removeEventListener('abort', cleanup);
    cleanup();
  };
}
