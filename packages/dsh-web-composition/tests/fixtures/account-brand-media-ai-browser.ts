import { expect } from 'vitest';
import type {
  BrandMediaAiOutput,
  BrandMediaAiTicket,
  RequestContext,
} from '@allrice/contracts';
import {
  assertBrandMediaAiTicket,
  findBrandMediaAiRun,
  getDatabase,
  readPlatformModelSettings,
  type DEntryTaskQueue,
} from '@allrice/database';
import { enqueueBrandMediaFixture } from '../../../../apps/worker/test/account-brand-media-ai.fixture';
import { openBrandMediaControlFixture } from '../../../../apps/worker/test/account-brand-media-control.fixture';
import { openBrandMediaNativeFixture } from '../../../../apps/worker/test/account-brand-media-native.fixture';
import { openBrandMediaImageFixture } from '../../../../apps/worker/test/account-brand-media-image.fixture';

type Host = Parameters<typeof openBrandMediaControlFixture>[0];
type Store = Parameters<typeof openBrandMediaControlFixture>[1];

export async function openBrandMediaAiBrowserRunner(input: {
  host: Host;
  store: Store;
  queue: DEntryTaskQueue;
  jobId: string;
  nativeWorkspaceId: string;
  storageRoot: string;
  referenceText: string;
  signal: AbortSignal;
}) {
  const db = getDatabase();
  const { configuration } = await readPlatformModelSettings(db);
  const relay = await openBrandMediaControlFixture(
    input.host,
    input.store,
    db,
    input.jobId,
  );
  const oldRoot = process.env.ALLRICE_STORAGE_ROOT;
  process.env.ALLRICE_STORAGE_ROOT = input.storageRoot;
  await db`update allrice_platform_model_settings
    set configuration=jsonb_set(configuration,'{imagesEnabled}','true') where singleton`;
  const image = await openBrandMediaImageFixture({
    requestId: 'browser-fixture-image',
    outputTokens: 24,
  });
  type Gate = { release: () => void; done: Promise<void> };
  const gates = new Map<string, Gate>();
  return {
    vm: relay.vm,
    async start(
      context: RequestContext,
      ticket: BrandMediaAiTicket,
      caller: AbortSignal,
    ) {
      const admissionSignal = AbortSignal.any([input.signal, caller]);
      const existing = await db.begin(async (tx) => {
        await assertBrandMediaAiTicket(tx, context, ticket, admissionSignal);
        return findBrandMediaAiRun(tx, ticket);
      });
      if (existing) return existing;
      const prepared = await enqueueBrandMediaFixture({
        context,
        ticket,
        ...input,
        admissionSignal,
      });
      const inbox = await prepared.reserve();
      const gate = Promise.withResolvers<void>();
      const operation = ticket.input.operation;
      if (operation !== 'image') {
        expect(prepared.text).toContain(input.referenceText);
        expect(prepared.text).toContain('本次门店活动的暗号是山茶拿铁。');
      }
      const conflict =
        operation === 'rewrite' && ticket.input.instructions === '保留冲突稿';
      const output: BrandMediaAiOutput = {
        topics: {
          candidates: [
            {
              title: '冬季门店里的暖意',
              summary: '用茶饮、邻里和冬日通勤串起一组真实场景。',
            },
            {
              title: '一杯热茶的制作日记',
              summary: '以吧台日常为线索，记录从备料到出杯的细节。',
            },
            {
              title: '老顾客最惦记的冬日小事',
              summary: '从三段真实回忆里寻找读者愿意分享的内容。',
            },
          ],
        },
        draft: {
          draft: {
            title: '这一年，谢谢你常来',
            text: '天一冷，店里就会换上一盏暖光。过去这一年，谢谢你常推门进来。\n\n这次冬季活动给常来的朋友留了一点小礼物，到店时可以领取。',
          },
        },
        rewrite: {
          draft: {
            title: '这一年，谢谢你常来',
            text: conflict
              ? '冬日活动已调整。请在再次发布前核对时间。'
              : '天冷了，店里见。感谢你这一年常来，冬季活动的小礼物已经在店里等你。',
          },
        },
        image: { image: true },
      }[operation] as BrandMediaAiOutput;
      const done = (async () => {
        const { binding, text } = prepared;
        const native = await openBrandMediaNativeFixture({
          relay,
          host: input.host,
          context,
          // The durable Worker task outlives the HTTP admission response.
          signal: input.signal,
          identity: { ...ticket.identity, threadId: binding.threadId },
          sessionId: binding.nativeSessionId,
          title: '',
          meter: { binding, runId: prepared.task.id },
        });
        try {
          await native.prompt(
            ticket.input.requestId,
            true,
            async (id, cursor) => {
              await inbox.acceptObserved(native.watch, id, cursor);
              await gate.promise;
            },
            {
              text,
              output,
              expectedState: conflict ? 'conflict' : 'succeeded',
              attemptId: inbox.attemptId,
              ...(operation !== 'image' && {
                wireMaterials: {
                  include: [
                    input.referenceText,
                    '本次门店活动的暗号是山茶拿铁。',
                  ],
                  exclude: [],
                },
              }),
            },
          );
          await prepared.finish(native.watch);
          if (operation === 'image')
            expect(
              await db`select a.receipt->'usage' as usage from allrice_model_gateway_attempts a
                join allrice_model_gateway_calls c on c.id=a.call_id
                where c.binding#>>'{execution,runId}'=${prepared.task.id}
                  and c.binding->>'model'='gpt-image-2.5-flare'`,
            ).toEqual([
              {
                usage: {
                  inputTokens: 12,
                  outputTokens: 24,
                  totalTokens: 36,
                  cachedInputTokens: null,
                  usageComplete: true,
                  cacheUsageKnown: false,
                },
              },
            ]);
        } finally {
          await native.close();
        }
      })();
      void done.catch(() => {});
      gates.set(prepared.task.id, { release: gate.resolve, done });
      return {
        id: prepared.task.id,
        input: ticket.input,
        state: 'queued' as const,
      };
    },
    async finish(id: string) {
      const gate = gates.get(id);
      if (!gate) throw Error('Missing browser fixture model gate');
      gate.release();
      await gate.done;
      gates.delete(id);
    },
    async close() {
      for (const gate of gates.values()) gate.release();
      try {
        await Promise.allSettled([...gates.values()].map(({ done }) => done));
        await Promise.all([image.close(), relay.close()]);
      } finally {
        if (oldRoot === undefined) delete process.env.ALLRICE_STORAGE_ROOT;
        else process.env.ALLRICE_STORAGE_ROOT = oldRoot;
        await db`update allrice_platform_model_settings set configuration=${db.json(configuration)} where singleton`;
      }
    },
  };
}
