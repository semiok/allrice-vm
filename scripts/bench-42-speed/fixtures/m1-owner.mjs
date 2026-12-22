import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { constants } from 'node:fs';
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  realpath,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BenchError,
  check,
  failureCode,
  idPattern,
  loopbackOrigin,
} from '../contracts.ts';
import { syntheticCodexCredentials } from '../native-dsh.ts';
import { repository, restartStep } from '../owner.ts';
import { runtimeIdentity } from '../runtime-identity.ts';
import { verifyScheduleList } from '../schedule.ts';
import { cleanEnv, exec, freePort, launch } from '../sandbox.ts';
import { guestTracePath, shutdownTraceFile } from '../trace-probe.mjs';
import { fixtureTraceSealed } from '../trace-writer.mjs';
import { resolveServiceBuildSource } from '../../dev-release/prepare-identity-root.mjs';

const watchdogHeartbeat = 'worker-heartbeat.sock';
const watchdogDeadlineMs = 2000;
const monoMs = () => Number(process.hrtime.bigint()) / 1_000_000;

export function accountPreparationWaitMs(elapsedMs) {
  return Math.max(0, Math.min(60_000, 90_000 - elapsedMs));
}

export function shutdownProbeSummary(raw, runId, workerPid, requestedMonoMs) {
  if (!raw) return { state: 'missing' };
  let events;
  try {
    events = raw
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  } catch {
    return { state: 'invalid' };
  }
  if (
    !raw.endsWith('\n') ||
    events.some(
      (event) =>
        !event ||
        event.runId !== runId ||
        event.workerPid !== workerPid ||
        typeof event.stopAttemptKey !== 'string' ||
        !/^[0-9a-f]{24}$/u.test(event.stopAttemptKey) ||
        !Number.isFinite(event.atMonoMs) ||
        !Number.isSafeInteger(event.checkId),
    )
  )
    return { state: 'invalid' };
  const checks = events.filter(
    ({ step, phase, initiator, atMonoMs }) =>
      step === 'shutdown-precheck' &&
      phase === 'start' &&
      initiator === 'SIGTERM' &&
      atMonoMs >= requestedMonoMs,
  );
  if (checks.length !== 1)
    return { state: 'unconfirmed', checks: checks.length };
  const [attempt] = checks;
  const sequence = events.filter(
    ({ checkId, stopAttemptKey, initiator }) =>
      checkId === attempt.checkId &&
      stopAttemptKey === attempt.stopAttemptKey &&
      initiator === attempt.initiator,
  );
  const terminal = sequence.find(
    ({ step, phase }) =>
      step === 'shutdown-precheck' && (phase === 'end' || phase === 'error'),
  );
  const decision = sequence.findLast(({ phase }) => phase === 'decision');
  const failed = sequence.find(
    ({ stepId, phase }) => stepId !== undefined && phase === 'error',
  );
  const pending = sequence.findLast(
    ({ stepId, phase }) =>
      stepId !== undefined &&
      phase === 'start' &&
      !sequence.some(
        (event) => event.stepId === stepId && event.phase !== 'start',
      ),
  );
  return {
    state: terminal ? 'observed' : 'unconfirmed',
    checks: checks.length,
    checkId: attempt.checkId,
    stopAttemptKey: attempt.stopAttemptKey,
    initiator: attempt.initiator,
    outcome: terminal?.phase,
    code: terminal?.code,
    errorType: terminal?.errorType,
    elapsedMs: terminal && terminal.atMonoMs - attempt.atMonoMs,
    lastStep: decision?.step ?? failed?.step ?? pending?.step,
    nativeState: decision?.nativeState,
  };
}

export function heartbeatOverdue(last, now, sampled) {
  return (
    last !== undefined && last !== sampled && now - last >= watchdogDeadlineMs
  );
}

export function watchdogDatabase(database, runId) {
  const url = new URL(database);
  check(
    /^[0-9a-f]{32}$/u.test(runId) &&
      url.protocol === 'postgres:' &&
      url.hostname === '127.0.0.1' &&
      !!url.port &&
      url.pathname === '/bench42_' + runId &&
      url.username === 'qa_bench_' + runId.slice(0, 16) &&
      /^[0-9a-f]{64}$/u.test(url.password) &&
      !url.search &&
      !url.hash,
    'm1-watchdog-database-identity',
  );
  return url.href;
}

async function watchdogPostgres(database, signal) {
  const requireDb = createRequire(
    new URL('../../../packages/database/package.json', import.meta.url),
  );
  const sql = requireDb('postgres')(database, {
    max: 1,
    connect_timeout: 1,
    connection: {
      application_name: 'bench-observer',
      statement_timeout: '1000',
      default_transaction_read_only: 'on',
    },
  });
  const stop = globalThis.AbortSignal.any([
    signal,
    globalThis.AbortSignal.timeout(2000),
  ]);
  const interrupted = Promise.withResolvers();
  const abort = addAbortListener(stop, () => interrupted.reject(stop.reason));
  try {
    return await Promise.race([
      interrupted.promise,
      sql`
        select pid, application_name, state, wait_event_type, wait_event,
               pg_blocking_pids(pid) as blockers,
               extract(epoch from (clock_timestamp() - xact_start)) * 1000 as "xactAgeMs",
               extract(epoch from (clock_timestamp() - query_start)) * 1000 as "queryAgeMs",
               coalesce('pg:' || query_id::text, 'shape:' || md5(trim(
                 regexp_replace(regexp_replace(query,
                   $shape$(\\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\\$).*?\\1|'(?:''|[^'])*'|--[^\\r\\n]*|/\\*.*?\\*/|(?<![a-zA-Z_0-9$])[-+]?[0-9]+(?:\\.[0-9]+)?(?:[eE][-+]?[0-9]+)?(?![a-zA-Z_0-9])$shape$,
                   '?', 'g'), '[[:space:]]+', ' ', 'g')
               ))) as "queryId",
               coalesce(substring(lower(ltrim(query)) from
                 '^(select|begin|commit|rollback|insert|update|delete|listen|set)\\M'), 'other')
               || ':' || case
                 when query ~* '\\mperson_virtual_machines\\M' then 'person_virtual_machines'
                 when query ~* '\\mallrice_d_entry_account_hosts\\M' then 'account_hosts'
                 else 'other'
               end || case
                 when query ~* '\\mfor[[:space:]]+(no[[:space:]]+key[[:space:]]+)?update\\M' then ':for-update'
                 when query ~* '\\mfor[[:space:]]+(key[[:space:]]+)?share\\M' then ':for-share'
                 else ''
               end as "sqlTag"
        from pg_stat_activity
        where datname = current_database() and backend_type = 'client backend'
          and pid <> pg_backend_pid() and application_name <> 'bench-observer'
        order by pid
      `,
    ]);
  } finally {
    abort[Symbol.dispose]();
    await sql.end({ timeout: 0 });
  }
}

