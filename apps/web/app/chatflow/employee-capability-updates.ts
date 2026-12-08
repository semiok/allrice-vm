const topics = new Map<
  string,
  { channel: BroadcastChannel; viewers: number }
>();

/** Share the listening channel within this document so its own broadcast
 * does not echo the local event back to the mounted readers. */
export function watchEmployeeCapabilityUpdates(
  topic: string,
  receive: (detail: unknown) => void,
) {
  const current = topics.get(topic) ?? {
    channel: new BroadcastChannel(topic),
    viewers: 0,
  };
  current.viewers++;
  topics.set(topic, current);
  const fromPeer = (event: MessageEvent) => receive(event.data);
  const fromDocument = (event: Event) =>
    receive(event instanceof CustomEvent ? event.detail : null);
  current.channel.addEventListener('message', fromPeer);
  window.addEventListener(topic, fromDocument);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    current.channel.removeEventListener('message', fromPeer);
    window.removeEventListener(topic, fromDocument);
    if (--current.viewers === 0) {
      current.channel.close();
      topics.delete(topic);
    }
  };
}

export function publishEmployeeCapabilityUpdate(
  topic: string,
  detail: unknown,
) {
  window.dispatchEvent(new CustomEvent(topic, { detail }));
  const listener = topics.get(topic);
  const channel = listener?.channel ?? new BroadcastChannel(topic);
  try {
    channel.postMessage(detail);
  } finally {
    if (!listener) channel.close();
  }
}
