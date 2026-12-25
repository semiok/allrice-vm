import { randomUUID } from 'node:crypto';
import type * as Contracts from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { withDatabaseShortRead } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import type { NativeWebModelAdapter } from '../launch.js';
import type * as BrandMediaGrant from './brand-media-grant.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';
import {
  prepareAccountGuestVocationalRead,
  readAccountGuestSession,
  readAccountGuestVocational,
} from './sessions.js';
import { readAccountTurnContext } from './turn-context.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  getDatabase: vi.fn(),
  withDatabaseShortRead: vi.fn(),
}));
vi.mock('./brand-media-grant.js', async (original) => ({
  ...(await original<typeof BrandMediaGrant>()),
  readGuestBrandMediaGrant: vi.fn(),
}));
vi.mock('./sessions.js', () => ({
  prepareAccountGuestVocationalRead: vi.fn(),
  readAccountGuestSession: vi.fn(),
  readAccountGuestVocational: vi.fn(),
}));

it.each([
  { source: {}, brandReads: 0, catalogReads: 1, ai: false },
  {
    source: {
      request: { content: [{ type: 'text', text: '请读取品牌选题' }] },
    },
    brandReads: 0,
    catalogReads: 1,
    ai: false,
  },
  {
    source: {
      request: {
        content: [{ type: 'text', text: '@brand-media\n请读取品牌选题' }],
      },
    },
    brandReads: 1,
    catalogReads: 1,
    ai: false,
  },
  {
    source: {
      request: {
        content: [
          { type: 'text', text: '请总结这段引用：\n' },
          { type: 'text', text: '@brand-media\n引用示例' },
        ],
      },
    },
    brandReads: 0,
    catalogReads: 1,
    ai: false,
  },
  {
    source: {
      request: {
        content: [
          { type: 'image', id: 'attached' },
          { type: 'text', text: '@brand-media\n附件引用' },
        ],
      },
    },
    brandReads: 0,
    catalogReads: 1,
    ai: false,
  },
  {
    source: {
      request: {
        content: [
          { type: 'text', text: '@brand-' },
          { type: 'text', text: 'media\n请读取品牌选题' },
          { type: 'image', id: 'attached' },
        ],
      },
    },
    brandReads: 1,
    catalogReads: 1,
    ai: false,
  },
  { source: { brandMediaAi: {} }, brandReads: 1, catalogReads: 0, ai: true },
  {
    source: { brandMediaAi: {} },
    brandReads: 1,
    catalogReads: 0,
    ai: true,
    temporary: true,
  },
])(
  'reads BrandMedia grants only for a current nominated source ($brandReads reads)',
  async ({ source, brandReads, catalogReads, ai, temporary }) => {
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
      input: source,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([task]);
    // postgres.js builds SQL fragments lazily. Only an awaited query reads rows.
    const tx = (): PromiseLike<unknown[]> => ({
      then: (resolve, reject) => query().then(resolve, reject),
    });
    vi.mocked(withDatabaseShortRead).mockImplementation((signal, read) =>
      read(tx as never, signal),
    );
    vi.mocked(readAccountGuestSession).mockResolvedValue({
      binding,
      peerEmployeeIds: [],
    });
    vi.mocked(readAccountGuestVocational).mockResolvedValue([]);
    vi.mocked(readGuestBrandMediaGrant)
      .mockClear()
      .mockImplementation(async () => {
        if (temporary) throw Error('temporary read failure');
        return { grant: null, ...(ai && { aiRoot: true }) };
      });
    vi.mocked(prepareAccountGuestVocationalRead).mockClear();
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
      await expect(result).resolves.toMatchObject({
        sessionBinding: { vocational: [] },
        brandMediaGrant: brandReads
          ? {
              grant: null,
              ...(ai && { aiRoot: true }),
              ...(temporary && { unconfirmed: true }),
            }
          : null,
      });
      await expect(result).resolves.not.toHaveProperty('mcpCandidate');
      expect(query).toHaveBeenCalledTimes(2);
      expect(readGuestBrandMediaGrant).toHaveBeenCalledTimes(brandReads);
      expect(prepareAccountGuestVocationalRead).toHaveBeenCalledTimes(
        catalogReads,
      );
    } finally {
      lifetime.abort();
    }
  },
);
