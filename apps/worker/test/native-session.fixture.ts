import { Context } from '@deepseek-ai/cordis';
import type {
  SessionEvent,
  SessionHeader,
  SessionHeaderMeta,
  SessionId,
} from '@deepseek-ai/dsh-session';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-query';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import { Session } from '@deepseek-ai/dsh-session-store';
import { onTestFinished } from 'vitest';

/** Make a writable in-memory log for tests which control persistence separately. */
export async function createDetachedFixtureSessionData(
  header: SessionHeader | SessionId,
  options?: Parameters<Context['sessionData']['create']>[2],
) {
  const ctx = new Context();
  try {
    await ctx.plugin(SessionData).await();
    const data =
      typeof header === 'string'
        ? await ctx.sessionData.create(header, undefined, options)
        : await ctx.sessionData.create(header, options);
    onTestFinished(async () => {
      try {
        await data.close();
      } finally {
        await ctx.fiber.dispose();
      }
    });
    return data;
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

export async function createDetachedFixtureSession(
  ...args: Parameters<typeof createDetachedFixtureSessionData>
) {
  return Session.fromData(await createDetachedFixtureSessionData(...args), {
    mode: 'create',
  });
}

/** Create, enter, and announce a Session through the fixture's native store. */
export async function createFixtureSession(
  ctx: Context,
  id: SessionId,
  options: {
    meta?: SessionHeaderMeta;
    data?: Parameters<Context['sessionData']['create']>[2];
  } = {},
) {
  if (!ctx.get('sessionData')) await ctx.plugin(SessionData).await();
  const data = await ctx.sessionData.create(id, options.meta, options.data);
  let leave: (() => void) | undefined;
  try {
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    leave = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    ctx.effect(() => async () => {
      leave?.();
      await data.close();
    });
    return session;
  } catch (error) {
    leave?.();
    await data.close();
    throw error;
  }
}

/** A live-only query port for tests that own the events returned by the Host. */
export function provideFixtureSessionQuery(
  ctx: Context,
  project: (events: readonly SessionEvent[]) => readonly SessionEvent[] = (
    events,
  ) => events,
) {
  const query: Pick<Context['sessionQuery'], 'observeSession'> = {
    async observeSession(id, options) {
      options?.signal?.throwIfAborted();
      const session = ctx.sessions.get(id);
      if (!session) throw Error('Missing live fixture session');
      const events = project(session.snapshotEvents());
      const cut = {
        source: 'live' as const,
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        events,
        cursor: session.seq === 0 ? (-1 as const) : SessionSeq(session.seq - 1),
        data: session.readonlyView(),
        retain: () => cut,
        [Symbol.dispose]() {},
      };
      return cut;
    },
  };
  return ctx.provide('sessionQuery', query);
}
