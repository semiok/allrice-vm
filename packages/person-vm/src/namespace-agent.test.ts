import { describe, expect, it, vi } from 'vitest';
import { startNamespaceAgentJob } from './namespace-agent.ts';

function guestStream(terminal: boolean) {
  const stream = {
    next: vi.fn().mockResolvedValue({
      type: 'core.exec.started',
      decodePayload: () => ({ pid: 7 }),
    }),
    send: vi.fn().mockRejectedValue(Error('fixture stdin refused')),
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      if (!terminal) throw Error('fixture transport disconnected');
      yield {
        type: 'core.exec.exited',
        decodePayload: () => ({ code: 0 }),
        isTerminal: () => true,
      };
    },
  };
  return {
    client: {
      openStream: vi.fn().mockResolvedValue(stream),
    } as unknown as Parameters<typeof startNamespaceAgentJob>[0],
    stream,
  };
}

describe('namespace agent exit receipts', () => {
  it('retains a terminal frame when stdin delivery failed', async () => {
    const { client, stream } = guestStream(true);
    const job = await startNamespaceAgentJob(
      client,
      {
        command: { executable: '/bin/cat', args: [] },
        input: new Uint8Array([1]),
      },
      new AbortController().signal,
    );
    await expect(job.result).resolves.toEqual({
      exitCode: 0,
      timedOut: false,
      inputFailed: true,
    });
    expect(job.status()).toEqual({ exitCode: 0, timedOut: false });
    expect(stream.close).toHaveBeenCalledOnce();
  });

  it('withholds terminal status after disconnect without an exit frame', async () => {
    const { client } = guestStream(false);
    const job = await startNamespaceAgentJob(
      client,
      { command: { executable: '/bin/sleep', args: ['60'] } },
      new AbortController().signal,
    );
    await expect(job.result).rejects.toThrow('fixture transport disconnected');
    expect(() => job.status()).toThrow('ACTIVITY_UNKNOWN');
  });
});
