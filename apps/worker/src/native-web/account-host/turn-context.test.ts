import { randomUUID } from 'node:crypto';
import type * as Contracts from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { withDatabaseShortRead } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { deferred } from '../../d-entry/native-entry.fixture.js';
import type { NativeWebModelAdapter } from '../launch.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';
import {
  prepareAccountGuestVocationalRead,
  readAccountGuestSession,
  readAccountGuestVocational,
} from './sessions.js';
import { readAccountTurnContext } from './turn-context.js';

vi.mock('@allrice/contracts', async (original) => ({
  ...(await original<typeof Contracts>()),
  brandMediaPluginPublished: true,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  getDatabase: vi.fn(),
  withDatabaseShortRead: vi.fn(),
}));
vi.mock('./brand-media-grant.js', () => ({
  readGuestBrandMediaGrant: vi.fn(),
}));
vi.mock('./sessions.js', () => ({
  prepareAccountGuestVocationalRead: vi.fn(),
  readAccountGuestSession: vi.fn(),
  readAccountGuestVocational: vi.fn(),
}));

it('prepares vocational tools for a proved ordinary prompt while BrandMedia is unresolved', async () => {
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const binding: Contracts.DEntryEmployeeSessionBinding = {
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    nativeSessionId: 'ordinary-root',
    parentNativeSessionId: null,
    cwd: '/work/fixture',
    preset: {
      agentPreset: 'fixture-preset',
      employeeVersionId: randomUUID(),
      employeeRevision: 1,
    },
  };
  const task = {
    id: randomUUID(),
    requestId: randomUUID(),
    loginSessionId: randomUUID(),
    input: {},
  };
  const tx = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([task]);
  vi.mocked(withDatabaseShortRead).mockImplementation((signal, read) =>
    read(tx as never, signal),
  );
  vi.mocked(readAccountGuestSession).mockResolvedValue({
    binding,
    peerEmployeeIds: [],
  });
  vi.mocked(readAccountGuestVocational).mockResolvedValue([]);
  const brandEntered = deferred<void>();
  const brand = deferred<never>();
  vi.mocked(readGuestBrandMediaGrant).mockImplementation(() => {
    brandEntered.resolve();
    return brand.promise;
  });
  const adapter: NativeWebModelAdapter = {
    origin: 'http://fixture.invalid',
    capability: 'fixture',
    provider: 'fixture',
    model: 'model',
    modelInfo: { provider: 'fixture', id: 'model', name: 'Fixture' },
    vocationalTools: [
      {
        ref: 'fixture-tool',
        name: 'fixture-tool',
        version: '1',
        description: 'Fixture vocational tool',
        parameters: {},
      },
    ],
  };
  const lifetime = new AbortController();
  const result = readAccountTurnContext(
    { host, stop: lifetime, adapter },
    binding,
    {
      command: 'read-turn-prep',
      generation: host.generation,
      args: { id: binding.nativeSessionId, brandMedia: true, model: false },
    },
    task.requestId,
    lifetime.signal,
    vi.fn(async () => {}),
  );
  try {
    await brandEntered.promise;
    expect(readGuestBrandMediaGrant).toHaveBeenCalledWith(tx, binding, {
      ordinaryRoot: true,
    });
    expect(prepareAccountGuestVocationalRead).toHaveBeenCalledOnce();
  } finally {
    brand.reject(
      new DOMException('Brand grant read timed out', 'TimeoutError'),
    );
    await expect(result).resolves.toMatchObject({
      sessionBinding: { vocational: [] },
      brandMediaGrant: null,
    });
    lifetime.abort();
  }
});
