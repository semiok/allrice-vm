import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { projectDEntryModelHistory } from '@allrice/contracts';

export const processSession = 'session-00000000-0000-4000-8000-000000000036';
export const documentSession = 'session-00000000-0000-4000-8000-000000000038';
export const deliveryName = '核对说明-长文件名用于验证原生交付文档预览.md';

/** Import only public package exports from the caller's installed native Host. */
export async function importFromHost(hostRequire, name) {
  return import(pathToFileURL(hostRequire.resolve(name)).href);
}

/** Replay static history through native persistence; no event execution layer. */
export async function prepareNativeHistory(
  hostRequire,
  root,
  mobile = false,
  managedDeliveryPaths = false,
  redactedHistory = false,
) {
  const { Context } = await importFromHost(hostRequire, '@deepseek-ai/cordis');
  const persistence = await importFromHost(
    hostRequire,
    '@deepseek-ai/dsh-session-persistence-jsonl',
  );
  const ctx = new Context();
  const workspace = join(root, 'workspace');
  const sessions = join(root, 'sessions');
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, deliveryName),
    '# 原生文档保留验证\n\n三条销售记录合计 **56.30 元**。\n',
  );
  const counts = {};
  try {
    await ctx.plugin(persistence, { root: sessions, compression: 'none' });
    for (const name of ['process', 'subagent', 'question-document']) {
      const raw = await readFile(
        new URL(`./fixtures/${name}.json`, import.meta.url),
        'utf8',
      );
      const history =
        managedDeliveryPaths && name === 'question-document'
          ? raw.replaceAll(
              `__WORKSPACE__/${deliveryName}`,
              `/work/${deliveryName}`,
            )
          : raw;
      const [physical, ...events] = JSON.parse(
        history.replaceAll(
          '__WORKSPACE__',
          JSON.stringify(workspace).slice(1, -1),
        ),
      );
      if (mobile && name === 'question-document') {
        const delivery = events.find(
          (event) => event.type === 'deliverables/presented',
        );
        // Make the report the fifth recorded item to exercise reordering
        // before the native four-card disclosure boundary.
        delivery.data.files = [
          'archive.zip',
          'figure.png',
          'data.csv',
          'structure.cif',
          'report.docx',
        ].map((file) => ({ path: '/work/' + file, description: file }));
      }
      if (mobile && name !== 'question-document') {
        // The standard installed profile still covers one-shot sessions.
        for (const event of events) {
          if (event.data?.mode === 'one-shot') event.data.mode = 'continuable';
        }
        const reply = events.findLast((e) => e.type === 'assistant/message');
        const text = reply.data.message.content[0];
        if (name === 'subagent') {
          // A continuable child receives its own descriptor before the task.
          const identity = events.findLast(
            (event) => event.type === 'subagent/descriptor',
          );
          const promptIndex = events.findIndex(
            (event) =>
              event.type === 'user/message' &&
              event.data.source.kind === 'user',
          );
          const prompt = events[promptIndex];
          const seq = prompt.seq;
          events.splice(events.indexOf(identity), 1);
          const superseded = events.findIndex(
            (event) => event.type === 'subagent/descriptor',
          );
          events.splice(superseded, 1);
          const shift = (source) => (source >= seq ? source + 1 : source);
          for (const event of events) {
            event.seq = shift(event.seq);
            if (event.sourceEventSeqs)
              event.sourceEventSeqs = event.sourceEventSeqs.map(shift);
            if (event.type === 'session/title')
              event.data.messageSeqs = event.data.messageSeqs.map(shift);
          }
          events.splice(promptIndex, 0, {
            ...identity,
            seq,
            time: prompt.time,
          });
          prompt.data.content[0].text +=
            '\n\n保留任务原文 Your parent agent id';
          const parent = JSON.stringify(physical.parentSession);
          prompt.data.content.push({
            type: 'text',
            text: `Your parent agent id is ${parent}. Before you finish, send your result to that agent with send_message({ agent_id: ${parent}, message: "<self-contained result>" }). The parent shares your workspace but does not automatically receive your transcript, tool output, or reasoning. Send earlier messages as well when a finding changes what the parent should do next; sending a message does not end your turn.`,
          });
          text.text =
            '## 销售记录复核\n\n' +
            Array.from(
              { length: 24 },
              (_, i) =>
                `**第 ${i + 1} 项**\u3000按订单号逐一比对销售明细与汇总表，三笔金额均一致，合计 5630 分。`,
            ).join('\n\n');
        } else {
          text.text = [
            '已核对三条销售记录，合计 **56.30 元**。\n',
            '| 区域 | 单号 | 销售金额（元） | 复核金额（元） | 差额（元） | 核对结果 |',
            '| --- | --- | ---: | ---: | ---: | --- |',
            '| 华东 | AR-20261121-001 | 12.30 | 12.30 | 0.00 | 一致 |',
            '| 华北 | AR-20261121-002 | 24.00 | 24.00 | 0.00 | 一致 |',
            '| 华南 | AR-20261121-003 | 20.00 | 20.00 | 0.00 | 一致 |',
            '\n明细见下方核对说明。',
          ].join('\n');
          // DSH selects deliveries preceding the closing assistant message.
          const seq = reply.seq;
          for (const event of events) if (event.seq >= seq) event.seq++;
          events.splice(events.indexOf(reply), 0, {
            type: 'deliverables/presented',
            seq,
            time: reply.time,
            data: {
              turn: 1,
              callId: 'fixture-present',
              files: [
                {
                  path: join(workspace, deliveryName),
                  description: '三条销售记录的核对说明',
                },
              ],
            },
          });
        }
      }
      const header = { ...physical };
      delete header.type;
      if (redactedHistory && name === 'process') {
        const masked = projectDEntryModelHistory(
          {
            type: 'event',
            event: {
              type: 'session/title-llm-request',
              seq: events.at(-1).seq + 1,
              time: events.at(-1).time,
              data: { prompt: 'private title request' },
            },
          },
          {
            sourceNativeSessionId: header.id,
            proofs: [{ unconfirmed: true }],
            frame: 0,
          },
          [false],
        );
        events.push(masked.event);
      }
      // The public backend owns filename/layout/codec selection and validates rows.
      const writer = await ctx.sessionPersistence.create(header);
      try {
        await writer.append(events);
        await writer.flush();
      } finally {
        await writer.close();
      }
      const reader = await ctx.sessionPersistence.open(header.id, 'read');
      try {
        counts[header.id] = (await reader.read()).events.length;
      } finally {
        await reader.close();
      }
    }
  } finally {
    await ctx.fiber.dispose();
  }
  return { workspace, sessions, counts };
}
