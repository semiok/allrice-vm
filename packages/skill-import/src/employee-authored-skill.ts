import {
  EmployeeSkillAuthorArgumentsSchema,
  PersonalSkillCardSchema,
} from '@allrice/contracts';
import { createFileArchive } from '@allrice/file-archives';
import { readSkillFrontmatter } from './skill-card-frontmatter.ts';
import { z } from 'zod';
import { parsePersonalSkill } from './personal-skill-import.ts';
import { inspectSkillPackage } from './personal-skill-package.ts';

const fields = ['name', 'title', 'description', 'version', 'examples'] as const;
const authoredHeader = PersonalSkillCardSchema.required({
  title: true,
  version: true,
  examples: true,
})
  .extend({
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/\p{Script=Han}/u),
    description: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]+$/u),
    version: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/u),
    examples: z.array(z.string().trim().min(1).max(500)).min(1).max(2),
  })
  .extend({
    whenToUse: z.string().max(2_000).optional(),
    metadata: z.record(z.string(), z.json()).optional(),
    'disable-model-invocation': z.boolean().optional(),
    'user-invocable': z.boolean().optional(),
  });

export class AuthoredSkillValidationError extends Error {
  constructor(
    readonly code:
      'invalid_arguments' | 'invalid_frontmatter' | 'invalid_package',
    readonly details: Readonly<{
      missingFields?: readonly string[];
      invalidFields?: readonly string[];
      issues?: readonly { code: string; path: string }[];
    }> = {},
  ) {
    super(code);
  }
}

export async function prepareEmployeeAuthoredSkill(
  input: unknown,
  signal: AbortSignal,
) {
  const result = EmployeeSkillAuthorArgumentsSchema.safeParse(input);
  if (!result.success)
    throw new AuthoredSkillValidationError('invalid_arguments', {
      invalidFields: [
        ...new Set(
          result.error.issues.map(({ path }) => String(path[0] ?? 'input')),
        ),
      ],
    });
  const args = result.data;
  const skillMd = args.skillMd;
  const operation = args.operation;
  if (
    !skillMd ||
    operation === 'read_resource' ||
    args.skillName ||
    args.resourcePath ||
    args.resourcePin ||
    args.offset != null
  )
    throw new AuthoredSkillValidationError('invalid_arguments', {
      invalidFields: ['skillMd'],
    });
  if (operation === 'create' && args.installationId)
    throw new AuthoredSkillValidationError('invalid_arguments', {
      invalidFields: ['installationId'],
    });
  if (operation === 'update' && !args.changeSummary)
    throw new AuthoredSkillValidationError('invalid_arguments', {
      missingFields: ['changeSummary'],
    });
  const header = readSkillFrontmatter(skillMd);
  const checked = authoredHeader.safeParse(header);
  if (!checked.success) {
    const missingFields = fields.filter(
      (key) => header?.[key] == null || header[key] === '',
    );
    throw new AuthoredSkillValidationError('invalid_frontmatter', {
      missingFields,
      invalidFields: [
        ...new Set(
          checked.error.issues.flatMap((issue) => {
            if (issue.code === 'unrecognized_keys') return [...issue.keys];
            const field = issue.path[0];
            return typeof field === 'string' &&
              !missingFields.some((key) => key === field)
              ? [field]
              : [];
          }),
        ),
      ],
    });
  }
  const { title, version, examples, category } = checked.data;
  const card = { title, version, examples, ...(category && { category }) };
  const encoder = new TextEncoder();
  const files = [
    { path: 'SKILL.md', bytes: encoder.encode(skillMd) },
    ...(args.files ?? []).map(({ path, content }) => ({
      path,
      bytes: encoder.encode(content),
    })),
  ];
  let candidate;
  try {
    [candidate] = await inspectSkillPackage(
      files,
      parsePersonalSkill,
      signal,
      ['SKILL.md'],
      true,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('personal_skill_package_')
    )
      throw new AuthoredSkillValidationError('invalid_package', {
        issues: [{ code: error.message, path: 'SKILL.md' }],
      });
    throw error;
  }
  if (
    !candidate?.parsed ||
    candidate.issues.length ||
    candidate.resources.length !== files.length - 1
  )
    throw new AuthoredSkillValidationError('invalid_package', {
      issues: candidate?.issues.length
        ? candidate.issues
        : [{ code: 'unsupported_file', path: 'SKILL.md' }],
    });
  const definition = { ...candidate.parsed.definition, card };
  const archive = await createFileArchive(
    files.map(({ path, bytes }) => ({ path, bytes })),
    {
      maximumFiles: files.length,
      signal,
    },
  );
  return {
    args: { ...args, operation },
    definition,
    card,
    archive,
    resources: candidate.resources,
    originalText: candidate.parsed.originalText,
  };
}
