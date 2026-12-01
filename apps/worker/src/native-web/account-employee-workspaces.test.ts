import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAccountEmployeeWorkspaces } from './account-employee-workspaces.js';

function fixture() {
  const lifetime = new AbortController();
  const native = new Map<string, { id: string; path: string }>();
  const assignments = new Map<string, number>();
  const provision = vi.fn();
  const register = vi.fn(async (path: string) => {
    const found = native.get(path);
    if (found) return found;
    const entry = { id: randomUUID(), path };
    native.set(path, entry);
    return entry;
  });
  const directory = createAccountEmployeeWorkspaces({
    lifetime: lifetime.signal,
    layout(employeeId) {
      return {
        employeeId,
        uid: 199_999,
        previousAccountUid:
          assignments.get(employeeId) ?? assignments.size + 200_000,
      };
    },
    provision,
    register,
    read: () => [...native.values()],
  });
  const add = (
    workspaceId = randomUUID(),
    uid = assignments.size + 200_000,
  ) => {
    const employeeInstanceId = randomUUID();
    assignments.set(employeeInstanceId, uid);
    return { employeeInstanceId, workspaceId };
  };
  return { directory, native, lifetime, provision, register, add };
}

it('gives simultaneous enrollments one native Workspace without replacing the existing one', async () => {
  const f = fixture();
  const a = f.add();
  const b = f.add(a.workspaceId);
  const active = f.lifetime.signal;
  const aId = await f.directory.enroll(a, active);
  expect(await f.directory.permits(b, active)).toBe(false);

  const [first, second] = await Promise.all([
    f.directory.enroll(b, active),
    f.directory.enroll(b, active),
  ]);
  expect(first).toBe(second);
  expect(first).not.toBe(aId);
  expect(
    await f.directory.employeeWorkspace(a.employeeInstanceId, active),
  ).toBe(aId);
  expect(f.provision.mock.calls).toEqual([
    [[a.employeeInstanceId], expect.any(AbortSignal)],
    [[b.employeeInstanceId], expect.any(AbortSignal)],
  ]);
  expect(f.register).toHaveBeenCalledTimes(2);
  expect(await f.directory.permits(b, active)).toBe(true);
});

it('rejects a cross-workspace, retained UID alias, malformed identity or lost native receipt', async () => {
  const f = fixture();
  const a = f.add(undefined, 200_000);
  const b = f.add(undefined, 200_000);
  const active = f.lifetime.signal;
  await f.directory.enroll(a, active);
  await expect(
    f.directory.enroll({ ...a, workspaceId: b.workspaceId }, active),
  ).rejects.toThrow('ACCOUNT_GUEST_WORKSPACE_MISMATCH');
  await expect(f.directory.enroll(b, active)).rejects.toThrow(
    'ACCOUNT_GUEST_EMPLOYEE_UID_CONFLICT',
  );
  await expect(
    f.directory.enroll({ ...b, employeeInstanceId: '../private' }, active),
  ).rejects.toThrow('ACCOUNT_GUEST_WORKSPACE_INVALID');
  expect(f.provision).toHaveBeenCalledTimes(1);
  f.native.clear();
  expect(await f.directory.permits(a, active)).toBe(false);
  expect(
    await f.directory.employeeWorkspace(a.employeeInstanceId, active),
  ).toBeNull();
});

it('does not grant after disposal begins, including a late native registration', async () => {
  const f = fixture();
  const a = f.add();
  const active = f.lifetime.signal;
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  f.register.mockImplementationOnce(async (path) => {
    enter();
    await acknowledged;
    const confirmed = { id: randomUUID(), path };
    f.native.set(path, confirmed);
    return confirmed;
  });
  const running = f.directory.enroll(a, active);
  await entered;
  const joined = f.directory.close();
  acknowledge();
  await expect(running).rejects.toThrow('ACCOUNT_GUEST_WORKSPACE_MISMATCH');
  await joined;
  expect(await f.directory.permits(a, active)).toBe(false);
});

it('cancels and joins an audit when its last authorized caller leaves', async () => {
  const f = fixture();
  const employee = f.add();
  let enter!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>((resolve) => {
    enter = resolve;
  });
  let join!: () => void;
  const joined = new Promise<void>((resolve) => {
    join = resolve;
  });
  f.provision.mockImplementationOnce(
    async (_employees, signal: AbortSignal) => {
      enter(signal);
      await joined;
    },
  );
  const abort = new AbortController();
  const opened = f.directory.enroll(employee, abort.signal);
  const active = await entered;
  const expired = Error('enrollment authorization expired');
  abort.abort(expired);
  expect(active.reason).toBe(expired);
  expect(f.register).not.toHaveBeenCalled();
  join();
  await expect(opened).rejects.toBe(expired);
  expect(await f.directory.permits(employee, f.lifetime.signal)).toBe(false);
  await f.directory.close();
});
