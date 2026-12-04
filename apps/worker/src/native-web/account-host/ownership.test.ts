import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import * as database from '@allrice/database';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountAuthorityLeaseBusy } from '../../d-entry/account-stream-authority.js';
import type { NativeWebOwner } from '../owner.js';
import { createAccountHostCapabilityHandler } from './capabilities.js';
import { createAccountHostInbox } from './inbox.js';
import { createAccountHostLifecycle } from './lifecycle.js';
import { createAccountHostNative } from './native.js';
import { createAccountHostReverseService } from './reverse-envelope.js';
import type { AccountHostInput, AccountHostUploads, Entry } from './state.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function entry(previous?: DEntryAccountHostKey): Entry {
  const host = {
    organizationId: previous?.organizationId ?? randomUUID(),
    personId: previous?.personId ?? randomUUID(),
    vmId: previous?.vmId ?? randomUUID(),
    instanceId: previous?.instanceId ?? randomUUID(),
    leaseEpoch: (previous?.leaseEpoch ?? 0) + 1,
    generation: randomUUID(),
  };
  return {
    host,
    secret: 'a'.repeat(64),
    launch: {} as Entry['launch'],
    web: {} as Entry['web'],
    profiles: new Map(),
    stop: new AbortController(),
    job: {
      binding: host,
      jobId: randomUUID(),
      wait: vi.fn(),
      cancelAndWait: vi.fn(),
    },
  };
}

it('cleans up just the old entry when its confirmed job join returns after replacement', async () => {
  const old = entry();
  const replacement = entry(old.host);
  const entries = new Map([[old.host.personId, old]]);
  const uploads: AccountHostUploads = new Map();
  const input = {
    configuration: { cleanupTimeoutMs: 1000 },
  } as AccountHostInput;
  const native = createAccountHostNative(input, entries);
  const inbox = createAccountHostInbox(input, entries, native);
  const { control } = createAccountHostLifecycle(
    input,
    entries,
    uploads,
    native,
    inbox,
  );
  const signal = new AbortController().signal;
  let joined!: () => void;
  let started!: () => void;
  const startedJoining = new Promise<void>((resolve) => {
    started = resolve;
  });
  const join = new Promise<void>((resolve) => {
    joined = resolve;
  });
  const retireAfterConfirmedJobExit = vi.fn(() => {
    started();
    return join;
  });
  old.owner = { retireAfterConfirmedJobExit } as unknown as NativeWebOwner;

  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    actor: { type: 'user', id: old.host.personId },
    organizationId: old.host.organizationId,
    workspaceId: null,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const grant = {
    sessionId: 'native-root',
    context,
    lifetime: signal,
    settling: false,
  };
  uploads.set('original', { ...grant, entry: old });
  const retiring = control.retireAfterJobJoin!(
    old.host,
    old.job!.jobId,
    signal,
  );
  await startedJoining;
  expect(old.stop.signal.aborted).toBe(true);
  expect(old.exactStop?.signal.aborted).toBe(true);
  entries.set(old.host.personId, replacement);
  uploads.set('replacement', { ...grant, entry: replacement });

  joined();
  await retiring;
  expect(retireAfterConfirmedJobExit).toHaveBeenCalledExactlyOnceWith(
    old.host,
    old.job!.jobId,
    signal,
  );
  expect(entries.get(old.host.personId)).toBe(replacement);
  expect(replacement.stop.signal.aborted).toBe(false);
  expect(uploads.has('original')).toBe(false);
  expect(uploads.get('replacement')?.entry).toBe(replacement);
});

it('admits original finish receipts during retirement and fences writes and replaced jobs', async () => {
  const old = entry();
  const entries = new Map([[old.host.personId, old]]);
  const frozen = new AccountAuthorityLeaseBusy();
  const assertExact = vi.fn().mockRejectedValue(frozen);
  const input = {} as AccountHostInput;
  const native = { ...createAccountHostNative(input, entries), assertExact };
  const dispatch = createAccountHostCapabilityHandler(
    input,
    { entries, uploads: new Map() },
    native,
    vi.fn().mockRejectedValue(new Error('Unexpected delegation')),
  );
  const service = createAccountHostReverseService(entries, native, dispatch);
  const transaction = {} as Parameters<typeof database.finishDEntryA2Write>[0];
  const begin = vi.fn(
    async (apply: (tx: typeof transaction) => Promise<void>) => {
      await apply(transaction);
    },
  );
  vi.spyOn(database, 'getDatabase').mockReturnValue({
    begin,
  } as unknown as ReturnType<typeof database.getDatabase>);
  const finish = vi
    .spyOn(database, 'finishDEntryA2Write')
    .mockResolvedValue(undefined);
  const signal = new AbortController().signal;
  const args = { id: 'native-root', operationId: randomUUID() };
  old.stop.abort();
  function request(command: string) {
    const message = new IncomingMessage(new Socket());
    message.headers = { 'x-allrice-account-control': old.secret };
    message.push(
      Buffer.from(
        JSON.stringify({ command, generation: old.host.generation, args }),
      ),
    );
    message.push(null);
    return message;
  }

  const receipt = request('finish-a2-write');
  const resolved = await service.resolve(receipt, old.host, signal);
  await resolved.assertCurrent(signal);
  const response = new ServerResponse(receipt);
  await resolved.dispatch(response, signal);
  expect(finish).toHaveBeenCalledExactlyOnceWith(
    transaction,
    old.host,
    old.job!.jobId,
    args.id,
    args.operationId,
    undefined,
  );
  expect(response.statusCode).toBe(204);
  expect(response.writableEnded).toBe(true);

  const failed = request('finish-a2-write');
  const uncommitted = await service.resolve(failed, old.host, signal);
  const failedResponse = new ServerResponse(failed);
  const rejectedWrite = new Error('Could not write the finish receipt');
  finish.mockRejectedValueOnce(rejectedWrite);
  await expect(uncommitted.dispatch(failedResponse, signal)).rejects.toBe(
    rejectedWrite,
  );
  expect(failedResponse.headersSent).toBe(false);
  expect(failedResponse.writableEnded).toBe(false);
  expect(assertExact).not.toHaveBeenCalled();
  await expect(
    service.resolve(request('begin-a2-write'), old.host, signal),
  ).rejects.toBe(frozen);
  expect(assertExact).toHaveBeenCalledExactlyOnceWith(old, signal, true);

  old.job = { ...old.job!, jobId: randomUUID() };
  await expect(resolved.assertCurrent(signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  const current = await service.resolve(
    request('finish-ant-collab'),
    old.host,
    signal,
  );
  entries.set(old.host.personId, entry(old.host));
  await expect(current.assertCurrent(signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
});
