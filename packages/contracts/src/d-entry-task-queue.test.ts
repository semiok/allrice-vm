import { expect, it } from 'vitest';
import { DEntryDraftSkillsSchema } from './d-entry-task-queue.ts';

it('bounds the number of explicit draft skills admitted to the queue', () => {
  const skills = Array.from({ length: 65 }, (_, index) => ({
    name: 'skill-' + index,
    revision: 'one',
  }));
  expect(DEntryDraftSkillsSchema.parse(skills.slice(0, 64))).toHaveLength(64);
  expect(DEntryDraftSkillsSchema.safeParse(skills).success).toBe(false);
});
