import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { completeTrace } from './trace-writer.mjs';

const runId = 'b'.repeat(32);

async function trace(code: string, module: string) {
  const root = await mkdtemp(join(tmpdir(), 'b42-writer-test-'));
  try {
    const source = `
      import * as trace from ${JSON.stringify(new URL(module, import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const runId = ${JSON.stringify(runId)};
      ${code}
    `;
    await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source],
      { timeout: 12_000 },
    );
    return {
      events: (await readFile(join(root, 'worker-trace.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      receipt: JSON.parse(
        await readFile(join(root, 'worker-trace-receipt.json'), 'utf8'),
      ),
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

it('drains ordered records and syncs the receipt on explicit Worker process exit', async () => {
  const { events, receipt } = await trace(
    `
    const writer = trace.createTraceWriter({ root, runId });
    process.once('exit', () => writer.finish());
    for (let i = 0; i < 313; i++)
      writer.record({ value: i, workerPid: process.pid });
    process.exit(0);
  `,
    './trace-writer.mjs',
  );
  expect(receipt).toMatchObject({
    offered: 313,
    accepted: 313,
    written: 313,
    dropped: 0,
    lastSeq: 313,
  });
  expect(events.map((event) => event.value)).toEqual(
    Array.from({ length: 313 }, (_, index) => index),
  );
  expect(completeTrace(receipt, events, runId)).toBe(true);
  expect(completeTrace(undefined, events, runId)).toBe(false);
  expect(completeTrace(receipt, events.toReversed(), runId)).toBe(false);
}, 15_000);

it('bounds the writer backlog and makes dropped data invalidate the trace', async () => {
  const { events, receipt } = await trace(
    `
    const writer = trace.createTraceWriter({ root, runId, capacity: 1 });
    process.once('exit', () => writer.finish());
    for (let i = 0; i < 3; i++) writer.record({ workerPid: process.pid });
    process.exit(0);
  `,
    './trace-writer.mjs',
  );
  expect(receipt).toMatchObject({
    offered: 3,
    accepted: 1,
    written: 1,
    dropped: 2,
    peakPending: 1,
  });
  expect(completeTrace(receipt, events, runId)).toBe(false);
}, 15_000);

it('captures skipped loop windows and joins allowlisted Gateway timing without raw IDs', async () => {
  const { events, receipt } = await trace(
    `
    const { channel } = await import('node:diagnostics_channel');
    trace.installWorkerTrace({ root, runId, checkout: process.cwd(), probe: 'light' });
    const timings = channel('allrice:model-gateway:timing');
    timings.publish({ nativeCallId: 'raw-call', stage: 'seal-reader', durationMs: 11, ok: true, payload: 'private-string' });
    timings.publish({ nativeCallId: 'raw-call', stage: 'secret-stage', durationMs: 12, ok: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
    await new Promise(resolve => setTimeout(resolve, 50));
    process.exit(0);
  `,
    './trace-probe.mjs',
  );
  expect(completeTrace(receipt, events, runId)).toBe(true);
  expect(
    events.find((event) => event.stage === 'worker.event_loop'),
  ).toMatchObject({
    missedWindows: 1,
    expectedSamples: expect.any(Number),
    missedSamples: expect.any(Number),
    timerDriftMs: expect.any(Number),
  });
  expect(events.filter((event) => event.stage === 'gateway.timing')).toEqual([
    expect.objectContaining({
      nativeCallKey: expect.stringMatching(/^[a-f0-9]{24}$/u),
      kind: 'seal-reader',
      durationMs: 11,
      ok: true,
    }),
  ]);
  expect(JSON.stringify(events)).not.toMatch(
    /raw-call|secret-stage|private-string/u,
  );
}, 15_000);