async function watchWorker({ workerPid, root, evidence, runId }) {
  process.umask(0o077);
  check(
    process.platform === 'darwin' &&
      process.connected &&
      Number.isSafeInteger(workerPid) &&
      workerPid > 1 &&
      /^\/(?:private\/)?tmp\/ar42\.[a-zA-Z0-9]+$/u.test(root),
    'm1-watchdog-isolation',
  );
  const database = watchdogDatabase(process.env.DATABASE_URL, runId);
  const entry = fileURLToPath(new URL('m1-worker-entry.mjs', import.meta.url));
  const controller = new globalThis.AbortController();
  const signal = controller.signal;
  const stop = () => controller.abort();
  for (const event of ['SIGTERM', 'SIGINT', 'disconnect'])
    process.once(event, stop);
  const emit = (event) =>
    appendFile(
      join(evidence, 'stall-watchdog.jsonl'),
      JSON.stringify({ runId, workerPid, watchdogPid: process.pid, ...event }) +
        '\n',
      { mode: 0o600 },
    );
  const command = async (path, args, timeout = 3000) =>
    (await exec(path, args, { signal, timeout, maxBuffer: 64 * 1024 })).stdout;
  const processState = async () => {
    const raw = await command('/bin/ps', [
      '-ww',
      '-p',
      String(workerPid),
      '-o',
      'ppid=,state=,%cpu=,rss=,lstart=,command=',
    ]);
    const [, parent, state, cpu, rss, identity, args] =
      /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.{24})\s+(.+)$/u.exec(
        raw.trimEnd(),
      ) ?? [];
    check(
      Number(parent) === process.ppid && args?.split(' ').includes(entry),
      'm1-watchdog-worker-identity',
    );
    return { state, cpuPercent: Number(cpu), rssKiB: Number(rss), identity };
  };
  const identity = (await processState()).identity;
  let heartbeat;
  let heartbeatSocket;
  let sampled;
  let sequence = 0;
  let coverageGaps = 0;
  let disconnectedAfter;
  let gapReceipts = Promise.resolve();
  let ownerBoundaryMonoMs;
  let active;
  let failed;
  const fail = (error) => {
    failed ??= error;
    stop();
  };
  const noteDisconnected = (checked) => {
    if (
      ownerBoundaryMonoMs !== undefined ||
      heartbeatSocket ||
      !heartbeatOverdue(heartbeat, checked, disconnectedAfter)
    )
      return;
    const lastHeartbeatMonoMs = heartbeat;
    disconnectedAfter = lastHeartbeatMonoMs;
    coverageGaps++;
    gapReceipts = gapReceipts
      .then(() =>
        emit({
          stage: 'watchdog.heartbeat_disconnected',
          lastHeartbeatMonoMs,
          detectedMonoMs: checked,
        }),
      )
      .catch(fail);
  };
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let line = '';
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      if (heartbeatSocket === socket) heartbeatSocket = undefined;
    });
    socket.on('data', (chunk) => {
      line += chunk;
      if (line.length > 1024) return socket.destroy();
      const messages = line.split('\n');
      line = messages.pop();
      for (const message of messages) {
        const [, pid, stamp] = /^(\d+) (\d+(?:\.\d+)?)$/u.exec(message) ?? [];
        const at = Number(stamp);
        if (
          Number(pid) === workerPid &&
          Number.isFinite(at) &&
          (heartbeat === undefined || at > heartbeat) &&
          at <= monoMs()
        ) {
          noteDisconnected(monoMs());
          heartbeat = at;
          heartbeatSocket = socket;
        }
      }
    });
  });
  const observation = async (work) => {
    const atMonoMs = monoMs();
    try {
      const value = await work();
      return { atMonoMs, completedMonoMs: monoMs(), value };
    } catch (error) {
      return {
        atMonoMs,
        completedMonoMs: monoMs(),
        failure: failureCode(error),
      };
    }
  };
  const capture = async (lastHeartbeatMonoMs, detectedMonoMs, channel) => {
    const sample = 'stall-worker-' + ++sequence + '.sample.txt';
    const workerState = observation(processState);
    const [stack, memoryPressure, vmStat, pg, worker] = await Promise.all([
      observation(async () => {
        const state = await workerState;
        check(
          state.value?.identity === identity,
          'm1-watchdog-worker-replaced',
        );
        await command(
          '/usr/bin/sample',
          [String(workerPid), '1', '10', '-file', join(evidence, sample)],
          6000,
        );
        return sample;
      }),
      observation(() => command('/usr/bin/memory_pressure', ['-Q'])),
      observation(() => command('/usr/bin/vm_stat', [])),
      observation(() => watchdogPostgres(database, signal)),
      workerState,
      emit({
        stage: 'stall.detected',
        sequence,
        channel,
        lastHeartbeatMonoMs,
        detectedMonoMs,
      }),
    ]);
    // A native stack is available even when the V8 GC callback cannot run.
    const gc = await observation(async () => {
      check(stack.value, 'm1-watchdog-stack-unavailable');
      const stacks = await readFile(join(evidence, stack.value), 'utf8');
      const matchingFrames = (
        stacks.match(
          /\bv8::(?:internal::)?(?:Heap::CollectGarbage|MarkCompactCollector::|ScavengerCollector::|IncrementalMarking::|ConcurrentMarking::)/gu,
        ) ?? []
      ).length;
      return {
        source: 'macos-native-stack',
        outcome: matchingFrames ? 'gc-frame-observed' : 'no-gc-frame-observed',
        matchingFrames,
        sampledThroughMonoMs: stack.completedMonoMs,
      };
    });
    await emit({
      stage: 'stall.captured',
      sequence,
      channel,
      lastHeartbeatMonoMs,
      detectedMonoMs,
      completedMonoMs: monoMs(),
      worker,
      stack,
      gc,
      memoryPressure,
      vmStat,
      pg,
    });
  };
  const observeHeartbeat = (checked, finishing = false) => {
    noteDisconnected(checked);
    if (
      ownerBoundaryMonoMs !== undefined ||
      (active && !finishing) ||
      !heartbeatOverdue(heartbeat, checked, sampled)
    )
      return;
    const expired = heartbeat;
    sampled = expired;
    const channel = heartbeatSocket ? 'connected' : 'disconnected';
    const pending = Promise.resolve(active)
      .then(() => {
        signal.throwIfAborted();
        return capture(expired, checked, channel);
      })
      .catch(fail)
      .finally(() => {
        if (active === pending) active = undefined;
      });
    active = pending;
  };
  process.on('message', (message) => {
    const id = message?.benchTraceBarrier;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/u.test(id)) return;
    const respond = (ok) => {
      if (process.connected)
        process.send({ benchTraceBarrier: id, ok }, () => {});
    };
    if (signal.aborted || ownerBoundaryMonoMs !== undefined) {
      respond(false);
      return;
    }
    const checked = monoMs();
    // Handle the deadline at the exact boundary as well as on timer ticks.
    // A different overdue heartbeat can queue behind the in-flight sample.
    observeHeartbeat(checked, true);
    ownerBoundaryMonoMs = checked;
    void Promise.all([active, gapReceipts]).then(() =>
      respond(!signal.aborted),
    );
  });
  try {
    await new Promise((resolve, reject) =>
      server
        .once('error', reject)
        .listen(join(root, watchdogHeartbeat), resolve),
    );
    while (heartbeat === undefined) {
      signal.throwIfAborted();
      await delay(50, undefined, { signal });
    }
    await emit({
      stage: 'watchdog.ready',
      atMonoMs: monoMs(),
      deadlineMs: watchdogDeadlineMs,
      firstHeartbeatMonoMs: heartbeat,
    });
    while (!signal.aborted) {
      observeHeartbeat(monoMs());
      await delay(200, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
    }
  } finally {
    stop();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await Promise.all([active, gapReceipts]);
    await emit({
      stage: 'watchdog.closed',
      atMonoMs: monoMs(),
      lastHeartbeatMonoMs: heartbeat,
      ownerBoundaryMonoMs,
      captures: sequence,
      coverageGaps,
    });
    if (process.connected) process.disconnect();
  }
  if (failed) throw failed;
  check(ownerBoundaryMonoMs !== undefined, 'm1-watchdog-unexpected-stop');
  check(coverageGaps === 0, 'm1-watchdog-heartbeat-gap');
}

