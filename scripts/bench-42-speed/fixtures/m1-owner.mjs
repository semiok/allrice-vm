import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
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
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { BenchError, check, failureCode } from '../contracts.ts';
import { syntheticCodexCredentials } from '../native-dsh.ts';
import { repository, restartStep } from '../owner.ts';
import { runtimeIdentity } from '../runtime-identity.ts';
import { cleanEnv, exec, freePort, launch } from '../sandbox.ts';
import { fixtureTraceSealed } from '../trace-writer.mjs';
import { resolveServiceBuildSource } from '../../dev-release/prepare-identity-root.mjs';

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
    origin,
    config,
    socketRoot,
    checkout,
    runtime,
    workerReady = false,
    registered = false,
    sealIncomplete = false;
  const captureRecovery = [];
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
        env: { ...env, ALLRICE_BENCH_LOGIN: account?.login.token },
      },
    );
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
      env = {
        ...packageEnv,
        DATABASE_URL: input.databaseUrl,
        NODE_ENV: 'production',
        ALLRICE_ENV: 'dev',
        ALLRICE_RELEASE_SHA: input.sha,
        ALLRICE_LOCAL_PORTAL: 'unified',
        ALLRICE_PORTAL_AUTH_ENABLED: '1',
        ALLRICE_PORTAL_SECURE_COOKIE: '0',
        ALLRICE_PORTAL_SESSION_SECRET: randomBytes(32).toString('hex'),
        ALLRICE_STORAGE_SIGNING_SECRET: randomBytes(32).toString('hex'),
        ALLRICE_WEB_PORT: String(webPort),
        ALLRICE_WORKER_PORT: String(workerPort),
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
            env: { ...env, ...wire },
            logPath: join(root, 'worker.log'),
            traceIpc: true,
          },
        );
        web = await launch(
          process.execPath,
          [
            '--import',
            join(checkout, 'scripts/bench-42-speed/provider-wire.mjs'),
            join(checkout, 'apps/web/server.mjs'),
            '--hostname',
            '127.0.0.1',
            '--port',
            String(webPort),
          ],
          {
            cwd: join(checkout, 'apps/web'),
            env: { ...env, ...wire },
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
          const entry = await page.goto(origin + '/chatflow/4.0', {
            waitUntil: 'domcontentloaded',
          });
          check(
            entry?.ok() && new URL(page.url()).origin === origin,
            'm1-workbench-entry-unavailable',
          );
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
        // Even the maximum matrix fits here (up to four short marks per call).
        (
          await guest.run(
            [
              'exec',
              guest.name,
              '--',
              'cat',
              '/tmp/allrice-b42-' + input.runId + '.jsonl',
            ],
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
    async close(signal) {
      let workerStop;
      try {
        try {
          await web?.close();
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
                  const ready = await readFile(path, 'utf8').catch((error) => {
                    if (error.code === 'ENOENT') return undefined;
                    throw error;
                  });
                  if (ready) {
                    const receipt = JSON.parse(ready);
                    check(
                      fixtureTraceSealed(receipt, input.runId, worker.pid),
                      'm1-worker-trace-seal-unconfirmed',
                    );
                    traceSeal = 'sealed';
                    break;
                  }
                  await delay(50, undefined, { signal: active });
                }
              }
            } catch (error) {
              traceSeal = failureCode(error);
            } finally {
              const exited = await worker.close(75_000);
              workerStop = {
                pid: worker.pid,
                traceSeal,
                exitCode: exited.code,
                exitSignal: exited.signal,
              };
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
          JSON.stringify({ checkout, socketRoot, captureRecovery }) + '\n',
          { mode: 0o600, flag: 'wx' },
        );
        throw error;
      }
      if (workerStop)
        await writeFile(
          join(input.evidence, 'm1-worker-stop.json'),
          JSON.stringify(workerStop) + '\n',
          { flag: 'wx', mode: 0o600 },
        );
      return {
        runId: input.runId,
        released: true,
        traceSealPid:
          workerStop?.traceSeal === 'sealed' ? workerStop.pid : undefined,
      };
    },
  };
}
