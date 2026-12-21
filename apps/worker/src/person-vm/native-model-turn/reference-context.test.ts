import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { encodeEmployeeFileMention } from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { MessageId } from '@deepseek-ai/dsh-llm';
import type { GatewayModelInput } from '@allrice/model-gateway';
import { modelBinding } from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  bindMaterialReferenceLogins,
  createTurnReferenceContext,
} from './reference-context.js';
import type { NativeTurnCall, ReadAuthorizedCall } from './types.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  readActiveOfficialSkills: async () => ({
    skills: [{ source: { id: 'fixture-skill' }, revision: '1' }],
  }),
  publishDEntryVocationalInputs: async () => [{ fileName: 'uploaded.txt' }],
}));

it('keeps the actual reference proof when adding a vocational upload to the same input', async () => {
  const call = modelBinding();
  const signal = new AbortController().signal;
  const messageId = MessageId('adopted-input');
  const messages: GatewayModelInput['messages'] = [
    {
      id: messageId,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Existing source quotation' }],
    },
  ];
  const materialHistory = [
    { kind: 'link' as const, url: 'https://allricevm.bplabs.xyz/r/material' },
  ];
  const entry = {
    call,
    route: signal,
    delivery: signal,
    prompts: [{ messageId }],
    account: {
      context: call.context,
      session: { employeeInstanceId: call.employeeInstanceId },
      vocationalSource: { taskId: call.execution.runId },
      guest: {
        readVocationalFilesFor: async () => [{ fileName: 'uploaded.txt' }],
      },
    },
    business: {},
    vocationalFileRequest: {
      request: { human: { occurrence: { messageId } } },
      fileScope: 'document',
      pins: [{ id: 'fixture-skill', revision: '1' }],
    },
  } as unknown as NativeTurnCall;
  const readAuthorizedCall: ReadAuthorizedCall = async () => ({
    owner: {
      readManagedModelImageFor: async () => {
        throw Error('Unexpected image read');
      },
    },
    attempt: {
      id: 'attempt',
      kind: 'assistant',
      recipient: 'recipient',
      observation: null,
    },
  });
  const prepared = await createTurnReferenceContext({
    calls: new Map([[call.native.callId, entry]]),
    prepareFileMentions: async () => ({
      messages,
      materialHistory,
      async withCurrent() {},
    }),
    readAuthorizedCall,
    vocational: { workerId: 'fixture', storageRoot: '.local/unused-fixture' },
  })(call, messages, signal);
  expect(prepared?.materialHistory).toBe(materialHistory);
  expect(JSON.stringify(prepared?.messages)).toContain('uploaded.txt');
});

it('requires a current material login before returning a prepared derived file', () => {
  const prepared = {
    messages: [],
    materialHistory: [
      {
        kind: 'quote' as const,
        derived: true as const,
        encoded: encodeEmployeeFileMention({
          threadId: randomUUID(),
          label: 'Office document',
          pin: {
            kind: 'deliverable',
            objectId: randomUUID(),
            checksum: 'sha256:' + 'a'.repeat(64),
          },
        }),
      },
    ],
    async withCurrent() {},
  };
  expect(() => bindMaterialReferenceLogins(prepared, undefined)).toThrow(
    expect.objectContaining({ code: 'AUTHORIZATION_DENIED' }),
  );
  const logins = [randomUUID()];
  expect(bindMaterialReferenceLogins(prepared, logins)).toMatchObject({
    materialLoginIds: logins,
    materialHistory: prepared.materialHistory,
  });
  const ordinary = { ...prepared, materialHistory: [] };
  expect(bindMaterialReferenceLogins(ordinary, undefined)).toBe(ordinary);
});
