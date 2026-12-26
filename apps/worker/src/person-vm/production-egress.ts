import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  realpath,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PersonVmLaunchMemoryMiBSchema } from '@allrice/contracts';
import {
  EgressError,
  type EgressProvisioner,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  PersonVmError,
  type PersonVmBinding,
  type PersonVmRuntimePort,
} from '@allrice/person-vm';
import { createVmMemoryGuestPlan } from '@allrice/vm-memory/guest-plan';
import { z } from 'zod';
import { assertExclusiveGatewayListener } from './production-upgrade-fence.js';
import type { readVerifiedProductionPersonVmInputs } from './production-artifacts.js';

type Loaded = Awaited<ReturnType<typeof readVerifiedProductionPersonVmInputs>>;
type Entry = {
  key: string;
  binding: PersonVmBinding;
  abort: AbortController;
  pending: Set<Promise<unknown>>;
  path: string;
  created: boolean;
  identity?: Stats;
  directoryIdentity?: Stats;
  contents: Buffer;
  ready: boolean;
  retirement?: Promise<void>;
};
const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const keyOf = (b: PersonVmBinding) =>
  JSON.stringify([
    b.vmId,
    b.personId,
    b.organizationId,
    b.instanceId,
    b.leaseEpoch,
  ]);
const code = (error: unknown, value: string) =>
  error instanceof Error && 'code' in error && error.code === value;
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const unavailable = () => new EgressError('UNAVAILABLE');
const accessSchema = z.object({
  access: z.object({
    origin: z.string(),
    capability: z.string(),
    publicProxyUrl: z.string().optional(),
  }),
});
async function finish<T>(
  file: FileHandle,
  signal: AbortSignal,
  work: () => Promise<T>,
) {
  const result = await work().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  const cleanup = await file.close().then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  if ('error' in result || signal.aborted || cleanup) {
    const errors = [
      ...('error' in result ? [result.error] : []),
      ...(signal.aborted &&
      (!('error' in result) || !Object.is(result.error, signal.reason))
        ? [signal.reason]
        : []),
      ...(cleanup ? [cleanup.error] : []),
    ];
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'EGRESS_FILE_FAILED');
  }
  return result.value;
}

