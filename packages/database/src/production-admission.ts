import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { deploymentProfile } from '@allrice/contracts/deployment';

/** The deployment owner atomically publishes one release's admission. Any
 * other generation or an unreadable control record stays closed. */
export function productionAdmissionOpen(env = process.env) {
  if (deploymentProfile(env) === 'dev') return true;
  try {
    const path = env.ALLRICE_OPS_ADMISSION_FILE;
    if (
      !path ||
      !env.ALLRICE_RELEASE_SHA ||
      !env.ALLRICE_RELEASE_MANIFEST_DIGEST
    )
      return false;
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 4096 || (info.mode & 0o022) !== 0)
        return false;
      const gate = JSON.parse(readFileSync(fd, 'utf8'));
      return (
        gate.state === 'open' &&
        gate.sourceSha === env.ALLRICE_RELEASE_SHA &&
        gate.manifestDigest === env.ALLRICE_RELEASE_MANIFEST_DIGEST
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
