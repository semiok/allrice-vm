import { z } from 'zod';
import { UuidSchema } from './common.ts';
import { ChecksumSchema } from './runs.ts';
import { referenceImagePolicy } from './reference-image.ts';

export const maximumEmployeeFileMentionPdfPage = 10_000;

export const EmployeeFileMentionPinSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('material'),
      sourceId: UuidSchema,
      revisionId: UuidSchema,
      revision: z.number().int().positive(),
      digest: ChecksumSchema.optional(),
      checksum: ChecksumSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('deliverable'),
      objectId: UuidSchema,
      checksum: ChecksumSchema,
    })
    .strict(),
]);
export type EmployeeFileMentionPin = z.infer<
  typeof EmployeeFileMentionPinSchema
>;

/** Only a locator. The ModelCallBinding supplies the identity and current
 * authorization. There is no bearer grant, original text or storage key. */
export const EmployeeFileMentionSchema = z
  .object({
    threadId: UuidSchema,
    label: z.string().min(1).max(160),
    pin: EmployeeFileMentionPinSchema,
    pdfPage: z
      .number()
      .int()
      .positive()
      .max(maximumEmployeeFileMentionPdfPage)
      .optional(),
    offset: z
      .number()
      .int()
      .nonnegative()
      .max(20 * 1024 * 1024)
      .optional(),
  })
  .strict();
export type EmployeeFileMention = z.infer<typeof EmployeeFileMentionSchema>;

export const employeeFileMentionPrefix = '[allrice-file:v1:';
export function encodeEmployeeFileMention(input: EmployeeFileMention) {
  return (
    employeeFileMentionPrefix +
    encodeURIComponent(JSON.stringify(EmployeeFileMentionSchema.parse(input))) +
    ']'
  );
}
export function decodeEmployeeFileMention(line: string) {
  if (!line.startsWith(employeeFileMentionPrefix)) return undefined;
  if (!line.endsWith(']') || line.length > 2_048)
    throw Error('Invalid employee file reference');
  return EmployeeFileMentionSchema.parse(
    JSON.parse(
      decodeURIComponent(line.slice(employeeFileMentionPrefix.length, -1)),
    ),
  );
}

/** Supported originals, independently of whether reference indexing has run.
 * The Worker still checks actual bytes and applies the native document limits. */
export function supportsEmployeeFileMentionText(file: {
  mediaType: string;
  sizeBytes: number;
}) {
  return (
    file.sizeBytes >= 0 &&
    file.sizeBytes <= 20 * 1024 * 1024 &&
    (file.mediaType.startsWith('text/') ||
      [
        'application/json',
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ].includes(file.mediaType))
  );
}

type MaterialOriginal = {
  mediaType: string;
  sizeBytes: number;
  readCapabilities?: { image: boolean; archive: boolean };
};

export function supportsEmployeeMaterialImage(file: MaterialOriginal) {
  return (
    file.sizeBytes > 0 &&
    file.sizeBytes <= referenceImagePolicy.maximumBytes &&
    // Publications made before WebP inspection have no image facts yet.
    // The Worker must still verify the actual container and decode it.
    (file.readCapabilities?.image === true || file.mediaType === 'image/webp')
  );
}

export function supportsEmployeeMaterialMention(file: MaterialOriginal) {
  return (
    supportsEmployeeMaterialImage(file) ||
    supportsEmployeeFileMentionText(file) ||
    file.readCapabilities?.archive === true
  );
}

export function supportsEmployeeMaterialVisual(file: MaterialOriginal) {
  return (
    supportsEmployeeMaterialImage(file) ||
    (file.mediaType === 'application/pdf' &&
      file.sizeBytes > 0 &&
      supportsEmployeeFileMentionText(file))
  );
}

export const employeeVisualMentionFailureCopy = {
  REFERENCE_VISUAL_MODEL_REQUIRED:
    '当前模型无法读取图片。请切换到支持视觉的模型，再发送这条引用。',
  REFERENCE_VISUAL_LIMIT:
    '本次引用超过视觉输入容量。请每次只引用一个文件或一页 PDF，或先缩小图片、拆分 PDF 后重新发布并引用。会话内容较多时可在新对话中引用。',
  REFERENCE_VISUAL_INVALID:
    '无法读取引用的图片或 PDF 页。请检查文件是否完整、PDF 页码是否有效，再重新引用。',
} as const;

export function employeeVisualMentionFailureText(
  code: string | null | undefined,
) {
  const key = code?.startsWith('DSH_') ? code.slice(4) : code;
  return key && Object.hasOwn(employeeVisualMentionFailureCopy, key)
    ? employeeVisualMentionFailureCopy[
        key as keyof typeof employeeVisualMentionFailureCopy
      ]
    : undefined;
}
