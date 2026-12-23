import { EmployeeModuleBindingSchema } from './employee-modules.ts';
import { BrandMediaInvocationSchema } from './brand-media.ts';
import { brandMediaRelease } from './brand-media-module.ts';
import { brandMediaTools } from './brand-media-tools.ts';
import {
  EmployeeDocumentsSchema,
  EmployeePersonaPinSchema,
} from './employee-documents.ts';
import { EmployeePersonaFoundationSchema } from './employee-persona-foundation.ts';
import { SessionReferenceSnapshotsSchema } from './session-reference.ts';
import { ReferenceSelectionsSchema } from './reference-library.ts';
import { CompanyRunSnapshotSchema } from './company-assets.ts';
import { EmployeeRuntimeContentSchema } from './employee-content.ts';
import { BrandContentWorkflowInvocationSchema } from './brand-content-workflow.ts';
import { z } from 'zod';
import { PersonalSkillSnapshotSchema } from './personal-skills.ts';
import { NativePreferencesSnapshotSchema } from './user-preferences.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';
import {
  TaskSuggestionDisplaySchema,
  TaskSuggestionsSchema,
} from './task-suggestions.ts';

import {
  FrozenAgentSkillBindingSchema,
  FrozenKnowledgeBindingSchema,
  FrozenWorkflowBindingSchema,
} from './capabilities.ts';
import { TimestampSchema, UuidSchema } from './common.ts';
import { SessionModelSnapshotSchema } from './models.ts';
import { FrozenMcpToolSchema } from './mcp.ts';
import { LocalMcpSnapshotSchema } from './local-mcp.ts';
import { ChecksumSchema } from './runs.ts';
import { ManagedPythonPurposeSchema } from './runtime-v2/local-python.ts';
import { SandboxExecutionPolicySchema } from './runtime-v2/sandbox-execution.ts';
import { OfficeFirstDeliveryPolicySchema } from './office-quality.ts';
import { PromptImageAttachmentSchema } from './storage.ts';
import {
  CodexExecutionSnapshotSchema,
  DshNativeSkillSnapshotSchema,
  DshExecutionSnapshotSchema,
  HarnessExecutionSnapshotSchema,
  SkillCapabilitySchema,
} from './skills.ts';

export const LegacyEmployeeProviderSchema = z
  .object({
    provider: z.literal('basic'),
    authMode: z.literal('none'),
    model: z.literal('allrice/basic-assistant-v1'),
    reasoningEffort: z.literal('none'),
    sandbox: z.literal('none'),
  })
  .strict();

export const EmployeeProviderSnapshotSchema = z.union([
  CodexExecutionSnapshotSchema,
  DshExecutionSnapshotSchema,
  LegacyEmployeeProviderSchema,
]);

export const PartnerProfileSchema = z
  .object({
    role: z.string().trim().min(1).max(120),
    mission: z.string().trim().min(1).max(500),
    communicationStyle: z.enum(['concise', 'structured', 'exploratory']),
    outputLanguage: z.enum(['zh-CN', 'en-US']),
    proactivePolicy: z.enum(['suggest', 'ask', 'disabled']),
    approvalPolicy: z
      .enum(['confirm_side_effects', 'confirm_external', 'autonomous'])
      .default('confirm_side_effects'),
  })
  .strict();
export type PartnerProfile = z.infer<typeof PartnerProfileSchema>;

export const DefaultPartnerProfile: PartnerProfile = {
  role: '通用工作伙伴',
  mission: '理解目标、推进任务，并交付可继续协作的结果。',
  communicationStyle: 'structured',
  outputLanguage: 'zh-CN',
  proactivePolicy: 'suggest',
  approvalPolicy: 'confirm_side_effects',
};

export const EmployeeAppearanceSchema = z
  .object({
    avatarType: z.enum(['initials', 'emoji', 'image']).default('initials'),
    avatarValue: z.string().trim().min(1).max(500).default('R'),
    accentColor: EmployeeAccentColorSchema.optional(),
  })
  .strict();

export const EmployeeIdentitySchema = z
  .object({
    role: z.string().trim().min(1).max(120),
    mission: z.string().trim().min(1).max(500),
    workStyle: z.string().trim().min(1).max(1_000),
    behaviorRules: z.array(z.string().trim().min(1).max(500)).max(32),
    safetyBoundaries: z.array(z.string().trim().min(1).max(500)).max(32),
  })
  .strict();
