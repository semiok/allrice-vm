import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { hostEnvironment } from '../../packages/person-vm/dist/process.js';

// Like employee-profile.mjs, every command uses only the chosen QA environment.
export function benchmarkEnvironment(home) {
  assert.equal(realpathSync(home), home);
  const config = join(home, 'msb-config.json');
  assert.equal(realpathSync(config), config);
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  assert.equal(settings.home, home);
  for (const key of [
    'cache',
    'sandboxes',
    'volumes',
    'snapshots',
    'logs',
    'secrets',
  ]) {
    const path = join(home, key);
    assert.equal(settings.paths[key], path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) assert(stat.isDirectory(), path);
  }
  return { ...hostEnvironment(home), MSB_HOME: home, MSB_CONFIG_PATH: config };
}

export function benchmarkPlan(manifest, launch, allowSkip) {
  const selected = [];
  const skipped = [];
  const env = new Set(
    launch.readOnlyVolumes
      .filter((v) => v.role === 'env')
      .map((v) => v.artifactId),
  );
  const data = new Set(
    launch.readOnlyVolumes
      .filter((v) => v.role === 'data')
      .map((v) => v.guestMount),
  );
  const pending = manifest.vm.readOnlyVolumes.filter(
    (v) => v.status === 'pending',
  );
  for (const skill of manifest.skills) {
    const { envArtifactId, refdataMounts } = skill.requirements;
    const missing = refdataMounts.filter((mount) => !data.has(mount));
    if (!env.has(envArtifactId)) missing.push(envArtifactId);
    if (!missing.length) selected.push(skill);
    else {
      assert(
        allowSkip &&
          missing.every((id) =>
            pending.some((v) => v.artifactId === id || v.guestMount === id),
          ),
        skill.name + ' missing ' + missing.join(', '),
      );
      skipped.push(skill.name);
    }
  }
  return { selected, skipped };
}

// Match profile-transport's kill-and-join behavior. Unlike runCommand, keep
// the numerical output, original exit code and CLI diagnostics on failure.
export function benchmarkCommand(executable, env, signal, ...args) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        env,
        encoding: null, // Keep diagnostic archives and partial stdout byte-exact.
        maxBuffer: 8 * 1024 * 1024,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        signal.removeEventListener('abort', abort);
        if (stderr?.length) process.stderr.write(stderr);
        if (!error && !signal.aborted) return resolve(stdout);
        const reason = signal.aborted
          ? signal.reason.name + ': ' + signal.reason.message
          : error.message;
        const exit = error?.signal ?? error?.code;
        reject(
          Object.assign(
            new Error(
              'msb ' +
                args[0] +
                (exit != null ? ' (' + exit + ')' : '') +
                ': ' +
                reason,
              { cause: error },
            ),
            { stdout },
          ),
        );
      },
    );
    // Resolve only on the execFile completion callback, never on abort.
    const abort = () => {
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    child.stdin?.end();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function runBenchmarkVm(
  { name, imageRef, cli, save, timeoutMs = 180_000, cleanupMs = 12_000 },
  createArgs,
  run,
) {
  const cancelled = new globalThis.AbortController();
  const interrupt = (kind) => cancelled.abort(Error('Received ' + kind));
  const signal = globalThis.AbortSignal.any([
    cancelled.signal,
    globalThis.AbortSignal.timeout(timeoutMs),
  ]);
  const signals = ['SIGTERM', 'SIGINT'];
  for (const kind of signals) process.on(kind, interrupt);
  try {
    let createdAt;
    let lastConfirmedState;
    const status = async (active) => {
      const rows = JSON.parse(
        await cli(active, 'list', '--format', 'json'),
      ).filter((row) => row.name === name);
      if (!rows.length) return 'absent';
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.image, imageRef);
      assert(row.created_at && row.status && row.status !== 'absent');
      createdAt ??= row.created_at;
      assert.equal(row.created_at, createdAt, 'Benchmark VM identity changed');
      lastConfirmedState = row.status;
      return row.status;
    };
    assert.equal(await status(signal), 'absent');
    signal.throwIfAborted();
    save('attempt.json', { name, imageRef });
    let readGuest;
    const diagnosticErrors = [];
    const record = (file, bytes) => {
      try {
        save(file, bytes);
      } catch (error) {
        diagnosticErrors.push(file + ': ' + error.message);
      }
    };
    const failures = [];
    let result;
    try {
      await cli(signal, 'create', imageRef, '--name', name, ...createArgs);
      assert.equal(await status(signal), 'Running');
      result = await run(createdAt, signal, (read) => {
        readGuest = read;
      });
      signal.throwIfAborted();
    } catch (error) {
      failures.push(error);
      if (error.stdout?.length) record('failed.stdout.log', error.stdout);
      // Only armed at the numerical step. Read each original independently
      // before cleanup, including when the calculation signal is spent.
      if (readGuest) {
        for (const [file, ...args] of [
          ['failed.log', '/bin/cat', '/tmp/checks.log'],
          ['failed.tar.gz', '/bin/tar', 'czf', '-', '-C', '/tmp/results', '.'],
        ]) {
          let reading = false;
          try {
            const active = globalThis.AbortSignal.timeout(cleanupMs);
            assert.equal(await status(active), 'Running');
            reading = true;
            record(file, await readGuest(active, ...args));
          } catch (readError) {
            diagnosticErrors.push(file + ': ' + readError.message);
            if (reading && readError.stdout?.length)
              record(file + '.partial', readError.stdout);
          }
        }
      }
    }
    // Up to three identity reads, one stop and one removal. A stuck command
    // cannot consume the next check's budget or reuse the cancelled signal.
    const cleanupErrors = [];
    const deadline = () => globalThis.AbortSignal.timeout(cleanupMs);
    let state = 'unconfirmed';
    try {
      state = await status(deadline());
      for (const [op, allowed] of [
        ['stop', ['Running']],
        ['rm', ['Created', 'Stopped', 'Crashed']],
      ]) {
        if (!allowed.includes(state)) continue;
        try {
          await cli(deadline(), op, name);
        } catch (error) {
          cleanupErrors.push(error);
        }
        state = 'unconfirmed';
        state = await status(deadline());
      }
      assert.equal(state, 'absent', 'Benchmark VM cleanup incomplete: ' + name);
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (!failures.length && cancelled.signal.aborted)
      failures.push(cancelled.signal.reason);
    try {
      save('cleanup.json', {
        name,
        imageRef,
        createdAt,
        state,
        lastConfirmedState,
        interruption: cancelled.signal.reason?.message,
        primaryError: failures[0]?.message ?? null,
        diagnosticErrors,
        cleanupErrors: cleanupErrors.map((error) => error.message),
      });
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (failures.length || cleanupErrors.length)
      throw new AggregateError(
        [...failures, ...cleanupErrors],
        'Benchmark or cleanup failed: ' + name,
      );
    return result;
  } finally {
    for (const kind of signals) process.removeListener(kind, interrupt);
  }
}
