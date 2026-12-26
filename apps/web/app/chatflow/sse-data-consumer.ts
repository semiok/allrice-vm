/** Wire framing only; callers retain their own event reducers and ownership. */
export function createSseFrameConsumer() {
  const decoder = new TextDecoder();
  let buffer = '';
  return (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? '';
    return blocks;
  };
}

export function createSseDataConsumer(eventName?: string) {
  const consume = createSseFrameConsumer();
  return (chunk: Uint8Array) =>
    consume(chunk).flatMap((block) => {
      const lines = block.split(/\r?\n/);
      if (
        eventName !== undefined &&
        lines
          .findLast((line) => line.startsWith('event:'))
          ?.slice(6)
          .replace(/^ /, '') !== eventName
      )
        return [];
      const data = lines
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      return data ? [data] : [];
    });
}