export type EmployeeIdentity = z.infer<typeof EmployeeIdentitySchema>;

/** Personal employee identity, separate from both the shared publication and
 * the human collaborator profile. None of these fields grant capabilities. */
export const EmployeeInstanceProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(1_000).optional(),
    appearance: z
      .object({
        avatarType: EmployeeAppearanceSchema.shape.avatarType
          .removeDefault()
          .optional(),
        avatarValue: EmployeeAppearanceSchema.shape.avatarValue
          .removeDefault()
          .optional(),
        accentColor: EmployeeAppearanceSchema.shape.accentColor,
      })
      .strict()
      .optional(),
    role: z.string().trim().min(1).max(120).optional(),
    mission: z.string().trim().min(1).max(500).optional(),
    workStyle: z.string().trim().min(1).max(1_000).optional(),
    expressionStyle: z
      .enum(['concise', 'structured', 'exploratory'])
      .optional(),
  })
  .strict();
export type EmployeeInstanceProfile = z.infer<
  typeof EmployeeInstanceProfileSchema
>;

/** Owner and target are supplied by the current Run, never by the model. */
export const EmployeeProfileChatInputSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    expressionStyle: z
      .enum(['concise', 'structured', 'exploratory'])
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.expressionStyle !== undefined,
    {
      message: 'Specify a name or expressionStyle.',
    },
  );

export const EmployeeVersionSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('platform'),
      employeeVersionId: UuidSchema,
      templateId: UuidSchema,
      templateRevisionId: UuidSchema,
      templateRevision: z.number().int().positive(),
      templateChecksum: ChecksumSchema,
    })
    .strict(),
  z
    .object({
      // Historical source is unknown unless an immutable mapping proves it.
      kind: z.literal('tenant_version'),
      employeeVersionId: UuidSchema,
    })
    .strict(),
]);

export const EmployeeInstanceSnapshotSchema = z
  .object({
    id: UuidSchema,
    assignmentId: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    ownerId: UuidSchema,
    kind: z.enum(['general', 'custom']),
    revision: z.number().int().positive(),
    profile: EmployeeInstanceProfileSchema,
    creationSource: EmployeeVersionSourceSchema,
    source: EmployeeVersionSourceSchema,
  })
  .strict();
export type EmployeeInstanceSnapshot = z.infer<
  typeof EmployeeInstanceSnapshotSchema
>;

export const EmployeeInstanceSchema = EmployeeInstanceSnapshotSchema.extend({
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  // Lifecycle belongs to the current instance, not an old Run's frozen profile.
  archivedAt: TimestampSchema.nullable().optional(),
}).strict();
export type EmployeeInstance = z.infer<typeof EmployeeInstanceSchema>;

export const ArchivedEmployeeIdentitySchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1),
  accentColor: EmployeeAccentColorSchema.optional(),
});
export type ArchivedEmployeeIdentity = z.infer<
  typeof ArchivedEmployeeIdentitySchema
>;

export const CreateEmployeeInstanceInputSchema = z
  .object({
    workspaceId: UuidSchema,
    assignmentId: UuidSchema,
    requestId: UuidSchema,
    profile: EmployeeInstanceProfileSchema,
  })
  .strict();

export const CreatePersonalEmployeeInstanceInputSchema =
  CreateEmployeeInstanceInputSchema.omit({ assignmentId: true }).extend({
    expectedOwnerId: UuidSchema,
    profile: EmployeeInstanceProfileSchema.required({ name: true }),
  });

const instanceProfileWriteFields = {
  workspaceId: UuidSchema,
  expectedRevision: z.number().int().positive(),
  requestId: UuidSchema,
};
export const UpdateEmployeeInstanceInputSchema = z.union([
  z
    .object({
      ...instanceProfileWriteFields,
      profile: EmployeeInstanceProfileSchema,
    })
    .strict(),
  // An empty patch is never a reset. Clear only this owner's profile overrides.
  z
    .object({
      ...instanceProfileWriteFields,
      operation: z.literal('reset_profile'),
    })
    .strict(),
]);

