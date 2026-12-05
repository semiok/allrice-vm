import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installWorkerTrace } from '../trace-probe.mjs';

const candidate = fileURLToPath(
  new URL('../../../apps/worker/dist/index.js', import.meta.url),
);
const db = new URL(process.env.DATABASE_URL);
const runId = /^\/bench42_([a-f0-9]{32})$/u.exec(db.pathname)?.[1];
const wire = process.env.ALLRICE_BENCH_WIRE;
if (
  !runId ||
  db.hostname !== '127.0.0.1' ||
  db.username !== 'qa_bench_' + runId.slice(0, 16) ||
  !/^\/(?:private\/)?tmp\/ar42\.[a-zA-Z0-9]+\/allrice-wire\.json$/u.test(
    wire ?? '',
  )
)
  throw Error('BENCH_M1_WORKER_ISOLATION_REQUIRED');
const { engine, probe } = JSON.parse(readFileSync(wire, 'utf8'));
if (engine !== 'allrice') throw Error('BENCH_M1_WORKER_ISOLATION_REQUIRED');

// Dedicated QA entry. Run the candidate's entrypoint with the fixture observer
// installed as code. Its production CLI loader policy stays intact.
await import('../provider-wire.mjs');
const traceWriter = installWorkerTrace({
  checkout: fileURLToPath(new URL('../../../', import.meta.url)),
  runId,
  root: dirname(wire),
  probe,
});
process.on('message', (message) => {
  const id = message?.benchTraceBarrier;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/u.test(id)) return;
  const reply = (ok) => {
    if (process.connected)
      process.send({ benchTraceBarrier: id, ok }, () => {});
  };
  void traceWriter.barrier().then(
    () => reply(true),
    () => reply(false),
  );
});
process.argv[1] = candidate;
await import(candidate);
