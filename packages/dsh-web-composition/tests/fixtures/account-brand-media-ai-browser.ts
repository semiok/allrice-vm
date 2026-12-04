import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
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
import {
  brandMediaFixturePng,
  enqueueBrandMediaFixture,
} from '../../../../apps/worker/test/account-brand-media-ai.fixture';
import { openBrandMediaControlFixture } from '../../../../apps/worker/test/account-brand-media-control.fixture';
import { openBrandMediaNativeFixture } from '../../../../apps/worker/test/account-brand-media-native.fixture';
import * as images from '../../../../apps/worker/src/codex-image-broker';

type Host = Parameters<typeof openBrandMediaControlFixture>[0];
type Store = Parameters<typeof openBrandMediaControlFixture>[1];

export async function openBrandMediaAiBrowserRunner(input: {
  host: Host;
  store: Store;
  queue: DEntryTaskQueue;
  jobId: string;
  nativeWorkspaceId: string;
  storageRoot: string;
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
  const image = vi
    .spyOn(images, 'requestCodexImage')
    .mockImplementation(async (request) => {
      await request.dispatchBrandMedia?.(async () => {});
      return {
        imageBase64: brandMediaFixturePng,
        requestId: 'browser-fixture-image',
        workModel: request.configuration.workModel,
        imageModel: 'gpt-image-2.5-flare',
        usage: { inputTokens: 12, outputTokens: 24, cachedInputTokens: null },
      };
    });
  type Gate = { release: () => void; done: Promise<void> };
  const gates = new Map<string, Gate>();
  return {
    async start(
      context: RequestContext,
      ticket: BrandMediaAiTicket,
      caller: AbortSignal,
    ) {
      const signal = AbortSignal.any([input.signal, caller]);
      const existing = await db.begin(async (tx) => {
        await assertBrandMediaAiTicket(tx, context, ticket, signal);
        return findBrandMediaAiRun(tx, ticket);
      });
      if (existing) return existing;
      const prepared = await enqueueBrandMediaFixture({
        context,
        ticket,
        ...input,
        signal,
      });
      const inbox = await prepared.reserve();
      const gate = Promise.withResolvers<void>();
      const operation = ticket.input.operation;
      const conflict =
        operation === 'rewrite' && ticket.input.instructions === '保留冲突稿';
      const output: BrandMediaAiOutput = {
        topics: {
          candidates: [
            {
              title: '冬季门店里的暖意',
              summary: '用茶饮、邻里和冬日通勤串起一组真实场景。',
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
          signal,
          identity: { ...ticket.identity, threadId: binding.threadId },
          sessionId: binding.nativeSessionId,
          title: '',
        });
        try {
          await native.prompt(
            ticket.input.requestId,
            true,
            async (id, cursor) => {
              await inbox.accept(id, cursor);
              await gate.promise;
            },
            {
              text,
              output,
              expectedState: conflict ? 'conflict' : 'succeeded',
            },
          );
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
      // The native fixture owns the real message and control. Reconcile that
      // terminal receipt before allowing the next isolated test turn.
      const task = (await input.queue.readActiveAttempts(input.host)).find(
        (item) => item.id === id,
      );
      if (
        !task ||
        !(await input.queue.terminal(
          input.host,
          task,
          'succeeded',
          randomUUID(),
        ))
      )
        throw Error('Could not settle browser fixture Run');
    },
    async close() {
      for (const gate of gates.values()) gate.release();
      try {
        await Promise.allSettled([...gates.values()].map(({ done }) => done));
        await relay.close();
      } finally {
        image.mockRestore();
        if (oldRoot === undefined) delete process.env.ALLRICE_STORAGE_ROOT;
        else process.env.ALLRICE_STORAGE_ROOT = oldRoot;
        await db`update allrice_platform_model_settings set configuration=${db.json(configuration)} where singleton`;
      }
    },
  };
}
