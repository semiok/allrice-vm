import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, win32 } from 'node:path';
import process from 'node:process';

// Same Sans 2.004 release as the materials reference volume.
const serviceFonts = {
  'NotoSansCJKsc-Regular.otf':
    '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b',
  LICENSE: '6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2',
};

/** Explicit service-owned roots disable Kit's optional Office AppData discovery.
 * Kit still owns font inventory, matching, caching and conversion. */
export async function officePreviewFontDirectories(
  platform = process.platform,
) {
  const configured = process.env.ALLRICE_OFFICE_PREVIEW_FONT_DIRECTORY;
  const pinned: string[] = [];
  if (configured) {
    if (!isAbsolute(configured))
      throw Error('Office preview font directory must be absolute');
    await Promise.all(
      Object.entries(serviceFonts).map(async ([name, expected]) => {
        const bytes = await readFile(join(configured, name));
        if (createHash('sha256').update(bytes).digest('hex') !== expected)
          throw Error(`Office preview font asset failed verification: ${name}`);
      }),
    );
    pinned.push(configured);
  }
  if (platform === 'darwin') {
    const assets = '/System/Library/AssetsV2';
    const names = await readdir(assets).catch(
      (error: NodeJS.ErrnoException) => {
        if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code ?? '')) return [];
        throw error;
      },
    );
    return [
      ...pinned,
      '/System/Library/Fonts',
      '/Library/Fonts',
      ...names
        .filter((name) => /^com_apple_MobileAsset_Font\d*$/.test(name))
        .sort()
        .map((name) => join(assets, name)),
    ];
  }
  if (platform === 'win32')
    return [
      ...pinned,
      win32.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'Fonts'),
    ];
  // Includes the pinned Noto CJK and DejaVu copied into the Linux images.
  return [...pinned, '/usr/local/share/fonts', '/usr/share/fonts'];
}

/** The configured roots are service-owned. Stamp their installed fonts once
 * per process so a restart after a font update cannot reuse the old PDF. */
export async function officePreviewFontKey(directories: readonly string[]) {
  const inventory = await Promise.all(
    directories.map(async (root) => {
      const entries = await readdir(root, {
        withFileTypes: true,
        recursive: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const fonts = entries.filter((entry) =>
        /\.(?:ttf|otf|ttc|otc|dfont)$/i.test(entry.name),
      );
      const files = await Promise.all(
        fonts.map(async (file) => {
          const path = join(file.parentPath, file.name);
          const info = await stat(path);
          return JSON.stringify([
            relative(root, path),
            info.size,
            info.mtimeMs,
            // The two Linux images copy the same pinned font files into
            // separate layers. Compare their archive timestamps across images.
            ...(process.platform === 'linux' ? [] : [info.ctimeMs]),
          ]);
        }),
      );
      return [root, files.sort()];
    }),
  );
  return JSON.stringify(inventory);
}
