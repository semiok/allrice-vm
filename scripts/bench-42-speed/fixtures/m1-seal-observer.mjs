import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const target = new URL(
  '../../person-vm-image/employee-profile.mjs',
  import.meta.url,
).href;
const log = process.env.ALLRICE_BENCH_CAPTURE_LOG;
if (!log) throw Error('BENCH_CAPTURE_LOG_REQUIRED');

const symbol = Symbol.for('allrice.bench-42.capture-root');
globalThis[symbol] = (path) => {
  if (!/^\/tmp\/dw[a-zA-Z0-9]{6}$/u.test(path))
    throw Error('BENCH_CAPTURE_ROOT');
  appendFileSync(log, JSON.stringify({ path }) + '\n', { mode: 0o600 });
};

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== target) return result;
    const source = Buffer.from(result.source).toString('utf8');
    const anchor = "scratch = await mkdtemp('/tmp/dw');";
    if (source.split(anchor).length !== 2)
      throw Error('BENCH_CAPTURE_ANCHOR_CHANGED');
    return {
      ...result,
      source: source.replace(
        anchor,
        anchor +
          "\nglobalThis[Symbol.for('allrice.bench-42.capture-root')](scratch);",
      ),
    };
  },
});
