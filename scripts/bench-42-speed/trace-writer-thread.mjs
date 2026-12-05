import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parentPort, threadId, workerData } from 'node:worker_threads';

const { root, runId, workerPid, state, wireFile } = workerData;
let file;
let wire;
let lastSeq = 0;

function durableClose(fd) {
  if (fd === undefined) return;
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function closeLogs() {
  const trace = file;
  const observations = wire;
  file = wire = undefined;
  try {
    durableClose(trace);
  } finally {
    durableClose(observations);
  }
}

function finish(status) {
  Atomics.store(state, 1, status);
  Atomics.notify(state, 1);
  parentPort.close();
}

try {
  file = openSync(join(root, 'worker-trace.jsonl'), 'wx', 0o600);
  if (wireFile) wire = openSync(join(root, wireFile), 'wx', 0o600);
  parentPort.on('message', ({ events, barrier, seal }) => {
    try {
      if (events) {
        writeFileSync(
          file,
          events.map(({ trace }) => JSON.stringify(trace)).join('\n') + '\n',
        );
        const marks = events.flatMap(({ wire }) =>
          wire ? [JSON.stringify(wire)] : [],
        );
        if (marks.length) writeFileSync(wire, marks.join('\n') + '\n');
        lastSeq = events.at(-1).trace.seq;
        Atomics.add(state, 0, events.length);
        return;
      }
      if (barrier !== undefined) {
        parentPort.postMessage({ barrier });
        return;
      }
      closeLogs();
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
        closeLogs();
      } finally {
        finish(-1);
      }
    }
  });
} catch {
  try {
    closeLogs();
  } finally {
    finish(-1);
  }
}
