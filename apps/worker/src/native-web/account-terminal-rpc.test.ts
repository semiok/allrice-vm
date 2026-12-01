import { expect, it } from 'vitest';
import {
  accountTerminalInput,
  accountTerminalRequest,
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
    ).sessionId,
  ).toBe('root');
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
  ]) {
    expect(() =>
      accountTerminalRequest('terminal/attach', { args }, true),
    ).toThrow();
  }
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

it('enforces ordered typed input and rejects oversized writes, dimensions and unknown fields', () => {
  const write = { type: 'write', sequence: 1, data: 'echo test\r' };
  expect(accountTerminalInput(write)).toEqual(write);
  expect(() => accountTerminalInput({ ...write, sequence: 0 })).toThrow();
  expect(() =>
    accountTerminalInput({ ...write, data: 'a'.repeat(65_537) }),
  ).toThrow();
  expect(() => accountTerminalInput({ ...write, cwd: '/root' })).toThrow();
  expect(() =>
    accountTerminalInput({ type: 'resize', sequence: 2, rows: 600, cols: 400 }),
  ).toThrow();
});