/** Private config staging and public guest-plan consumption, not route authority or an installed Host. */
export function createProductionEgressInstallation(
  loaded: Loaded,
  lifetime: AbortSignal,
  launchMemoryMiB?: (organizationId: string) => number,
) {
  const config = loaded.configuration.egress;
  if (!config) throw unavailable();
  const closed = new AbortController(),
    pending = new Set<Promise<unknown>>(),
    entries = new Map<string, Entry>();
  let closing: Promise<void> | undefined;
  function check(signal: AbortSignal) {
    lifetime.throwIfAborted();
    closed.signal.throwIfAborted();
    signal.throwIfAborted();
  }
  function own<T>(
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
    entry?: Entry,
  ) {
    const active = createLinkedAbortSignal([
      signal,
      lifetime,
      closed.signal,
      ...(entry ? [entry.abort.signal] : []),
    ]);
    const task = Promise.resolve()
      .then(() => work(active.signal))
      .finally(active.dispose);
    pending.add(task);
    entry?.pending.add(task);
    const done = () => {
      pending.delete(task);
      entry?.pending.delete(task);
    };
    void task.then(done, done);
    return task;
  }
  async function erase(entry: Entry) {
    if (entry.created) {
      if (!entry.identity || !entry.directoryIdentity) throw unavailable();
      const directory = await lstat(dirname(entry.path));
      if (!directory.isDirectory() || !same(directory, entry.directoryIdentity))
        throw unavailable();
      const stat = await lstat(entry.path).catch((error) => {
        if (!code(error, 'ENOENT')) throw error;
      });
      if (stat) {
        if (!same(stat, entry.identity) || !stat.isFile()) throw unavailable();
        await unlink(entry.path);
      }
    }
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
  }
  function retire(entry: Entry) {
    entry.ready = false;
    entry.abort.abort(unavailable());
    if (entry.retirement) return entry.retirement;
    const retirement = (async () => {
      await Promise.allSettled([...entry.pending]);
      await erase(entry);
    })();
    entry.retirement = retirement;
    void retirement.catch(() => {
      if (entry.retirement === retirement) entry.retirement = undefined;
    });
    return retirement;
  }
  const provisioner: EgressProvisioner = {
    async endpoint(_vmId, ports, signal) {
      check(signal);
      if (
        ports.length > 1 ||
        ports.some(
          (port) => !Number.isInteger(port) || port < 1 || port > 65535,
        )
      )
        throw new EgressError('POLICY_INVALID');
      const port = ports[0] ?? 0;
      const host = config.guestGatewayAddress.includes(':')
        ? `[${config.guestGatewayAddress}]`
        : config.guestGatewayAddress;
      return {
        host: config.listenAddress,
        port,
        guestOrigin: new URL(`http://${host}:${port}`).origin,
      };
    },
    async install(binding, mount, access, signal) {
      check(signal);
      const key = keyOf(binding);
      if (entries.has(key)) throw unavailable();
      const entry: Entry = {
        key,
        binding: Object.freeze({ ...binding }),
        abort: new AbortController(),
        pending: new Set(),
        path: '',
        created: false,
        ready: false,
        contents: Buffer.from(
          JSON.stringify({
            binding,
            release: loaded.applicationBuild,
            access: { ...access },
          }) + '\n',
        ),
      };
      entries.set(key, entry);
      return own(
        signal,
        async (signal) => {
          try {
            signal.throwIfAborted();
            if (!(await lstat(mount)).isDirectory()) throw unavailable();
            const directory = join(await realpath(mount), '.allrice-egress');
            await mkdir(directory, { mode: 0o700 }).catch((error) => {
              if (!code(error, 'EEXIST')) throw error;
            });
            const stat = await lstat(directory);
            if (
              !stat.isDirectory() ||
              stat.uid !== process.getuid?.() ||
              (stat.mode & 0o777) !== 0o700 ||
              (await realpath(directory)) !== directory
            )
              throw unavailable();
            signal.throwIfAborted();
            entry.path = join(directory, `${hash(key)}.json`);
            entry.directoryIdentity = stat;
            const file = await open(
              entry.path,
              constants.O_WRONLY |
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_NOFOLLOW,
              0o600,
            );
            entry.created = true;
            await finish(file, signal, async () => {
              entry.identity = await file.stat();
              if (
                !entry.identity.isFile() ||
                entry.identity.uid !== process.getuid?.() ||
                (entry.identity.mode & 0o777) !== 0o600
              )
                throw unavailable();
              await file.writeFile(entry.contents);
            });
            signal.throwIfAborted();
            entry.ready = true;
          } catch (error) {
            try {
              await erase(entry);
            } catch (cleanup) {
              throw new AggregateError(
                [error, cleanup],
                'EGRESS_INSTALL_FAILED',
              );
            }
            throw error;
          }
        },
        entry,
      );
    },
    async readRetained(binding, mount, origin, signal) {
      const key = keyOf(binding);
      check(signal);
      if (!(await lstat(mount)).isDirectory()) throw unavailable();
      const directory = join(await realpath(mount), '.allrice-egress');
      const path = join(directory, hash(key) + '.json');
      const directoryIdentity = await lstat(directory);
      if (
        !directoryIdentity.isDirectory() ||
        directoryIdentity.uid !== process.getuid?.() ||
        (directoryIdentity.mode & 0o7777) !== 0o700 ||
        (await realpath(directory)) !== directory
      )
        throw unavailable();

      const read = async (signal: AbortSignal) => {
        check(signal);
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        return finish(file, signal, async () => {
          const identity = await file.stat();
          if (
            !identity.isFile() ||
            identity.uid !== process.getuid?.() ||
            identity.nlink !== 1 ||
            (identity.mode & 0o7777) !== 0o600 ||
            identity.size > 4096 ||
            !same(directoryIdentity, await lstat(directory)) ||
            !same(identity, await lstat(path))
          )
            throw unavailable();
          const contents = Buffer.alloc(4097);
          const { bytesRead } = await file.read(
            contents,
            0,
            contents.length,
            0,
          );
          const after = await file.stat();
          if (
            bytesRead !== identity.size ||
            after.size !== identity.size ||
            after.ctimeMs !== identity.ctimeMs ||
            !same(directoryIdentity, await lstat(directory)) ||
            !same(identity, await lstat(path))
          )
            throw unavailable();
          return { identity, contents: contents.subarray(0, bytesRead) };
        });
      };
      const first = await read(signal);
      let stored: unknown;
      try {
        stored = JSON.parse(first.contents.toString('utf8'));
      } catch {
        throw unavailable();
      }
      const parsed = accessSchema
        .extend({
          binding: z.unknown(),
          release: z.strictObject({
            sourceSha: z.string().regex(/^[0-9a-f]{40}$/),
            sourceTree: z.string().regex(/^[0-9a-f]{40}$/),
            manifestDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
          }),
        })
        .safeParse(stored);
      if (!parsed.success || !isDeepStrictEqual(parsed.data.binding, binding))
        throw unavailable();
      const { access } = parsed.data;
      if (
        access.origin !== origin ||
        !/^[A-Za-z0-9_-]{43}$/.test(access.capability)
      )
        throw unavailable();
      if (access.publicProxyUrl !== undefined) {
        const proxy = URL.parse(access.publicProxyUrl);
        if (
          !proxy ||
          proxy.origin !== origin ||
          proxy.username !== 'vm-proxy' ||
          !/^[A-Za-z0-9_-]{43}$/.test(proxy.password) ||
          proxy.pathname !== '/' ||
          proxy.search ||
          proxy.hash
        )
          throw unavailable();
      }
      if (!isDeepStrictEqual(parsed.data.release, loaded.applicationBuild))
        throw new PersonVmError('UPGRADE_OPEN_REQUIRED');
      const entry: Entry = {
        key,
        binding,
        abort: new AbortController(),
        pending: new Set(),
        path,
        directoryIdentity,
        identity: first.identity,
        contents: first.contents,
        created: true,
        ready: true,
      };
      return {
        access,
        async claim(active) {
          const address = new URL(access.origin);
          await assertExclusiveGatewayListener(
            Number(address.port || 80),
            active,
          );
          const actual = await read(active);
          if (
            entries.has(key) ||
            !same(actual.identity, first.identity) ||
            !actual.contents.equals(first.contents)
          )
            throw unavailable();
          check(active);
          entries.set(key, entry);
        },
        abandon() {
          if (entries.get(key) === entry) entries.delete(key);
        },
      };
    },
    async remove(binding, signal) {
      const entry = entries.get(keyOf(binding));
      if (!entry) return;
      const task = retire(entry);
      pending.add(task);
      try {
        await task;
      } finally {
        pending.delete(task);
      }
      signal.throwIfAborted();
    },
  };
  async function readInstalledAccess(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    check(signal);
    const entry = entries.get(keyOf(binding));
    if (!entry?.ready) throw unavailable();
    return own(
      signal,
      async (signal) => {
        signal.throwIfAborted();
        const file = await open(
          entry.path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const contents = await finish(file, signal, async () => {
          const stat = await file.stat();
          if (
            !entry.identity ||
            !stat.isFile() ||
            !same(stat, entry.identity) ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o777) !== 0o600 ||
            stat.size !== entry.contents.length
          )
            throw unavailable();
          return file.readFile();
        });
        if (
          !contents.equals(entry.contents) ||
          hash(contents) !== hash(entry.contents)
        )
          throw unavailable();
        const access = accessSchema.parse(
          JSON.parse(contents.toString('utf8')),
        ).access;
        const url = new URL(access.origin);
        if (
          url.origin !== access.origin ||
          url.protocol !== 'http:' ||
          !/^[A-Za-z0-9_-]+$/.test(access.capability)
        )
          throw unavailable();
        if (access.publicProxyUrl !== undefined) {
          const proxy = URL.parse(access.publicProxyUrl);
          if (
            !proxy ||
            proxy.origin !== access.origin ||
            proxy.username !== 'vm-proxy' ||
            !/^[A-Za-z0-9_-]{43}$/.test(proxy.password) ||
            proxy.pathname !== '/' ||
            proxy.search ||
            proxy.hash
          )
            throw unavailable();
        }
        signal.throwIfAborted();
        if (!entry.ready || entries.get(entry.key) !== entry)
          throw unavailable();
        return access;
      },
      entry,
    );
  }
  async function readAccess(binding: PersonVmBinding, signal: AbortSignal) {
    const { origin, capability } = await readInstalledAccess(binding, signal);
    return { origin, capability };
  }
  function guestAccessFiles(
    binding: PersonVmBinding,
    access: GuestEgressAccess,
  ) {
    const url = new URL(access.origin);
    const directory = posix.join(
      loaded.configuration.memory.persistentDirectory,
      '.allrice-egress',
      hash(keyOf(binding)),
    );
    const hostname = url.hostname.startsWith('[')
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const contentsByName: Record<string, string> = access.publicProxyUrl
      ? {
          'public-proxy.conf': `${access.publicProxyUrl}\n${url.hostname}\n`,
          // The managed routes use a separate bearer from the proxy.
          'managed-access.sha256': hash(access.capability) + '\n',
        }
      : {
          npmrc: `registry=${access.origin}/npm/\n//${url.host}/:_authToken=${access.capability}\n`,
          netrc: `machine ${hostname} login egress password ${access.capability}\n`,
          'pip.conf': `[global]\nindex-url=${access.origin}/python/simple/\ntrusted-host=${hostname}\n`,
        };
    const files = Object.entries(contentsByName).map(([name, contents]) => ({
      path: posix.join(directory, name),
      contents,
      mode: 0o600,
    }));
    return { directory, files };
  }
  function retainedGuestAccessProof(
    binding: PersonVmBinding,
    access: GuestEgressAccess,
  ) {
    return guestAccessFiles(binding, access).files.map(
      ({ path, contents }) => ({
        path,
        digest: hash(contents),
      }),
    );
  }
  const memoryGuestPlan: PersonVmRuntimePort['memoryGuestPlan'] = async (
    binding,
    signal,
  ) => {
    const access = await readInstalledAccess(binding, signal);
    const entry = entries.get(keyOf(binding));
    if (!entry?.ready) throw unavailable();
    return own(
      signal,
      async (signal) => {
        const memory = loaded.configuration.memory;
        const baselinePhysicalBytes = loaded.platform.memoryMiB * 1024 ** 2;
        let platformPhysicalBytes = baselinePhysicalBytes;
        if (launchMemoryMiB) {
          if (memory.policy.physicalBytes !== baselinePhysicalBytes)
            throw unavailable();
          const resolved = PersonVmLaunchMemoryMiBSchema.safeParse(
            launchMemoryMiB(binding.organizationId),
          );
          if (!resolved.success) throw unavailable();
          platformPhysicalBytes = resolved.data * 1024 ** 2;
        }
        const plan = await createVmMemoryGuestPlan({
          ...memory,
          ...(loaded.configuration.native.namespaceAgentd
            ? {
                namespaceMemory: true,
                policy: {
                  ...memory.policy,
                  physicalBytes: platformPhysicalBytes,
                  dshOomScoreAdj: Math.max(0, memory.policy.dshOomScoreAdj),
                },
              }
            : launchMemoryMiB && {
                policy: {
                  ...memory.policy,
                  physicalBytes: platformPhysicalBytes,
                },
              }),
          platformPhysicalBytes,
          dshCommandMemory:
            loaded.configuration.native.readonlyCommandMemoryDirectory,
        });
        const { directory, files } = guestAccessFiles(binding, access);
        const env: Record<string, string> = access.publicProxyUrl
          ? {
              ALLRICE_PUBLIC_PROXY_CONFIG: posix.join(
                directory,
                'public-proxy.conf',
              ),
            }
          : {
              npm_config_userconfig: posix.join(directory, 'npmrc'),
              NETRC: posix.join(directory, 'netrc'),
              PIP_CONFIG_FILE: posix.join(directory, 'pip.conf'),
            };
        if (
          files.some((file) =>
            plan.files.some((old) => old.path === file.path),
          ) ||
          Object.entries(env).some(
            ([key, value]) => key in plan.env && plan.env[key] !== value,
          )
        )
          throw unavailable();
        signal.throwIfAborted();
        if (!entry.ready || entries.get(entry.key) !== entry)
          throw unavailable();
        return {
          ...plan,
          files: [...plan.files, ...files],
          env: { ...plan.env, ...env },
        };
      },
      entry,
    );
  };
  function close() {
    closed.abort(unavailable());
    if (closing) return closing;
    const closeTask = (async () => {
      await Promise.allSettled([...pending]);
      const results = await Promise.allSettled(
        [...entries.values()].map(retire),
      );
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, 'EGRESS_CLEANUP_INCOMPLETE');
    })();
    closing = closeTask;
    void closeTask.catch(() => {
      if (closing === closeTask) closing = undefined;
    });
    return closeTask;
  }
  return Object.freeze({
    provisioner,
    memoryGuestPlan,
    readAccess,
    retainedGuestAccessProof,
    close,
  });
}
