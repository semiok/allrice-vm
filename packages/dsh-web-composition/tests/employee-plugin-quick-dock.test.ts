import { describe, expect, it } from 'vitest';
import {
  exampleInsertion,
  splitEmployeePluginShortcuts,
} from '../src/employee-plugin-quick-dock-model';

describe('employee plugin shortcuts', () => {
  it('shows no empty tiles and caps the resident grid at four in order', () => {
    expect(splitEmployeePluginShortcuts([])).toEqual({
      inline: [],
      overflow: 0,
    });
    const available = ['a', 'b', 'c', 'd', 'e', 'f'];
    expect(splitEmployeePluginShortcuts(available)).toEqual({
      inline: ['a', 'b', 'c', 'd'],
      overflow: 2,
    });
    expect(available).toHaveLength(6);
  });

  it('inserts after the range and retains its editor revision guard', () => {
    const range = { start: 2, end: 7, draftRev: 4 };
    expect(exampleInsertion(range, 'Example')).toEqual({
      span: { start: 7, end: 7, draftRev: 4 },
      text: '\nExample\n',
    });
    expect(range.start).toBe(2);
    expect(
      exampleInsertion({ start: 0, end: 0, draftRev: 0 }, 'Example').text,
    ).toBe('Example\n');
  });
});
