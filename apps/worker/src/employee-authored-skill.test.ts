import { expect, it } from 'vitest';
import {
  parsePersonalSkill,
  prepareEmployeeAuthoredSkill,
} from '@allrice/skill-import';

const active = new AbortController().signal;
const complete = `---
name: native-audit
title: 原生核对
description: 核对原生账本。
version: 1.0.0
examples:
  - 核对预算
---

先读 templates/a.txt。
`;

it('reports all missing card fields and still accepts the minimal native community format', async () => {
  const skillMd =
    '---\nname: community\ndescription: A minimal community Skill.\n---\n\nRead the document.\n';
  await expect(
    prepareEmployeeAuthoredSkill(
      { operation: 'create', skillMd, files: null },
      active,
    ),
  ).rejects.toMatchObject({
    code: 'invalid_frontmatter',
    details: { missingFields: ['title', 'version', 'examples'] },
  });
  await expect(
    parsePersonalSkill(new TextEncoder().encode(skillMd)),
  ).resolves.toMatchObject({
    definition: {
      name: 'community',
      description: 'A minimal community Skill.',
    },
  });
});

it('validates exact relative templates and refuses traversal, unknown roots and missing assets', async () => {
  const toPrepare = (files: readonly { path: string; content: string }[]) =>
    prepareEmployeeAuthoredSkill(
      { operation: 'create', skillMd: complete, files },
      active,
    );
  await expect(
    toPrepare([{ path: 'templates/a.txt', content: '示例' }]),
  ).resolves.toMatchObject({
    card: { title: '原生核对', version: '1.0.0', examples: ['核对预算'] },
    resources: [
      expect.objectContaining({ path: 'templates/a.txt', byteLength: 6 }),
    ],
  });
  await expect(toPrepare([])).rejects.toMatchObject({
    details: {
      issues: [{ code: 'missing_resource', path: 'templates/a.txt' }],
    },
  });
  await expect(
    toPrepare([{ path: 'templates/../SKILL.md', content: 'x' }]),
  ).rejects.toMatchObject({
    details: {
      issues: [
        expect.objectContaining({ code: 'personal_skill_package_unsafe_path' }),
      ],
    },
  });
  await expect(
    toPrepare([
      { path: 'templates/a.txt', content: '示例' },
      { path: 'bundles/plugin.js', content: 'x' },
    ]),
  ).rejects.toMatchObject({ code: 'invalid_package' });
});

it('names unsupported YAML fields and requires an upgrade summary', async () => {
  const files = [{ path: 'templates/a.txt', content: 'x' }];
  await expect(
    prepareEmployeeAuthoredSkill(
      {
        operation: 'create',
        files,
        skillMd: complete.replace(
          'version:',
          'disable-model-invocation: true\nversion:',
        ),
      },
      active,
    ),
  ).rejects.toMatchObject({
    details: { invalidFields: ['disable-model-invocation'] },
  });
  await expect(
    prepareEmployeeAuthoredSkill(
      {
        operation: 'update',
        files,
        skillMd: complete,
        changeSummary: null,
      },
      active,
    ),
  ).rejects.toMatchObject({
    details: { missingFields: ['changeSummary'] },
  });
});
