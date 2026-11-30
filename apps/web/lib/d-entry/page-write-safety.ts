// The parent and same-origin child can check and fence writes synchronously.
// An asynchronous message could report idle after a new write was sent.
const reconnectFence = Symbol.for('allrice:d-entry:reconnect-fence');
const readSessionActivity = Symbol.for('allrice:d-entry:read-session-idle');
type WriteOutcome = boolean | 'recorded';
export type BeginPageWrite = (
  key?: string,
) => ((outcome: WriteOutcome) => void) | undefined;

export function installPageWriteFence(
  container: HTMLElement,
  isCurrent: (resourceScopeId: string) => boolean,
) {
  const writes = new Map<
    string | symbol,
    { pending: number; unknown: boolean; recorded: boolean }
  >();
  let sealed = false;
  const navigation = new Set<string>();
  function assertWritable() {
    if (sealed)
      throw new DOMException('Native page disconnected', 'AbortError');
  }
  const fence = {
    begin(key: string | symbol = Symbol()) {
      assertWritable();
      const state = writes.get(key) ?? {
        pending: 0,
        unknown: false,
        recorded: false,
      };
      writes.set(key, state);
      state.pending++;
      let finished = false;
      return (outcome: WriteOutcome) => {
        if (finished) return;
        finished = true;
        state.pending--;
        state.unknown ||= outcome === false;
        state.recorded ||= outcome === 'recorded';
        if (!state.pending && (state.recorded || !state.unknown))
          writes.delete(key);
      };
    },
    recorded(key: string) {
      const state = writes.get(key);
      if (!state) return;
      state.recorded = true;
      if (!state.pending) writes.delete(key);
    },
    queueNavigation() {
      assertWritable();
      const id = crypto.randomUUID();
      navigation.add(id);
      return id;
    },
    acknowledgeNavigation(id: string) {
      navigation.delete(id);
    },
    seal(resourceScopeId: string) {
      if (
        sealed ||
        writes.size ||
        navigation.size ||
        !isCurrent(resourceScopeId)
      )
        return false;
      sealed = true;
      return true;
    },
  };
  Object.defineProperty(container, reconnectFence, { value: fence });
  return { assertWritable, begin: fence.begin };
}

function readFence(container: HTMLElement | null | undefined) {
  if (!container) return;
  return Reflect.get(container, reconnectFence) as
    | {
        begin: BeginPageWrite;
        recorded(key: string): void;
        queueNavigation(): string;
        acknowledgeNavigation(id: string): void;
        seal(resourceScopeId: string): boolean;
      }
    | undefined;
}

export function beginEmployeePageWrite(
  doc: Document | null | undefined,
  key?: string,
) {
  return readFence(doc?.getElementById('app'))?.begin(key);
}

export function recordEmployeePageWrite(doc: Document, key: string) {
  readFence(doc.getElementById('app'))?.recorded(key);
}

export function sealIdlePageWrites(
  container: HTMLElement,
  resourceScopeId: string,
) {
  return readFence(container)?.seal(resourceScopeId) === true;
}

export function bindPageSessionIdle(doc: Document, idle: () => boolean) {
  const container = doc.getElementById('app');
  if (container) Reflect.set(container, readSessionActivity, idle);
  return () => {
    if (container && Reflect.get(container, readSessionActivity) === idle)
      Reflect.deleteProperty(container, readSessionActivity);
  };
}

export function sealParkedPageIfIdle(doc: Document, resourceScopeId: string) {
  const container = doc.getElementById('app');
  if (!container || !doc.documentElement.inert) return false;
  const idle: unknown = Reflect.get(container, readSessionActivity);
  return (
    typeof idle === 'function' &&
    idle() === true &&
    sealIdlePageWrites(container, resourceScopeId)
  );
}

export function queuePageNavigation(doc: Document) {
  return readFence(doc.getElementById('app'))?.queueNavigation();
}

export function acknowledgePageNavigation(
  doc: Document | null | undefined,
  id: unknown,
) {
  if (typeof id === 'string')
    readFence(doc?.getElementById('app'))?.acknowledgeNavigation(id);
}
