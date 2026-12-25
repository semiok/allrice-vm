import {
  expandAssistantStream,
  chunkHasVisibleText,
} from '@deepseek-ai/dsh-llm';
import { Context } from '@deepseek-ai/cordis';
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { PostgresPersonVmStore } from '@allrice/person-vm';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type {
  ThreadDiagnosticTarget,
  ThreadJournalPin,
} from '@allrice/database/thread-diagnostics';
import {
  projectThreadJournal,
  readThreadJournal,
} from '../native-web/account-capabilities/thread-diagnostics/journal.js';
import {
  redactTrajectoryText,
  redactTrajectoryValue,
} from '../native-web/account-capabilities/thread-diagnostics/redact.js';
import {
  createStoppedThreadJournalReader,
  createThreadTrajectorySource,
} from './source.js';
const stream = { expand: expandAssistantStream, visible: chunkHasVisibleText };

it('reads a persisted DSH turn by its exact root and projects all four lanes', async () => {
  const root = fileURLToPath(
    new URL(
      '../harness/fixtures/dsh-journal-v4/contract-2/ordinary-tool',
      import.meta.url,
    ),
  );
  const context = new Context();
  const plugin = context.plugin(Jsonl, { root, compression: 'none' });
  await plugin.await();
  try {
    const persistence = context.get('sessionPersistence') as SessionPersistence;
    const address = {
      nativeSessionId: 'dsh-00000000-0000-4000-8000-000000000001',
      cwd: '/allrice/journal-fixture',
    };
    const signal = AbortSignal.timeout(4_000);
    const report = await readThreadJournal(
      persistence,
      address,
      0,
      signal,
      stream,
    );
    expect(report?.journal).toBe('available');
    expect(report?.events.map((event) => event.lane)).toEqual(
      expect.arrayContaining(['prepare', 'input', 'model', 'tool']),
    );
    expect(report?.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'system/message',
          text: null,
          prompt: {
            bytes: expect.any(Number),
            fingerprint: expect.any(String),
          },
        }),
        expect.objectContaining({
          kind: 'assistant/first-text',
          at: expect.any(String),
        }),
        expect.objectContaining({
          kind: 'tool/result',
          text: 'journal-corpus-result',
          durationMs: 8,
        }),
      ]),
    );
    const firstText = report?.events.find(
      (event) => event.kind === 'assistant/first-text',
    );
    expect(firstText?.durationMs).toBe(
      Date.parse(firstText!.at!) - 1797649858929,
    );
    await expect(
      readThreadJournal(
        persistence,
        { ...address, cwd: '/another-root' },
        0,
        signal,
        stream,
      ),
    ).resolves.toBeNull();
  } finally {
    await plugin.dispose();
  }
});

it('redacts credentials and system text across user, assistant and tool content', () => {
  const secret = 'cave-test-secret';
  const rawSystem =
    'This is the private full runtime instruction with reference code 234.';
  const message = (role: string, text: string) => ({
    role,
    content: [{ type: 'text', text }],
  });
  const events = [
    {
      type: 'system/message',
      time: 1,
      data: { message: message('system', rawSystem) },
    },
    {
      type: 'user/message',
      time: 2,
      data: {
        ...message('user', '请核对结果\nCookie: sid=' + secret),
        source: { kind: 'user' },
      },
    },
    {
      type: 'assistant/message',
      time: 3,
      data: { message: message('assistant', '结果已经核对。' + rawSystem) },
    },
    {
      type: 'tool/call',
      time: 4,
      data: {
        name: 'mcp_tool',
        arguments: {
          query: 'fact',
          encrypted_credentials: secret,
          fields: [{ name: 'password', value: 'demo123' }],
        },
      },
    },
    {
      type: 'tool/result',
      time: 6,
      data: {
        message: {
          role: 'tool',
          content: [
            { type: 'text', text: 'This is the private full runtime' },
            { type: 'text', text: 'instruction with reference code 234.' },
          ],
        },
      },
    },
    {
      type: 'tool/result',
      time: 5,
      data: {
        message: message(
          'tool',
          JSON.stringify({ count: 2, oauth_token: secret }),
        ),
      },
    },
  ] as unknown as SessionEvent[];
  const transcript = JSON.stringify(projectThreadJournal(events, 3, stream));
  expect(transcript).toContain('请核对结果');
  expect(transcript).toContain('结果已经核对');
  expect(transcript).toContain('fact');
  for (const value of [secret, rawSystem, 'demo123', 'reference code 234'])
    expect(transcript).not.toContain(value);
  expect(
    redactTrajectoryText(
      'Authorization: Basic ' + secret + '\n   ' + secret,
      [],
    ),
  ).not.toContain(secret);
  expect(
    redactTrajectoryText('postgresql://reader:' + secret + '@db/allrice', []),
  ).not.toContain(secret);
  expect(
    redactTrajectoryText('https://example.test/?client%5Fsecret=' + secret, []),
  ).not.toContain(secret);
  expect(
    redactTrajectoryValue(
      {
        h: ['Authorization', secret],
        nested: {
          payload: JSON.stringify({ name: 'password', value: secret }),
          document:
            'before ' + JSON.stringify({ key: 'password', value: secret }),
          apiKey: secret,
        },
      },
      [],
    ),
  ).not.toContain(secret);
});

