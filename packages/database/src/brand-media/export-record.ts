import { z } from 'zod';
import {
  BrandMediaExportReceiptSchema,
  BrandMediaFileSchema,
  BrandMediaImagesSchema,
  BrandMediaReferencesSchema,
} from '@allrice/contracts';

export const BrandMediaExportFrozenSourcesSchema = z
  .object({
    body: BrandMediaFileSchema,
    images: BrandMediaImagesSchema,
    references: BrandMediaReferencesSchema,
    topicReferences: BrandMediaReferencesSchema,
  })
  .strict();

export type BrandMediaExportFrozenSources = z.infer<
  typeof BrandMediaExportFrozenSourcesSchema
>;

export const BrandMediaExportStoredRecordSchema = z
  .object({
    receipt: BrandMediaExportReceiptSchema,
    frozenSources: BrandMediaExportFrozenSourcesSchema,
  })
  .strict();

export type BrandMediaExportStoredRecord = z.infer<
  typeof BrandMediaExportStoredRecordSchema
>;

export interface BrandMediaExportDeliverableCandidate {
  id: string;
  object_id: string;
  series_id: string;
  session_id: string;
  file_name: string;
  format: string;
  media_type: string;
  size_bytes: number | string;
  checksum: string;
}

/** Verify a stored BrandMedia export receipt strictly matches the exact
 * deliverable version and immutable storage object metadata. */
export function isCommittedBrandMediaExportDeliverable(
  rawRecord: unknown,
  candidate: BrandMediaExportDeliverableCandidate,
): boolean {
  const parsed = BrandMediaExportStoredRecordSchema.safeParse(rawRecord);
  if (!parsed.success) return false;
  const { receipt } = parsed.data;
  if (receipt.sessionId.toLowerCase() !== candidate.session_id.toLowerCase()) {
    return false;
  }
  const sizeBytes = Number(candidate.size_bytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return false;
  const entries = [
    { item: receipt.deliverable, allowedRoles: ['article'] as const },
    ...receipt.images.map((item) => ({
      item,
      allowedRoles: ['cover', 'image'] as const,
    })),
  ];
  return entries.some(
    ({ item, allowedRoles }) =>
      (allowedRoles as readonly string[]).includes(item.role) &&
      item.versionId.toLowerCase() === candidate.id.toLowerCase() &&
      item.objectId.toLowerCase() === candidate.object_id.toLowerCase() &&
      item.seriesId.toLowerCase() === candidate.series_id.toLowerCase() &&
      item.checksum === candidate.checksum &&
      item.sizeBytes === sizeBytes &&
      item.mediaType === candidate.media_type &&
      item.format === candidate.format &&
      item.fileName === candidate.file_name,
  );
}
