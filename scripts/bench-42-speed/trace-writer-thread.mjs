import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

const { root, runId, workerPid, state } = workerData;
let file;
let lastSeq = 0;

function durableClose() {
  if (file === undefined) return;
  const fd = file;
  file = undefined;
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function finish(status) {
  Atomics.store(state, 1, status);
  Atomics.notify(state, 1);
  parentPort.close();
}

try {
  file = openSync(join(root, 'worker-trace.jsonl'), 'wx', 0o600);
  parentPort.on('message', ({ events, seal }) => {
    try {
      if (events) {
        writeFileSync(
          file,
          events.map((event) => JSON.stringify(event)).join('\n') + '\n',
        );
        lastSeq = events.at(-1).seq;
        Atomics.add(state, 0, events.length);
        return;
      }
      durableClose();
      const written = Atomics.load(state, 0);
      if (written !== seal.accepted)
        throw Error('BENCH_TRACE_WRITER_UNBALANCED');
      const receipt = openSync(
        join(root, 'worker-trace-receipt.json'),
        'wx',
        0o600,
      );
      try {
        writeFileSync(
          receipt,
          JSON.stringify({
            runId,
            workerPid,
            ...seal,
            written,
            lastSeq,
            dropped: seal.offered - seal.accepted,
            finished: true,
          }) + '\n',
        );
        fsyncSync(receipt);
      } finally {
        closeSync(receipt);
      }
      finish(1);
    } catch {
      try {
        durableClose();
      } finally {
        finish(-1);
      }
    }
  });
} catch {
  finish(-1);
}
