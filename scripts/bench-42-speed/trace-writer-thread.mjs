import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parentPort, threadId, workerData } from 'node:worker_threads';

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
      const final = join(root, 'worker-trace-receipt.json');
      const pending = final + '.pending';
      const receipt = openSync(pending, 'wx', 0o600);
      try {
        writeFileSync(
          receipt,
          JSON.stringify({
            runId,
            workerPid,
            writerThreadId: threadId,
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
      renameSync(pending, final);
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
