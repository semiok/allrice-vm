import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  ) ||
  JSON.parse(readFileSync(wire, 'utf8')).engine !== 'allrice'
)
  throw Error('BENCH_M1_WORKER_ISOLATION_REQUIRED');

// Dedicated QA entry. Run the candidate's entrypoint with the fixture observer
// installed as code. Its production CLI loader policy stays intact.
await import('../provider-wire.mjs');
process.argv[1] = candidate;
await import(candidate);
