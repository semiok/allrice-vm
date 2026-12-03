import { z } from 'zod';
import { UuidSchema } from './common.ts';
import { ChecksumSchema } from './runs.ts';
import { SkillResourcePathSchema } from './skill-bundle.ts';
import { personalSkillLimits } from './personal-skills.ts';

const skillName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
  .max(64);
const detail = z.string().min(1).max(500);
const details = z.strictObject({
  whatItDoes: detail,
  howToUse: z.array(detail).length(3),
  exampleTasks: z.array(detail).length(3),
  workflowSteps: z
    .array(
      z.strictObject({
        text: detail,
        confirmation: z.enum(['required', 'if-unclear']).optional(),
      }),
    )
    .min(1)
    .max(12)
    .optional(),
});

const description = z.strictObject({
  id: UuidSchema,
  name: skillName,
  title: detail,
  shortDescription: detail,
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  tier: z.enum(['builtin', 'preinstalled', 'market']),
  details,
  category: detail,
  tags: z.array(detail).min(1).max(12),
});

export const OfficialSkillSourceSchema = description.extend({
  directory: z.string(),
  requiredToolRefs: z.array(z.string()).max(64),
  sourceChecksum: ChecksumSchema,
  contentChecksum: ChecksumSchema,
  resources: z
    .array(
      z.strictObject({
        path: SkillResourcePathSchema,
        bytes: z.int().nonnegative().max(personalSkillLimits.resourceBytes),
        checksum: ChecksumSchema,
      }),
    )
    .max(personalSkillLimits.packageResources),
});

export const OfficialSkillViewSchema = description.extend({
  state: z.enum(['builtin', 'installed', 'uninstalled']),
  revision: z.int().nonnegative(),
  enabledEmployeeIds: z.array(UuidSchema),
});

export const OfficialSkillWriteSchema = z
  .strictObject({
    source: z.literal('official'),
    installationId: UuidSchema,
    workspaceId: UuidSchema,
    requestId: UuidSchema,
    expectedRevision: z.int().nonnegative(),
    operation: z.enum(['install', 'uninstall', 'enable', 'disable']),
    instanceId: UuidSchema.optional(),
  })
  .refine(
    (value) =>
      (value.operation === 'enable' || value.operation === 'disable') ===
      !!value.instanceId,
  );

export type OfficialSkillSource = z.infer<typeof OfficialSkillSourceSchema>;
export type OfficialSkillView = z.infer<typeof OfficialSkillViewSchema>;
