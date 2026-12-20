import { expect, it, vi } from 'vitest';
import {
  accountTerminalInput,
  accountTerminalRequest,
  accountTerminalUplink,
  isAccountTerminalEndpoint,
} from './account-terminal-rpc.js';

it('restricts terminal ingress to the released session-bound operations', () => {
  expect(isAccountTerminalEndpoint('terminal/attach')).toBe(true);
  expect(isAccountTerminalEndpoint('terminal/execute')).toBe(false);
  expect(
    accountTerminalRequest(
      'terminal/attach',
      {
        args: { agentId: 'root', id: 'terminal' },
      },
      true,
    ),
  ).toMatchObject({ sessionId: 'root', terminalId: 'terminal' });
  expect(
    accountTerminalRequest(
      'terminal/retain',
      {
        args: { sessionId: 'root', id: 'terminal-retain' },
      },
      true,
    ),
  ).toMatchObject({ sessionId: 'root', terminalId: 'terminal-retain' });
  expect(
    accountTerminalRequest(
      'terminal/list',
      {
        args: { sessionId: 'root' },
      },
      false,
    ).sessionId,
  ).toBe('root');
  for (const args of [
    { agentId: 'root', id: 'terminal', cwd: '/root' },
    { sessionId: 'root', id: 'terminal' },
    { agentId: '', id: 'terminal' },
    { agentId: 'root', id: '' },
    { agentId: 'root', id: 't'.repeat(129) },
  ]) {
    expect(() =>
      accountTerminalRequest('terminal/attach', { args }, true),
    ).toThrow();
  }
  expect(() =>
    accountTerminalRequest(
      'terminal/retain',
      { args: { sessionId: 'root', id: '' } },
      true,
    ),
  ).toThrow();
  expect(() =>
    accountTerminalRequest(
      'terminal/attach',
      {
        args: { agentId: 'root', id: 'terminal' },
      },
      false,
    ),
  ).toThrow();
});

it('joins held terminal input after cancel without dispatching buffered input', async () => {
  const stop = new AbortController();
  const uplink = accountTerminalUplink(stop);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dispatched = vi.fn();
  const write = vi.fn(async () => {
    await held;
    stop.signal.throwIfAborted();
    dispatched();
  });
  uplink.enqueue({ type: 'input', value: 'first' }, write);
  uplink.enqueue({ type: 'input', value: 'queued' }, write);
  await Promise.resolve();
  expect(write).toHaveBeenCalledOnce();
  stop.abort();
  release();
  await uplink.join();
  expect(write).toHaveBeenCalledOnce();
  expect(dispatched).not.toHaveBeenCalled();
});

it('enforces ordered typed input and rejects oversized writes, dimensions and unknown fields', () => {
  const write = { type: 'write', sequence: 1, data: 'echo test\r' };
  expect(accountTerminalInput(write)).toEqual(write);
  expect(accountTerminalInput({ ...write, typed: true })).toEqual({
    ...write,
    typed: true,
  });
  expect(() => accountTerminalInput({ ...write, typed: 'true' })).toThrow();
  expect(() => accountTerminalInput({ ...write, sequence: 0 })).toThrow();
  expect(() =>
    accountTerminalInput({ ...write, data: 'a'.repeat(65_537) }),
  ).toThrow();
  expect(() => accountTerminalInput({ ...write, cwd: '/root' })).toThrow();
  expect(() =>
    accountTerminalInput({ type: 'resize', sequence: 2, rows: 600, cols: 400 }),
  ).toThrow();
});
