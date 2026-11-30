import { assertDEntryCutoverOpen } from '@allrice/database';

/** Inert construction may load artifacts and bind local ports. A Worker
 * starting during a freeze must not construct a legacy owner, and an owner
 * constructed across a freeze must close before it can be published. Its
 * actual writes and dispatch also check the durable gate at admission. */
export async function startDEntryPersonVmHost<
  T extends { close(): Promise<void> },
>(
  lane: 'legacy' | 'account',
  signal: AbortSignal,
  construct: () => Promise<T>,
): Promise<T> {
  async function assertCurrent() {
    signal.throwIfAborted();
    await assertDEntryCutoverOpen(lane);
    signal.throwIfAborted();
  }

  await assertCurrent();
  const host = await construct();
  try {
    await assertCurrent();
    return host;
  } catch (cause) {
    try {
      await host.close();
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        'D_ENTRY_HOST_START_NOT_JOINED',
      );
    }
    throw cause;
  }
}