it('uses the cold maintenance signature only for the same stopped retained VM', async () => {
  const pin: ThreadJournalPin = {
    vmId: '5c7c6e34-1b92-4137-973e-b7d7bb776a61',
    organizationId: 'bbc4786c-332e-4608-b4dd-d644308ca18b',
    personId: '7fcb09eb-377a-4f2e-9a58-7250dae929fb',
    nativeSessionId: 'session-d210f445-8284-43fb-96c4-597113b8dfea',
    cwd: '/work/employees/84ac6304-46d7-45f1-ad72-10846db1e745',
    phase: 'cold',
    diskTier: 'cold',
    leaseEpoch: '11',
    instanceId: null,
    leased: false,
    egress: false,
  };
  const target = {
    scope: {},
    diagnostic: { id: 'd'.repeat(64), at: '2026-12-25T00:00:00.000Z' },
  } as ThreadDiagnosticTarget;
  const readHot = vi.fn(async () => null);
  const inspect = vi.fn(
    async (
      _disk,
      { assertStopped }: { assertStopped: () => Promise<void> },
    ) => {
      await assertStopped();
      return Buffer.alloc(0);
    },
  );
  const lookup = vi.fn(async () => pin);
  const signal = AbortSignal.timeout(2_000);
  type Lease = PostgresPersonVmStore['withLease'];
  type VmLease = Parameters<Parameters<Lease>[2]>[0];
  const leaseRow = {
    ...pin,
    phase: 'cold',
    leaseEpoch: Number(pin.leaseEpoch),
    diskRetained: true,
    nativeCreated: false,
    verifiedWebSlotCapacity: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    egressReceipt: null,
    gatewayPorts: [],
    holds: [],
    lastActivityAt: target.diagnostic.at,
    stoppedAt: target.diagnostic.at,
    idleSince: null,
    activityObservedAt: null,
  } satisfies NonNullable<VmLease['row']>;
  const lease = {
    signal,
    ownerToken: '2079ce4f-25ff-4088-871e-5f08c34db50b',
    withTransaction: (load: (tx: undefined) => Promise<unknown>) =>
      load(undefined),
  } as unknown as VmLease;
  const store = {
    withLease: vi.fn(
      async (
        _: string,
        options: Parameters<Lease>[1],
        run: Parameters<Lease>[2],
      ) => {
        options.beforeClaim?.(leaseRow, lease.ownerToken!, lease.signal);
        return run(lease);
      },
    ) as Lease,
  };
  const source = createThreadTrajectorySource(
    readHot,
    createStoppedThreadJournalReader(
      store,
      { inspectWorkDiskObject: inspect },
      lookup,
    ),
    lookup,
  );
  await expect(source.read(target, signal)).resolves.toBeNull();
  expect(inspect).toHaveBeenCalledOnce();
  expect(inspect).toHaveBeenCalledWith(
    { vmId: pin.vmId, tier: 'cold' },
    {
      journalPath: [
        '--work-employees-84ac6304-46d7-45f1-ad72-10846db1e745--',
        pin.nativeSessionId,
        'session.v4.jsonl.zstd',
      ],
      assertStopped: expect.any(Function),
      signal: expect.any(AbortSignal),
    },
  );
  expect(readHot).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledWith(
    target.diagnostic.id,
    undefined,
    lease.ownerToken,
  );
  lookup
    .mockResolvedValueOnce(pin)
    .mockResolvedValueOnce({ ...pin, phase: 'starting', leased: true });
  await expect(source.read(target, signal)).rejects.toThrow('LEASE_LOST');
  expect(inspect).toHaveBeenCalledOnce();
});
