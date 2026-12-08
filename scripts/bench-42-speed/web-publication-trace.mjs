import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { isAbsolute } from 'node:path';
import { replaceObservation } from './trace-probe.mjs';

const symbol = Symbol.for('allrice.bench-42.web-publication');
const use = "globalThis[Symbol.for('allrice.bench-42.web-publication')]";

export function webPublicationSource(source) {
  for (const [anchor, replacement, phase] of [
    [
      'followClaims.set(id, globalThis.performance.now());',
      'followClaims.set(id, globalThis.performance.now());' +
        use +
        '("claim-sent", id);',
      'claim',
    ],
    [
      'let sent;\n                await publish(',
      'const benchClaim = delivered.pin?.id; let sent;' +
        use +
        '("pg-start", benchClaim); await publish(',
      'pg-start',
    ],
    [
      'sent = send(delivered.frame);',
      'sent = send(delivered.frame);' +
        use +
        '("pg-handoff", benchClaim);' +
        'void sent.then(() => ' +
        use +
        '("socket-complete", benchClaim), () => {});',
      'handoff',
    ],
    [
      'await sent;',
      use +
        '("pg-end", benchClaim); await sent;' +
        use +
        '("joined", benchClaim);',
      'join',
    ],
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'web-publication-' + phase,
    );
  return source;
}

const journal = process.env.ALLRICE_BENCH_PUBLICATION_LOG;
if (journal) {
  if (!isAbsolute(journal)) throw Error('BENCH_WEB_TRACE_PATH');
  let writes = Promise.resolve();
  let failed = false;
  globalThis[symbol] = (phase, claim) => {
    if (claim === undefined || failed) return;
    const atMonoMs = Number(process.hrtime.bigint()) / 1e6;
    writes = writes
      .then(async () => {
        if (failed) return;
        await appendFile(
          journal,
          JSON.stringify({
            stage: 'web.follow_frame',
            phase,
            claimKey: createHash('sha256')
              .update(claim)
              .digest('hex')
              .slice(0, 24),
            atMonoMs,
            webPid: process.pid,
          }) + '\n',
          { mode: 0o600 },
        );
      })
      .catch(() => {
        failed = true;
        process.stderr.write('bench-42 web publication trace write failed\n');
      });
  };
  const gateway = new URL(
    '../../apps/web/server/d-entry-native.mjs',
    import.meta.url,
  ).href;
  registerHooks({
    load(url, context, next) {
      const resolved = next(url, context);
      return url === gateway
        ? {
            ...resolved,
            source: webPublicationSource(
              Buffer.from(resolved.source).toString('utf8'),
            ),
          }
        : resolved;
    },
  });
}
