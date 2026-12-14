import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { Context } from '@deepseek-ai/cordis';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type {
  ToolDispatchExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { installSkillLoadGuard } from './skill-load.js';

const missing: ToolExecutionResult = {
  isError: true,
  error: {
    message: 'Unknown skill',
    info: { name: 'Error', code: 'UNKNOWN_SKILL' },
  },
  content: [{ type: 'text', text: 'Unknown skill' }],
};

it('retains distinct failed load attempts across compaction and stops only the current Agent', async () => {
  const ctx = new Context();
  const guard = installSkillLoadGuard(ctx, () => '');
  const agent = (id: string) =>
    ({
      id,
      session: {},
      status: 'running',
      cancel: vi.fn(),
    }) as unknown as Agent;
  const owner = agent('owner');
  const other = agent('other');
  const binding = {
    organizationId: 'tenant',
    personId: 'owner',
    employeeInstanceId: 'employee',
  } as DEntryEmployeeSessionBinding;
  const signal = new AbortController().signal;
  const event = (agent: Agent, type: SessionEvent['type']) =>
    ctx.emit('session/event', agent.session, { type } as SessionEvent);
  const next = vi.fn(async () => missing);
  const load = (target: Agent, assistantId: string, employee = binding) =>
    guard.execute(
      {
        agent: target,
        arguments: { name: 'campaign-plan' },
        signal,
        callId: 'reused-provider-call-id',
        token: Symbol(),
      } as unknown as ToolDispatchExecution,
      signal,
      employee,
      assistantId,
      next,
    );

  event(owner, 'turn/start');
  event(other, 'turn/start');
  await expect(load(owner, 'first')).resolves.toEqual(missing);
  await expect(load(owner, 'first')).resolves.toEqual(missing);
  expect(owner.cancel).not.toHaveBeenCalled();
  event(owner, 'compaction/start');
  event(owner, 'compaction/prune');
  event(owner, 'compaction/end');
  await expect(load(other, 'second')).resolves.toEqual(missing);
  await expect(
    load(owner, 'second', { ...binding, employeeInstanceId: 'different' }),
  ).resolves.toEqual(missing);
  await expect(load(owner, 'second')).resolves.toMatchObject({
    error: { info: { code: 'SKILL_LOAD_LIMIT' } },
  });
  expect(other.cancel).not.toHaveBeenCalled();
  expect(owner.cancel).toHaveBeenCalledExactlyOnceWith(
    { kind: 'hook', reason: 'SKILL_LOAD_LIMIT' },
    { keepInbox: true },
  );
  const count = next.mock.calls.length;
  await expect(load(owner, 'third')).resolves.toMatchObject({
    error: { info: { code: 'SKILL_LOAD_LIMIT' } },
  });
  expect(next).toHaveBeenCalledTimes(count);
  event(owner, 'turn/end');
  event(owner, 'turn/start');
  await expect(load(owner, 'new-turn')).resolves.toEqual(missing);
  expect(owner.cancel).toHaveBeenCalledOnce();
});
