import {
  REFERENCE_UPLOAD_MAX_BYTES,
  referenceImagePolicy,
  supportsEmployeeFileMentionText,
  type StorageObject,
  type WorkbenchFile,
} from '@allrice/contracts';
import { referenceArchivePolicy } from '@allrice/file-archives';
import { isIndexableReferenceSource } from './reference-fulltext.ts';

/** Formats that captureWorkbenchFileReference + background reference processing
 * can truthfully turn into a ready, referenceable snapshot. */
export function isQuotableReferenceSource(
  file: Pick<StorageObject, 'mediaType' | 'sizeBytes'>,
): boolean {
  if (
    !Number.isFinite(file.sizeBytes) ||
    file.sizeBytes <= 0 ||
    file.sizeBytes > REFERENCE_UPLOAD_MAX_BYTES
  ) {
    return false;
  }
  if (isIndexableReferenceSource(file)) return true;
  if (
    (file.mediaType === 'image/png' || file.mediaType === 'image/jpeg') &&
    file.sizeBytes <= referenceImagePolicy.maximumBytes
  ) {
    return true;
  }
  if (
    file.mediaType === 'application/zip' &&
    file.sizeBytes <= referenceArchivePolicy.maximumBytes
  ) {
    return true;
  }
  return false;
}

export type QuotableWorkbenchFileInput = Pick<
  WorkbenchFile,
  'mediaType' | 'sizeBytes' | 'checksum' | 'reference'
>;

/** Single shared projection for quotableFileIds across 4.0 panels and legacy
 * workbench file listings. Capture and send still verify live ACLs and bytes. */
export function isWorkbenchFileQuotable(
  file: QuotableWorkbenchFileInput,
  options?: { mention?: boolean },
): boolean {
  if (options?.mention) {
    return (
      supportsEmployeeFileMentionText(file) ||
      (file.mediaType === 'application/zip' &&
        Number.isFinite(file.sizeBytes) &&
        file.sizeBytes >= 0 &&
        file.sizeBytes <= referenceArchivePolicy.maximumBytes)
    );
  }
  if (file.reference?.companyTemplate) return true;
  const current =
    file.reference?.checksum === file.checksum ? file.reference : null;
  if (current?.status === 'archived') return false;
  if (current?.processing === 'ready') return true;
  if (
    current &&
    ['unsupported', 'failed', 'uploading'].includes(current.processing)
  ) {
    return false;
  }
  return isQuotableReferenceSource(file);
}

export function quotableWorkbenchFileIds(
  files: readonly (QuotableWorkbenchFileInput & { objectId: string })[],
  options?: { mention?: boolean },
): string[] {
  return files
    .filter((file) => isWorkbenchFileQuotable(file, options))
    .map((file) => file.objectId);
}
