import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS,
  readPlatformPersonVmConfiguration,
} from '@allrice/contracts';
import {
  MAX_SERVICE_BUILD_MANIFEST_BYTES,
  ServiceBuildManifestSchema,
  verifyServiceBuildIdentity,
} from '@allrice/database';
import { z } from 'zod';
import { verifyReadonlyCommandMemoryDirectory } from '@allrice/person-vm';
import {
  parseProductionHostConfiguration,
  readProductionHostConfiguration,
  type ProductionHostConfiguration,
} from './production-config.js';

export class ProductionPersonVmArtifactsUnavailable extends Error {
  constructor() {
    super('PERSON_VM_ARTIFACTS_UNAVAILABLE');
  }
}

/** The expected hashes must come from the existing verified service seal.
 * This reads actual artifact bytes; no artifact, provider or process is launched.
 * The trusted operator owns these installed files, as for the readonly publisher. */
export async function verifyProductionPersonVmExecutables(
  native: Pick<
    ProductionHostConfiguration['native'],
    'binary' | 'libkrunfw' | 'agentd' | 'artifactChecksums' | 'namespaceAgentd'
  >,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const artifacts = (['binary', 'libkrunfw', 'agentd'] as const).map(
    (name) => ({
      binary: native[name],
      checksum: native.artifactChecksums[name],
    }),
  );
  if (native.namespaceAgentd) artifacts.push(native.namespaceAgentd);
  for (const { binary, checksum: expected } of artifacts) {
    signal.throwIfAborted();
    try {
      const file = await open(
        binary,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let checksum: string;
      try {
        signal.throwIfAborted();
        const stat = await file.stat();
        signal.throwIfAborted();
        if (!stat.isFile()) throw new ProductionPersonVmArtifactsUnavailable();
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let size = 0;
        for (;;) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
          signal.throwIfAborted();
          if (!bytesRead) break;
          hash.update(buffer.subarray(0, bytesRead));
          size += bytesRead;
        }
        if (size !== stat.size)
          throw new ProductionPersonVmArtifactsUnavailable();
        checksum = 'sha256:' + hash.digest('hex');
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      if (checksum !== expected)
        throw new ProductionPersonVmArtifactsUnavailable();
    } catch {
      signal.throwIfAborted();
      throw new ProductionPersonVmArtifactsUnavailable();
    }
  }
}

export async function verifyProductionPersonVmHostArtifacts(
  native: ProductionHostConfiguration['native'],
  signal: AbortSignal,
) {
  await verifyProductionPersonVmExecutables(native, signal);
  try {
    await verifyReadonlyCommandMemoryDirectory(
      native.readonlyCommandMemoryDirectory,
      signal,
    );
  } catch {
    signal.throwIfAborted();
    throw new ProductionPersonVmArtifactsUnavailable();
  }
  signal.throwIfAborted();
}

export async function readVerifiedProductionPersonVmInputs(
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const loaded = await readProductionHostConfiguration(signal);
  await verifyProductionPersonVmHostArtifacts(
    loaded.configuration.native,
    signal,
  );
  return loaded;
}

/** Read only the previous release bound to the stopped deployment receipt. */
export async function readPreviousResignHost(
  release: { root: string; sourceSha: string },
  generation: string,
  signal: AbortSignal,
) {
  const root = await realpath(release.root);
  if (root !== release.root) throw Error('DSH_NATIVE_RESIGN_PREVIOUS_HOST');
  const invalid = () => Error('DSH_NATIVE_RESIGN_PREVIOUS_HOST');
  const build = await verifyServiceBuildIdentity({
    entrypoint: join(root, 'apps/worker/dist/index.js'),
    service: 'worker',
    mode: 'production',
    claimedSha: release.sourceSha,
  });
  if (!build) throw invalid();

  const read = async (relative: string, limit: number, privateFile = false) => {
    signal.throwIfAborted();
    const path = join(root, relative);
    if ((await realpath(path)) !== path) throw invalid();
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.size > limit ||
        (privateFile &&
          ((stat.mode & 0o7777) !== 0o600 ||
            stat.nlink !== 1 ||
            stat.uid !== process.getuid?.()))
      )
        throw invalid();
      const bytes = await file.readFile({ signal });
      if (bytes.length !== stat.size) throw invalid();
      return bytes;
    } finally {
      await file.close();
    }
  };
  const checksum = (bytes: Buffer | string) =>
    'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const { manifestDigest, ...manifest } = ServiceBuildManifestSchema.parse(
    JSON.parse(
      (
        await read(
          '.local/dev-build-identity.json',
          MAX_SERVICE_BUILD_MANIFEST_BYTES,
        )
      ).toString('utf8'),
    ),
  );
  if (
    checksum(JSON.stringify(manifest)) !== manifestDigest ||
    manifestDigest !== build.manifestDigest
  )
    throw invalid();

  const sealedInput = async (
    relative: string,
    scope: 'worker' | 'graph',
    privateFile = false,
  ) => {
    const expected = manifest.files.find(
      (entry) => entry.path === relative && entry.scope === scope,
    );
    if (!expected || expected.bytes > 1024 * 1024) throw invalid();
    const bytes = await read(relative, expected.bytes, privateFile);
    if (
      bytes.length !== expected.bytes ||
      checksum(bytes) !== expected.checksum
    )
      throw invalid();
    return bytes.toString('utf8');
  };
  const { installedGeneration, generations } = z
    .object({
      installedGeneration: z.string(),
      generations: z.array(
        z.object({ generation: z.string(), version: z.string().min(1) }),
      ),
    })
    .parse(
      JSON.parse(
        await sealedInput('apps/worker/dsh/distribution.json', 'graph'),
      ),
    );
  const installed = generations.filter(
    (entry) => entry.generation === generation,
  );
  if (installedGeneration !== generation || installed.length !== 1)
    throw invalid();
  const { employeePortSlots, ...configuration } = z
    .record(z.string(), z.unknown())
    .parse(
      JSON.parse(
        await sealedInput('.local/person-vm-host.json', 'worker', true),
      ),
    );
  const contract =
    /^export const NATIVE_JOURNAL_CONTRACT = \{ current: ([1-9][0-9]{0,8}), readsFrom: ([1-9][0-9]{0,8}) \};$/m.exec(
      await sealedInput(
        'packages/contracts/dist/native-journal-contract.js',
        'graph',
      ),
    );
  if (!contract) throw invalid();
  const slots = z
    .int()
    .min(1)
    .max(MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS)
    .safeParse(employeePortSlots);
  return {
    configuration: parseProductionHostConfiguration(
      configuration,
      slots.success
        ? slots.data
        : readPlatformPersonVmConfiguration().employeePortSlots,
    ).configuration,
    dshVersion: installed[0]!.version,
    journalContract: {
      current: Number(contract[1]),
      readsFrom: Number(contract[2]),
    },
  };
}
