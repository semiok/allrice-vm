import { clearInterval, setInterval } from 'node:timers';
import { Worker } from 'node:worker_threads';

export function createTraceWriter({ root, runId, capacity = 8192 }) {
  // Shared counters keep the queue bounded even when the writer is stalled.
  // The second word is published only after the receipt has been synced.
  const state = new Int32Array(new SharedArrayBuffer(8));
  const writer = new Worker(
    new URL('./trace-writer-thread.mjs', import.meta.url),
    {
      execArgv: [],
      env: {},
      workerData: { root, runId, workerPid: process.pid, state },
    },
  );
  let offered = 0;
  let accepted = 0;
  let peakPending = 0;
  let batch = [];
  const fail = () => Atomics.store(state, 1, -1);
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
    record(event) {
      const seq = ++offered;
      if (Atomics.load(state, 1) !== 0) return;
      const pending = accepted - Atomics.load(state, 0);
      if (pending >= capacity) return;
      batch.push({ ...event, seq });
      accepted++;
      peakPending = Math.max(peakPending, pending + 1);
      if (batch.length === 128) flush();
    },
    finish() {
      clearInterval(timer);
      if (Atomics.load(state, 1) !== 0) return;
      flush();
      writer.postMessage({
        seal: { offered, accepted, peakPending, capacity },
      });
      // The production entry calls process.exit(). Only its exit handler
      // waits, after measurement. No filesystem work runs on this thread.
      Atomics.wait(state, 1, 0, 8000);
    },
  };
}

export function completeTrace(receipt, events, runId) {
  return (
    receipt?.runId === runId &&
    receipt.finished === true &&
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
