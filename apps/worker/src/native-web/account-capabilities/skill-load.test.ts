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
  const snapshot = vi.fn(async () => ({ complete: true, skills: [] }));
  ctx.provide('skills', { snapshot } as unknown as typeof ctx.skills);
  ctx.provide('workingDirectory', {
    ensure: vi.fn(async () => '/work/employee'),
  } as unknown as typeof ctx.workingDirectory);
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
  snapshot.mockResolvedValueOnce({ complete: false, skills: [] });
  await expect(load(owner, 'temporarily-unavailable')).resolves.toEqual(
    missing,
  );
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

it.each([true, false])(
  'restarts the failure count when an invocable revision appears (body available %s)',
  async (bodyAvailable) => {
    const ctx = new Context();
    const signal = new AbortController().signal;
    let present = false;
    ctx.provide('skills', {
      snapshot: async () => ({
        complete: true,
        skills: present
          ? [{ name: 'campaign-plan', invocation: { modelInvocable: true } }]
          : [],
      }),
    } as unknown as typeof ctx.skills);
    ctx.provide('workingDirectory', {
      ensure: async () => '/work/employee',
    } as unknown as typeof ctx.workingDirectory);
    ctx.provide('allricePrincipal', {
      skills: {
        observedSkillRevision: () => 'new-revision',
        skillDiscoveryChanged: () => false,
      },
    } as unknown as typeof ctx.allricePrincipal);
    const guard = installSkillLoadGuard(ctx, () => '');
    const agent = {
      id: 'owner',
      session: {},
      cancel: vi.fn(),
    } as unknown as Agent;
    const binding = {
      organizationId: 'tenant',
      personId: 'owner',
      employeeInstanceId: 'employee',
    } as DEntryEmployeeSessionBinding;
    ctx.emit('session/event', agent.session, {
      type: 'turn/start',
    } as SessionEvent);
    const load = (id: string, result: ToolExecutionResult) =>
      guard.execute(
        {
          agent,
          arguments: { name: 'campaign-plan' },
          signal,
          callId: id,
          token: Symbol(),
        } as unknown as ToolDispatchExecution,
        signal,
        binding,
        id,
        async () => result,
      );
    const success: ToolExecutionResult = {
      isError: false,
      content: [],
      value: {
        provider: 'allrice-capabilities',
        resourceBase: {
          kind: 'opaque',
          description: 'AllRice instruction-only Skill',
        },
      },
    };
    await expect(load('first-missing', missing)).resolves.toEqual(missing);
    present = true;
    const read = bodyAvailable ? success : missing;
    await expect(load('new-revision', read)).resolves.toEqual(read);
    present = false;
    await expect(load('first-new-missing', missing)).resolves.toEqual(missing);
    expect(agent.cancel).not.toHaveBeenCalled();
    await expect(load('second-new-missing', missing)).resolves.toMatchObject({
      error: { info: { code: 'SKILL_LOAD_LIMIT' } },
    });
    expect(agent.cancel).toHaveBeenCalledOnce();
  },
);

it('counts user-only failures against their exact current skill revision', async () => {
  const ctx = new Context();
  const signal = new AbortController().signal;
  let version = '1';
  const skill = {
    name: 'campaign-plan',
    provider: 'local-skill',
    content: 'test content',
    invocation: { modelInvocable: false, userInvocable: true },
  };
  ctx.provide('skills', {
    snapshot: async () => ({ complete: true, skills: [skill] }),
    get: async () => ({ ...skill, metadata: { version } }),
  } as unknown as typeof ctx.skills);
  ctx.provide('workingDirectory', {
    ensure: async () => '/work/employee',
  } as unknown as typeof ctx.workingDirectory);
  const guard = installSkillLoadGuard(ctx, () => '');
  const agent = {
    id: 'owner',
    session: {},
    cancel: vi.fn(),
  } as unknown as Agent;
  const binding = {
    organizationId: 'tenant',
    personId: 'owner',
    employeeInstanceId: 'employee',
  } as DEntryEmployeeSessionBinding;
  ctx.emit('session/event', agent.session, {
    type: 'turn/start',
  } as SessionEvent);
  const load = (id: string) =>
    guard.execute(
      {
        agent,
        arguments: { name: skill.name },
        signal,
        callId: id,
        token: Symbol(),
      } as unknown as ToolDispatchExecution,
      signal,
      binding,
      id,
      async () => missing,
    );
  await expect(load('first-version')).resolves.toEqual(missing);
  version = '2';
  await expect(load('first-new-version')).resolves.toEqual(missing);
  expect(agent.cancel).not.toHaveBeenCalled();
  await expect(load('second-new-version')).resolves.toMatchObject({
    error: { info: { code: 'SKILL_LOAD_LIMIT' } },
  });
  expect(agent.cancel).toHaveBeenCalledOnce();
});
