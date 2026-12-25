import { describe, expect, it, vi } from 'vitest';
import { luksXfsDiskPlatform } from './encrypted-disk-platform.ts';
import { parseLinuxProcessStat } from './linux-process-proof.ts';
import { createPersonVmStorageProvider } from './storage-provider.ts';

describe('Linux storage platform', () => {
  it('limits privileged operations to the installation helper and passes the key on stdin', async () => {
    const run = vi.fn(async (command) =>
      command.args.at(-1) === 'inventory' ? '[]' : '',
    );
    const disk = luksXfsDiskPlatform('/accounts', run);
    const signal = new AbortController().signal;
    const image = '/accounts/warm/abc.luks.img';
    const point = '/accounts/mounts/abc';
    const key = Buffer.concat([Buffer.alloc(96, 0x61), Buffer.from([0])]);
    await disk.attach(image, point, false, key, signal);
    expect(run).toHaveBeenCalledExactlyOnceWith({
      executable: '/usr/bin/sudo',
      args: [
        '-n',
        '--',
        '/usr/local/libexec/allrice-storage-linux',
        'mount-readonly',
        image,
        point,
      ],
      env: { HOME: '/accounts', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      signal,
      input: key.subarray(0, -1),
    });
    await disk.detach(image, point, signal);
    expect(run.mock.calls[1]?.[0].args.slice(-3)).toEqual([
      'unmount',
      image,
      point,
    ]);
    await disk.detachResidue?.(image, point, signal);
    expect(run.mock.calls[2]?.[0].args.slice(-3)).toEqual([
      'unmount-residue',
      image,
      point,
    ]);
    expect(await disk.images(signal)).toEqual([]);
  });

  it('chooses paths from provider metadata and rejects mismatched stock', () => {
    const vmId = '81fc5180-5e26-46ba-bbc5-c567ac372ce9';
    const disk = { vmId, tier: 'cold' as const };
    const options = { root: '/accounts', keyRoot: '/keys', capacityGiB: 24 };
    expect(
      createPersonVmStorageProvider(options).maintenance.describe(disk).path,
    ).toBe('/accounts/cold/' + vmId + '.sparseimage');
    expect(
      createPersonVmStorageProvider({
        ...options,
        platform: 'linux-luks-xfs',
      }).maintenance.describe(disk).path,
    ).toBe('/accounts/cold/' + vmId + '.luks.img');
    expect(() =>
      createPersonVmStorageProvider({
        ...options,
        platform: 'linux-luks-xfs',
        preprovision: { enabled: true, platform: 'macos' },
      }),
    ).toThrow('PROVIDER_FAILED');
  });

  it('extracts boot-relative process identity across closing parentheses in comm', () => {
    const fields = ['S', '2', ...Array(17).fill('0'), '342112'];
    expect(
      parseLinuxProcessStat('183 (node) name) ' + fields.join(' '), 183),
    ).toEqual({ state: 'S', parent: 2, start: '342112' });
    expect(() => parseLinuxProcessStat('184 (node) S 2', 183)).toThrow();
  });
});
