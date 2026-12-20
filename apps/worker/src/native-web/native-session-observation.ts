import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-query';

/** Borrow the native live or prepared cut without activating or resuming an Agent. */
export async function inspectNativeSession(
  ctx: Pick<Context, 'sessionQuery'>,
  id: SessionId,
  signal?: AbortSignal,
) {
  using cut = await ctx.sessionQuery.observeSession(id, {
    signal,
    projectionMode: 'none',
  });
  signal?.throwIfAborted();
  if (cut.header.id !== id)
    throw Error(
      'The native Session observation belongs to a different Session',
    );
  return {
    source: cut.source,
    cursor: cut.cursor,
    meta: cut.header,
    events: cut.events,
    inheritedEventCount: cut.inheritedEventCount,
  };
}