async function verifiedGuest(checkout, native, signal) {
  const { publicImageCacheBytes } = await import(
    pathToFileURL(join(checkout, 'packages/person-vm/dist/image-cache.js')).href
  );
  check(
    (await publicImageCacheBytes(
      native.publicImageCache,
      native.image,
      signal,
    )) > 0n,
    'm1-offline-image-cache-unconfirmed',
  );
  const imageCacheManifestSha256 = native.publicImageCache.manifestSha256;
  const { createReadonlyDshDiskVerifier, verifyReadonlyDshDirectory } =
    await import(
      pathToFileURL(
        join(checkout, 'packages/person-vm/dist/readonly-artifact.js'),
      ).href
    );
  const directory = native.readonlyDshDirectory;
  const disk = native.readonlyDshRuntimeDisk;
  const receipt = async (path, digest) => {
    const bytes = await readFile(path);
    check(
      createHash('sha256').update(bytes).digest('hex') === digest,
      'm1-guest-receipt-changed',
    );
    return JSON.parse(bytes.toString('utf8'));
  };
  if (disk?.provision === 'disk') {
    const proof = await createReadonlyDshDiskVerifier()(
      disk,
      directory,
      native.image,
      signal,
    );
    const candidate = await receipt(disk.candidatePath, disk.candidateSha256);
    return {
      dshVersion: candidate.source.dshVersion,
      provision: 'disk',
      imageCacheManifestSha256,
      diskSha256: disk.diskSha256,
      candidateSha256: disk.candidateSha256,
      cliSha256: proof.cliSha256,
      descriptorSha256: proof.descriptorSha256,
    };
  }
  const proof = await verifyReadonlyDshDirectory(
    directory,
    native.image,
    signal,
  );
  const descriptor = await receipt(
    directory.descriptorPath,
    proof.descriptorSha256,
  );
  const manifest = await realpath(
    join(directory.hostDirectory, 'node_modules/@deepseek-ai/dsh/package.json'),
  );
  check(
    manifest.startsWith(directory.hostDirectory + '/'),
    'm1-guest-directory-package-outside-mount',
  );
  const packageBytes = await readFile(manifest);
  const installed = JSON.parse(packageBytes.toString('utf8'));
  check(
    installed.name === '@deepseek-ai/dsh' &&
      installed.version === descriptor.dshVersion,
    'm1-guest-directory-version-mismatch',
  );
  return {
    dshVersion: installed.version,
    provision: 'directory',
    imageCacheManifestSha256,
    descriptorSha256: proof.descriptorSha256,
    packageSha256: createHash('sha256').update(packageBytes).digest('hex'),
  };
}

async function readIsolatedTemplate(path, home) {
  const dev = join(home, 'allrice40-dev');
  const qa = join(dev, 'qa/codex');
  check(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/isolated\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/u.test(
      relative(qa, path),
    ) && (await realpath(path)) === path,
    'm1-template-must-be-isolated-qa',
  );
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let template;
  try {
    const info = await file.stat();
    check(
      info.isFile() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o777) === 0o600 &&
        info.size <= 64 * 1024,
      'm1-private-template-required',
    );
    template = JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
  const n = template.native;
  check(n.publicImageCache, 'm1-offline-image-cache-required');
  const verify = async (root, paths) => {
    for (const path of paths) {
      check(
        typeof path === 'string' &&
          path.startsWith(root + '/') &&
          (await realpath(path)) === path,
        'm1-template-input-outside-artifacts',
      );
    }
  };
  await verify(join(dev, 'native-runtime'), [n.binary, n.libkrunfw, n.agentd]);
  await verify(join(dev, 'artifacts'), [
    n.readonlyDshDirectory.descriptorPath,
    n.readonlyDshDirectory.hostDirectory,
    n.readonlyCommandMemoryDirectory.hostDirectory,
    n.publicImageCache.directory,
    ...(n.readonlyDshRuntimeDisk
      ? [
          n.readonlyDshRuntimeDisk.diskPath,
          n.readonlyDshRuntimeDisk.candidatePath,
        ]
      : []),
    n.accountLaunch.artifactRoot,
    n.accountLaunch.workTemplate.path,
  ]);
  check(
    /^docker\.io\/[a-z\d-]+\/[a-z\d-]+@sha256:[a-f\d]{64}$/u.test(n.image) &&
      template.memory.persistentDirectory === '/work' &&
      /^\/opt\/allrice\/dsh\/[a-f\d]{64}\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js$/u.test(
        template.web.cliPath,
      ),
    'm1-template-guest-input-invalid',
  );
  return template;
}

async function buildStep(
  name,
  command,
  args,
  { cwd, env, root, signal, timeout, seal },
) {
  const child = await launch(command, args, {
    cwd,
    env,
    logPath: join(root, name + '.log'),
    processGroup: !seal,
  });
  try {
    const result = await child.wait(
      globalThis.AbortSignal.any([
        signal,
        globalThis.AbortSignal.timeout(timeout),
      ]),
    );
    check(result.code === 0, name);
    return seal ? await child.output() : undefined;
  } catch (error) {
    const exit = await child.close(seal ? 125_000 : 5000);
    error.interrupted = exit.signal !== null;
    error.stderr = await child.output();
    throw error;
  }
}

async function ownedGuest(config, id, signal) {
  check(/^[0-9a-f-]{36}$/u.test(id), 'm1-invalid-guest-id');
  const mount = join(config.disk.root, 'mounts', id);
  const alias = join(config.native.socketRoot, id);
  const existing = await lstat(alias).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!existing) return;
  check(
    existing.isSymbolicLink() &&
      (await readlink(alias)) === join(mount, 'microsandbox'),
    'm1-guest-alias-ownership',
  );
  const mounted = await lstat(mount);
  if (mounted.dev === (await lstat(dirname(mount))).dev) return;
  const name = 'allrice-' + id;
  const environment = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: join(mount, 'host-home'),
    MSB_HOME: alias,
    MSB_CONFIG_PATH: join(mount, 'msb-config.json'),
  };
  const run = (args, maxBuffer = 8 * 1024 * 1024) =>
    exec(config.native.binary, args, {
      env: environment,
      signal,
      timeout: 42_000,
      maxBuffer,
    });
  const invoke = (...args) => run(args);
  const inspect = async () => {
    const found = JSON.parse(
      (await invoke('inspect', name, '--format', 'json')).stdout,
    );
    const vm = found.sandbox ?? found;
    check(vm.name === name, 'm1-guest-identity-mismatch');
    return String(vm.state ?? vm.status).toLowerCase();
  };
  return { invoke, inspect, mount, name, run };
}

