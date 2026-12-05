import { clearInterval, setInterval } from 'node:timers';
import { Worker } from 'node:worker_threads';

export const workerWireFile = 'allrice-worker-wire.jsonl';

export function createTraceWriter({
  root,
  runId,
  capacity = 8192,
  wire = false,
}) {
  // Shared counters keep the queue bounded even when the writer is stalled.
  // The second word is published only after the receipt has been synced.
  const state = new Int32Array(new SharedArrayBuffer(8));
  const writer = new Worker(
    new URL('./trace-writer-thread.mjs', import.meta.url),
    {
      execArgv: [],
      env: {},
      workerData: {
        root,
        runId,
        workerPid: process.pid,
        state,
        wireFile: wire ? workerWireFile : undefined,
      },
    },
  );
  let offered = 0;
  let accepted = 0;
  let peakPending = 0;
  let batch = [];
  let sealed = false;
  let barrierId = 0;
  const barriers = new Map();
  const fail = () => {
    Atomics.store(state, 1, -1);
    for (const reply of barriers.values())
      reply.reject(Error('BENCH_TRACE_WRITER_UNAVAILABLE'));
    barriers.clear();
  };
  writer.on('message', ({ barrier }) => {
    barriers.get(barrier)?.resolve();
    barriers.delete(barrier);
    if (!barriers.size) writer.unref();
  });
  writer.on('error', fail);
  writer.on('exit', () => {
    if (Atomics.load(state, 1) !== 1) fail();
  });
  writer.unref();

  function flush() {
    if (batch.length && Atomics.load(state, 1) === 0) {
      writer.postMessage({ events: batch });
      batch = [];
    }
  }
  const timer = setInterval(flush, 40).unref();
  return {
    async barrier() {
      if (sealed || Atomics.load(state, 1) !== 0 || offered !== accepted)
        throw Error('BENCH_TRACE_WRITER_UNAVAILABLE');
      flush();
      const id = ++barrierId;
      const reply = Promise.withResolvers();
      barriers.set(id, reply);
      writer.ref();
      writer.postMessage({ barrier: id });
      await reply.promise;
    },
    stats() {
      const written = Atomics.load(state, 0);
      return {
        pending: accepted - written,
        dropped: offered - accepted,
        peakPending,
      };
    },
    record(event, wireEvent) {
      if (sealed) return;
      const seq = ++offered;
      if (Atomics.load(state, 1) !== 0) return;
      const pending = accepted - Atomics.load(state, 0);
      if (pending >= capacity) return;
      batch.push({ trace: { ...event, seq }, wire: wireEvent });
      accepted++;
      peakPending = Math.max(peakPending, pending + 1);
      if (batch.length === 128 || wireEvent) flush();
    },
    seal(boundary) {
      if (sealed) return;
      sealed = true;
      clearInterval(timer);
      if (Atomics.load(state, 1) !== 0) return;
      flush();
      writer.postMessage({
        seal: { boundary, offered, accepted, peakPending, capacity },
      });
    },
    joinOnExit() {
      // The production entry calls process.exit(). Only its exit handler
      // waits, after measurement. No filesystem work runs on this thread.
      Atomics.wait(state, 1, 0, 8000);
    },
  };
}

export function fixtureTraceSealed(receipt, runId, workerPid) {
  return (
    Number.isSafeInteger(workerPid) &&
    receipt?.runId === runId &&
    receipt.workerPid === workerPid &&
    receipt.finished === true &&
    receipt.boundary === 'fixture-stop'
  );
}

export function completeTrace(receipt, events, runId) {
  return (
    receipt?.runId === runId &&
    receipt.finished === true &&
    ['fixture-stop', 'process-exit'].includes(receipt.boundary) &&
    Number.isSafeInteger(receipt.writerThreadId) &&
    receipt.writerThreadId > 0 &&
    receipt.written === events.length &&
    receipt.written === receipt.accepted &&
    receipt.accepted === receipt.offered &&
    receipt.dropped === 0 &&
    receipt.lastSeq === events.length &&
    events.length > 0 &&
    receipt.peakPending > 0 &&
    receipt.peakPending <= receipt.capacity &&
    events.every(
      ({ seq, workerPid }, index) =>
        seq === index + 1 && workerPid === receipt.workerPid,
    )
  );
}
