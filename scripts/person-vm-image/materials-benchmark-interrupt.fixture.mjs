// Child process fixture. Signal only this process and never a real msb.
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { benchmarkCommand, runBenchmarkVm } from './materials-benchmark-qa.mjs';

const [phase, cause] = process.argv.slice(2);
const name = 'mine',
  imageRef = 'test';
const rows = [{ name: 'other', status: 'Running' }];
const evidence = {};
const save = (key, value) => {
  evidence[key] = value;
};
function blocked(signal) {
  const job = benchmarkCommand(
    process.execPath,
    {},
    signal,
    '-e',
    'setTimeout(()=>{},5000)',
  );
  if (cause !== 'TimeoutError') process.kill(process.pid, cause);
  return job;
}
function cli(signal, op, arg) {
  signal.throwIfAborted();
  if (op === 'list') return JSON.stringify(rows);
  if (op === 'create') {
    rows.push({
      name,
      image: imageRef,
      created_at: 'current',
      status: 'Running',
    });
    if (phase === 'create') return blocked(signal);
    return;
  }
  if (arg !== name) throw Error('wrong VM');
  if (op === 'stop') {
    if (phase === 'stop') return blocked(signal);
    rows[1].status = 'Stopped';
    if (phase === 'cleanup') process.kill(process.pid, cause);
    return delay(40);
  }
  if (op === 'rm') rows.pop();
}
try {
  await runBenchmarkVm(
    {
      name,
      imageRef,
      cli,
      save,
      timeoutMs: phase === 'guest' && cause === 'TimeoutError' ? 100 : 4000,
      cleanupMs: phase === 'stop' ? 100 : 2000,
    },
    [],
    (_, signal, registerDiagnostics) => {
      if (phase !== 'guest' && phase !== 'log-failure') return 'ok';
      registerDiagnostics((active, command, ...args) => {
        active.throwIfAborted();
        if (rows[1]?.status !== 'Running') throw Error('read after stop');
        if (command === '/bin/cat' && args[0] === '/tmp/checks.log') {
          if (phase === 'log-failure') throw Error('log unavailable');
          return 'CHECKED first\nRUNNING second';
        }
        if (
          command === '/bin/tar' &&
          args.join(' ') === 'czf - -C /tmp/results .'
        )
          return 'first receipt';
        throw Error('unexpected diagnostic command');
      });
      return blocked(signal);
    },
  );
  throw Error('published success');
} catch (error) {
  if (!(error instanceof AggregateError)) throw error;
}
console.log(
  JSON.stringify({
    rows,
    cleanup: evidence['cleanup.json'],
    log: evidence['failed.log'],
    archive: evidence['failed.tar.gz'],
  }),
);