const instanceLifecycleFields = {
  workspaceId: UuidSchema,
  expectedRevision: z.number().int().positive(),
  requestId: UuidSchema,
};
export const EmployeeInstanceLifecycleInputSchema = z.discriminatedUnion(
  'operation',
  [
    z
      .object({
        ...instanceLifecycleFields,
        operation: z.literal('archive'),
        expectedSource: EmployeeVersionSourceSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...instanceLifecycleFields,
        operation: z.literal('restore'),
        sourceRevision: z.number().int().positive(),
      })
      .strict(),
  ],
);
export const EmployeeInstanceRevisionSchema = z
  .object({
    revision: z.number().int().positive(),
    operation: z.enum(['create', 'update', 'archive', 'restore']),
    profile: EmployeeInstanceProfileSchema,
    archivedAt: TimestampSchema.nullable(),
    restoredFromRevision: z.number().int().positive().nullable(),
    createdAt: TimestampSchema,
  })
  .strict();

export const EmployeeRuntimePolicySchema = z
  .object({
    harness: z.enum(['codex', 'dsh']),
    provider: z.string().trim().min(1).max(120),
    model: z.string().trim().min(1).max(200),
    reasoningEffort: z.enum(['none', 'low', 'medium', 'high', 'xhigh']),
    timeoutMs: z.union([
      z.literal(0),
      z.number().int().min(1_000).max(86_400_000),
    ]),
    fallbackModels: z.array(z.string().trim().min(1).max(200)).max(8),
    credentialReference: z.string().trim().min(1).max(255).optional(),
    baseUrl: z.string().url().max(2_000).nullable().optional(),
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.harness === 'codex') {
      if (policy.provider !== 'codex' || policy.reasoningEffort === 'none') {
        context.addIssue({
          code: 'custom',
          message:
            'Legacy Codex Harness policies are read-only and normalized to DSH at execution',
        });
      }
      return;
    }
    if (
      policy.provider !== 'openai-codex' &&
      policy.provider !== 'deepseek-official' &&
      policy.provider !== 'openai-compatible'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'DSH requires a supported provider route',
      });
    }
    if (!policy.credentialReference) {
      context.addIssue({
        code: 'custom',
        path: ['credentialReference'],
        message: 'DSH requires an AllRice credential reference',
      });
    }
    if (policy.provider === 'openai-compatible' && !policy.baseUrl) {
      context.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'OpenAI-compatible DSH routes require a base URL',
      });
    }
  });
export type EmployeeRuntimePolicy = z.infer<typeof EmployeeRuntimePolicySchema>;

export const EmployeeCapabilityBindingsSchema = z
  .object({
    connectorRefs: z.array(z.string().min(1).max(200)).max(32).optional(),
    skillVersionIds: z.array(UuidSchema).max(32),
    toolNames: z.array(z.string().trim().min(1).max(160)).max(64),
    knowledgeScopes: z
      .array(z.enum(['organization', 'workspace', 'employee', 'user']))
      .max(4),
    workflowIds: z.array(UuidSchema).max(32),
  })
  .strict();

/** Server-frozen delegation derived from an exact immutable publication. */
export const FrozenManagedPythonBindingSchema = z
  .object({
    contractVersion: z.literal(1),
    profileVersion: z.literal(1),
    purposes: z
      .array(ManagedPythonPurposeSchema)
      .min(1)
      .max(2)
      .refine((purposes) => new Set(purposes).size === purposes.length),
    publication: z
      .object({ revisionId: UuidSchema, checksum: ChecksumSchema })
      .strict(),
  })
  .strict();
export type FrozenManagedPythonBinding = z.infer<
  typeof FrozenManagedPythonBindingSchema
>;

/** Independent read delegation; does not grant Python, folders or file writes. */
export const FrozenManagedPdfBindingSchema = z
  .object({
    contractVersion: z.literal(1),
    profileVersion: z.literal(1),
    publication: z
      .object({ revisionId: UuidSchema, checksum: ChecksumSchema })
      .strict(),
  })
  .strict();
export type FrozenManagedPdfBinding = z.infer<
  typeof FrozenManagedPdfBindingSchema
>;

// No defaults: old Runs retain their original authority. Editable manifests and
// the V1 contract cannot accept a model/admin-supplied runtime delegation.
export const FrozenEmployeeCapabilityBindingsSchema =
  EmployeeCapabilityBindingsSchema.extend({
    managedPython: FrozenManagedPythonBindingSchema.optional(),
    managedPdf: FrozenManagedPdfBindingSchema.optional(),
  }).strict();

