import { UuidSchema } from '@allrice/contracts';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  PersonVmAccountAttestationFailed,
  type PersonVmBinding,
} from './contract.ts';
import { readWebUpgrade } from './web-endpoints.ts';

export function personVmSandboxName(vmId: string, webUpgrade = false) {
  return 'allrice-' + vmId + (webUpgrade ? '-web' : '');
}

// Microsandbox v0.7.16 chooses the managed flat root through this journal.
// Only the single ordinary raw disk created by the production provider is
// eligible here. A different layout or unresolved rollover needs its own proof.
type LegacyFlatRoot = {
  schema?: unknown;
  volume_id?: unknown;
  layout?: unknown;
  device_id?: unknown;
  published_generation?: unknown;
  layers?: {
    layer_id?: unknown;
    path?: unknown;
    format?: unknown;
    integrity_root?: unknown;
  }[];
};

/** Read only the owned legacy sandbox's flat filesystem on the caller's
 * verified offline mount. The journal does not authorize arbitrary paths. */
export async function inspectRetainedRootDisk(
  mount: string,
  allowedMounts: readonly string[],
  scope: Pick<PersonVmBinding, 'vmId' | 'personId' | 'organizationId'>,
  signal: AbortSignal,
  optional = false,
) {
  signal.throwIfAborted();
  const native = join(mount, 'microsandbox');
  if ((await realpath(native)) !== native)
    throw new PersonVmAccountAttestationFailed();
  const upgrade = await readWebUpgrade(native, scope);
  if (upgrade === 'pending') throw new PersonVmAccountAttestationFailed();
  const sandbox = personVmSandboxName(
    UuidSchema.parse(scope.vmId),
    upgrade === 'complete',
  );
  const relative = join('microsandbox', 'sandboxes', sandbox);
  const root = join(mount, relative, 'rootfs.raw');
  const statePath = join(mount, relative, 'root-disk.json');
  if ((await realpath(dirname(statePath))) !== dirname(statePath))
    throw new PersonVmAccountAttestationFailed();
  const fd = await open(
    statePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === 'ENOENT') return;
    throw error;
  });
  if (!fd) return;
  try {
    const [state, raw, volume] = await Promise.all([
      fd.stat(),
      lstat(root),
      lstat(mount),
    ]);
    const owner = process.getuid?.();
    if (
      owner === undefined ||
      [state, raw].some(
        (file) =>
          !file.isFile() ||
          file.uid !== owner ||
          file.dev !== volume.dev ||
          file.nlink !== 1 ||
          (file.mode & 0o022) !== 0,
      ) ||
      (state.mode & 0o7777) !== 0o600 ||
      state.size > 64 * 1024
    )
      throw new PersonVmAccountAttestationFailed();
    const bytes = await fd.readFile({ signal });
    if (
      bytes.length !== state.size ||
      (await realpath(root)) !== root ||
      (await realpath(statePath)) !== statePath
    )
      throw new PersonVmAccountAttestationFailed();
    const value: LegacyFlatRoot | null = JSON.parse(bytes.toString());
    const layer =
      Array.isArray(value?.layers) && value.layers.length === 1
        ? value.layers[0]
        : null;
    if (
      !value ||
      Object.keys(value).length !== 6 ||
      value.schema !== 'microsandbox.runtime-root-disk/1' ||
      typeof value.volume_id !== 'string' ||
      !/^vol_[a-f0-9]{32}$/.test(value.volume_id) ||
      value.layout !== 'flat-root' ||
      value.device_id !== 'vda' ||
      typeof value.published_generation !== 'number' ||
      !Number.isSafeInteger(value.published_generation) ||
      value.published_generation < 0 ||
      !layer ||
      Object.keys(layer).length !== 4 ||
      typeof layer.layer_id !== 'string' ||
      !/^layer_[a-f0-9]{32}$/.test(layer.layer_id) ||
      layer.format !== 'raw' ||
      layer.integrity_root !== null ||
      !allowedMounts.some(
        (originalMount) =>
          layer.path === join(originalMount, relative, 'rootfs.raw'),
      )
    )
      throw new PersonVmAccountAttestationFailed();
    return { root, statePath, bytes, value, layer, relative };
  } finally {
    await fd.close();
  }
}

export async function readRetainedLegacyPersonVmRootDisk(
  mount: string,
  originalMount: string,
  scope: Pick<PersonVmBinding, 'vmId' | 'personId' | 'organizationId'>,
  signal: AbortSignal,
) {
  const state = await inspectRetainedRootDisk(
    mount,
    [originalMount],
    scope,
    signal,
  );
  if (!state) throw new PersonVmAccountAttestationFailed();
  return state.root;
}
