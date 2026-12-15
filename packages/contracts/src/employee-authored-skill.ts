import { z } from 'zod';
import {
  TimestampSchema,
  UuidSchema,
  ToolObjectIdSchema,
  ToolChecksumSchema,
} from './common.ts';
import {
  PersonalSkillCardSchema,
  PersonalSkillItemSchema,
  PersonalSkillResourcePathSchema,
  personalSkillLimits,
} from './personal-skills.ts';

export const employeeSkillAuthorRef = 'workspace.skill.author';
export const employeeSkillAuthorTool =
  'mcp__allrice__vocational_author_personal_skill';
export const employeeSkillCreatorName = 'skill-creator';
export function accountVocationalToolRefs(skill: {
  name: string;
  requiredToolRefs: readonly string[];
}) {
  return skill.name === employeeSkillCreatorName
    ? [...skill.requiredToolRefs, employeeSkillAuthorRef]
    : skill.requiredToolRefs;
}

export const EmployeeSkillAuthorArgumentsSchema = z.strictObject({
  operation: z.enum(['create', 'update', 'read_resource']),
  skillMd: z.string().min(1).max(personalSkillLimits.sourceBytes).nullish(),
  /** The account-owned Skill target issued by the library, when known. */
  installationId: ToolObjectIdSchema.nullish(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(240),
        content: z.string().max(personalSkillLimits.resourceBytes),
      }),
    )
    .max(personalSkillLimits.packageResources)
    .nullish(),
  changeSummary: z.string().trim().min(1).max(500).nullish(),
  skillName: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
    .nullish(),
  resourcePath: PersonalSkillResourcePathSchema.nullish(),
  resourcePin: ToolChecksumSchema.nullish(),
  offset: z
    .int()
    .nonnegative()
    .max(personalSkillLimits.resourceBytes)
    .nullish(),
});

export const EmployeeSkillAuthorResultSchema = z.strictObject({
  kind: z.literal('allrice-employee-skill-draft-v1'),
  draftId: UuidSchema,
});

export const EmployeeAuthoredSkillConfirmSchema = z.strictObject({
  enabledEmployeeIds: z
    .array(UuidSchema)
    .max(personalSkillLimits.retainedInstallations)
    .refine((ids) => new Set(ids).size === ids.length),
});

export const EmployeeAuthoredSkillPreviewSchema = z.strictObject({
  id: UuidSchema,
  callId: z.string().min(1).max(256),
  operation: z.enum(['install', 'update']),
  name: z.string(),
  description: z.string(),
  card: PersonalSkillCardSchema.required({
    title: true,
    version: true,
    examples: true,
  }),
  employeeName: z.string(),
  expiresAt: TimestampSchema,
  changeSummary: z.string().optional(),
  previousVersion: z.string().optional(),
  attachmentCount: z.int().nonnegative(),
  otherWorkspaceBindings: z
    .array(
      z.strictObject({
        id: UuidSchema,
        workspaceLabel: z.string(),
        employeeLabel: z.string(),
      }),
    )
    .optional(),
  status: z.enum(['pending', 'installed', 'upgraded', 'expired']),
  employees: z.array(
    z.strictObject({
      id: UuidSchema,
      name: z.string(),
      enabled: z.boolean(),
    }),
  ),
  receipt: z
    .strictObject({
      installationId: UuidSchema,
      versionId: UuidSchema,
      revision: z.int().positive(),
    })
    .optional(),
});

export type EmployeeAuthoredSkillPreview = z.infer<
  typeof EmployeeAuthoredSkillPreviewSchema
>;
export type EmployeeAuthoredSkillCard = z.infer<typeof PersonalSkillCardSchema>;
export const EmployeeAuthoredSkillConfirmResultSchema = z.strictObject({
  status: z.enum(['installed', 'upgraded']),
  skill: PersonalSkillItemSchema,
});
