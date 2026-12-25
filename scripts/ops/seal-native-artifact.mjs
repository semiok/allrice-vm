import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  measureDshNativeArtifact,
  nativeArtifactPath,
} from '../../apps/worker/dist/harness/dsh-native-artifact.js';

const [sha, tree] = process.argv.slice(2);
if ([sha, tree].some((value) => !/^[a-f0-9]{40}$/.test(value)))
  throw Error('RELEASE_BUNDLE_DSH_NATIVE_SOURCE');
const root = fileURLToPath(new URL('../../', import.meta.url));
const artifact = await measureDshNativeArtifact(root, undefined, {
  schemaVersion: 2,
});
const output = join(root, nativeArtifactPath);
await mkdir(dirname(output), { recursive: true });
await writeFile(
  output,
  JSON.stringify({ ...artifact, source: { sha, tree } }) + '\n',
  { flag: 'wx', mode: 0o644 },
);
