// The parent and same-origin child can check and fence writes synchronously.
// An asynchronous message could report idle after a new write was sent.
const reconnectFence = Symbol.for('allrice:d-entry:reconnect-fence');
export type BeginPageWrite = () => ((confirmed: boolean) => void) | undefined;

export function installPageWriteFence(
  container: HTMLElement,
  isCurrent: (resourceScopeId: string) => boolean,
) {
  let pending = 0;
  let unknown = false;
  let sealed = false;
  const navigation = new Set<string>();
  function assertWritable() {
    if (sealed)
      throw new DOMException('Native page disconnected', 'AbortError');
  }
  const fence = {
    begin() {
      assertWritable();
      pending++;
      return (confirmed: boolean) => {
        pending--;
        if (!confirmed) unknown = true;
      };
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
        pending ||
        unknown ||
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
        queueNavigation(): string;
        acknowledgeNavigation(id: string): void;
        seal(resourceScopeId: string): boolean;
      }
    | undefined;
}

export function beginEmployeePageWrite(doc: Document | null | undefined) {
  return readFence(doc?.getElementById('app'))?.begin();
}

export function sealIdlePageWrites(
  container: HTMLElement,
  resourceScopeId: string,
) {
  return readFence(container)?.seal(resourceScopeId) === true;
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
