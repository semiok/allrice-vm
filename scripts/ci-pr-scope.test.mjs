import { expect, it } from 'vitest';
import { ciScope, classifyPaths } from './ci-pr-scope.mjs';

const base = 'a'.repeat(40);

it('identifies Markdown and standalone monitor changes without treating CI or runtime inputs as docs', () => {
  expect(classifyPaths(['docs/a.md', 'README.md'])).toBe('docs');
  expect(classifyPaths(['docs/a.md', 'scripts/m1/wake-when'])).toBe('scripts');
  for (const path of [
    'AGENTS.md',
    '.github/workflows/ci.yml',
    'scripts/m1/deploy-dev',
    'scripts/m1/monitor',
    'scripts/m1/test_monitor.py',
    'scripts/ci-integration-tests.mjs',
    'examples/workflow-skills/brand-content/SKILL.md',
    'docs/application.ts',
    'docs/runbooks/m1-database.md',
    'docs/architecture/allrice-2.0/p28-handoff-index.md',
    'packages/database/migrations/0265_test.sql',
  ])
    expect(classifyPaths(['docs/a.md', path])).toBe('full');
});

it('requires the actual PR merge parent and counts both sides of any rename', () => {
  const diff = (args) => {
    if (args[0] === 'rev-parse') return base + '\n';
    expect(args).toContain('--no-renames');
    return 'apps/web/app/old.tsx\0docs/new.md\0';
  };
  expect(ciScope('pull_request', base, diff)).toBe('full');
  expect(
    ciScope('pull_request', base, (args) =>
      args[0] === 'rev-parse' ? base : 'docs/a.md\0',
    ),
  ).toBe('docs');
});

it('keeps full CI for schedules, pushes and incomplete Git evidence', () => {
  const readDocs = () => 'docs/a.md\0';
  for (const event of ['schedule', 'push', 'workflow_dispatch'])
    expect(ciScope(event, base, readDocs)).toBe('full');
  expect(ciScope('pull_request', base, readDocs)).toBe('full');
  expect(ciScope('pull_request', '', readDocs)).toBe('full');
  expect(
    ciScope('pull_request', base, () => {
      throw Error('no merge parent');
    }),
  ).toBe('full');
  expect(classifyPaths([])).toBe('full');
});