/** Force retirement only after the isolated Worker has exited. */
async function retireGuest(config, id, signal) {
  const guest = await ownedGuest(config, id, signal);
  if (!guest) return;
  const { invoke, inspect, mount, name } = guest;
  if ((await inspect()) !== 'stopped')
    await invoke('stop', '--timeout', '30', name);
  check((await inspect()) === 'stopped', 'm1-guest-stop-unconfirmed');
  await exec('/usr/bin/hdiutil', ['detach', mount], {
    signal,
    timeout: 25_000,
  });
}

async function stage(name, run) {
  try {
    return await run();
  } catch (error) {
    const known =
      /\b(?:DEV_BUILD_[A-Z_]+|BENCH_M1_[A-Z_]+|PERSON_VM_[A-Z_]+)\b/u.exec(
        String(error.stderr ?? error.message),
      )?.[0];
    if (known) console.error('bench-42 ' + name + ' ' + known);
    throw new BenchError(name);
  }
}

/**
 * Test-only adapter using the candidate's actual Web, Worker and ARM Guest.
 * The private operator supplies a configuration of immutable image inputs.
 * @param {{personVmTemplate: string}} options
 * @returns {import('../owner.ts').Owner}
 */
export function createM1AllRiceOwner({ personVmTemplate }) {
  let input,
    env,
    account,
    web,
    worker,
    watchdog,
    origin,
    config,
    socketRoot,
    checkout,
    runtime,
    workerReady = false,
    registered = false,
    sealIncomplete = false;
  const captureRecovery = [];
  let traceSealPid;
  const fixture = (name) =>
    join(checkout, 'scripts/bench-42-speed/fixtures', name);
  async function db(action, signal) {
    return exec(
      process.execPath,
      [fixture('m1-database.mjs'), action, input.runId],
      {
        cwd: checkout,
        timeout: 120_000,
        signal,
        env: {
          ...env,
          ALLRICE_BENCH_LOGIN: account?.login.token,
          ALLRICE_BENCH_MAINTENANCE: account?.maintenance.token,
        },
      },
    );
  }
  async function drainOwnedWorker(active) {
    const prefix = '[MET-195] worker startup ';
    const startup = (await worker.output())
      .split('\n')
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)));
    const ready = startup.find(
      (row) => row.phase === 'health_ready' && row.pid === worker.pid,
    );
    check(
      ready && /^[0-9a-f-]{36}$/u.test(ready.bootId),
      'm1-worker-boot-unconfirmed',
    );
    const request = (args = []) => {
      const call = exec(
        'python3',
        [
          join(checkout, 'scripts/m1/person-vm-drain'),
          '--pid',
          String(worker.pid),
          '--boot-id',
          ready.bootId,
          '--timeout',
          '90',
          ...args,
        ],
        { cwd: checkout, env, signal: active, timeout: 95_000 },
      );
      call.child.stdin?.end(account.maintenance.token + '\n');
      return call;
    };
    const { stdout } = await request();
    const receipt = JSON.parse(stdout);
    check(
      receipt.bootId === ready.bootId &&
        Number.isSafeInteger(receipt.stopped) &&
        receipt.stopped >= 0 &&
        Date.parse(receipt.expiresAt) > Date.now(),
      'm1-worker-drain-unconfirmed',
    );
    await writeFile(
      join(input.evidence, 'm1-drain-receipt.json'),
      JSON.stringify({ runId: input.runId, pid: worker.pid, ...receipt }) +
        '\n',
      { mode: 0o600, flag: 'wx' },
    );
    await request(['--claim-expiry', receipt.expiresAt]);
    const exited = await worker.wait(active);
    check(
      exited.code === 0 && !exited.signal,
      'm1-worker-drained-exit-unconfirmed',
    );
    return { exited, drain: receipt };
  }
  async function ready(url, child, signal, confirm) {
    const stop = globalThis.AbortSignal.any([
      signal,
      globalThis.AbortSignal.timeout(90_000),
    ]);
    while (child.alive()) {
      stop.throwIfAborted();
      const response = await fetch(url, {
        redirect: 'error',
        signal: globalThis.AbortSignal.any([
          stop,
          globalThis.AbortSignal.timeout(1500),
        ]),
      })
        .then((value) => value.json())
        .catch(() => undefined);
      if (
        response?.status === 'ready' &&
        response.identity?.sourceSha === input.sha &&
        confirm(response)
      )
        return;
      if (
        response?.identity?.sourceSha === input.sha &&
        response.personVmRecovery?.state === 'uninstalled'
      )
        throw Error('BENCH_M1_HOST_UNAVAILABLE');
      await delay(250, undefined, { signal: stop });
    }
    throw Error('BENCH_M1_SERVICE_EXITED');
  }
  return {
    async start(value, signal) {
      input = value;
      check(
        process.platform === 'darwin' &&
          process.arch === 'arm64' &&
          input.databaseUrl,
        'm1-disposable-pg-required',
      );
      const source = await realpath(repository);
      const home = await realpath(homedir());
      check(
        dirname(source) === join(home, 'allrice40-worktrees'),
        'm1-dedicated-worktree-required',
      );
      await resolveServiceBuildSource(source, input.sha);
      const database = new URL(input.databaseUrl);
      check(
        database.protocol === 'postgres:' &&
          database.hostname === '127.0.0.1' &&
          database.pathname === '/bench42_' + input.runId,
        'm1-disposable-pg-required',
      );
      const template = await readIsolatedTemplate(personVmTemplate, home);
      const root = join(input.root, 'allrice');
      // The Worker points every writable location at the new disposable root.
      await mkdir(root, { mode: 0o700 });
      for (const name of [
        'storage',
        'executions',
        'runtime',
        'platform',
        'disks',
        'keys',
      ])
        await mkdir(join(root, name), { mode: 0o700 });
      const webPort = await freePort();
      const workerPort = await freePort();
      check(webPort !== workerPort, 'm1-port-collision');
      origin = 'http://localhost:' + webPort;
      const workerOrigin = 'http://127.0.0.1:' + workerPort;
      // MSB includes the full VM UUID and a 24-character hash in its
      // AF_UNIX pathname. The Darwin path budget requires a short alias root.
      socketRoot = await mkdtemp('/tmp/b4');
      const n = template.native;
      config = {
        version: 1,
        native: {
          binary: n.binary,
          libkrunfw: n.libkrunfw,
          agentd: n.agentd,
          artifactChecksums: n.artifactChecksums,
          image: n.image,
          readonlyDshDirectory: n.readonlyDshDirectory,
          readonlyCommandMemoryDirectory: n.readonlyCommandMemoryDirectory,
          rootDiskGiB: n.rootDiskGiB,
          socketRoot,
          publicImageCache: n.publicImageCache,
          readonlyDshRuntimeDisk: n.readonlyDshRuntimeDisk,
          accountLaunch: n.accountLaunch,
          jobCleanupTimeoutMs: n.jobCleanupTimeoutMs,
        },
        disk: {
          root: join(root, 'disks'),
          keyRoot: join(root, 'keys'),
          capacityGiB: template.disk.capacityGiB,
          preprovision: { enabled: false },
        },
        memory: template.memory,
        web: {
          cliPath: template.web.cliPath,
          publicOrigin: origin,
          startupTimeoutMs: template.web.startupTimeoutMs,
          nativeMemoryEnabled: template.web.nativeMemoryEnabled,
        },
        egress: {
          listenAddress: '127.0.0.1',
          guestGatewayAddress: template.egress.guestGatewayAddress,
        },
        lifecycle: template.lifecycle,
      };
      const configPath = join(root, 'person-vm-host.json');
      await writeFile(configPath, JSON.stringify(config), {
        flag: 'wx',
        mode: 0o600,
      });
      await writeFile(
        join(root, 'platform/.credentials.yaml'),
        JSON.stringify(syntheticCodexCredentials()),
        { mode: 0o600 },
      );
      const isolated = await cleanEnv(root);
      const packageEnv = {
        ...isolated,
        COREPACK_HOME: join(home, '.cache/node/corepack'),
        COREPACK_ENABLE_NETWORK: '0',
      };
      checkout = await mkdtemp(join(dirname(source), 'b42-'));
      await writeFile(
        join(input.evidence, 'allrice-workspace.json'),
        JSON.stringify({ checkout, socketRoot }) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
      await exec(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          'worktree',
          'add',
          '--detach',
          checkout,
          input.sha,
        ],
        {
          cwd: source,
          env: isolated,
          timeout: 60_000,
        },
      );
      registered = true;
      await resolveServiceBuildSource(checkout, input.sha);
      const build = (name, args, timeout) =>
        stage(name, () =>
          buildStep(name, 'pnpm', args, {
            cwd: checkout,
            env: packageEnv,
            root: input.evidence,
            signal,
            timeout,
          }),
        );
      await build(
        'm1-dependencies',
        [
          'install',
          '--offline',
          '--frozen-lockfile',
          '--store-dir',
          join(home, 'Library/pnpm/store'),
        ],
        180_000,
      );
      await build(
        'm1-build',
        [
          '-r',
          '--workspace-concurrency=1',
          '--filter',
          '@allrice/web...',
          '--filter',
          '@allrice/worker...',
          '--if-present',
          'run',
          'build',
        ],
        600_000,
      );
      const guest = await stage('m1-guest-attestation', () =>
        verifiedGuest(checkout, n, signal),
      );
      runtime = {
        checkout,
        guest,
        ...(await runtimeIdentity(checkout, 'apps/worker', guest.dshVersion)),
      };
      const readerOwner = randomUUID();
      env = {
        ...packageEnv,
        DATABASE_URL: input.databaseUrl,
        NODE_ENV: 'production',
        ALLRICE_ENV: 'dev',
        ALLRICE_RELEASE_SHA: input.sha,
        ALLRICE_LOCAL_PORTAL: 'unified',
        ALLRICE_PORTAL_AUTH_ENABLED: '1',
        ALLRICE_PLATFORM_ADMIN_EMAILS:
          'qa-bench-maintenance-' + input.runId + '@example.invalid',
        ALLRICE_PORTAL_SECURE_COOKIE: '0',
        ALLRICE_PORTAL_SESSION_SECRET: randomBytes(32).toString('hex'),
        ALLRICE_STORAGE_SIGNING_SECRET: randomBytes(32).toString('hex'),
        ALLRICE_WEB_PORT: String(webPort),
        ALLRICE_WORKER_PORT: String(workerPort),
        ALLRICE_ACCOUNT_PG_READER_OWNER: readerOwner,
        ALLRICE_ACCOUNT_PG_READER_WORKERS: readerOwner,
        ALLRICE_WORKER_HOST: '127.0.0.1',
        ALLRICE_WORKER_INTERNAL_URL: workerOrigin,
        ALLRICE_PUBLIC_URL: origin,
        ALLRICE_ADMIN_PUBLIC_URL: origin,
        ALLRICE_TECHNICAL_WEB_HEALTH_URL: origin + '/api/health/ready',
        ALLRICE_TECHNICAL_WORKER_HEALTH_URL: workerOrigin + '/health/ready',
        ALLRICE_STORAGE_ROOT: join(root, 'storage'),
        ALLRICE_EXECUTION_ROOT: join(root, 'executions'),
        ALLRICE_DSH_RUNTIME_ROOT: join(root, 'runtime'),
        ALLRICE_DSH_PLATFORM_HOME: join(root, 'platform'),
        ALLRICE_DSH_CORDIS_CONFIG: join(
          checkout,
          'apps/worker/dsh/allrice-restricted.cordis.yml',
        ),
        ALLRICE_DSH_MODEL_PROVIDER: 'openai-codex',
        ALLRICE_DSH_CODEX_MODEL: 'gpt-6.2-sol',
        ALLRICE_DSH_CODEX_REASONING_EFFORT: 'high',
        ALLRICE_DEV_MAINTENANCE_ENABLED: '0',
        ALLRICE_CLOUD_RUNNER_ENABLED: '0',
        ALLRICE_CLOUD_MCP_ENABLED: '0',
      };
      // The build-identity tool locates the canonical worktree below the operator's
      // home. Its subprocess never receives service/PG credentials.
      const captureLog = join(input.evidence, 'm1-captures.jsonl');
      await writeFile(captureLog, '', { mode: 0o600, flag: 'wx' });
      const buildEnv = {
        ...isolated,
        HOME: home,
        ALLRICE_BENCH_CAPTURE_LOG: captureLog,
      };
      let seal;
      try {
        seal = await buildStep(
          'm1-seal',
          process.execPath,
          [
            '--import',
            fixture('m1-seal-observer.mjs'),
            'scripts/dev-release/prepare-identity.mjs',
            '--root=' + checkout,
            '--release-sha=' + input.sha,
            '--person-vm-config=' + configPath,
          ],
          {
            cwd: checkout,
            env: buildEnv,
            root: input.evidence,
            seal: true,
            timeout: 360_000,
            signal,
          },
        );
      } catch (error) {
        sealIncomplete = error.interrupted === true;
        throw new BenchError('m1-seal');
      } finally {
        const interrupted = sealIncomplete;
        sealIncomplete = true;
        for (const line of (await readFile(captureLog, 'utf8'))
          .split('\n')
          .filter(Boolean)) {
          const { path } = JSON.parse(line);
          check(
            /^\/tmp\/dw[a-zA-Z0-9]{6}$/u.test(path),
            'm1-capture-root-evidence',
          );
          const found = await lstat(path).catch((failure) => {
            if (failure.code === 'ENOENT') return undefined;
            throw failure;
          });
          if (found) captureRecovery.push(path);
        }
        sealIncomplete = interrupted || captureRecovery.length > 0;
      }
      check(!sealIncomplete, 'm1-seal-release-unconfirmed');
      const identity = JSON.parse(seal.trim().split('\n').at(-1));
      check(
        identity.sourceSha === input.sha &&
          /^sha256:[a-f0-9]{64}$/u.test(identity.nativeArtifactId),
        'm1-build-seal-mismatch',
      );
      env.ALLRICE_DSH_NATIVE_ARTIFACT_ID = identity.nativeArtifactId;
      await stage('m1-db-prepare', () =>
        buildStep('m1-db-prepare', 'pnpm', ['db:prepare'], {
          cwd: checkout,
          env,
          root,
          timeout: 180_000,
          signal,
        }),
      );
      account = JSON.parse(
        (await stage('m1-db-seed', () => db('seed', signal))).stdout,
      );
      const wire = await input.wire('allrice', {
        ...runtime,
        serviceOrigins: [origin, 'http://127.0.0.1:' + webPort, workerOrigin],
      });
      const startServices = async (active) => {
        worker = await launch(
          process.execPath,
          [fixture('m1-worker-entry.mjs')],
          {
            cwd: checkout,
            env: { ...env, ...wire, ALLRICE_BENCH_WATCHDOG: '1' },
            logPath: join(root, 'worker.log'),
            traceIpc: true,
          },
        );
        const watchdogScope = globalThis.AbortSignal.any([
          active,
          globalThis.AbortSignal.timeout(15_000),
        ]);
        watchdog = await launch(
          process.execPath,
          [
            '--import',
            'tsx',
            fixture('m1-owner.mjs'),
            '--stall-watchdog',
            String(worker.pid),
            input.root,
            input.evidence,
            input.runId,
          ],
          {
            cwd: checkout,
            env: { ...isolated, DATABASE_URL: input.databaseUrl },
            logPath: join(input.evidence, 'stall-watchdog.log'),
            processGroup: true,
            traceIpc: true,
          },
        );
        await stage('m1-watchdog-ready', async () => {
          while (watchdog.alive()) {
            watchdogScope.throwIfAborted();
            const records = await readFile(
              join(input.evidence, 'stall-watchdog.jsonl'),
              'utf8',
            ).catch((error) => {
              if (error.code !== 'ENOENT') throw error;
            });
            if (records?.includes('\n')) {
              const proof = JSON.parse(records.split('\n', 1)[0]);
              check(
                proof.stage === 'watchdog.ready' &&
                  proof.runId === input.runId &&
                  proof.workerPid === worker.pid &&
                  proof.watchdogPid === watchdog.pid &&
                  Number.isFinite(proof.firstHeartbeatMonoMs),
                'm1-watchdog-heartbeat-unconfirmed',
              );
              return;
            }
            await delay(50, undefined, { signal: watchdogScope });
          }
          throw Error('BENCH_M1_WATCHDOG_EXITED');
        });
        web = await launch(
          process.execPath,
          [
            '--import',
            join(checkout, 'scripts/bench-42-speed/provider-wire.mjs'),
            '--import',
            join(checkout, 'scripts/bench-42-speed/web-publication-trace.mjs'),
            join(checkout, 'apps/web/server.mjs'),
            '--hostname',
            '127.0.0.1',
            '--port',
            String(webPort),
          ],
          {
            cwd: join(checkout, 'apps/web'),
            env: {
              ...env,
              ...wire,
              ALLRICE_BENCH_PUBLICATION_LOG: join(
                input.evidence,
                'trace-web.jsonl',
              ),
            },
            logPath: join(root, 'web.log'),
          },
        );
        await stage('m1-services-ready', () =>
          Promise.all([
            ready(
              workerOrigin + '/health/ready',
              worker,
              active,
              (body) => body.personVmRecovery?.state === 'host-ready',
            ),
            ready(origin + '/api/health/ready', web, active, () => true),
          ]),
        );
        workerReady = true;
      };
      await startServices(signal);
    },
    runtime() {
      check(runtime && web?.alive() && worker?.alive(), 'm1-owner-not-ready');
      return runtime;
    },
    async target(engine) {
      check(
        engine === 'allrice' && account && web?.alive() && worker?.alive(),
        'm1-owner-not-ready',
      );
      return {
        origin,
        runId: input.runId,
        personId: account.personId,
        async open(page, signal) {
          const startedAt = performance.now();
          signal.throwIfAborted();
          await page.context().addCookies([
            {
              name: 'allrice_session',
              value: account.login.token,
              url: origin,
              httpOnly: true,
              sameSite: 'Lax',
              expires: Math.floor(Date.parse(account.login.expiresAt) / 1000),
            },
          ]);
          const health = await page.goto(origin + '/api/health/ready', {
            waitUntil: 'domcontentloaded',
          });
          check(
            health?.ok() && new URL(page.url()).origin === origin,
            'm1-login-origin-unavailable',
          );
          const verified = await page
            .evaluate(
              async ({ organizationId, workspaceId, personId }) => {
                const response = await fetch('/api/v1/auth/session', {
                  redirect: 'error',
                  credentials: 'same-origin',
                  signal: globalThis.AbortSignal.timeout(15_000),
                  headers: {
                    'x-allrice-organization-id': organizationId,
                    'x-allrice-workspace-id': workspaceId,
                    'x-allrice-expected-viewer-id': personId,
                  },
                });
                if (!response.ok) return false;
                const { context } = await response.json();
                return (
                  context?.actor?.id === personId &&
                  context.organizationId === organizationId &&
                  context.workspaceId === workspaceId
                );
              },
              {
                organizationId: account.organizationId,
                workspaceId: account.workspaceId,
                personId: account.personId,
              },
            )
            .catch(() => false);
          check(verified, 'm1-synthetic-login-unconfirmed');
          signal.throwIfAborted();
          const entry = await page.goto(origin + '/', {
            waitUntil: 'domcontentloaded',
          });
          check(
            entry?.ok() && new URL(page.url()).origin === origin,
            'm1-workbench-entry-unavailable',
          );
          // Give account preparation its own bounded window before the
          // editor wait. Page priming can still be copying the sealed image
          // when the first navigation has committed.
          const timeout = accountPreparationWaitMs(
            performance.now() - startedAt,
          );
          if (!timeout) return;
          try {
            await page.waitForURL(
              (url) =>
                url.origin === origin &&
                url.pathname === '/' &&
                (url.searchParams.get('mode') === 'draft' ||
                  url.searchParams.has('threadId')) &&
                !url.searchParams.has('prepare') &&
                !url.searchParams.has('openError'),
              { waitUntil: 'commit', timeout },
            );
          } catch (error) {
            signal.throwIfAborted();
            if (failureCode(error) !== 'timeout') throw error;
          }
        },
      };
    },
    async flushWire(signal) {
      check(worker?.alive(), 'm1-worker-wire-barrier-unavailable');
      await worker.traceBarrier(randomUUID(), signal);
    },
    async collectGuestTrace(signal) {
      const ids = JSON.parse((await db('owned-identities', signal)).stdout);
      check(ids.length === 1, 'm1-guest-trace-identity-unconfirmed');
      const guest = await ownedGuest(config, ids[0], signal);
      check(
        guest && (await guest.inspect()) === 'running',
        'm1-guest-trace-not-ready',
      );
      return (
        // Frames, reference fetches and turn reads share the Guest journal.
        (
          await guest.run(
            ['exec', guest.name, '--', 'cat', guestTracePath(input.runId)],
            64 * 1024 * 1024,
          )
        ).stdout
      );
    },
    async restart(signal, observe) {
      const { readMicrosandboxJobInspection, readMicrosandboxJobExit } =
        await import(
          pathToFileURL(
            join(checkout, 'packages/person-vm/dist/microsandbox-bootstrap.js'),
          ).href
        );
      const current = async (active) =>
        JSON.parse((await db('owned-job', active)).stdout);
      const validJob = (row) =>
        row &&
        /^[\w-]{1,160}$/u.test(row.jobId) &&
        /^[0-9a-f-]{36}$/u.test(row.vmId) &&
        /^[0-9a-f-]{36}$/u.test(row.generation);
      const before = await restartStep(
        observe,
        'old-job',
        async () => {
          const job = await current(signal);
          check(validJob(job), 'm1-restart-job-unconfirmed');
          return job;
        },
        (job) => job,
      );
      const guest = await restartStep(
        observe,
        'old-guest-inspect',
        async () => {
          const owned = await ownedGuest(config, before.vmId, signal);
          check(
            owned && (await owned.inspect()) === 'running',
            'm1-restart-guest-unconfirmed',
          );
          return owned;
        },
      );
      const inspect = async (target, jobId) =>
        readMicrosandboxJobInspection(
          (
            await target.invoke(
              'inspect',
              target.name,
              '--job',
              jobId,
              '--format',
              'json',
            )
          ).stdout,
          jobId,
        );
      const jobEvidence = ({ pid, runtimeBootId }) => ({ pid, runtimeBootId });
      const old = await restartStep(
        observe,
        'old-job-inspect',
        async () => {
          const job = await inspect(guest, before.jobId);
          check(job.state === 'running', 'm1-restart-job-unconfirmed');
          return job;
        },
        jobEvidence,
      );
      // Retire only the isolated DSH process. The same VM and disk stay up.
      const started = performance.now();
      await restartStep(observe, 'kill', () =>
        guest.invoke('kill', guest.name, '--job', before.jobId),
      );
      const exit = await restartStep(
        observe,
        'wait-exit',
        async () => {
          const waited = await guest
            .invoke(
              'wait',
              guest.name,
              '--job',
              before.jobId,
              '--format',
              'json',
            )
            .catch((error) => {
              if (typeof error.code === 'number' && error.stdout)
                return { stdout: error.stdout };
              throw error;
            });
          const exit = readMicrosandboxJobExit(waited.stdout);
          check(!exit.timedOut, 'm1-restart-job-join-unconfirmed');
          return exit;
        },
        ({ exitCode }) => ({ exitCode }),
      );
      return async (active) => {
        const after = await restartStep(
          observe,
          'new-job',
          async () => {
            // Browser navigation can wake the workbench. Observe the PG
            // successor in parallel so browser failures cannot hide it.
            for (;;) {
              active.throwIfAborted();
              const row = await current(active);
              if (row) {
                check(
                  validJob(row) && row.vmId === before.vmId,
                  'm1-restart-guest-unconfirmed',
                );
                if (
                  row.jobId !== before.jobId &&
                  row.generation !== before.generation
                )
                  return row;
              }
              await delay(750, undefined, { signal: active });
            }
          },
          (job) => job,
        );
        const replacement = await restartStep(
          observe,
          'new-job-inspect',
          async () => {
            const retained = await ownedGuest(config, after.vmId, active);
            check(retained, 'm1-restart-guest-unconfirmed');
            const job = await inspect(retained, after.jobId);
            await observe('new-job-boot', 'end', jobEvidence(job));
            check(
              job.state === 'running' &&
                job.runtimeBootId === old.runtimeBootId,
              'm1-restart-successor-unconfirmed',
            );
            return job;
          },
          jobEvidence,
        );
        return {
          target: 'guest-dsh',
          stoppedJobId: before.jobId,
          startedJobId: after.jobId,
          stoppedGeneration: before.generation,
          startedGeneration: after.generation,
          vmId: after.vmId,
          runtimeBootId: replacement.runtimeBootId,
          stoppedPid: old.pid,
          startedPid: replacement.pid,
          exitCode: exit.exitCode,
          startedAtMs: started,
          backendElapsedMs: performance.now() - started,
        };
      };
    },
    get traceSealPid() {
      return traceSealPid;
    },
    async retireSchedules(tasks, signal) {
      check(
        workerReady &&
          worker?.alive() &&
          account &&
          tasks.length > 0 &&
          tasks.every(
            ({ session, receipt }) =>
              idPattern.test(session) &&
              /^schedule-[0-9a-f-]{36}$/u.test(receipt.id),
          ),
        'schedule-cleanup-scope-unconfirmed',
      );
      // The browser's publication can end after the last readback. Use the
      // isolated login to bind a fresh document to an independently read root.
      const origin = loopbackOrigin(env.ALLRICE_WORKER_INTERNAL_URL);
      const roots = JSON.parse(
        (await db('owned-schedule-roots', signal)).stdout,
      );
      const selected = tasks.map(({ session }) => {
        const matches = roots.filter(
          (root) =>
            root.session === session &&
            root.organizationId === account.organizationId &&
            root.workspaceId === account.workspaceId,
        );
        check(matches.length === 1, 'schedule-cleanup-root-unconfirmed');
        return matches[0];
      });
      const first = selected[0];
      check(
        selected.every(({ vmId }) => vmId === first.vmId),
        'schedule-cleanup-vm-unconfirmed',
      );
      async function post(path, body) {
        const response = await fetch(
          origin + '/internal/d-entry/account/' + path,
          {
            method: 'POST',
            redirect: 'error',
            signal: globalThis.AbortSignal.any([
              signal,
              globalThis.AbortSignal.timeout(15_000),
            ]),
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer ' + account.login.token,
            },
            body: JSON.stringify({
              organizationId: account.organizationId,
              ...body,
            }),
          },
        );
        check(
          response.ok,
          'schedule-cleanup-' + path + '-http-' + response.status,
        );
        return response.json();
      }
      const { vmId, accountId, initial } = await post('bootstrap', {
        selection: {
          workspaceId: account.workspaceId,
          employeeInstanceId: first.employeeInstanceId,
          threadId: first.threadId,
        },
      });
      check(
        vmId === first.vmId &&
          /^[0-9a-f-]{36}$/u.test(accountId) &&
          initial?.workspaceId === first.workspaceId &&
          initial?.threadId === first.threadId &&
          initial?.employeeInstanceId === first.employeeInstanceId,
        'schedule-cleanup-bootstrap-unconfirmed',
      );
      async function call(method, request) {
        const rpcId = randomUUID();
        const reply = await post('rpc', {
          workspaceId: account.workspaceId,
          accountId,
          endpoint: method,
          envelope: JSON.stringify({
            type: 'client-request',
            method,
            rpcId,
            payload: { args: { request } },
          }),
        });
        check(
          reply?.type === 'server-response' &&
            reply.rpcId === rpcId &&
            reply.result?.ok === true,
          'schedule-cleanup-rpc-unconfirmed',
        );
        return reply.result.value;
      }
      for (const { session: sessionId, receipt } of tasks) {
        const { id } = receipt;
        const list = await call('schedule/list', { sessionId });
        check(Array.isArray(list), 'schedule-cleanup-readback-unconfirmed');
        const matches = list.filter((task) => task?.id === id);
        if (matches.length === 0) continue;
        // DSH list is scoped by the request. Its records omit sessionId.
        verifyScheduleList(matches, sessionId, receipt);
        const removed = await call('schedule/delete', { sessionId, id });
        check(
          removed?.id === id && removed.deleted === true,
          'schedule-cleanup-rpc-unconfirmed',
        );
        const after = await call('schedule/list', { sessionId });
        check(
          Array.isArray(after) && after.every((task) => task?.id !== id),
          'schedule-cleanup-readback-unconfirmed',
        );
      }
    },
    async close(signal) {
      let workerStop;
      let watchdogStop;
      try {
        try {
          await web?.close();
        } finally {
          try {
            if (watchdog) {
              let boundaryFailure;
              try {
                // Confirm that the observer survived through the end of the
                // measurement, and give an in-flight capture time to drain.
                await watchdog.traceBarrier(
                  randomUUID(),
                  globalThis.AbortSignal.any([
                    signal,
                    globalThis.AbortSignal.timeout(15_000),
                  ]),
                );
              } catch (error) {
                boundaryFailure = failureCode(error);
              }
              watchdogStop = {
                ...(await watchdog.close(10_000)),
                boundaryFailure,
              };
            }
          } finally {
            if (worker) {
              let traceSeal = 'not-ready';
              try {
                // Measure and the restart observations have ended. Seal the
                // trace before SIGTERM, which the product may defer on purpose.
                if (workerReady && worker.signal('SIGUSR2')) {
                  const active = globalThis.AbortSignal.any([
                    signal,
                    globalThis.AbortSignal.timeout(10_000),
                  ]);
                  const path = join(input.root, 'worker-trace-receipt.json');
                  while (worker.alive()) {
                    active.throwIfAborted();
                    const ready = await readFile(path, 'utf8').catch(
                      (error) => {
                        if (error.code === 'ENOENT') return undefined;
                        throw error;
                      },
                    );
                    if (ready) {
                      const receipt = JSON.parse(ready);
                      check(
                        fixtureTraceSealed(receipt, input.runId, worker.pid),
                        'm1-worker-trace-seal-unconfirmed',
                      );
                      traceSeal = 'sealed';
                      traceSealPid = worker.pid;
                      break;
                    }
                    await delay(50, undefined, { signal: active });
                  }
                }
              } catch (error) {
                traceSeal = failureCode(error);
              } finally {
                const requestedMonoMs = monoMs();
                let drain;
                let exited;
                if (workerReady) {
                  ({ exited, drain } = await drainOwnedWorker(signal));
                } else {
                  // A partial boot may still own resources. Request the
                  // production graceful check and retain recovery on refusal.
                  worker.signal('SIGTERM');
                  exited = await worker.wait(signal);
                  check(
                    exited.code === 0 && !exited.signal,
                    'm1-worker-startup-exit-unconfirmed',
                  );
                }
                workerStop = {
                  pid: worker.pid,
                  requestedMonoMs,
                  traceSeal,
                  exitCode: exited.code,
                  exitSignal: exited.signal,
                  drain,
                };
              }
            }
          }
        }
        if (account) {
          const ids = JSON.parse(
            (await db('release-identities', signal)).stdout,
          );
          for (const id of ids) await retireGuest(config, id, signal);
        }
        if (worker) {
          const { stdout } = await exec(
            '/usr/bin/hdiutil',
            ['info', '-plist'],
            { signal, timeout: 10_000 },
          );
          check(
            !stdout.includes(config.disk.root),
            'm1-guest-release-unconfirmed',
          );
        }
        if (socketRoot) await rm(socketRoot, { recursive: true, force: true });
        check(!sealIncomplete, 'm1-seal-release-unconfirmed');
        if (registered) {
          await exec('git', ['worktree', 'remove', '--force', checkout], {
            cwd: repository,
            signal,
            timeout: 60_000,
          });
        } else if (checkout) {
          check(
            !(await readdir(checkout)).length,
            'm1-worktree-release-unconfirmed',
          );
          await rm(checkout, { recursive: true });
        }
      } catch (error) {
        await writeFile(
          join(input.evidence, 'allrice-recovery.json'),
          JSON.stringify({
            checkout,
            socketRoot,
            captureRecovery,
            workerPid: worker?.pid,
            failure: failureCode(error),
          }) + '\n',
          { mode: 0o600, flag: 'wx' },
        );
        throw error;
      }
      if (workerStop) {
        const original = join(input.root, shutdownTraceFile);
        try {
          const raw = await readFile(original, 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
          if (raw !== undefined)
            await writeFile(join(input.evidence, shutdownTraceFile), raw, {
              flag: 'wx',
              mode: 0o600,
            });
          workerStop.shutdownProbe = shutdownProbeSummary(
            raw,
            input.runId,
            workerStop.pid,
            workerStop.requestedMonoMs,
          );
        } catch (error) {
          workerStop.shutdownProbe = {
            state: 'archive-error',
            error: failureCode(error),
            original,
          };
        }
        await writeFile(
          join(input.evidence, 'm1-worker-stop.json'),
          JSON.stringify(workerStop) + '\n',
          { flag: 'wx', mode: 0o600 },
        );
      }
      if (watchdogStop) {
        await writeFile(
          join(input.evidence, 'm1-watchdog-stop.json'),
          JSON.stringify({ pid: watchdog.pid, ...watchdogStop }) + '\n',
          { flag: 'wx', mode: 0o600 },
        );
        check(
          watchdogStop.code === 0 && !watchdogStop.boundaryFailure,
          'm1-watchdog-stop-unconfirmed',
        );
      }
      // The runner preserves scratch evidence on a failed owner close. All
      // process and disk handles above have already been released.
      check(
        workerStop?.shutdownProbe?.state !== 'archive-error',
        'm1-shutdown-probe-unarchived',
      );
      return {
        runId: input.runId,
        released: true,
      };
    },
  };
}

if (
  process.argv[1] === fileURLToPath(import.meta.url) &&
  process.argv[2] === '--stall-watchdog'
) {
  const [, , , pid, root, evidence, runId] = process.argv;
  await watchWorker({ workerPid: Number(pid), root, evidence, runId });
}