export const EmployeeSecurityPolicySchema = z
  .object({
    dataScopes: z
      .array(z.enum(['organization', 'workspace', 'employee', 'user']))
      .max(4),
    connectorIdentityModes: z.array(z.enum(['user', 'service'])).max(2),
    approvalPolicy: z.enum([
      'confirm_side_effects',
      'confirm_external',
      'autonomous',
    ]),
    deniedCapabilities: z.array(SkillCapabilitySchema).max(16),
  })
  .strict();
export type EmployeeSecurityPolicy = z.infer<
  typeof EmployeeSecurityPolicySchema
>;

export const EmployeeUserProfilePolicySchema = z
  .object({
    enabled: z.boolean(),
    fields: z.array(z.enum(['displayName', 'preferences'])).max(2),
    scope: z.literal('employee_user'),
  })
  .strict();
export type EmployeeUserProfilePolicy = z.infer<
  typeof EmployeeUserProfilePolicySchema
>;

const runtimeManifestSourceSchema = z
  .object({
    source: z.literal('allrice-published-runtime'),
    harness: z.literal('dsh'),
    distributionGeneration: z.string().trim().min(1).max(240),
    provider: z.string().trim().min(1).max(120),
    model: z.string().trim().min(1).max(200),
    toolNames: z.array(z.string().trim().min(1).max(160)).max(64),
    deniedCapabilities: z.array(SkillCapabilitySchema).max(16),
    skillGovernance: z
      .array(
        z
          .object({
            id: UuidSchema,
            name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
            source: z.enum(['allrice', 'dsh-migrated']),
            sourceRef: z.string().trim().min(1).max(1_000),
            version: z.string().trim().min(1).max(120),
            license: z.string().trim().min(1).max(120),
            reviewStatus: z.literal('reviewed'),
            reviewedByLabel: z.string().trim().min(1).max(240),
            reviewedAt: z.string().datetime(),
            checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

// Preserve the legacy parser's field order: it restores the publisher's
// signed payload after JSONB storage, including nested governance fields.
const legacyRuntimePackageSchema = z
  .object({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    packageVersion: z.string().trim().min(1).max(240),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    capabilityFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    files: z
      .object({
        agentsMd: z.string().min(1).max(100_000),
        identityMd: z.string().min(1).max(30_000),
        soulMd: z.string().min(1).max(50_000),
        userMd: z.string().min(1).max(30_000),
      })
      .strict(),
    skills: z.array(DshNativeSkillSnapshotSchema).max(64),
    runtimeManifest: runtimeManifestSourceSchema
      .extend({
        instructionPrecedence: z.tuple([
          z.literal('platform-hard-policy'),
          z.literal('identity'),
          z.literal('behavior'),
          z.literal('work-rules'),
          z.literal('tenant-user-context'),
          z.literal('runtime-authorization'),
          z.literal('user-request'),
          z.literal('skill-details'),
        ]),
      })
      .strict(),
  })
  .strict();

/** Explicit producer-owned materials. Absence on an old manifest is not a
 * request to reconstruct policy from its composite system prompt. */
export const EmployeePersonaSourceMaterialSchema = z
  .object({
    foundation: EmployeePersonaFoundationSchema,
    platformPolicy: z.string().trim().min(1).max(20_000),
  })
  .strict();
export type EmployeePersonaSourceMaterial = z.infer<
  typeof EmployeePersonaSourceMaterialSchema
>;

const personaRuntimePackageSchema = z
  .object({
    schemaVersion: z.literal(3),
    packageVersion: z.string().trim().min(1).max(240),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    capabilityFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    ...EmployeePersonaSourceMaterialSchema.shape,
    skills: z.array(DshNativeSkillSnapshotSchema).max(64),
    runtimeManifest: runtimeManifestSourceSchema,
  })
  .strict();

// Historical 1/2 assets retain their strict, ordered checksum reader. New
// packages carry independent materials rather than legacy instruction files.
export const EmployeeRuntimePackageSchema = z.union([
  legacyRuntimePackageSchema,
  personaRuntimePackageSchema,
]);
export type EmployeeRuntimePackage = z.infer<
  typeof EmployeeRuntimePackageSchema
>;

const EmployeeManifestV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(1_000),
    systemPrompt: z.string().min(1).max(100_000),
    provider: EmployeeProviderSnapshotSchema,
    capabilities: z.array(SkillCapabilitySchema).max(16),
    skillVersionIds: z.array(UuidSchema).max(32),
    partnerProfile: PartnerProfileSchema.default(DefaultPartnerProfile),
  })
  .strict();

export const EmployeeDefinitionSchema = z
  .object({
    schemaVersion: z.literal(2),
    key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(1_000),
    appearance: EmployeeAppearanceSchema,
    applicableScenarios: z.array(z.string().trim().min(1).max(300)).max(24),
    taskSuggestions: TaskSuggestionsSchema.optional(),
    isDefaultRice: z.boolean(),
    identity: EmployeeIdentitySchema,
    systemPrompt: z.string().min(1).max(100_000),
    provider: EmployeeProviderSnapshotSchema,
    runtimePolicy: EmployeeRuntimePolicySchema,
    capabilities: z.array(SkillCapabilitySchema).max(16),
    skillVersionIds: z.array(UuidSchema).max(32),
    capabilityBindings: EmployeeCapabilityBindingsSchema,
    securityPolicy: EmployeeSecurityPolicySchema,
    userProfilePolicy: EmployeeUserProfilePolicySchema.default({
      enabled: true,
      fields: ['displayName', 'preferences'],
      scope: 'employee_user',
    }),
    runtimePackage: EmployeeRuntimePackageSchema.nullable().default(null),
    partnerProfile: PartnerProfileSchema.default(DefaultPartnerProfile),
    // New definition-only producers freeze these in the same immutable
    // manifest/checksum. Never supply a default for historical manifests.
    personaSource: EmployeePersonaSourceMaterialSchema.optional(),
  })
  .strict()
  .superRefine((definition, context) => {
    const topLevel = [...new Set(definition.skillVersionIds)].sort();
    const bindings = [
      ...new Set(definition.capabilityBindings.skillVersionIds),
    ].sort();
    if (JSON.stringify(topLevel) !== JSON.stringify(bindings)) {
      context.addIssue({
        code: 'custom',
        path: ['capabilityBindings', 'skillVersionIds'],
        message: 'skill bindings must match skillVersionIds',
      });
    }
  });

export const EmployeeManifestSchema = z.union([
  EmployeeDefinitionSchema,
  EmployeeManifestV1Schema,
]);
export type EmployeeManifest = z.infer<typeof EmployeeManifestSchema>;
export type EmployeeDefinition = z.infer<typeof EmployeeDefinitionSchema>;

export const EmployeeVersionSnapshotSchema = z
  .object({
    id: UuidSchema,
    employeeId: UuidSchema,
    version: z.number().int().positive(),
    manifest: EmployeeManifestSchema,
    taskSuggestions: z.array(TaskSuggestionDisplaySchema).max(8).optional(),
    configChecksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    publishedAt: TimestampSchema,
  })
  .strict();

export const EmployeeHubAssignmentSchema = z
  .object({
    id: UuidSchema,
    employeeId: UuidSchema,
    employeeKey: z.string().min(1),
    userId: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    isDefault: z.boolean(),
    active: z.boolean(),
    assignedBy: UuidSchema.nullable(),
    assignedAt: TimestampSchema,
    instances: z.array(EmployeeInstanceSchema).optional(),
    currentVersion: EmployeeVersionSnapshotSchema,
    versions: z.array(EmployeeVersionSnapshotSchema),
  })
  .strict();

export const EmployeeAdminMemberSchema = z
  .object({
    userId: UuidSchema,
    email: z.string().email(),
    displayName: z.string().min(1).max(120),
    role: z.enum(['admin', 'member', 'viewer']),
  })
  .strict();

export const EmployeeAdminDirectoryEntrySchema = z
  .object({
    employeeId: UuidSchema,
    employeeKey: z.string().min(1).max(160),
    status: z.enum(['active', 'archived']),
    currentVersion: EmployeeVersionSnapshotSchema,
    assignedUserIds: z.array(UuidSchema),
  })
  .strict();

export const CreateEmployeeInputSchema = z
  .object({
    workspaceId: UuidSchema,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(1_000),
    partnerProfile: PartnerProfileSchema,
    appearance: EmployeeAppearanceSchema.optional(),
    applicableScenarios: z
      .array(z.string().trim().min(1).max(300))
      .max(24)
      .default([]),
    behaviorRules: z
      .array(z.string().trim().min(1).max(500))
      .max(32)
      .default([]),
    safetyBoundaries: z
      .array(z.string().trim().min(1).max(500))
      .max(32)
      .default([]),
    skillVersionIds: z.array(UuidSchema).max(32).default([]),
  })
  .strict();

export const PublishEmployeeVersionInputSchema = z
  .object({
    workspaceId: UuidSchema,
    employeeId: UuidSchema,
    skillVersionIds: z.array(UuidSchema).max(32).optional(),
    partnerProfile: PartnerProfileSchema.optional(),
    appearance: EmployeeAppearanceSchema.optional(),
    applicableScenarios: z
      .array(z.string().trim().min(1).max(300))
      .max(24)
      .optional(),
    behaviorRules: z
      .array(z.string().trim().min(1).max(500))
      .max(32)
      .optional(),
    safetyBoundaries: z
      .array(z.string().trim().min(1).max(500))
      .max(32)
      .optional(),
    identity: EmployeeIdentitySchema.optional(),
    runtimePolicy: EmployeeRuntimePolicySchema.optional(),
    securityPolicy: EmployeeSecurityPolicySchema.optional(),
    userProfilePolicy: EmployeeUserProfilePolicySchema.optional(),
    toolNames: z.array(z.string().trim().min(1).max(160)).max(64).optional(),
  })
  .strict();

export const ManageEmployeeAssignmentsInputSchema = z
  .object({
    workspaceId: UuidSchema,
    employeeId: UuidSchema,
    userIds: z.array(UuidSchema).max(500),
  })
  .strict();

export const UpdateEmployeeStatusInputSchema = z
  .object({
    workspaceId: UuidSchema,
    status: z.enum(['active', 'archived']),
  })
  .strict();

export const EmployeeUserProfileSchema = z
  .object({
    schemaVersion: z.literal(1),
    displayName: z.string().trim().min(1).max(120).nullable(),
    preferences: z.record(z.string(), z.unknown()),
  })
  .strict();
export type EmployeeUserProfile = z.infer<typeof EmployeeUserProfileSchema>;

export const FrozenEmployeeSkillBindingSchema = z
  .object({
    installationId: UuidSchema,
    skillVersionId: UuidSchema,
    declaredCapabilities: z.array(SkillCapabilitySchema).max(16).default([]),
    grantedCapabilities: z.array(SkillCapabilitySchema).max(16),
  })
  .strict();

export const EmployeeExecutionSnapshotV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    employee: z
      .object({
        id: UuidSchema,
        key: z.string().min(1).max(160),
        versionId: UuidSchema,
        revision: z.number().int().positive(),
        definitionChecksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        definition: EmployeeManifestSchema,
      })
      .strict(),
    assignment: z
      .object({
        id: UuidSchema,
        userId: UuidSchema,
        assignedBy: UuidSchema.nullable(),
        assignedAt: TimestampSchema,
      })
      .strict(),
    runtimePolicy: EmployeeRuntimePolicySchema,
    capabilitySnapshot: z
      .object({
        declaredCapabilities: z.array(SkillCapabilitySchema).max(16),
        grantedCapabilities: z.array(SkillCapabilitySchema).max(16),
        bindings: EmployeeCapabilityBindingsSchema,
        skillBindings: z.array(FrozenEmployeeSkillBindingSchema).max(32),
      })
      .strict(),
    tenantContext: z
      .object({
        organizationId: UuidSchema,
        workspaceId: UuidSchema,
        actorId: UuidSchema,
        policySnapshotId: UuidSchema,
      })
      .strict(),
    userProfile: EmployeeUserProfileSchema,
    createdAt: TimestampSchema,
  })
  .strict();

/** New Runs freeze the reviewed platform catalog separately from the immutable
 * employee publication. Historical snapshots must not gain default fields. */
export const EmployeeBaseSkillCatalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    catalogChecksum: ChecksumSchema,
    snapshotChecksum: ChecksumSchema,
    authority: z.literal('skills/catalog.json'),
    skills: z
      .array(
        z
          .object({
            id: UuidSchema,
            name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
            version: z.string().regex(/^\d+\.\d+\.\d+$/),
            checksum: ChecksumSchema,
            bundleChecksum: ChecksumSchema.optional(),
            source: z.enum(['allrice', 'dsh-migrated']),
            sourceRef: z.url(),
            license: z.string().min(1),
            reviewedByLabel: z.string().min(1),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();
export type EmployeeBaseSkillCatalog = z.infer<
  typeof EmployeeBaseSkillCatalogSchema
>;

export const EmployeeExecutionSnapshotV2Schema =
  EmployeeExecutionSnapshotV1Schema.extend({
    schemaVersion: z.literal(2),
    // No default: old Run JSON remains unchanged.
    instance: EmployeeInstanceSnapshotSchema.optional(),
    // No default or legacy backfill. The two independently verified sources
    // and exact document/policy digests are frozen in the existing binding.
    persona: EmployeePersonaPinSchema.optional(),
    workflowInvocation: BrandContentWorkflowInvocationSchema.optional(),
    modules: z.array(EmployeeModuleBindingSchema).optional(),
    moduleInvocation: BrandMediaInvocationSchema.optional(),
    baseSkillCatalog: EmployeeBaseSkillCatalogSchema.optional(),
    content: EmployeeRuntimeContentSchema.optional(),
    modelSnapshot: SessionModelSnapshotSchema.optional(),
    // Frozen once per new Run. Missing on old Runs means the old executor
    // limit, not implicit permission to start a longer command.
    sandboxExecutionPolicy: SandboxExecutionPolicySchema.optional(),
    // Server-selected for new supported Runs only. No backfill/default on old JSON.
    officeFirstDeliveryPolicy: OfficeFirstDeliveryPolicySchema.optional(),
    finalDeliveryPolicy: z
      .object({
        version: z.literal(1),
        mode: z.literal('checked_native_v1'),
        artifactId: ChecksumSchema,
      })
      .strict()
      .optional(),
    personalSkills: PersonalSkillSnapshotSchema.optional(),
    // Read compatibility before PR2 / PR3a-2 write these; no defaults on old Runs.
    nativePreferences: NativePreferencesSnapshotSchema.optional(),
    taskRuntimePolicy: z
      .object({
        version: z.literal(1),
        // An independent server authorization expiry never pauses with a task.
        authorizationExpiresAt: TimestampSchema.optional(),
        timeoutMs: z.union([
          z.literal(0),
          z.number().int().min(1_000).max(86_400_000),
        ]),
        sources: z.array(
          z
            .object({
              scope: z.string(),
              scopeId: UuidSchema,
              timeoutMs: z.number().int().min(0).max(86_400_000),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    // Optional without defaults preserves old execution snapshots byte-for-byte.
    mcpTools: z.array(FrozenMcpToolSchema).max(128).optional(),
    localMcp: LocalMcpSnapshotSchema.optional(),
    capabilitySnapshot: z
      .object({
        declaredCapabilities: z.array(SkillCapabilitySchema).max(16),
        grantedCapabilities: z.array(SkillCapabilitySchema).max(16),
        bindings: FrozenEmployeeCapabilityBindingsSchema.extend({
          // Only server-frozen module tools may exceed the original 64 slots.
          // The enclosing refinement preserves the old limit without a module.
          toolNames: z
            .array(EmployeeCapabilityBindingsSchema.shape.toolNames.element)
            .max(
              64 +
                new Set([
                  ...brandMediaTools.map((tool) => tool.canonicalName),
                  'workspace.skill.read',
                ]).size,
            ),
        }),
        skillBindings: z.array(FrozenEmployeeSkillBindingSchema).max(32),
        agentSkills: z.array(FrozenAgentSkillBindingSchema).max(32),
        workflows: z.array(FrozenWorkflowBindingSchema).max(32),
        knowledge: z.array(FrozenKnowledgeBindingSchema).max(32),
        resolvedForActorId: UuidSchema,
      })
      .strict(),
  })
    .strict()
    .superRefine((snapshot, context) => {
      const names = snapshot.capabilitySnapshot.bindings.toolNames;
      if (names.length <= 64) return;
      const module = snapshot.modules?.find(
        (binding) =>
          binding.release.moduleId === brandMediaRelease.moduleId &&
          binding.release.contractVersion ===
            brandMediaRelease.contractVersion &&
          binding.release.contentVersion === brandMediaRelease.contentVersion &&
          binding.release.digest === brandMediaRelease.digest &&
          binding.revokedAt === null &&
          Date.parse(binding.enabledAt) <= Date.parse(snapshot.createdAt) &&
          binding.instanceId === snapshot.instance?.id &&
          binding.organizationId === snapshot.tenantContext.organizationId &&
          binding.workspaceId === snapshot.tenantContext.workspaceId &&
          binding.ownerId === snapshot.tenantContext.actorId,
      );
      const grants = snapshot.capabilitySnapshot.grantedCapabilities;
      const additions = new Set<string>(
        module
          ? [
              ...brandMediaTools
                .filter((tool) => grants.includes(tool.capability))
                .map((tool) => tool.canonicalName),
              ...(grants.includes('storage:read')
                ? ['workspace.skill.read']
                : []),
            ]
          : [],
      );
      const actualAdditions = new Set(
        names.filter((name) => additions.has(name)),
      );
      if (names.length > 64 + actualAdditions.size)
        context.addIssue({
          code: 'custom',
          path: ['capabilitySnapshot', 'bindings', 'toolNames'],
          message:
            'Only exact frozen module tools may extend the original tool slots.',
        });
    });

export const EmployeeExecutionSnapshotSchema = z.discriminatedUnion(
  'schemaVersion',
  [EmployeeExecutionSnapshotV1Schema, EmployeeExecutionSnapshotV2Schema],
);
export type EmployeeExecutionSnapshot = z.infer<
  typeof EmployeeExecutionSnapshotSchema
>;

export const AssignEmployeeVersionInputSchema = z
  .object({
    workspaceId: UuidSchema,
    employeeVersionId: UuidSchema,
  })
  .strict();

export const SetDefaultEmployeeInputSchema = z
  .object({ workspaceId: UuidSchema })
  .strict();

export const EmployeeRunStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'canceled',
]);

export const EmployeePromptSnapshotSchema = z
  .object({
    systemPrompt: z.string().min(1).max(10_000),
    // Explicit owner preferences frozen at admission, separate from the base
    // prompt's unchanged limit. Absence preserves historical Run semantics.
    personalIdentity: EmployeeInstanceProfileSchema.pick({
      role: true,
      mission: true,
      workStyle: true,
    }).optional(),
    companyAssets: CompanyRunSnapshotSchema.optional(),
    referenceSelections: ReferenceSelectionsSchema.optional(),
    employeeDocuments: EmployeeDocumentsSchema.optional(),
    organizationContext: z
      .object({
        organizationId: UuidSchema,
        userId: UuidSchema,
        companyName: z.string().max(160),
        businessContext: z.string().max(8000),
        displayName: z.string().max(120),
        departmentName: z.string().max(240).optional(),
        jobTitle: z.string().max(160),
        responsibilities: z.string().max(8000),
      })
      .strict()
      .optional(),
    conversation: z
      .array(
        z
          .object({
            id: UuidSchema.optional(),
            role: z.enum(['user', 'assistant', 'system', 'tool']),
            text: z.string().max(100_000),
          })
          .strict(),
      )
      .max(1_000),
    memories: z.array(z.never()).max(0),
    userRequest: z.string().min(1).max(100_000),
    imageAttachments: z.array(PromptImageAttachmentSchema).max(20).default([]),
    sessionReferences: SessionReferenceSnapshotsSchema.optional(),
  })
  .strict();

export const EmployeeRunSchema = z
  .object({
    runId: UuidSchema,
    employeeAssignmentId: UuidSchema,
    employeeVersionId: UuidSchema,
    sessionId: UuidSchema,
    userMessageId: UuidSchema,
    assistantMessageId: UuidSchema,
    status: EmployeeRunStatusSchema,
    providerSnapshot: HarnessExecutionSnapshotSchema,
    skillVersionIds: z.array(UuidSchema),
    createdAt: TimestampSchema,
    startedAt: TimestampSchema.nullable(),
    completedAt: TimestampSchema.nullable(),
  })
  .strict();
