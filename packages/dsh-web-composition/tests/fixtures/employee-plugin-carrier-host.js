import { access, appendFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { argv } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';

const require = createRequire(argv[1]);
const { LlmAdapter } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);

export const inject = ['llm'];

async function waitForBrowser(gate, signal) {
  const path = new URL(gate, import.meta.url);
  for (;;) {
    signal?.throwIfAborted();
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(20, undefined, { signal });
    }
  }
}

class CarrierFixture extends LlmAdapter {
  async listModels(provider) {
    return [{ provider, id: 'carrier-fixture', name: 'Carrier Fixture' }];
  }

  async resolveModel(provider, model) {
    return {
      ...(await super.resolveModel(provider, model)),
      context: { contextWindow: 128_000 },
    };
  }

  async *stream({ signal }) {
    await appendFile(new URL('turns', import.meta.url), 'start\n');
    const parts = [
      '切换前的流水标记。',
      '插件打开时的流水标记。',
      '返回聊天后的流水标记。',
    ];
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: parts[0] };
    await waitForBrowser('send-while-open', signal);
    yield { type: 'text-delta', index: 0, text: parts[1] };
    await writeFile(new URL('sent-while-open', import.meta.url), '');
    await waitForBrowser('finish-turn', signal);
    yield { type: 'text-delta', index: 0, text: parts[2] };
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: parts.join('') },
    };
    yield { type: 'finish', reason: { kind: 'stop' } };
    await appendFile(new URL('turns', import.meta.url), 'finish\n');
  }
}

export function apply(ctx) {
  ctx.effect(() =>
    ctx.llm.registerAdapter(['carrier-browser'], new CarrierFixture()),
  );
}
