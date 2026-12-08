import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import {
  completeTrace,
  fixtureTraceSealed,
  workerWireFile,
} from './trace-writer.mjs';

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
    const worker = promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source],
      { timeout: 12_000 },
    );
    await worker;
    const workerPid = worker.child.pid;
    if (workerPid === undefined) throw Error('Missing trace Worker PID');
    return {
      workerPid,
      events: (await readFile(join(root, 'worker-trace.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      receipt: JSON.parse(
        await readFile(join(root, 'worker-trace-receipt.json'), 'utf8'),
      ),
      wire: await readFile(join(root, workerWireFile), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        },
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
      process.once('exit', () => {
        writer.seal('process-exit');
        writer.joinOnExit();
      });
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
  expect(fixtureTraceSealed(receipt, runId, receipt.workerPid)).toBe(false);
  expect(completeTrace(undefined, events, runId)).toBe(false);
  expect(completeTrace(receipt, events.toReversed(), runId)).toBe(false);
}, 15_000);

it('bounds the writer backlog and makes dropped data invalidate the trace', async () => {
  const { events, receipt } = await trace(
    `
    const writer = trace.createTraceWriter({ root, runId, capacity: 1 });
      process.once('exit', () => {
        writer.seal('process-exit');
        writer.joinOnExit();
      });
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
  const window = events.find((event) => event.stage === 'worker.event_loop');
  expect(window.expectedSamples).toBe(Math.floor(window.elapsedMs / 20));
  expect(window.missedSamples).toBeGreaterThanOrEqual(95);
  expect(window.missedWindows).toBeGreaterThanOrEqual(1);
  expect(window.maxMs).toBeGreaterThanOrEqual(window.timerDriftMs);
  expect(window.writer).toMatchObject({
    dropped: 0,
    peakPending: expect.any(Number),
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

it('seals both Worker observation files before shutdown with bound ownership', async () => {
  const { events, receipt, wire, workerPid } = await trace(
    `
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const writer = trace.installWorkerTrace({ root, runId, checkout: process.cwd(), probe: 'light' });
    globalThis[Symbol.for('allrice.bench-42.trace')].wire({
      stage: 'guest.inbox.accepted', requestId: 'wire-only-id', atMonoMs: 42,
    });
    await writer.barrier();
    if (!(await readFile(join(root, 'allrice-worker-wire.jsonl'), 'utf8')).includes('wire-only-id'))
      throw Error('Barrier resolved before the wire was readable');
    process.kill(process.pid, 'SIGUSR2');
    for (;;) {
      if (await readFile(join(root, 'worker-trace-receipt.json')).catch(() => undefined)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    globalThis[Symbol.for('allrice.bench-42.trace')].event('worker.after_seal');
    process.exit(0);
  `,
    './trace-probe.mjs',
  );
  expect(receipt).toMatchObject({
    boundary: 'fixture-stop',
    writerThreadId: expect.any(Number),
    workerPid,
  });
  expect(events.at(-1)).toMatchObject({ stage: 'worker.trace_sealed' });
  expect(JSON.parse(wire)).toEqual({
    stage: 'guest.inbox.accepted',
    requestId: 'wire-only-id',
    atMonoMs: 42,
    workerPid,
  });
  expect(JSON.stringify(events)).not.toContain('wire-only-id');
  expect(completeTrace(receipt, events, runId)).toBe(true);
  expect(fixtureTraceSealed(receipt, runId, workerPid)).toBe(true);
  expect(fixtureTraceSealed(receipt, runId, undefined)).toBe(false);
  expect(fixtureTraceSealed(receipt, runId, workerPid + 1)).toBe(false);
}, 15_000);

it('never publishes a finished receipt if syncing the receipt fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b42-writer-test-'));
  try {
    const state = new Int32Array(new SharedArrayBuffer(8));
    const source = `
      const fs = require('node:fs');
      const original = fs.fsyncSync;
      let calls = 0;
      fs.fsyncSync = (fd) => {
        if (++calls === 2) throw Object.assign(Error('receipt fsync'), { code: 'EIO' });
        original(fd);
      };
      require('node:module').syncBuiltinESMExports();
      import(${JSON.stringify(new URL('./trace-writer-thread.mjs', import.meta.url).href)});
    `;
    const writer = new Worker(source, {
      eval: true,
      execArgv: [],
      workerData: { root, runId, workerPid: process.pid, state },
    });
    const exited = once(writer, 'exit');
    writer.postMessage({
      seal: { offered: 0, accepted: 0, peakPending: 0, capacity: 1 },
    });
    await exited;
    expect(Atomics.load(state, 1)).toBe(-1);
    await expect(
      readFile(join(root, 'worker-trace-receipt.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
