import { extname } from 'node:path';
import type { StorageObject, StoragePort } from '@allrice/contracts';
import { readArtifactBytes } from '@allrice/database';
import { scheduleOfficePreview } from '@allrice/office-runtime/preview';

/** Only publication owners call this, after the immutable file is committed. */
export function warmPublishedOfficePreview(
  fileName: string | undefined,
  object: StorageObject,
  storage: StoragePort,
) {
  if (!fileName) return;
  const format = extname(fileName).slice(1).toLowerCase();
  const { id, checksum, sizeBytes } = object;
  if (
    !checksum ||
    (format !== 'doc' &&
      format !== 'docx' &&
      format !== 'ppt' &&
      format !== 'pptx')
  )
    return;
  scheduleOfficePreview({
    objectId: id,
    checksum,
    sizeBytes,
    format,
    read: async (signal, maximum) => {
      signal.throwIfAborted();
      // The existing reader bounds the storage read to ten seconds and
      // verifies the committed checksum before DSH can accept the bytes.
      const bytes = await readArtifactBytes(storage, object, maximum);
      signal.throwIfAborted();
      return bytes;
    },
  });
}
