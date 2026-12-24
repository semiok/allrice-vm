import { randomUUID } from 'node:crypto';
import {
  accountPublicationHeader,
  IdentityError,
  withDEntryAccountHttpPublication,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { PATCH } from './route';

const upstream = vi.hoisted(() => vi.fn());
const authenticate = vi.hoisted(() => vi.fn(async () => context));
vi.mock('../../../../../lib/d-entry/native-worker', async (original) => ({
  ...(await original<object>()),
  requestAccountWorkbench: upstream,
}));
vi.mock('../../../../../lib/d-entry/native-request', () => ({
  authenticateNativeRequest: authenticate,
  currentNativeRequest: async () => ({ context }),
}));

const workspaceId = randomUUID();
const organizationId = randomUUID();
const personId = randomUUID();
const threadId = randomUUID();
const employeeInstanceId = randomUUID();
const accountId = randomUUID();
const context = {
  organizationId,
  workspaceId,
  sessionId: randomUUID(),
  actor: { type: 'user', id: personId },
};
const source = { employeeInstanceId, threadId };
const receipt = {
  organizationId,
  workspaceId,
  personId,
  loginSessionId: context.sessionId,
  owner: {
    accountId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
    jobId: randomUUID(),
  },
  sources: [source],
};

it.each([true, false])(
  'returns the Web first-hop withdrawal only for the expected login (%s)',
  async (sameLogin) => {
    authenticate.mockRejectedValueOnce(
      new IdentityError('tenant_context_invalid', context.sessionId),
    );
    const query = new URLSearchParams({
      entry: '4.0',
      workspaceId,
      employeeInstanceId,
    });
    const response = await PATCH(
      new Request(
        'http://example.test/api/v1/sessions/' + threadId + '?' + query,
        {
          method: 'PATCH',
          headers: {
            'x-allrice-account-id': accountId,
            'x-allrice-expected-session-id': (sameLogin
              ? context.sessionId
              : randomUUID()
            ).toUpperCase(),
          },
          body: JSON.stringify({ title: 'A new title' }),
        },
      ),
      { params: Promise.resolve({ id: threadId }) },
    );
    expect(response.status).toBe(sameLogin ? 410 : 401);
    expect(response.headers.has('x-allrice-entry-draft-scope')).toBe(false);
    expect(await response.text()).toBe('');
  },
);

it('binds account session activity to the original browser and rejects a different source', async () => {
  const href = new URL('http://example.test/api/v1/sessions/' + threadId);
  href.search = new URLSearchParams({
    entry: '4.0',
    workspaceId,
    employeeInstanceId,
  }).toString();
  for (const correct of [true, false]) {
    const body = {
      state: 'active',
      activity: [{ kind: 'turn', items: [{ id: 'owned-turn' }] }],
    };
    const proof = correct
      ? receipt
      : { ...receipt, sources: [{ ...source, threadId: randomUUID() }] };
    upstream.mockResolvedValueOnce(
      Response.json(body, {
        headers: {
          [accountPublicationHeader]: Buffer.from(
            JSON.stringify(proof),
          ).toString('base64url'),
        },
      }),
    );
    await withDEntryAccountHttpPublication(async (scope) => {
      const request = new Request(href, {
        method: 'PATCH',
        headers: { 'x-allrice-account-id': accountId },
        body: JSON.stringify({ title: 'A new title' }),
      });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: threadId }),
      });
      expect(response.status).toBe(correct ? 409 : 403);
      expect(response.headers.has(accountPublicationHeader)).toBe(false);
      if (correct) {
        expect(scope()).toEqual(receipt);
        expect(await response.json()).toMatchObject({
          error: { activity: body.activity },
        });
      } else expect(await response.text()).not.toContain('owned-turn');
    });
  }
});
