import { randomUUID } from 'node:crypto';
import type {
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { beforeEach, expect, it, vi } from 'vitest';
import { createProductionAccountSearchAuthority } from './production-account-search-authority.js';

const database = vi.hoisted(() => ({
  origin: vi.fn(),
  admission: vi.fn(),
  login: vi.fn(),
  business: vi.fn(),
  writer: vi.fn(),
  run: vi.fn(),
  brandGrant: vi.fn(),
  brandSources: vi.fn(),
}));
vi.mock('@allrice/database', () => ({
  createDEntryAccountHostStore: () => ({}),
  createDEntryTaskQueue: () => ({ readModelAdmission: database.admission }),
  readDEntryEmployeeSessionOrigin: database.origin,
  readCurrentWorkspaceWriteContext: database.login,
  assertDEntryAccountHostWriter: database.writer,
  assertDEntryBusinessRunOrigin: database.run,
  withDEntryBusinessAuthority: database.business,
  readAccountBrandMediaGrant: database.brandGrant,
  assertBrandMediaToolSources: database.brandSources,
}));

beforeEach(() => vi.resetAllMocks());

function fixture() {
  const caller = new AbortController();
  const lifetime = new AbortController();
  const proofStop = new AbortController();
  const key = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 4,
    generation: randomUUID(),
  };
  const binding: DEntryEmployeeSessionBinding = {
    organizationId: key.organizationId,
    personId: key.personId,
    vmId: key.vmId,
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeWorkspaceId: 'native-workspace',
    cwd: '/work/employee',
    threadId: randomUUID(),
    nativeSessionId: 'native-session',
    parentNativeSessionId: null,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'employee-preset',
    },
  };
  const request = {
    adapterId: 'a'.repeat(64),
    sessionId: binding.nativeSessionId,
    ticket: randomUUID(),
    query: 'Search IANA public documentation',
  };
  const claim = {
    sessionId: binding.nativeSessionId,
    messageId: 'accepted-message',
    requestId: randomUUID(),
    scopeId: randomUUID(),
    turn: 2,
  };
  const proof = {
    callId: 'native-call',
    sessionId: binding.nativeSessionId,
    rootSessionId: binding.nativeSessionId,
    claims: [claim],
    turn: 2,
    cursor: 12,
    brandMediaGrant: undefined as string | undefined,
  };
  const task = {
    id: randomUUID(),
    claimId: randomUUID(),
    loginSessionId: randomUUID(),
    requestId: claim.requestId,
  };
  database.origin.mockResolvedValue({ binding });
  database.admission.mockResolvedValue(task);
  database.login.mockImplementation(async (context: RequestContext) => context);
  database.business.mockImplementation(async (_request, signal, read) =>
    read({}, {}, signal),
  );
  const close = vi.fn(async () => {});
  const guest = {
    modelAdapterId: request.adapterId,
    revoked: lifetime.signal,
    observeNativeSearchCallFor: vi.fn(async () => ({
      proof,
      signal: proofStop.signal,
      close,
    })),
  };
  const inspect = vi.fn(async () => ({
    nativeSessionId: binding.nativeSessionId,
    agentPreset: binding.preset.agentPreset,
    nativeWorkspaceId: binding.nativeWorkspaceId,
    cwd: binding.cwd,
    parentNativeSessionId: null,
    subagent: false,
    started: true,
  }));
  const sessions = { inspect } as unknown as DEntryEmployeeSessionNativePort;
  const currentModel = vi.fn(async () => ({ key, guest, sessions }));
  const resolve = createProductionAccountSearchAuthority({ currentModel });
  return {
    key,
    binding,
    caller,
    proof,
    proofStop,
    task,
    request,
    resolve,
    close,
    inspect,
    currentModel,
    guest,
    sessions,
  };
}

it('ties one real tool receipt to the current human task and rechecks the A1/A3/A4 chain', async () => {
  const f = fixture();
  const authority = await f.resolve(f.key, f.request, f.caller.signal);
  expect(authority.context).toMatchObject({
    actor: { type: 'user', id: f.key.personId },
    sessionId: f.task.loginSessionId,
    workspaceId: f.binding.workspaceId,
  });
  await authority.assertCurrent(f.caller.signal);
  expect(database.admission.mock.calls[0]).toEqual([
    f.key,
    f.binding,
    'prompt',
    'accepted-message',
    12,
  ]);
  expect(database.writer).toHaveBeenCalledWith(expect.any(Object), f.key, true);
  expect(database.business).toHaveBeenCalledWith(
    {
      address: f.binding,
      host: f.key,
      source: { kind: 'human', context: authority.context },
    },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(f.inspect).toHaveBeenCalledOnce();
});

it('rejects a stale VM, wrong adapter or missing A1 session before spending a tool receipt', async () => {
  const f = fixture();
  await expect(
    f.resolve({ ...f.key, leaseEpoch: 3 }, f.request, f.caller.signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  await expect(
    f.resolve(
      f.key,
      { ...f.request, adapterId: 'b'.repeat(64) },
      f.caller.signal,
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
  database.origin.mockResolvedValueOnce(null);
  await expect(
    f.resolve(f.key, f.request, f.caller.signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect(f.guest.observeNativeSearchCallFor).not.toHaveBeenCalled();
});

it('requires the exact BrandMedia grant inside the actual search write guard', async () => {
  const f = fixture();
  const grant = 'sha256:' + 'a'.repeat(64);
  f.proof.brandMediaGrant = grant;
  database.brandGrant.mockResolvedValue(grant);
  const assertSourcesCurrent = vi.fn();
  database.brandSources.mockResolvedValue(assertSourcesCurrent);
  const authority = await f.resolve(f.key, f.request, f.caller.signal);
  await authority.assertCurrent(f.caller.signal);
  const write = vi.fn(async () => {});
  database.brandGrant.mockResolvedValueOnce('sha256:' + 'b'.repeat(64));
  await expect(
    authority.withRequestWrite!(f.caller.signal, write),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect(write).not.toHaveBeenCalled();
  await authority.withRequestWrite!(f.caller.signal, write);
  expect(database.brandGrant.mock.calls.map(([, , lock]) => lock)).toEqual([
    false,
    true,
    true,
  ]);
  expect(write).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledWith(
    expect.any(AbortSignal),
    assertSourcesCurrent,
  );
  await authority.closeProof();
});

it('closes a consumed receipt if its accepted task or employee does not match', async () => {
  const f = fixture();
  database.admission.mockResolvedValueOnce({
    ...f.task,
    requestId: randomUUID(),
  });
  await expect(
    f.resolve(f.key, f.request, f.caller.signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  f.proof.rootSessionId = 'another-employee-root';
  await expect(
    f.resolve(f.key, f.request, f.caller.signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(database.login).not.toHaveBeenCalled();
});

it('fences late results after account replacement, task loss or native turn end', async () => {
  const f = fixture();
  const authority = await f.resolve(f.key, f.request, f.caller.signal);
  f.currentModel.mockResolvedValueOnce({
    key: { ...f.key, generation: randomUUID() },
    guest: f.guest,
    sessions: f.sessions,
  });
  await expect(authority.assertCurrent(f.caller.signal)).rejects.toMatchObject({
    code: 'DENIED',
  });
  database.admission.mockResolvedValueOnce(null);
  await expect(authority.assertCurrent(f.caller.signal)).rejects.toMatchObject({
    code: 'DENIED',
  });
  f.proofStop.abort(Error('native turn ended'));
  expect(authority.signal.aborted).toBe(true);
  await expect(authority.assertCurrent(f.caller.signal)).rejects.toThrow(
    'native turn ended',
  );
});
