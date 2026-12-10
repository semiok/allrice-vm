import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliverySnapshot } from './policy.js';
import { normalizeAllRiceManagedFileLinks } from '../harness/dsh/tool-bridge.js';

const dbPorts = vi.hoisted(() => ({
  readDeliverySnapshot: vi.fn(),
  readRunDeliveryReplyOrigin: vi.fn(),
  createDeliveryCommitGuard: vi.fn(),
}));

vi.mock('@allrice/database', () => ({
  readDeliverySnapshot: dbPorts.readDeliverySnapshot,
  readRunDeliveryReplyOrigin: dbPorts.readRunDeliveryReplyOrigin,
  createDeliveryCommitGuard: dbPorts.createDeliveryCommitGuard,
}));

import { createRunDeliveryPort } from './run-delivery.js';

const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const sha = (text: string) =>
  `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const origin = 'https://allrice.bplabs.xyz';

const scope = {
  organizationId: id(1),
  workspaceId: id(2),
  ownerId: id(3),
  sessionId: id(4),
  runId: id(5),
};
const artifact = {
  scope: {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    ownerId: scope.ownerId,
    sessionId: scope.sessionId,
  },
  objectId: id(10),
  versionId: id(11),
  checksum: sha('invoice html prototype bytes'),
  fileName: '发票审核原型.html',
  originRunId: scope.runId,
  state: 'ready' as const,
  immutable: true,
  deletedAt: null,
  retentionUntil: null,
};
const ordinaryId = id(20);
const authority = {
  scope: {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    projectId: null,
  },
  rootRunId: scope.runId,
  worker: {
    workerId: 'worker-1',
    jobId: id(6),
    leaseToken: 'lease-secret',
    attempt: 1,
    generation: 2,
  },
};
const replyOrigin = {
  nativeSessionId: 'native-session-1',
  turnId: 'native-session-1:turn:1',
  generation: 2,
};

function makeSnapshot(ordinaryIds: readonly string[] = []): DeliverySnapshot {
  return {
    scope,
    complete: true,
    authorization: 'current',
    now: '2026-12-09T12:00:00.000Z',
    ownedRunIds: [scope.runId],
    explicitReferenceVersionIds: [],
    artifacts: [artifact],
    checks: [],
    requirements: [
      {
        id: 'html-prototype',
        expected: {
          objectId: artifact.objectId,
          versionId: artifact.versionId,
          checksum: artifact.checksum,
        },
        source: 'current_run',
        requireLink: true,
        requiredChecks: [],
      },
    ],
    ordinaryFileCitations: ordinaryIds
      .filter((candidate) => candidate === ordinaryId)
      .map((objectId) => ({ objectId, retentionUntil: null })),
  };
}

function makeCandidate(nativeText: string, projectedText?: string) {
  return {
    rootRunId: scope.runId,
    nativeSessionId: replyOrigin.nativeSessionId,
    publicMessageId: 'msg-1',
    durableSeq: 12,
    nativeBindingId: id(99),
    attempt: authority.worker.attempt,
    generation: authority.worker.generation,
    nativeText,
    projectedText:
      projectedText ?? normalizeAllRiceManagedFileLinks(nativeText),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ALLRICE_PUBLIC_URL', '');
  dbPorts.readRunDeliveryReplyOrigin.mockResolvedValue(replyOrigin);
  dbPorts.readDeliverySnapshot.mockImplementation(
    async (_auth: unknown, citationIds: readonly string[]) =>
      makeSnapshot(citationIds),
  );
  dbPorts.createDeliveryCommitGuard.mockReturnValue(
    Object.freeze({
      assertCurrent: vi.fn(async () => ({ assertCommitted: async () => {} })),
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createRunDeliveryPort with configured ALLRICE_PUBLIC_URL', () => {
  it('accepts relative and same-origin absolute links, extracts ordinary file citations, and binds finish commit guard', async () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const port = createRunDeliveryPort(authority);

    const relativeNative = `[下载发票审核原型（HTML）](/api/v1/files/${artifact.objectId}/download?name=${encodeURIComponent(artifact.fileName)})\n[参考资料](${origin}/api/v1/files/${ordinaryId}/download)`;
    const relativeCandidate = makeCandidate(relativeNative);
    expect(relativeCandidate.projectedText).toContain(
      `(${origin}/api/v1/files/${artifact.objectId}/download?name=${encodeURIComponent(artifact.fileName)})`,
    );

    const decision = await port.check(relativeCandidate);
    expect(decision.status).toBe('valid');
    expect(dbPorts.readDeliverySnapshot).toHaveBeenCalledWith(
      expect.anything(),
      [artifact.objectId, ordinaryId],
    );

    port.finish({
      nativeSessionId: relativeCandidate.nativeSessionId,
      publicMessageId: relativeCandidate.publicMessageId,
      durableSeq: relativeCandidate.durableSeq,
      nativeBindingId: relativeCandidate.nativeBindingId,
      nativeCandidateDigest: sha(relativeCandidate.nativeText),
      candidateDigest: decision.candidateDigest,
      factSetDigest: decision.factSetDigest,
      attempt: relativeCandidate.attempt,
      generation: relativeCandidate.generation,
    });
    expect(dbPorts.createDeliveryCommitGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        ordinaryReferenceObjectIds: [artifact.objectId, ordinaryId],
      }),
    );

    // Same-origin full URL emitted directly by the model also passes.
    const absoluteNative = `[下载发票审核原型（HTML）](${origin}/api/v1/files/${artifact.objectId}/download?name=${encodeURIComponent(artifact.fileName)})`;
    const absoluteCandidate = makeCandidate(absoluteNative);
    expect(absoluteCandidate.projectedText).toBe(absoluteNative);
    expect((await port.check(absoluteCandidate)).status).toBe('valid');
  });

  it('rejects foreign origins, javascript: links, tampered objectIds, and unprojected/tampered projectedText', async () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const port = createRunDeliveryPort(authority);
    const valid = `[原型](${origin}/api/v1/files/${artifact.objectId}/download)`;

    for (const bad of [
      `${valid}\n[外域](https://evil.example/api/v1/files/${artifact.objectId}/download)`,
      `${valid}\n[脚本](javascript:alert(1))`,
      `${valid}\n[篡改](${origin}/api/v1/files/${id(777)}/download)`,
    ]) {
      const decision = await port.check(makeCandidate(bad));
      expect(decision.status).toBe('invalid_response');
      expect(decision.issues.map((item) => item.code)).toContain(
        'invalid_delivery_link',
      );
    }

    // Tampering projectedText so it diverges from canonical projection fails closed.
    const relativeNative = `[原型](/api/v1/files/${artifact.objectId}/download)`;
    await expect(
      port.check(makeCandidate(relativeNative, relativeNative)),
    ).rejects.toMatchObject({ code: 'FINAL_DELIVERY_EVIDENCE_UNAVAILABLE' });
  });

  it('supplies full same-origin downloadUrl in repair inspection when ALLRICE_PUBLIC_URL is set', async () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    const port = createRunDeliveryPort(authority);
    const broken = '已完成。[下载](／api)';
    const inspected = await port.inspect({
      nativeSessionId: replyOrigin.nativeSessionId,
      turn: 1,
      publicMessageId: 'msg-bad',
      durableSeq: 9,
      text: broken,
      candidateDigest: sha(broken),
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
    });
    expect(inspected).toMatchObject({
      decision: 'repair',
      issues: ['invalid_delivery_link', 'missing_delivery_link'],
      references: [
        {
          objectId: artifact.objectId,
          versionId: artifact.versionId,
          downloadUrl: `${origin}/api/v1/files/${artifact.objectId}/download`,
        },
      ],
    });
  });

  it('exposes projectText aligned with custom publicOrigin override and accepts exact 256KB replies', async () => {
    const customOrigin = 'https://custom.allrice.test';
    const port = createRunDeliveryPort(authority, {
      publicOrigin: customOrigin,
    });
    const native = `[原型](/api/v1/files/${artifact.objectId}/download)`;
    const projected = port.projectText(native);
    expect(projected).toBe(
      `[原型](${customOrigin}/api/v1/files/${artifact.objectId}/download)`,
    );
    expect((await port.check(makeCandidate(native, projected))).status).toBe(
      'valid',
    );

    const suffix = `\n[ok](/api/v1/files/${artifact.objectId}/download)`;
    const exact256k =
      'x'.repeat(256_000 - Buffer.byteLength(suffix, 'utf8')) + suffix;
    const exact256kProjected = port.projectText(exact256k);
    expect(exact256kProjected).toBe(exact256k);
    expect(
      (await port.check(makeCandidate(exact256k, exact256kProjected))).status,
    ).toBe('valid');
  });
});
